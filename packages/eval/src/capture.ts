import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { JsonObject } from '@earendil-works/pi-durable';
import type { EvalAdapter, RecordedSession, SealedArtifact } from '@quack/sdk';
import { sha256, type BlobStore } from './blobs.ts';
import { asJudged, readSession, type SessionRecord } from './record.ts';
import type { EvalStore, NewCaseInput } from './store.ts';
import type { AgentCaseBody, AgentFixture, EvalCase, EvalTrack, JudgeCaseBody, JudgeVersionInput, ScriptedVerdict, WorkspaceFixture } from './types.ts';
import type { VcrEntry } from './vcr.ts';

export type CaptureRequest = {
  datasetId: string;
  track: EvalTrack;
  sessionKey?: string;
  /** Optional alternate distributor base URL (e.g. prod) to fetch `/sessions/:key/export` from. */
  sourceUrl?: string;
  exportFile?: string;
  sessionDir?: string;
  artifactKind?: string;
  version?: number;
  title?: string;
  tags?: string[];
  notes?: string;
  gitRepoDir?: string;
};

type ToolResultMsg = { toolName?: string; content?: unknown };
type ExportedSession = {
  session: { key: string; agent: string; title?: string };
  transcript: Array<{ kind: string; model?: Array<{ role?: string; content?: unknown; toolName?: string }> }>;
  artifacts: Array<SealedArtifact & { kind: string }>;
  docs?: Record<string, JsonObject>;
};

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter((b): b is { type: string; text: string } => typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text').map((b) => b.text).join('\n')
      : '';

function asksFromDocs(docs: Record<string, JsonObject>): { answers: string[]; verdicts: ScriptedVerdict[] } {
  const qs = (docs['quack.questions'] as { questions?: Record<string, { askedAt: number; answer?: { choice?: string; text?: string } }> } | undefined)?.questions ?? {};
  const answers = Object.values(qs).filter((q) => q.answer).sort((a, b) => a.askedAt - b.askedAt).map((q) => q.answer!.choice ?? q.answer!.text ?? '');
  const as = (docs['quack.approvals'] as { approvals?: Record<string, { requestedAt: number; verdict?: { decision: string; reason?: string } }> } | undefined)?.approvals ?? {};
  const verdicts: ScriptedVerdict[] = Object.values(as).filter((a) => a.verdict).sort((a, b) => a.requestedAt - b.requestedAt)
    .map((a) => (a.verdict!.decision === 'approve' ? 'approve' : { reject: a.verdict!.reason ?? '' }));
  return { answers, verdicts };
}

/** Creates a minimal git bundle containing baseSha and headSha from an existing git checkout, storing it in the blob store. */
export function bundleRepoRefs(repoDir: string, baseSha: string | undefined, headSha: string, blobs: BlobStore): string | undefined {
  if (!existsSync(join(repoDir, '.git'))) return undefined;
  const dir = mkdtempSync(join(tmpdir(), 'quack-bundle-'));
  const bare = join(dir, 'tmp.git');
  const file = join(dir, 'repo.bundle');
  try {
    execFileSync('git', ['clone', '--bare', '--local', '-q', repoDir, bare], { stdio: 'pipe' });
    execFileSync('git', ['-C', bare, 'update-ref', 'refs/heads/head', headSha], { stdio: 'pipe' });
    execFileSync('git', ['-C', bare, 'symbolic-ref', 'HEAD', 'refs/heads/head'], { stdio: 'pipe' });
    const refs = ['HEAD', 'refs/heads/head'];
    if (baseSha) {
      execFileSync('git', ['-C', bare, 'update-ref', 'refs/heads/base', baseSha], { stdio: 'pipe' });
      refs.push('refs/heads/base');
    }
    execFileSync('git', ['-C', bare, 'bundle', 'create', file, ...refs], { stdio: 'pipe' });
    return blobs.put(readFileSync(file));
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type ExtractedResearch = {
  sources: Array<{ id: string; url: string; fetchedAt: number; hash: string; chars: number }>;
  found: Array<{ url: string; at: number }>;
  files: Map<string, string>;
  vcrEntries: VcrEntry[];
};

function parseWebSearchBlock(text: string): { foundUrls: string[]; vcrEntries: VcrEntry[] } {
  const foundUrls: string[] = [];
  const vcrEntries: VcrEntry[] = [];
  for (const section of text.split(/\n(?=## )/)) {
    const lines = section.split('\n');
    const query = lines[0]?.startsWith('## ') ? lines[0].slice(3).trim() : '';
    const results: Array<{ title: string; url: string; text: string }> = [];
    for (let i = 1; i < lines.length; i++) {
      const m = /^\d+\.\s+(.+)$/.exec(lines[i]!);
      if (!m) continue;
      const url = lines[i + 1]?.trim() ?? '';
      if (!/^https?:\/\//.test(url)) continue;
      foundUrls.push(url);
      results.push({ title: m[1]!, url, text: lines[i + 2]?.trim() ?? '' });
    }
    if (query && results.length) {
      vcrEntries.push({ method: 'POST', url: `https://api.exa.ai/search?q=${encodeURIComponent(query)}`, status: 200, contentType: 'application/json', body: JSON.stringify({ results }) });
    }
  }
  return { foundUrls, vcrEntries };
}

function extractResearchFromTranscript(transcript: ExportedSession['transcript']): ExtractedResearch {
  const sources: ExtractedResearch['sources'] = [];
  const found: ExtractedResearch['found'] = [];
  const seenFound = new Set<string>();
  const files = new Map<string, string>();
  const vcrEntries: VcrEntry[] = [];
  for (const entry of transcript) {
    if (entry.kind !== 'pi.tool-result') continue;
    const msg = entry.model?.[0] as ToolResultMsg | undefined;
    const text = textOf(msg?.content);
    if (msg?.toolName === 'web_fetch') {
      for (const block of text.split('\n\n---\n\n')) {
        const m = /^\[(s\d+)\]\s+(https?:\/\/\S+)\n\n([\s\S]*)$/.exec(block.trim());
        if (!m) continue;
        const [, id, url, body] = m;
        const hash = sha256(body!);
        sources.push({ id: id!, url: url!, fetchedAt: 0, hash, chars: body!.length });
        files.set(`sources/${hash}.txt`, body!);
        vcrEntries.push({ method: 'GET', url: url!, status: 200, contentType: 'text/plain; charset=utf-8', body: body! });
      }
    } else if (msg?.toolName === 'web_search') {
      const parsed = parseWebSearchBlock(text);
      for (const u of parsed.foundUrls) if (!seenFound.has(u)) { seenFound.add(u); found.push({ url: u, at: 0 }); }
      vcrEntries.push(...parsed.vcrEntries);
    }
  }
  return { sources, found, files, vcrEntries };
}

function extractGithubPrFromTranscript(transcript: ExportedSession['transcript']): JsonObject | undefined {
  for (const entry of transcript) {
    if (entry.kind !== 'pi.tool-result') continue;
    const msg = entry.model?.[0] as ToolResultMsg | undefined;
    if (msg?.toolName !== 'checkout_pr') continue;
    const text = textOf(msg.content);
    const head = /^([^/\s]+)\/([^#\s]+)#(\d+)\s+by\s+([^:\n]+):\s*(.+)$/m.exec(text);
    const sha = /Checked out ([0-9a-f]{7,40}) in .*?diff against origin\/([^\s:]+)/.exec(text);
    if (!head || !sha) continue;
    const desc = /Description:\n([\s\S]*?)(?:\n\n(?:CI checks:|Changed files:)|$)/.exec(text)?.[1]?.trim() ?? '';
    return {
      pr: {
        owner: head[1]!, repo: head[2]!, number: Number(head[3]!), author: head[4]!.trim(), title: head[5]!.trim(),
        body: desc, state: 'open', headSha: sha[1]!, headRef: `pr-${head[3]!}`, baseRef: sha[2]!, checks: [], linkedIssues: [],
      },
    };
  }
  return undefined;
}

function recordFromExport(exp: ExportedSession): { record: SessionRecord; vcrEntries: VcrEntry[] } {
  const inputs = exp.transcript.filter((t) => t.kind === 'pi.user').map((t) => textOf(t.model?.[0]?.content)).filter(Boolean);
  const artifacts: Record<string, SealedArtifact[]> = {};
  for (const a of exp.artifacts) artifacts[a.kind] = [...(artifacts[a.kind] ?? []), a];
  const docs: Record<string, JsonObject> = { ...exp.docs };
  const research = extractResearchFromTranscript(exp.transcript);
  if (!docs['research.sources'] && (research.sources.length || research.found.length)) {
    docs['research.sources'] = { sources: research.sources, found: research.found };
  }
  if (!docs['github.pr']) {
    const pr = extractGithubPrFromTranscript(exp.transcript);
    if (pr) docs['github.pr'] = pr;
  }
  const readFile = research.files.size ? async (p: string) => research.files.get(p) : undefined;
  return {
    record: { inputs, outcome: { status: 'done', answer: '' }, turns: 0, usage: { input: 0, output: 0, cacheRead: 0 }, artifacts, docs, runs: [], readFile },
    vcrEntries: research.vcrEntries,
  };
}

/** Builds a cassette JSON from recorded research.sources + stored source files (plus any transcript VCR entries). */
async function buildCassette(record: SessionRecord, extra: VcrEntry[], blobs: BlobStore): Promise<string | undefined> {
  const entries: VcrEntry[] = [...extra];
  const seen = new Set(entries.map((e) => `${e.method} ${e.url}`));
  const doc = record.docs['research.sources'] as { sources?: Array<{ url: string; asked?: string; hash: string }> } | undefined;
  if (doc?.sources?.length && record.readFile) {
    for (const s of doc.sources) {
      const body = await record.readFile(`sources/${s.hash}.txt`);
      if (body === undefined) continue;
      for (const u of s.asked && s.asked !== s.url ? [s.asked, s.url] : [s.url]) {
        if (!seen.has(`GET ${u}`)) {
          seen.add(`GET ${u}`);
          entries.push({ method: 'GET', url: u, status: 200, contentType: 'text/plain; charset=utf-8', body });
        }
      }
    }
  }
  return entries.length ? blobs.put(JSON.stringify({ version: 1, entries })) : undefined;
}

async function buildJudgeBody(record: SessionRecord, adapters: EvalAdapter[], blobs: BlobStore, kindHint?: string, versionHint?: number): Promise<JudgeCaseBody> {
  const kind = kindHint ?? Object.keys(record.artifacts)[0];
  if (!kind) throw new Error('session has no sealed artifacts to capture for a judge case');
  const all = (record.artifacts[kind] ?? []).filter((v) => versionHint === undefined || v.version === versionHint);
  if (!all.length) throw new Error(`no sealed ${kind} artifact${versionHint ? ` v${versionHint}` : ''}`);
  const matching = adapters.filter((a) => a.kind === kind && a.judge);
  if (!matching.length) throw new Error(`no judge evalAdapter for artifact kind "${kind}"`);
  const versions: JudgeVersionInput[] = [];
  let rubricName: string | undefined;
  for (const sealed of all) {
    const view: RecordedSession = asJudged(record, kind, sealed.version);
    let inputs: Record<string, string> | undefined;
    let lastErr = '';
    for (const a of matching) {
      try {
        inputs = await a.judge!.inputs(view, sealed.content);
        rubricName ??= (a.judge!.rubric as { name?: string }).name;
        break;
      } catch (err) {
        lastErr = (err as Error).message;
      }
    }
    if (!inputs) throw new Error(`could not rebuild judge inputs for ${kind} v${sealed.version}: ${lastErr}`);
    versions.push({ version: sealed.version, content: sealed.content, evidenceInputsBlob: blobs.put(JSON.stringify(inputs)) });
  }
  return { artifactKind: kind, ...(rubricName && { rubricName }), versions };
}

function repoHasCommit(dir: string, sha: string): boolean {
  if (!existsSync(join(dir, '.git'))) return false;
  try {
    execFileSync('git', ['-C', dir, 'cat-file', '-e', `${sha}^{commit}`], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function isInside(root: string, target: string): boolean {
  if (!existsSync(target)) return false;
  try {
    const rel = relative(realpathSync(root), realpathSync(target));
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function discoverSessionGitRepo(sessionDir: string, owner: string, repo: string, headSha: string): string | undefined {
  const ws = join(sessionDir, 'workspace');
  if (!existsSync(ws)) return undefined;
  const candidates = [join(ws, repo), join(ws, owner, repo), join(ws, `${owner}-${repo}`)].filter((d) => isInside(ws, d));
  try {
    for (const ent of readdirSync(ws, { withFileTypes: true })) {
      if (ent.isDirectory()) candidates.push(join(ws, ent.name));
    }
  } catch {}
  const seen = new Set<string>();
  for (const dir of candidates) {
    const abs = resolve(dir);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (repoHasCommit(abs, headSha)) return abs;
  }
  return undefined;
}

function resolveBaseSha(repoDir: string, headSha: string, baseRef: string): string | undefined {
  for (const args of [
    ['merge-base', `origin/${baseRef}`, headSha],
    ['merge-base', baseRef, headSha],
    ['rev-parse', `${headSha}^`],
  ]) {
    try {
      const out = execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
      if (out) return out;
    } catch {}
  }
  return undefined;
}

function buildWorkspaceFixture(docs: Record<string, JsonObject>, blobs: BlobStore, gitRepoDir?: string, localDir?: string): WorkspaceFixture | undefined {
  const pr = (docs['github.pr'] as { pr?: { owner: string; repo: string; baseRef?: string; baseSha?: string; headSha: string } } | undefined)?.pr;
  if (!pr) return undefined;
  const repoDir = gitRepoDir ?? (localDir ? discoverSessionGitRepo(localDir, pr.owner, pr.repo, pr.headSha) : undefined);
  const baseSha = pr.baseSha ?? (repoDir ? resolveBaseSha(repoDir, pr.headSha, pr.baseRef ?? 'main') : undefined);
  if (baseSha && !pr.baseSha) pr.baseSha = baseSha;
  // Require baseSha before bundling so capture never writes a head-only offline mirror that cannot diff.
  const bundle = repoDir && baseSha ? bundleRepoRefs(repoDir, baseSha, pr.headSha, blobs) : undefined;
  return { owner: pr.owner, repo: pr.repo, baseSha, headSha: pr.headSha, ...(bundle && { gitBundleBlob: bundle }) };
}

async function buildAgentBody(record: SessionRecord, agentKind: string, vcrEntries: VcrEntry[], blobs: BlobStore, gitRepoDir?: string, localDir?: string): Promise<AgentCaseBody> {
  const docs = Object.fromEntries(Object.entries(record.docs).filter(([k]) => !k.startsWith('pi.') && !k.startsWith('quack.')));
  const workspace = buildWorkspaceFixture(docs, blobs, gitRepoDir, localDir);
  const httpCassetteBlob = await buildCassette(record, vcrEntries, blobs);
  const lastRun = record.runs.at(-1);
  const facts = lastRun?.results?.facts;
  const workflowFactsBlob = facts ? blobs.put(JSON.stringify(facts)) : undefined;
  const inputs = record.inputs.length ? record.inputs : lastRun?.input !== undefined ? [lastRun.input] : [];
  const fixture: AgentFixture = { docs, ...(workspace && { workspace }), ...(httpCassetteBlob && { httpCassetteBlob }), ...(workflowFactsBlob && { workflowFactsBlob }) };
  return { agentKind, inputs, userScript: asksFromDocs(record.docs), fixture };
}

export type CaptureDeps = {
  distributorUrl: string;
  fetch: typeof fetch;
  adapters: EvalAdapter[];
  blobs: BlobStore;
  now?: () => Date;
  /** Safe local lookup for a distributor session directory, used to hydrate workflow runs and workspace files omitted by HTTP export. */
  localSessionDir?: (sessionKey: string) => string | undefined;
};

const readOptionalText = (file: string): string | undefined =>
  existsSync(file) ? readFileSync(file, 'utf8').trim() || undefined : undefined;

async function mergeLocalSession(record: SessionRecord, dir: string): Promise<void> {
  const local = await readSession(dir);
  record.docs = { ...local.docs, ...record.docs };
  if (local.runs.length) record.runs = local.runs;
  if (local.readFile) {
    const memRead = record.readFile;
    record.readFile = async (p, at) => (await local.readFile!(p, at)) ?? (await memRead?.(p, at));
  }
}

async function loadExport(req: CaptureRequest, deps: CaptureDeps): Promise<{ record: SessionRecord; vcrEntries: VcrEntry[]; agentKind: string; title: string; localDir?: string }> {
  if (req.sessionDir) {
    const record = await readSession(req.sessionDir);
    const agentKind = readOptionalText(join(req.sessionDir, 'agent')) ?? 'unknown';
    const title = readOptionalText(join(req.sessionDir, 'title')) ?? readOptionalText(join(req.sessionDir, 'session-key')) ?? req.sessionDir;
    return { record, vcrEntries: [], agentKind, title, localDir: req.sessionDir };
  }
  let exp: ExportedSession;
  if (req.exportFile) {
    exp = JSON.parse(readFileSync(req.exportFile, 'utf8')) as ExportedSession;
  } else if (req.sessionKey) {
    const base = (req.sourceUrl ?? deps.distributorUrl).replace(/\/+$/, '');
    const doFetch = req.sourceUrl ? fetch : deps.fetch;
    const res = await doFetch(`${base}/sessions/${encodeURIComponent(req.sessionKey)}/export`);
    if (!res.ok) throw new Error(`export ${req.sessionKey} failed: HTTP ${res.status}`);
    exp = (await res.json()) as ExportedSession;
  } else {
    throw new Error('capture requires sessionKey, exportFile, or sessionDir');
  }
  const { record, vcrEntries } = recordFromExport(exp);
  const localDir = req.sessionKey && !req.sourceUrl ? deps.localSessionDir?.(req.sessionKey) : undefined;
  if (localDir) await mergeLocalSession(record, localDir);
  return { record, vcrEntries, agentKind: exp.session.agent, title: exp.session.title || exp.session.key, localDir };
}

/** Captures a real Quack session (via distributor export, export file, or local session dir) into a draft Case. */
export async function captureCase(req: CaptureRequest, deps: CaptureDeps): Promise<NewCaseInput> {
  const { record, vcrEntries, agentKind, title, localDir } = await loadExport(req, deps);
  const body = req.track === 'judge'
    ? await buildJudgeBody(record, deps.adapters, deps.blobs, req.artifactKind, req.version)
    : await buildAgentBody(record, agentKind, vcrEntries, deps.blobs, req.gitRepoDir, localDir);
  return {
    datasetId: req.datasetId,
    track: req.track,
    title: req.title ?? title,
    tags: req.tags ?? [],
    body,
    labels: {},
    provenance: { sourceSessionKey: req.sessionKey, sourceVersion: req.version, capturedAt: (deps.now ?? (() => new Date()))().toISOString(), notes: req.notes },
  };
}

export type HydrateBundlesOptions = {
  version?: number;
  gitRepoDir?: string;
  repoDirs?: Record<string, string>;
  pinNote?: string;
  localSessionDir?: (sessionKey: string) => string | undefined;
};

export type HydrateBundlesResult = {
  datasetId: string;
  hydrated: number;
  skipped: number;
  failed: Array<{ caseId: string; reason: string }>;
  caseHashes: string[];
  pinnedVersion?: number;
};

function resolveHydrateRepo(c: EvalCase, ws: WorkspaceFixture, opts: HydrateBundlesOptions): string | undefined {
  const key = ws.owner && ws.repo ? `${ws.owner}/${ws.repo}` : '';
  const explicit = (key && opts.repoDirs?.[key]) || opts.gitRepoDir;
  if (explicit && ws.headSha && repoHasCommit(explicit, ws.headSha)) return explicit;
  const sessDir = c.provenance.sourceSessionKey ? opts.localSessionDir?.(c.provenance.sourceSessionKey) : undefined;
  if (sessDir && ws.owner && ws.repo && ws.headSha) return discoverSessionGitRepo(sessDir, ws.owner, ws.repo, ws.headSha);
  return undefined;
}

type CaseHydrateOutcome =
  | { kind: 'skipped'; hash: string }
  | { kind: 'hydrated'; hash: string }
  | { kind: 'failed'; hash: string; reason: string };

function hydrateSingleCase(c: EvalCase, store: EvalStore, blobs: BlobStore, opts: HydrateBundlesOptions): CaseHydrateOutcome {
  if (c.track !== 'agent') return { kind: 'skipped', hash: c.hash };
  const body = c.body as AgentCaseBody;
  const ws = body.fixture?.workspace;
  if (!ws?.owner || !ws.repo || !ws.headSha || (ws.gitBundleBlob && blobs.has(ws.gitBundleBlob))) {
    return { kind: 'skipped', hash: c.hash };
  }
  const repoDir = resolveHydrateRepo(c, ws, opts);
  if (!repoDir) return { kind: 'failed', hash: c.hash, reason: `no local git repo found containing ${ws.owner}/${ws.repo}@${ws.headSha.slice(0, 10)}` };
  const pr = (body.fixture.docs['github.pr'] as { pr?: { baseRef?: string; baseSha?: string } } | undefined)?.pr;
  const baseSha = ws.baseSha ?? resolveBaseSha(repoDir, ws.headSha, pr?.baseRef ?? 'main');
  if (!baseSha) return { kind: 'failed', hash: c.hash, reason: `could not resolve baseSha for ${ws.owner}/${ws.repo}@${ws.headSha.slice(0, 10)}` };
  const bundle = bundleRepoRefs(repoDir, baseSha, ws.headSha, blobs);
  if (!bundle) return { kind: 'failed', hash: c.hash, reason: `failed to bundle ${ws.owner}/${ws.repo}@${ws.headSha.slice(0, 10)}` };
  const nextDocs = pr && !pr.baseSha
    ? { ...body.fixture.docs, 'github.pr': { ...(body.fixture.docs['github.pr'] as Record<string, unknown>), pr: { ...pr, baseSha } } }
    : body.fixture.docs;
  const nextBody: AgentCaseBody = { ...body, fixture: { ...body.fixture, docs: nextDocs, workspace: { ...ws, baseSha, gitBundleBlob: bundle } } };
  const updated = store.patchDraftCase(c.hash, { body: nextBody })!;
  return { kind: 'hydrated', hash: updated.hash };
}

/** Backfills missing offline git bundles on an agent dataset's workspace cases and optionally pins a new version. */
export function hydrateDatasetBundles(store: EvalStore, blobs: BlobStore, datasetId: string, opts: HydrateBundlesOptions = {}): HydrateBundlesResult {
  const ds = store.getDataset(datasetId);
  if (!ds) throw new Error(`no such dataset: ${datasetId}`);
  const sourceCases = opts.version !== undefined
    ? store.getVersionCases(datasetId, opts.version)
    : ds.latestVersion > 0
      ? store.getVersionCases(datasetId, ds.latestVersion)
      : store.listDraftCases(datasetId);
  let [hydrated, skipped] = [0, 0];
  const failed: Array<{ caseId: string; reason: string }> = [];
  const caseHashes: string[] = [];

  for (const c of sourceCases) {
    const res = hydrateSingleCase(c, store, blobs, opts);
    caseHashes.push(res.hash);
    if (res.kind === 'hydrated') hydrated++;
    else if (res.kind === 'skipped') skipped++;
    else failed.push({ caseId: c.id, reason: res.reason });
  }

  const pinnedVersion = opts.pinNote !== undefined && hydrated > 0 ? store.pinVersion(datasetId, opts.pinNote, caseHashes).version : undefined;
  return { datasetId, hydrated, skipped, failed, caseHashes, ...(pinnedVersion !== undefined && { pinnedVersion }) };
}
