import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MutableModels } from '@earendil-works/pi-ai';
import { sessionDirName } from '@quack/distributor/containers';
import type { Verdict } from '@quack/judge';
import { resolveEmbedEndpoint, type Embedder } from '@quack/memory';
import { loadAgentBundles, resolveTargetBundle, type DeploymentFile, type EvalAdapter, type EvalService, type WorkflowBundle } from '@quack/sdk';
import { childPort, parseDeployment, providerEnv, shellEnv } from '@quack/session';
import { adapterScores, blocksOf, hasWeightedCodeChecks, servicesOf } from './adapters.ts';
import type { BlobStore } from './blobs.ts';
import { runContainerTrial, type ContainerSeams } from './container-runner.ts';
import { drive, stopChild, type Answered } from './driver.ts';
import { prepareWorkspace } from './git-mirror.ts';
import { runJudgeTrial } from './judge-runner.ts';
import { emptyTokens, estimateCost } from './rates.ts';
import { asJudged, readSession, type SessionRecord } from './record.ts';
import { extractWebSearchDocsFromCassette, mergeWebSearchDocs, parseWebSearchCorpus, startSemanticSearchServer, type SemanticSearchServer } from './semantic-search.ts';
import { hasFailedCodeScores } from './stats.ts';
import { isSecondaryArtifactKey } from './trial-artifact.ts';
import type { AgentCaseBody, AgentCriteria, AgentLabels, AgentSubject, AgentTrialAssertions, EnvironmentProfile, EvalCase, ModelRate, TrialMetrics, WebSearchDoc } from './types.ts';
import { startVcrServer, type VcrCassette, type VcrEntry, type VcrServer } from './vcr.ts';

const DEFAULT_RUNTIME = fileURLToPath(new URL('../../runtime/src/main.ts', import.meta.url));
const REPLAY_OUTAGE_HOURS = 5 / 60;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const ABORT_STOP_GRACE_MS = 2_000;
const ARTIFACT_DELIVERING_ROLES = new Set(['contracts', 'researcher', 'mockups', 'daily-briefing', 'reviewer']);

export type AgentRunnerDeps = {
  adapters: EvalAdapter[]; blobs: BlobStore; deployment: DeploymentFile; models: MutableModels;
  rateOf: (provider: string, modelId: string) => ModelRate | undefined;
  agentsDir: string; workflows?: readonly WorkflowBundle[]; sessionsDir?: string; runtimePath?: string;
  now?: () => number; hostEnv?: NodeJS.ProcessEnv; containerSeams?: ContainerSeams;
  /** Test seam to replace live upstream fetches in VCR record mode. */
  vcrFetch?: typeof fetch;
  /** Optional provider/model for real local embeddings in the offline semantic web-search double. */
  embedProvider?: string; embedModel?: string;
  /** Test seam to replace fetch calls made by the embedding client. */
  embedFetch?: typeof fetch;
  /** Test seam to inject a custom embedder directly into the offline semantic web-search double. */
  webSearchEmbedder?: Embedder;
  /** Test seam to replace spawning a real child process in unit tests. */
  executeTrial?: (ctx: PreparedAgentRun) => Promise<AgentTrialOutput>;
};

export const evalSessionDir = (sessionsDir: string, sessionKey: string): string => join(sessionsDir, sessionDirName(sessionKey));

export function resolveEvalSessionDir(sessionsDir: string, sessionKey: string): string | undefined {
  const hashed = evalSessionDir(sessionsDir, sessionKey);
  if (existsSync(hashed)) return hashed;
  const legacy = join(sessionsDir, sessionKey.replace(/[^A-Za-z0-9._-]+/g, '_'));
  return existsSync(legacy) ? legacy : undefined;
}

export type PreparedAgentRun = { evalCase: EvalCase; subject: AgentSubject; environment: EnvironmentProfile; criteria: AgentCriteria; sessionKey: string; sessionDir: string; env: Record<string, string> };
export type AgentTrialOutput = { sessionKey: string; delivered: unknown[]; verdict: Verdict | null; assertions: AgentTrialAssertions; passed: boolean; metrics: TrialMetrics; error?: string };

function loadBundleSource(agentsDir: string, agent: string, workflows: readonly WorkflowBundle[]) {
  const srcDir = join(agentsDir, agent);
  const srcJson = join(srcDir, 'agent.json');
  if (existsSync(srcJson)) return { def: JSON.parse(readFileSync(srcJson, 'utf8')) as Record<string, unknown>, srcDir };
  const resolved = resolveTargetBundle(loadAgentBundles(agentsDir), workflows, agent);
  if (!resolved) throw new Error(`no agent bundle for "${agent}" at ${srcJson}`);
  return resolved.kind === 'agent'
    ? { def: structuredClone(resolved.bundle.def), srcDir: resolved.bundle.dir }
    : { def: structuredClone(resolved.bundle.definition), fallbackPrompt: resolved.bundle.prompt };
}

function applySubjectBundleOverrides(def: Record<string, unknown>, subject: AgentSubject, hasSessionListener?: boolean): void {
  if (subject.model) def.model = `${subject.model.provider}/${subject.model.modelId}`;
  if (subject.model?.params?.thinkingLevel) def.reasoningEffort = subject.model.params.thinkingLevel;
  if (subject.configPatch) Object.assign(def, subject.configPatch);
  if (subject.inLoopJudge) {
    const exts = (def.extensions ?? (def.extensions = {})) as Record<string, Record<string, unknown>>;
    if (subject.inLoopJudge.enabled === false) delete exts.judge;
    else exts.judge = { ...exts.judge, ...subject.inLoopJudge };
  }
  const exts = def.extensions as Record<string, Record<string, unknown>> | undefined;
  // Drop home (no distributor session listener) and github unless an eval double supplies a session listener.
  if (exts && 'home' in exts) delete exts.home;
  if (exts && 'github' in exts && !hasSessionListener) delete exts.github;
  if (subject.workflowOverrides?.decisionModel && exts?.workflows) exts.workflows = { ...exts.workflows, decisionModel: subject.workflowOverrides.decisionModel };
}

export function mergeAgentBundle(agentsDir: string, subject: AgentSubject, outDir: string, workflows: readonly WorkflowBundle[] = [], opts: { hasSessionListener?: boolean } = {}): string {
  const { def, srcDir, fallbackPrompt } = loadBundleSource(agentsDir, subject.agent, workflows);
  applySubjectBundleOverrides(def, subject, opts.hasSessionListener);
  mkdirSync(outDir, { recursive: true });
  if (subject.promptOverride !== undefined && typeof def.prompt !== 'string') def.prompt = 'prompt.md';
  if (typeof def.prompt === 'string') {
    const content = subject.promptOverride ?? (srcDir && existsSync(join(srcDir, def.prompt)) ? readFileSync(join(srcDir, def.prompt), 'utf8') : (fallbackPrompt ?? ''));
    writeFileSync(join(outDir, def.prompt), content, 'utf8');
  }
  const agentPath = join(outDir, 'agent.json');
  writeFileSync(agentPath, JSON.stringify(def, null, 2), 'utf8');
  return agentPath;
}

const finalArtifacts = (r: SessionRecord): Record<string, string> => Object.fromEntries(Object.entries(r.artifacts).flatMap(([k, vs]) => (vs.length ? [[k, vs.at(-1)!.content]] : [])));
const newestVerdict = (r: SessionRecord, kind?: string): Verdict | null => (kind ? r.artifacts[kind]?.at(-1)?.verdict as Verdict | null | undefined : undefined) ?? null;
const revisionsOf = (r: SessionRecord): number => Object.values(r.artifacts).reduce((s, vs) => s + Math.max(0, vs.length - 1), 0);

const isArtifactDeliveringRole = (role?: string): boolean => {
  const r = role?.trim().toLowerCase();
  return Boolean(r && (ARTIFACT_DELIVERING_ROLES.has(r) || r.startsWith('sleeper')));
};

function primaryArtifactKind(record: SessionRecord, explicitKind?: string): string | undefined {
  if (explicitKind) return explicitKind;
  const keys = Object.keys(record.artifacts).filter((k) => (record.artifacts[k]?.length ?? 0) > 0);
  return keys.find((k) => !isSecondaryArtifactKey(k));
}

function resolveRunError(error: string | undefined, record: SessionRecord, hasDelivery: boolean): string | undefined {
  if (error) return error;
  if (record.outcome.status === 'done' || hasDelivery) return undefined;
  if (record.outcome.status === 'unanswered') return `unanswered: ${record.outcome.reason || 'unknown'}`;
  return `incomplete: outcome ${record.outcome.status}`;
}

function deliveredToText(items: unknown[]): string {
  return items.map((d) => {
    if (typeof d === 'string') return d;
    if (d && typeof d === 'object' && 'content' in d && typeof (d as { content?: unknown }).content === 'string') return (d as { content: string }).content;
    return JSON.stringify(d);
  }).join('\n');
}

function findMissingMustFind(record: SessionRecord, delivered: unknown[], labels: AgentLabels): string[] {
  const reqs = labels.mustFind?.map((s) => s.trim()).filter(Boolean) ?? [];
  if (!reqs.length) return [];
  const haystack = [
    ...Object.values(finalArtifacts(record)),
    deliveredToText(delivered),
    record.outcome.status === 'done' ? record.outcome.answer : '',
  ].join('\n').toLowerCase();
  return reqs.filter((needle) => !haystack.includes(needle.toLowerCase()));
}

export function shouldRegrade(verdict: Verdict | null, criteria: AgentCriteria): boolean {
  if (!criteria.evaluatorModels) return false;
  if (!verdict || (criteria.rubricVersion !== undefined && !verdict.rubric.endsWith(`@${criteria.rubricVersion}`))) return true;
  const { judgeModel, decisionModel } = criteria.evaluatorModels;
  const allowed = new Set(['code', 'none', judgeModel.modelId, ...(decisionModel ? [decisionModel.modelId] : [])]);
  return verdict.checks.some((c) => Object.keys(c.resolvers).some((r) => !allowed.has(r)));
}

async function resolveJudgeInputs(adapters: EvalAdapter[], record: SessionRecord, kind: string, sealed: { version: number; content: string }) {
  const view = asJudged(record, kind, sealed.version);
  for (const adapter of adapters) {
    if (adapter.kind !== kind || !adapter.judge) continue;
    const inputs = await adapter.judge.inputs(view, sealed.content).catch(() => undefined);
    if (inputs) return { inputs, rubricName: (adapter.judge.rubric as { name?: string }).name };
  }
  return undefined;
}

async function maybeRegrade(record: SessionRecord, kind: string | undefined, existing: Verdict | null, criteria: AgentCriteria, deps: AgentRunnerDeps, memo: string) {
  if (!kind || !shouldRegrade(existing, criteria)) return { verdict: existing, regraded: false, judgeMs: 0 };
  const sealed = record.artifacts[kind]?.at(-1);
  const resolved = sealed ? await resolveJudgeInputs(deps.adapters, record, kind, sealed) : undefined;
  if (!sealed || !resolved) return { verdict: existing, regraded: false, judgeMs: 0 };
  const synthetic: EvalCase = {
    hash: '', id: memo, datasetId: '', track: 'judge', title: memo, tags: [], labels: {}, provenance: { capturedAt: '' }, draft: false, createdAt: '',
    body: { artifactKind: kind, ...(resolved.rubricName && { rubricName: resolved.rubricName }), versions: [{ version: sealed.version, content: sealed.content, evidenceInputsBlob: deps.blobs.put(JSON.stringify(resolved.inputs)) }] },
  };
  const out = await runJudgeTrial(synthetic, { track: 'judge', artifactKind: kind, judgeModel: criteria.evaluatorModels!.judgeModel, decisionModel: criteria.evaluatorModels!.decisionModel ?? null }, { track: 'judge' }, deps, memo);
  return { verdict: out.verdict, regraded: true, judgeMs: out.metrics.judgeMs };
}

function budgetsOk(b: AgentCriteria['budgets'], metrics: TrialMetrics): boolean {
  if (!b) return true;
  return (b.maxCostUsd === undefined || metrics.estimatedCostUsd <= b.maxCostUsd)
    && (b.maxActiveMs === undefined || metrics.activeMs <= b.maxActiveMs)
    && (b.maxRevisions === undefined || metrics.revisions <= b.maxRevisions);
}

export type AgentPassContext = {
  subject?: Pick<AgentSubject, 'agent'>;
  evalCase?: Pick<EvalCase, 'body' | 'labels'>;
  hasDoubles?: boolean;
  outcomeAnswer?: string;
  toolCalls?: number;
};

function mustDeliverFor(criteria: AgentCriteria, ctx?: AgentPassContext): boolean {
  if (criteria.requireDelivered !== undefined) return criteria.requireDelivered;
  const body = ctx?.evalCase?.body as AgentCaseBody | undefined;
  return Boolean(criteria.artifactKind) || Boolean(ctx?.hasDoubles) || isArtifactDeliveringRole(ctx?.subject?.agent) || isArtifactDeliveringRole(body?.agentKind);
}

function nonDeliveredOk(assertions: AgentTrialAssertions, criteria: AgentCriteria, ctx?: AgentPassContext): boolean {
  if (!(ctx?.outcomeAnswer ?? '').trim()) return false;
  const body = ctx?.evalCase?.body as AgentCaseBody | undefined;
  const mustUseTools = criteria.requireToolCalls ?? Boolean(body?.fixture?.workspace);
  const toolCalls = assertions.toolCalls ?? ctx?.toolCalls ?? 0;
  const labels = ctx?.evalCase?.labels as AgentLabels | undefined;
  const allMustFindMatched = Boolean(criteria.requireMustFind && labels?.mustFind?.length) && !(assertions.missingMustFind?.length);
  return !(mustUseTools && toolCalls === 0 && !allMustFindMatched);
}

/** Decides whether a recorded Agent Track trial passes all delivery, rubric, opt-in mustFind, tool-use, and budget gates. */
export function evaluateAgentPass(
  verdict: Verdict | null,
  assertions: AgentTrialAssertions,
  criteria: AgentCriteria,
  metrics: TrialMetrics,
  error?: string,
  ctx?: AgentPassContext,
): boolean {
  if (error || (mustDeliverFor(criteria, ctx) && !assertions.delivered)) return false;
  const mustZeroCodeGates = criteria.requireZeroCodeGatesFailed ?? Boolean(criteria.artifactKind);
  if (mustZeroCodeGates && hasFailedCodeScores(assertions.codeScores)) return false;
  if ((verdict && !verdict.passed) || assertions.caught === false || assertions.falseBlock === true) return false;
  if (criteria.requireMustFind && assertions.missingMustFind?.length) return false;
  if (!assertions.delivered && !nonDeliveredOk(assertions, criteria, ctx)) return false;
  return budgetsOk(criteria.budgets, metrics);
}

/** Builds an allowlisted trial environment: toolchain basics + deployment provider keys only, never host secrets. */
export function buildTrialEnv(deployment: DeploymentFile, trialEnv: Record<string, string>, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...shellEnv(source, providerEnv(parseDeployment(deployment))), ...trialEnv };
}

const hasSessionListenerEnv = (env: Record<string, string>) => Boolean(env.QUACK_SESSION_LISTENER_URL && env.QUACK_LAUNCH_TOKEN_FILE);

async function spawnAndDrive(body: AgentCaseBody, env: Record<string, string>, subject: AgentSubject, environment: EnvironmentProfile, scratchDir: string, sessionDir: string, deps: AgentRunnerDeps, signal?: AbortSignal) {
  const now = deps.now ?? Date.now;
  const deployFile = join(scratchDir, 'deployment.json');
  writeFileSync(deployFile, JSON.stringify(deps.deployment, null, 2), 'utf8');
  const agentFile = mergeAgentBundle(deps.agentsDir, subject, join(scratchDir, 'agent'), deps.workflows, { hasSessionListener: hasSessionListenerEnv(env) });
  const token = randomUUID();
  const tokenFile = join(sessionDir, '.launch-token');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const fullEnv = buildTrialEnv(deps.deployment, { ...env, QUACK_CONFIG: deployFile, QUACK_AGENT: agentFile, QUACK_SESSION_TOKEN_FILE: tokenFile, PORT: '0' });
  const started = now();
  if (signal?.aborted) return { wallMs: 0, activeMs: 0, error: signal.reason instanceof Error ? signal.reason.message : 'trial cancelled' };
  const deadline = started + (environment.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const child = spawn(process.execPath, [deps.runtimePath ?? DEFAULT_RUNTIME], { env: fullEnv, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const onAbort = () => void stopChild(child, ABORT_STOP_GRACE_MS);
  signal?.addEventListener('abort', onAbort, { once: true });
  let stderr = '';
  child.stderr?.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
  const answered: Answered[] = [];
  let error: string | undefined;
  let activeMs = 0;
  try {
    const port = await childPort(child, 'runtime', Math.max(1000, deadline - now()));
    const driveStarted = now();
    try {
      await drive({ url: `http://127.0.0.1:${port}`, token }, body.inputs, body.userScript ?? {}, answered, deadline, child, undefined, signal);
    } finally {
      activeMs = Math.max(0, now() - driveStarted);
    }
  } catch (err) {
    const lines = stderr.trim().split('\n');
    const cause = lines.find((l) => /^\w*Error\b/.test(l)) ?? lines.at(-1);
    error = `${(err as Error).message}${cause ? `: ${cause}` : ''}`;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await stopChild(child, signal?.aborted ? ABORT_STOP_GRACE_MS : undefined);
  }
  return { wallMs: Math.max(0, now() - started), activeMs, error };
}

function buildTrialAssertions(
  record: SessionRecord,
  effectiveDelivered: unknown[],
  labels: AgentLabels,
  kind: string | undefined,
  codeScores: Record<string, number>,
  graded: { verdict: Verdict | null; regraded: boolean },
  adapters: EvalAdapter[],
  missingMustFind: string[],
): AgentTrialAssertions {
  const blocks = blocksOf(adapters)(finalArtifacts(record));
  const codeFinal = kind && hasWeightedCodeChecks(adapters, kind) ? codeScores[`${kind}.code_score`] : undefined;
  return {
    delivered: effectiveDelivered.length > 0, blocks,
    caught: labels.quality === 'bad' || labels.expectedBlocks === true ? blocks === true : undefined,
    falseBlock: labels.quality === 'good' || labels.expectedBlocks === false ? blocks === true : undefined,
    codeScores, finalScore: graded.verdict?.score ?? codeFinal ?? null, regraded: graded.regraded,
    toolCalls: record.toolCalls,
    ...(missingMustFind.length > 0 && { missingMustFind }),
  };
}

/** Reads a recorded session directory, computes code/judge/mustFind assertions, and evaluates pass/fail. */
export async function scoreRecordedTrial(
  sessionKey: string,
  sessionDir: string,
  timing: { wallMs: number; activeMs: number },
  error: string | undefined,
  delivered: unknown[],
  evalCase: Pick<EvalCase, 'body' | 'labels'>,
  subject: AgentSubject,
  criteria: AgentCriteria,
  deps: AgentRunnerDeps,
  opts?: { hasDoubles?: boolean },
): Promise<AgentTrialOutput> {
  const record = await readSession(sessionDir);
  const labels = evalCase.labels as AgentLabels;
  const kind = primaryArtifactKind(record, criteria.artifactKind);
  const effectiveDelivered = delivered.length > 0 ? delivered : (kind ? (record.artifacts[kind] ?? []) : []);
  const runError = resolveRunError(error, record, effectiveDelivered.length > 0);
  const codeScores = await adapterScores(deps.adapters, record);
  const graded = await maybeRegrade(record, kind, newestVerdict(record, kind), criteria, deps, sessionKey);
  const tokens = { ...emptyTokens(), input: record.usage.input, cacheRead: record.usage.cacheRead, cacheWrite: record.usage.cacheWrite ?? 0, output: record.usage.output };
  const metrics: TrialMetrics = {
    wallMs: timing.wallMs, queueWaitMs: 0, activeMs: timing.activeMs, judgeMs: graded.judgeMs,
    turns: record.turns, revisions: revisionsOf(record),
    requestsByModel: subject.model ? { [subject.model.modelId]: record.turns } : {},
    tokens, estimatedCostUsd: estimateCost(tokens, subject.model ? deps.rateOf(subject.model.provider, subject.model.modelId) : undefined),
  };
  const missingMustFind = criteria.requireMustFind ? findMissingMustFind(record, effectiveDelivered, labels) : [];
  const assertions = buildTrialAssertions(record, effectiveDelivered, labels, kind, codeScores, graded, deps.adapters, missingMustFind);
  const outcomeAnswer = record.outcome.status === 'done' ? record.outcome.answer : '';
  const passed = evaluateAgentPass(graded.verdict, assertions, criteria, metrics, runError, {
    subject, evalCase, hasDoubles: opts?.hasDoubles, outcomeAnswer, toolCalls: record.toolCalls,
  });
  return { sessionKey, delivered: effectiveDelivered, verdict: graded.verdict, assertions, passed, metrics, error: runError };
}

function resolveFixtureSearchDocs(body: AgentCaseBody, cassette: VcrCassette | undefined, blobs: BlobStore): WebSearchDoc[] {
  const ws = body.fixture.webSearch;
  const blobRaw = ws?.corpusBlob ? blobs.getText(ws.corpusBlob) : undefined;
  return mergeWebSearchDocs(cassette ? extractWebSearchDocsFromCassette(cassette) : [], mergeWebSearchDocs(blobRaw ? parseWebSearchCorpus(blobRaw) : [], ws?.docs ?? []));
}

function seedCassetteWithSearchDocs(cassette: VcrCassette | undefined, docs: readonly WebSearchDoc[]): VcrCassette | undefined {
  if (!docs.length) return cassette;
  const entries: VcrEntry[] = [...(cassette?.entries ?? [])];
  const seen = new Set(entries.filter((e) => e.method.toUpperCase() === 'GET').map((e) => e.url));
  for (const doc of docs) {
    if (!seen.has(doc.url)) { seen.add(doc.url); entries.push({ method: 'GET', url: doc.url, status: 200, contentType: 'text/plain; charset=utf-8', body: doc.text }); }
  }
  return { version: 1, entries };
}

async function maybeStartSemanticSearch(body: AgentCaseBody, searchDocs: WebSearchDoc[] | undefined, deps: AgentRunnerDeps, hostEnv: NodeJS.ProcessEnv): Promise<SemanticSearchServer | undefined> {
  if (!searchDocs || (body.fixture.webSearch === undefined && !searchDocs.length)) return undefined;
  const embedEndpoint = !deps.webSearchEmbedder && deps.embedProvider && deps.embedModel ? resolveEmbedEndpoint(deps.deployment, hostEnv, deps.embedProvider, deps.embedModel) : undefined;
  return startSemanticSearchServer({ docs: searchDocs, embedder: deps.webSearchEmbedder, embedEndpoint, embedFetch: deps.embedFetch });
}

function writePinnedFacts(body: AgentCaseBody, environment: EnvironmentProfile, scratchDir: string, blobs: BlobStore): string | undefined {
  const raw = environment.sleeperMode === 'pinned-facts' && body.fixture.workflowFactsBlob ? blobs.getText(body.fixture.workflowFactsBlob) : undefined;
  if (!raw) return undefined;
  const file = join(scratchDir, 'sleeper-facts.json');
  writeFileSync(file, raw, 'utf8');
  return file;
}

async function startEnvDoubles(body: AgentCaseBody, environment: EnvironmentProfile, scratchDir: string, deps: AgentRunnerDeps, hostEnv: NodeJS.ProcessEnv) {
  const services = servicesOf(deps.adapters);
  const doubles: EvalService[] = [];
  let vcr: VcrServer | undefined;
  let semanticSearch: SemanticSearchServer | undefined;
  try {
    for (const [docKind, pin] of Object.entries(body.fixture.docs)) if (services[docKind]) doubles.push(await services[docKind]!(pin));
    const cassetteRaw = environment.networkMode !== 'live' && body.fixture.httpCassetteBlob ? deps.blobs.getText(body.fixture.httpCassetteBlob) : undefined;
    const cassette = cassetteRaw ? (JSON.parse(cassetteRaw) as VcrCassette) : undefined;
    const searchDocs = environment.networkMode === 'strict-offline' ? resolveFixtureSearchDocs(body, cassette, deps.blobs) : undefined;
    if (environment.networkMode !== 'live') {
      vcr = await startVcrServer({
        mode: environment.networkMode, cassette: searchDocs ? seedCassetteWithSearchDocs(cassette, searchDocs) : cassette,
        fetchImpl: deps.vcrFetch, upstreamBase: { exa: 'https://api.exa.ai', sleeper: 'https://api.sleeper.app', fantasycalc: 'https://api.fantasycalc.com' },
      });
    }
    semanticSearch = await maybeStartSemanticSearch(body, searchDocs, deps, hostEnv);
    return { doubles, vcr, semanticSearch, factsFile: writePinnedFacts(body, environment, scratchDir, deps.blobs) };
  } catch (err) {
    await Promise.allSettled([semanticSearch?.close(), vcr?.close(), ...doubles.map((d) => d.close())]);
    throw err;
  }
}

function buildAgentEnv(body: AgentCaseBody, environment: EnvironmentProfile, sessionDir: string, sessionKey: string, workspace: ReturnType<typeof prepareWorkspace>, started: { doubles: EvalService[]; vcr?: VcrServer; semanticSearch?: SemanticSearchServer; factsFile?: string }, hostEnv: NodeJS.ProcessEnv): Record<string, string> {
  const { vcr, semanticSearch, factsFile, doubles } = started;
  const exaApiKey = environment.networkMode === 'strict-offline' ? 'eval-vcr' : hostEnv.QUACK_EXA_API_KEY;
  const exaUrl = semanticSearch?.url ?? (vcr ? `${vcr.url}/__svc/exa` : undefined);
  return {
    QUACK_MODEL_OUTAGE_HOURS: String(REPLAY_OUTAGE_HOURS), QUACK_SESSION_DIR: sessionDir, QUACK_SESSION_KEY: sessionKey,
    ...(body.fixture.frozenNow && { QUACK_EVAL_NOW: body.fixture.frozenNow }),
    ...(workspace.gitBaseUrl && { QUACK_GITHUB_GIT_BASE_URL: workspace.gitBaseUrl }),
    ...(vcr && { QUACK_EVAL_FETCH_PROXY: vcr.fetchProxyUrl, QUACK_SLEEPER_API_URL: `${vcr.url}/__svc/sleeper`, QUACK_FANTASYCALC_URL: `${vcr.url}/__svc/fantasycalc` }),
    ...(exaUrl && { QUACK_EXA_URL: exaUrl }), ...(exaApiKey && { QUACK_EXA_API_KEY: exaApiKey }), ...(factsFile && { QUACK_SLEEPER_FACTS_FILE: factsFile }),
    ...Object.assign({}, ...doubles.map((d) => d.env)),
  };
}

/** Runs one Agent Track trial inside a deterministic offline environment with preserved eval session storage. */
export async function runAgentTrial(evalCase: EvalCase, subject: AgentSubject, environment: EnvironmentProfile, criteria: AgentCriteria, deps: AgentRunnerDeps, ids: { runId: string; repeatIndex: number }, signal?: AbortSignal): Promise<AgentTrialOutput> {
  const body = evalCase.body as AgentCaseBody;
  const sessionKey = `eval:${ids.runId}:${evalCase.id}:${ids.repeatIndex}`;
  const preserve = Boolean(deps.sessionsDir);
  const hostEnv = deps.hostEnv ?? process.env;
  const sessionDir = preserve ? evalSessionDir(deps.sessionsDir!, sessionKey) : mkdtempSync(join(tmpdir(), 'quack-eval-session-'));
  mkdirSync(sessionDir, { recursive: true });
  const scratchDir = mkdtempSync(join(tmpdir(), 'quack-eval-cfg-'));
  let workspace: ReturnType<typeof prepareWorkspace> | undefined;
  let started: Awaited<ReturnType<typeof startEnvDoubles>> | undefined;
  let savedCassette: string | undefined;
  const saveCassette = () => {
    if (savedCassette || environment.networkMode !== 'record' || !started?.vcr) return savedCassette;
    const cassette = started.vcr.cassette();
    if (!cassette.entries.length) return undefined;
    const json = JSON.stringify(cassette);
    if (preserve) writeFileSync(join(sessionDir, 'vcr-cassette.json'), json, 'utf8');
    return (savedCassette = deps.blobs.put(json));
  };
  try {
    workspace = prepareWorkspace(body.fixture.workspace, sessionDir, deps.blobs);
    started = await startEnvDoubles(body, environment, scratchDir, deps, hostEnv);
    const env = buildAgentEnv(body, environment, sessionDir, sessionKey, workspace, started, hostEnv);
    let out: AgentTrialOutput;
    if (deps.executeTrial) out = await deps.executeTrial({ evalCase, subject, environment, criteria, sessionKey, sessionDir, env });
    else {
      const now = deps.now ?? Date.now;
      const { wallMs, activeMs, error } = preserve && hostEnv.QUACK_SESSION_DRIVER === 'docker'
        ? await runContainerTrial({
          sessionKey, sessionDir, body, env, deployment: deps.deployment, environment,
          writeAgent: (outDir) => void mergeAgentBundle(deps.agentsDir, subject, outDir, deps.workflows, { hasSessionListener: hasSessionListenerEnv(env) }),
          deadline: now() + (environment.timeoutMs ?? DEFAULT_TIMEOUT_MS), now, signal, hostEnv, seams: deps.containerSeams,
        })
        : await spawnAndDrive(body, env, subject, environment, scratchDir, sessionDir, deps, signal);
      out = await scoreRecordedTrial(sessionKey, sessionDir, { wallMs, activeMs }, error, started.doubles.flatMap((d) => d.captured), evalCase, subject, criteria, deps, { hasDoubles: started.doubles.length > 0 });
    }
    const recordedCassetteBlob = saveCassette();
    return recordedCassetteBlob ? { ...out, assertions: { ...out.assertions, recordedCassetteBlob } } : out;
  } finally {
    saveCassette();
    await Promise.all((started?.doubles ?? []).map((d) => d.close()));
    await started?.semanticSearch?.close();
    await started?.vcr?.close();
    workspace?.close();
    rmSync(scratchDir, { recursive: true, force: true });
    if (!preserve) rmSync(sessionDir, { recursive: true, force: true });
  }
}

export const defaultAgentsDir = () => join(dirname(fileURLToPath(import.meta.url)), '../../../agents');
