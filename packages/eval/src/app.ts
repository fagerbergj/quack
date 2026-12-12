import { randomInt } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MutableModels } from '@earendil-works/pi-ai';
import { sessionDirName } from '@quack/distributor/containers';
import { checkedSettings, methodNotAllowed, safeDecode, sendProblem, serviceHttp, tooLarge, workflowBundles, type App, type AppContext, type EvalAdapter } from '@quack/sdk';
import { buildModels, parseDeployment, resolveDeployment } from '@quack/session';
import { runBlindAbJudge, summarizeAbBySource } from './ab-judge.ts';
import { adaptersOf } from './adapters.ts';
import { defaultAgentsDir, evalSessionDir, resolveEvalSessionDir, runAgentTrial, type AgentTrialOutput, type PreparedAgentRun } from './agent-runner.ts';
import { blobDirFor, isBlobHash, openBlobStore, type BlobStore } from './blobs.ts';
import { captureCase, hydrateDatasetBundles } from './capture.ts';
import { compareRuns, renderComparisonMarkdown } from './compare.ts';
import { buildDashboard, trialScore } from './dashboard.ts';
import { buildLeaderboard } from './leaderboard.ts';
import { runJudgeTrial } from './judge-runner.ts';
import { mirrorRunToLangfuse } from './langfuse-mirror.ts';
import { readSession } from './record.ts';
import { createScheduler, type TrialExecutor } from './scheduler.ts';
import { settingsProblems, type EvalSettings } from './settings.ts';
import { classifyTrialFailure } from './stats.ts';
import { openEvalStore, type EvalStore } from './store.ts';
import { syncFromUpstream } from './sync.ts';
import type { AbWinner, AgentCriteria, AgentSubject, EnvironmentProfile, EvalCriteria, EvalRun, EvalSubject, EvalTrack, JudgeCriteria, JudgeSubject, ModelRate, ModelRef } from './types.ts';

class BadRequest extends Error {}
class NotFound extends Error {}
class TooLarge extends Error {}

const http = serviceHttp();
const { send } = http;

type JsonBody = Record<string, unknown>;

async function readJson(req: IncomingMessage): Promise<JsonBody> {
  const raw = await http.readBody(req).catch((err) => { throw tooLarge(err) ? new TooLarge() : new BadRequest((err as Error).message); });
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8')) as JsonBody;
  } catch {
    throw new BadRequest('body is not JSON');
  }
}

const requireString = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new BadRequest(`${name} must be a non-empty string`);
  return v.trim();
};

const requireTrack = (v: unknown): EvalTrack => {
  if (v !== 'agent' && v !== 'judge') throw new BadRequest('track must be "agent" or "judge"');
  return v;
};

const decodeParam = (raw: string | undefined) => safeDecode(raw ?? '') ?? '';

export type EvalAppDeps = {
  adapters?: EvalAdapter[];
  models?: MutableModels;
  now?: () => Date;
  gitSha?: string;
  agentsDir?: string;
  executeTrial?: TrialExecutor;
  executeAgentTrial?: (ctx: PreparedAgentRun) => Promise<AgentTrialOutput>;
  blobs?: BlobStore;
  upstreamFetch?: typeof fetch;
  readAbOutput?: (sessionKey: string) => Promise<string | undefined>;
};

export type EvalApp = App & {
  start: () => void;
  stop: () => Promise<void>;
  store: EvalStore;
  blobs: BlobStore;
  waitIdle: () => Promise<void>;
  sweepRetention: () => { prunedSessions: number; deletedBlobs: number };
};

function langfuseFromEnv(env: NodeJS.ProcessEnv) {
  const [baseUrl, publicKey, secretKey] = [env.LANGFUSE_BASE_URL, env.LANGFUSE_PUBLIC_KEY, env.LANGFUSE_SECRET_KEY];
  return baseUrl && publicKey && secretKey ? { baseUrl, publicKey, secretKey } : undefined;
}

type ModelPrice = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number };

function deploymentRateOf(ctx: AppContext, provider: string, modelId: string): ModelRate | undefined {
  const providers = (ctx.deployment.providers ?? {}) as Record<string, { models?: Record<string, { price?: ModelPrice }> }>;
  const p = providers[provider]?.models?.[modelId]?.price;
  if (!p) return undefined;
  return {
    provider, modelId,
    inputPerMillion: p.input ?? 0, cacheReadPerMillion: p.cacheRead ?? 0,
    cacheWritePerMillion: p.cacheWrite ?? 0, outputPerMillion: p.output ?? 0, reasoningPerMillion: p.reasoning ?? 0,
    localEquivalent: provider === 'local' || provider === 'clef',
  };
}

type ProviderMap = Record<string, { models?: Record<string, { contextWindow?: number }> }>;
const MODELS_CACHE_MS = 60_000;

function formatDeploymentModels(ctx: AppContext, store: EvalStore, providers: ProviderMap) {
  const rates = new Map(store.listRates().map((r) => [`${r.provider}/${r.modelId}`, r]));
  const models: Array<{ provider: string; modelId: string; contextWindow?: number; rate?: ModelRate }> = [];
  for (const [provider, cfg] of Object.entries(providers)) {
    for (const [modelId, meta] of Object.entries(cfg.models ?? {})) {
      models.push({ provider, modelId, ...(meta?.contextWindow && { contextWindow: meta.contextWindow }), rate: rates.get(`${provider}/${modelId}`) ?? deploymentRateOf(ctx, provider, modelId) });
    }
  }
  return { models, rates: store.listRates() };
}

const isModelRef = (v: unknown): boolean =>
  Boolean(v && typeof v === 'object' && typeof (v as Record<string, unknown>).provider === 'string' && (v as Record<string, unknown>).provider && typeof (v as Record<string, unknown>).modelId === 'string' && (v as Record<string, unknown>).modelId);

const MAX_TIMEOUT_MS = 4 * 60 * 60_000;
const NETWORK_MODES = new Set(['strict-offline', 'record', 'live']);
const SLEEPER_MODES = new Set(['pinned-facts']);

function validateEnvironment(raw: unknown): EnvironmentProfile | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequest('environment must be an object');
  const e = raw as Record<string, unknown>;
  const mode = e.networkMode ?? 'strict-offline';
  if (typeof mode !== 'string' || !NETWORK_MODES.has(mode)) throw new BadRequest('environment.networkMode must be "strict-offline", "record", or "live"');
  if (e.sleeperMode !== undefined && (typeof e.sleeperMode !== 'string' || !SLEEPER_MODES.has(e.sleeperMode))) {
    throw new BadRequest('environment.sleeperMode must be "pinned-facts"');
  }
  if (e.timeoutMs !== undefined && (!Number.isInteger(e.timeoutMs) || (e.timeoutMs as number) < 1000 || (e.timeoutMs as number) > MAX_TIMEOUT_MS)) {
    throw new BadRequest(`environment.timeoutMs must be an integer between 1000 and ${MAX_TIMEOUT_MS}`);
  }
  return { ...(e as EnvironmentProfile), networkMode: mode as EnvironmentProfile['networkMode'] };
}

function validateSubject(track: EvalTrack, raw: unknown): EvalSubject {
  if (!raw || typeof raw !== 'object') throw new BadRequest('subject must be an object');
  const s = raw as Record<string, unknown>;
  if (s.track !== track) throw new BadRequest(`subject.track must be "${track}"`);
  if (track === 'judge') {
    if (typeof s.artifactKind !== 'string' || !s.artifactKind.trim()) throw new BadRequest('judge subject.artifactKind is required');
    if (!isModelRef(s.judgeModel)) throw new BadRequest('judge subject.judgeModel must have provider and modelId');
    if (s.decisionModel != null && !isModelRef(s.decisionModel)) throw new BadRequest('judge subject.decisionModel must have provider and modelId');
    return raw as EvalSubject;
  }
  if (typeof s.agent !== 'string' || !s.agent.trim()) throw new BadRequest('agent subject.agent is required');
  if (s.model !== undefined && !isModelRef(s.model)) throw new BadRequest('agent subject.model must have provider and modelId');
  return raw as EvalSubject;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function resolveAllowedUrl(requested: unknown, configured: string | undefined, allowHostPaths: boolean | undefined, field: string): string | undefined {
  if (requested === undefined || requested === '') return configured;
  if (typeof requested !== 'string' || !URL.canParse(requested)) throw new BadRequest(`${field} must be a valid URL`);
  if (allowHostPaths || (configured && sameOrigin(requested, configured))) return requested;
  throw new BadRequest(`${field} requires matching eval.settings.upstreamUrl or eval.settings.allowHostPaths`);
}

function validateCaseBody(track: EvalTrack, body: unknown) {
  if (!body || typeof body !== 'object') throw new BadRequest('body must be an object');
  const b = body as Record<string, unknown>;
  if (track === 'judge') {
    if (typeof b.artifactKind !== 'string' || !b.artifactKind.trim()) throw new BadRequest('judge case body.artifactKind is required');
    if (!Array.isArray(b.versions) || b.versions.length === 0) throw new BadRequest('judge case body.versions must be non-empty');
    return;
  }
  if (typeof b.agentKind !== 'string' || !b.agentKind.trim()) throw new BadRequest('agent case body.agentKind is required');
  if (!Array.isArray(b.inputs)) throw new BadRequest('agent case body.inputs must be an array');
  if (!b.fixture || typeof b.fixture !== 'object' || typeof (b.fixture as Record<string, unknown>).docs !== 'object') {
    throw new BadRequest('agent case body.fixture.docs is required');
  }
}

type RouteCtx = { method: string; url: URL; match: RegExpExecArray; req: IncomingMessage; res: ServerResponse };
type Route = [RegExp, (c: RouteCtx) => Promise<void> | void];

function resolveRunInputs(store: EvalStore, raw: JsonBody) {
  const track = requireTrack(raw.track);
  const ds = store.getDataset(requireString(raw.datasetId, 'datasetId'));
  if (!ds) throw new NotFound(`no such dataset: ${raw.datasetId}`);
  if (ds.track !== track) throw new BadRequest(`dataset ${ds.name} is track "${ds.track}", not "${track}"`);
  const version = raw.datasetVersion === 'latest' || raw.datasetVersion === undefined ? ds.latestVersion : Number(raw.datasetVersion);
  if (!Number.isInteger(version) || version < 1) throw new BadRequest(`dataset ${ds.name} has no pinned version ${version}`);
  const cases = store.getVersionCases(ds.id, version);
  if (!cases.length) throw new BadRequest(`dataset ${ds.name}@v${version} has no cases`);
  return { track, ds, version, cases };
}

function localSessionLookup(dbPath: string): ((sessionKey: string) => string | undefined) | undefined {
  if (dbPath === ':memory:') return undefined;
  const dataDir = dirname(dbPath);
  return (sessionKey: string) => {
    const dir = join(dataDir, sessionDirName(sessionKey));
    return existsSync(join(dir, 'session.sqlite')) ? dir : undefined;
  };
}

/** First-class Quack Eval extension app mounted at `/apps/eval`. */
export function createEvalApp(ctx: AppContext, deps: EvalAppDeps = {}): EvalApp {
  const settings = checkedSettings<EvalSettings>('eval', ctx.settings, settingsProblems) ?? {};
  const now = deps.now ?? (() => new Date());
  const store = openEvalStore(ctx.dbPath, now);
  const blobs = deps.blobs ?? openBlobStore(blobDirFor(ctx.dbPath));
  const localSessionDir = localSessionLookup(ctx.dbPath);
  const sessionsDir = settings.sessionsDir ?? (ctx.dbPath === ':memory:' ? undefined : join(blobDirFor(ctx.dbPath)!, '..', 'eval-sessions'));
  const manifestList = [...(ctx.manifests ?? [])];
  const adapters = deps.adapters ?? adaptersOf(manifestList);
  const workflows = workflowBundles(manifestList);
  let cachedModels = deps.models;
  const modelsOf = async () => (cachedModels ??= buildModels(await resolveDeployment(parseDeployment(ctx.deployment))));
  let resolvedProviders: { at: number; providers: ProviderMap } | undefined;
  async function listModels() {
    const fallback = (ctx.deployment.providers ?? {}) as ProviderMap;
    if (ctx.dbPath === ':memory:') return formatDeploymentModels(ctx, store, fallback);
    if (!resolvedProviders || +now() - resolvedProviders.at >= MODELS_CACHE_MS) {
      try {
        const r = await resolveDeployment(parseDeployment(ctx.deployment));
        resolvedProviders = { at: +now(), providers: r.providers as ProviderMap };
      } catch {
        resolvedProviders = { at: +now(), providers: resolvedProviders?.providers ?? fallback };
      }
    }
    return formatDeploymentModels(ctx, store, resolvedProviders.providers);
  }
  const gitSha = deps.gitSha ?? ctx.env.QUACK_GIT_SHA ?? ctx.env.QUACK_COMMIT ?? 'dev';
  const agentsDir = deps.agentsDir ?? defaultAgentsDir();
  const lfConfig = settings.langfuseMirror ? langfuseFromEnv(ctx.env) : undefined;

  const effectiveRate = (provider: string, modelId: string) => store.getRate(provider, modelId) ?? deploymentRateOf(ctx, provider, modelId);

  const execute: TrialExecutor = deps.executeTrial ?? (async (run, trial, evalCase, signal) => {
    if (run.track === 'judge') {
      return runJudgeTrial(evalCase, run.subject as JudgeSubject, run.criteria as JudgeCriteria, { adapters, models: await modelsOf(), blobs, rateOf: effectiveRate, now: () => +now() }, `${run.id}:${trial.id}`, signal);
    }
    return runAgentTrial(evalCase, run.subject as AgentSubject, run.environment ?? { networkMode: 'strict-offline' }, run.criteria as AgentCriteria, {
      adapters, blobs, deployment: ctx.deployment, models: await modelsOf(), rateOf: effectiveRate, agentsDir, workflows, sessionsDir, runtimePath: settings.runtimePath, now: () => +now(), hostEnv: ctx.env, executeTrial: deps.executeAgentTrial,
    }, { runId: run.id, repeatIndex: trial.repeatIndex }, signal);
  });

  const scheduler = createScheduler({
    store, execute, maxConcurrency: settings.maxConcurrency ?? 2, now,
    onRunComplete: async (run, trials) => {
      const s = run.summary;
      const total = s?.totalTrials ?? trials.length;
      const passed = trials.filter((t) => t.passed).length;
      ctx.emit?.({
        id: `eval:run:${run.id}`,
        type: 'eval.run.completed',
        trust: 'private',
        at: +now(),
        data: {
          runId: run.id, suiteId: run.suiteId ?? '', name: run.name, track: run.track, status: run.status,
          total, completed: s?.completedTrials ?? trials.length, failed: s?.failedTrials ?? 0,
          passed, passRate: total > 0 ? Math.round((passed / total) * 1000) / 1000 : 0,
        },
      });
      if (!lfConfig) return;
      const ds = store.getDataset(run.datasetId);
      const cases = store.getVersionCases(run.datasetId, run.datasetVersion);
      if (ds) await mirrorRunToLangfuse(lfConfig, ds.name, cases, run, trials, ctx.fetch);
    },
  });

  function startRun(raw: JsonBody): EvalRun {
    const { track, ds, version, cases } = resolveRunInputs(store, raw);
    const repeat = raw.repeat === undefined ? 1 : Number(raw.repeat);
    if (!Number.isInteger(repeat) || repeat < 1) throw new BadRequest('repeat must be a positive integer');
    const subject = validateSubject(track, raw.subject);
    const run = store.createRun({
      track, suiteId: typeof raw.suiteId === 'string' ? raw.suiteId : undefined, name: requireString(raw.name ?? `${ds.name}-v${version}`, 'name'),
      gitSha, subject, datasetId: ds.id, datasetVersion: version,
      environment: track === 'agent' ? (validateEnvironment(raw.environment) ?? { networkMode: 'strict-offline' }) : undefined,
      criteria: (raw.criteria ?? { track }) as EvalCriteria, repeat, seed: raw.seed === undefined ? randomInt(2 ** 31) : Number(raw.seed),
    }, cases);
    void scheduler.kick();
    return run;
  }

  function sweepRetention() {
    const cutoff = new Date(+now() - (settings.defaultRetainDays ?? 14) * 86_400_000).toISOString();
    let prunedSessions = 0;
    if (sessionsDir) {
      for (const key of store.prunableSessions(cutoff)) {
        rmSync(evalSessionDir(sessionsDir, key), { recursive: true, force: true });
        rmSync(join(sessionsDir, key.replace(/[^A-Za-z0-9._-]+/g, '_')), { recursive: true, force: true });
        prunedSessions++;
      }
    }
    const referenced = store.referencedBlobs();
    let deletedBlobs = 0;
    for (const h of blobs.list()) if (!referenced.has(h) && blobs.remove(h)) deletedBlobs++;
    return { prunedSessions, deletedBlobs };
  }

  function regradeRun(source: EvalRun, newCriteria?: EvalCriteria, newSubject?: unknown): EvalRun {
    if (source.track !== 'judge') throw new BadRequest('regrade is only supported for judge runs; start an agent run with evaluatorModels to regrade agent trials');
    const subject = newSubject === undefined ? source.subject : validateSubject(source.track, newSubject);
    const cases = store.getVersionCases(source.datasetId, source.datasetVersion);
    const run = store.createRun({
      track: source.track, suiteId: source.suiteId, name: `${source.name} (regraded)`, gitSha,
      subject, datasetId: source.datasetId, datasetVersion: source.datasetVersion,
      criteria: newCriteria ?? source.criteria, repeat: source.repeat, seed: source.seed,
    }, cases);
    void scheduler.kick();
    return run;
  }

  async function readEvalSession(key: string) {
    if (!sessionsDir || !key.startsWith('eval:') || key.includes('..')) throw new NotFound(`no preserved eval session: ${key}`);
    const dir = resolveEvalSessionDir(sessionsDir, key);
    if (!dir) throw new NotFound(`no preserved eval session: ${key}`);
    const record = await readSession(dir);
    return { sessionKey: key, turns: record.turns, outcome: record.outcome, usage: record.usage, artifacts: record.artifacts };
  }

  function buildDashboardView(url: URL) {
    const datasetId = url.searchParams.get('datasetId') ?? undefined;
    const suiteId = url.searchParams.get('suiteId') ?? undefined;
    const track = (url.searchParams.get('track') as EvalTrack | null) ?? undefined;
    const runs = store.listRuns({ datasetId, suiteId, track }).filter((r) => r.status === 'completed' || r.status === 'failed');
    const trialsByRun = new Map(runs.map((r) => [r.id, store.listTrials(r.id)]));
    const caseTitles = new Map<string, string>();
    for (const r of runs) {
      for (const c of store.getVersionCases(r.datasetId, r.datasetVersion)) caseTitles.set(c.hash, c.title);
    }
    const prefs = store.listPreferences({ datasetId });
    return buildDashboard(runs, trialsByRun, caseTitles, prefs, { datasetId, suiteId, track });
  }

  function buildLeaderboardView(url: URL) {
    const rawTrack = url.searchParams.get('track') ?? 'agent';
    if (rawTrack !== 'agent' && rawTrack !== 'judge') throw new BadRequest('track must be "agent" or "judge"');
    const rawMode = url.searchParams.get('mode') ?? 'latest';
    if (rawMode !== 'latest' && rawMode !== 'best') throw new BadRequest('mode must be "latest" or "best"');
    const suites = store.listSuites();
    const runs = store.listRuns({ track: rawTrack }).filter((r) => r.status === 'completed' || r.status === 'failed');
    const trialsByRun = new Map(runs.map((r) => [r.id, store.listTrials(r.id)]));
    const prefs = store.listPreferences();
    return buildLeaderboard(suites, runs, trialsByRun, prefs, { track: rawTrack, mode: rawMode });
  }

  function suiteRunBase(suite: ReturnType<EvalStore['getSuite']>, raw: JsonBody): JsonBody {
    if (!suite) return raw;
    return {
      ...raw, suiteId: suite.id, track: suite.track, datasetId: suite.datasetId,
      datasetVersion: raw.datasetVersion ?? suite.datasetVersion,
      environment: raw.environment ?? suite.environment,
      criteria: raw.criteria ?? suite.criteria,
      repeat: raw.repeat ?? suite.defaultRepeat,
    };
  }

  function startMatrix(raw: JsonBody): EvalRun[] {
    if (!Array.isArray(raw.arms) || !raw.arms.length) throw new BadRequest('arms must be a non-empty array');
    if (raw.arms.length > 24) throw new BadRequest('arms cannot exceed 24 per matrix');
    const suite = typeof raw.suiteId === 'string' && raw.suiteId ? needSuite(raw.suiteId) : undefined;
    const prefix = typeof raw.namePrefix === 'string' && raw.namePrefix.trim() ? raw.namePrefix.trim() : (suite?.name ?? 'matrix');
    const base = suiteRunBase(suite, raw);
    const { track } = resolveRunInputs(store, base);
    const entries = (raw.arms as Array<Record<string, unknown>>).map((entry, idx) => ({
      label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : `arm-${idx + 1}`,
      subject: validateSubject(track, entry.subject),
    }));
    return entries.map((e) => startRun({ ...base, name: `${prefix} · ${e.label}`, subject: e.subject }));
  }

  function recordPreference(b: JsonBody) {
    const winner = b.winner;
    if (winner !== 'left' && winner !== 'right' && winner !== 'tie') throw new BadRequest('winner must be "left", "right", or "tie"');
    const [leftRun, rightRun] = [needRun(requireString(b.leftRunId, 'leftRunId')), needRun(requireString(b.rightRunId, 'rightRunId'))];
    if (leftRun.datasetId !== rightRun.datasetId) throw new BadRequest('leftRunId and rightRunId must belong to the same dataset');
    return store.savePreference({
      datasetId: leftRun.datasetId,
      caseId: requireString(b.caseId, 'caseId'),
      leftRunId: leftRun.id,
      rightRunId: rightRun.id,
      winner: winner as AbWinner,
      note: typeof b.note === 'string' && b.note.trim() ? b.note.trim() : undefined,
      blind: Boolean(b.blind),
    });
  }

  const needDataset = (raw: string | undefined) => {
    const ds = store.getDataset(decodeParam(raw));
    if (!ds) throw new NotFound('no such dataset');
    return ds;
  };
  const needRun = (raw: string | undefined) => {
    const r = store.getRun(decodeParam(raw));
    if (!r) throw new NotFound('no such run');
    return r;
  };
  const needSuite = (raw: string | undefined) => {
    const id = decodeParam(raw);
    const s = store.getSuite(id) ?? store.getSuiteByName(id);
    if (!s) throw new NotFound('no such suite');
    return s;
  };

  const openStreams = new Set<() => void>();

  function watchRun({ match, req, res }: RouteCtx) {
    const run = needRun(match[1]);
    // no-transform and X-Accel-Buffering keep reverse proxies from buffering SSE frames.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    const trials = store.listTrials(run.id);
    const completed = trials.filter((t) => t.status === 'completed' || t.status === 'failed').length;
    res.write(`event: update\ndata: ${JSON.stringify({ type: 'snapshot', run, completed, total: trials.length })}\n\n`);
    if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') return void res.end();
    const beat = setInterval(() => res.write(': keepalive\n\n'), 15_000);
    beat.unref();
    let off = () => {};
    const end = () => {
      if (!openStreams.delete(end)) return;
      clearInterval(beat);
      off();
      res.end();
    };
    openStreams.add(end);
    off = scheduler.subscribe(run.id, (ev) => {
      res.write(`event: update\ndata: ${JSON.stringify(ev)}\n\n`);
      if (ev.type === 'run.completed' || ev.type === 'run.failed' || ev.type === 'run.cancelled') end();
    });
    req.once('close', end);
  }

  const routes: Route[] = [
    [/^\/datasets$/, async ({ method, url, req, res }) => {
      if (method === 'GET') return void send(res, 200, { datasets: store.listDatasets((url.searchParams.get('track') as EvalTrack | null) ?? undefined) });
      if (method !== 'POST') return void methodNotAllowed(res, 'GET, POST');
      const b = await readJson(req);
      send(res, 201, store.createDataset({ name: requireString(b.name, 'name'), track: requireTrack(b.track), description: typeof b.description === 'string' ? b.description : '' }));
    }],
    [/^\/datasets\/([^/]+)\/versions\/(\d+)$/, ({ method, match, res }) => {
      if (method !== 'GET') return void methodNotAllowed(res, 'GET');
      const ds = needDataset(match[1]);
      const ver = Number(match[2]);
      const v = store.listVersions(ds.id).find((x) => x.version === ver);
      if (!v) throw new NotFound(`no version ${ver}`);
      send(res, 200, { version: v, cases: store.getVersionCases(ds.id, ver) });
    }],
    [/^\/datasets\/([^/]+)\/versions$/, async ({ method, match, req, res }) => {
      const ds = needDataset(match[1]);
      if (method === 'GET') return void send(res, 200, { versions: store.listVersions(ds.id), drafts: store.listDraftCases(ds.id) });
      if (method !== 'POST') return void methodNotAllowed(res, 'GET, POST');
      const b = await readJson(req);
      send(res, 201, store.pinVersion(ds.id, typeof b.note === 'string' ? b.note : '', Array.isArray(b.caseHashes) ? b.caseHashes : undefined));
    }],
    [/^\/datasets\/([^/]+)\/hydrate-bundles$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return void methodNotAllowed(res, 'POST');
      const ds = needDataset(match[1]);
      const b = await readJson(req);
      if (!settings.allowHostPaths && (b.gitRepoDir || b.repoDirs)) {
        throw new BadRequest('gitRepoDir and repoDirs require eval.settings.allowHostPaths');
      }
      const version = b.version === undefined ? undefined : Number(b.version);
      if (version !== undefined && (!Number.isInteger(version) || version < 1)) throw new BadRequest('version must be a positive integer');
      const repoDirs = b.repoDirs && typeof b.repoDirs === 'object' && !Array.isArray(b.repoDirs) ? (b.repoDirs as Record<string, string>) : undefined;
      send(res, 200, hydrateDatasetBundles(store, blobs, ds.id, {
        version,
        gitRepoDir: typeof b.gitRepoDir === 'string' && b.gitRepoDir ? b.gitRepoDir : undefined,
        repoDirs,
        pinNote: typeof b.pinNote === 'string' ? b.pinNote : undefined,
        // Scoped to the distributor's managed sessions dir (matching /cases/capture).
        localSessionDir,
      }));
    }],
    [/^\/datasets\/([^/]+)\/cases$/, async ({ method, match, url, req, res }) => {
      const ds = needDataset(match[1]);
      if (method === 'GET') {
        const ver = url.searchParams.get('version');
        const cases = ver ? store.getVersionCases(ds.id, Number(ver)) : [...store.listDraftCases(ds.id), ...(ds.latestVersion ? store.getVersionCases(ds.id, ds.latestVersion) : [])];
        return void send(res, 200, { cases });
      }
      if (method !== 'POST') return void methodNotAllowed(res, 'GET, POST');
      const b = await readJson(req);
      validateCaseBody(ds.track, b.body);
      send(res, 201, store.addDraftCase({
        id: typeof b.id === 'string' ? b.id : undefined, datasetId: ds.id, track: ds.track,
        title: requireString(b.title, 'title'), tags: Array.isArray(b.tags) ? (b.tags as string[]) : [],
        body: b.body as never, labels: (b.labels as never) ?? {}, provenance: (b.provenance as never) ?? { capturedAt: now().toISOString() },
      }));
    }],
    [/^\/datasets\/([^/]+)$/, ({ method, match, res }) => (method === 'GET' ? send(res, 200, needDataset(match[1])) : methodNotAllowed(res, 'GET'))],
    [/^\/cases\/capture$/, async ({ method, req, res }) => {
      if (method !== 'POST') return void methodNotAllowed(res, 'POST');
      const b = await readJson(req);
      if (!settings.allowHostPaths && (b.exportFile || b.sessionDir || b.gitRepoDir)) {
        throw new BadRequest('exportFile, sessionDir, and gitRepoDir require eval.settings.allowHostPaths');
      }
      const sourceUrl = b.sourceUrl ? resolveAllowedUrl(b.sourceUrl, settings.upstreamUrl, settings.allowHostPaths, 'sourceUrl') : undefined;
      const ds = needDataset(requireString(b.datasetId, 'datasetId'));
      const draft = await captureCase({ ...b, sourceUrl, datasetId: ds.id, track: ds.track }, { distributorUrl: ctx.distributorUrl, fetch: ctx.fetch, adapters, blobs, now, localSessionDir });
      send(res, 201, store.addDraftCase(draft));
    }],
    [/^\/cases\/([^/]+)$/, async ({ method, match, req, res }) => {
      const h = decodeParam(match[1]);
      if (method === 'GET') {
        const c = store.getCaseByHash(h);
        if (!c) throw new NotFound('no such case');
        return void send(res, 200, c);
      }
      if (method !== 'PATCH') return void methodNotAllowed(res, 'GET, PATCH');
      const updated = store.patchDraftCase(h, await readJson(req));
      if (!updated) throw new NotFound('no such case');
      send(res, 200, updated);
    }],
    [/^\/blobs\/([0-9a-f]{64})$/, ({ method, match, res }) => {
      if (method !== 'GET') return void methodNotAllowed(res, 'GET');
      const buf = isBlobHash(match[1]!) ? blobs.get(match[1]!) : undefined;
      if (!buf) throw new NotFound('no such blob');
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length }).end(buf);
    }],
    [/^\/sync$/, async ({ method, req, res }) => {
      if (method !== 'POST') return void methodNotAllowed(res, 'POST');
      const b = await readJson(req);
      const upstreamUrl = resolveAllowedUrl(b.upstreamUrl, settings.upstreamUrl, settings.allowHostPaths, 'upstreamUrl');
      if (!upstreamUrl) throw new BadRequest('upstreamUrl is required in eval.settings.upstreamUrl');
      const token = typeof b.token === 'string' ? b.token : (settings.upstreamTokenEnv ? ctx.env[settings.upstreamTokenEnv] : undefined);
      send(res, 200, await syncFromUpstream({ upstreamUrl, token, datasetIdOrName: requireString(b.dataset, 'dataset'), version: b.version ? Number(b.version) : undefined, baselineRunId: typeof b.baselineRunId === 'string' ? b.baselineRunId : undefined }, store, blobs, deps.upstreamFetch ?? fetch));
    }],
    [/^\/suites$/, async ({ method, req, res }) => {
      if (method === 'GET') return void send(res, 200, { suites: store.listSuites() });
      if (method !== 'POST') return void methodNotAllowed(res, 'GET, POST');
      const b = await readJson(req);
      const track = requireTrack(b.track);
      send(res, 201, store.putSuite({
        name: requireString(b.name, 'name'), track, datasetId: requireString(b.datasetId, 'datasetId'),
        datasetVersion: (b.datasetVersion as number | 'latest' | undefined) ?? 'latest', environment: track === 'agent' ? validateEnvironment(b.environment) : undefined,
        criteria: (b.criteria as EvalCriteria | undefined) ?? { track }, defaultRepeat: Number(b.defaultRepeat ?? 1), baselineRunId: typeof b.baselineRunId === 'string' ? b.baselineRunId : null,
      }));
    }],
    [/^\/suites\/([^/]+)\/run$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return void methodNotAllowed(res, 'POST');
      const s = needSuite(match[1]);
      const b = await readJson(req);
      send(res, 201, startRun({ ...suiteRunBase(s, b), name: b.name ?? s.name }));
    }],
    [/^\/suites\/([^/]+)$/, ({ method, match, res }) => {
      if (method === 'GET') return void send(res, 200, needSuite(match[1]));
      if (method !== 'DELETE') return void methodNotAllowed(res, 'GET, DELETE');
      if (!store.deleteSuite(needSuite(match[1]).id)) throw new NotFound('no such suite');
      res.writeHead(204).end();
    }],
    [/^\/runs$/, async ({ method, url, req, res }) => {
      if (method === 'GET') {
        return void send(res, 200, { runs: store.listRuns({ track: (url.searchParams.get('track') as EvalTrack | null) ?? undefined, suiteId: url.searchParams.get('suiteId') ?? undefined, datasetId: url.searchParams.get('datasetId') ?? undefined, baselineOnly: url.searchParams.get('baselineOnly') === 'true' }) });
      }
      if (method !== 'POST') return void methodNotAllowed(res, 'GET, POST');
      send(res, 201, startRun(await readJson(req)));
    }],
    [/^\/runs\/([^/]+)\/watch$/, (c) => (c.method === 'GET' ? watchRun(c) : methodNotAllowed(c.res, 'GET'))],
    [/^\/runs\/([^/]+)\/trials$/, ({ method, match, res }) => (method === 'GET'
      ? send(res, 200, { trials: store.listTrials(needRun(match[1]).id).map((t) => ({ ...t, score: trialScore(t), failureCategory: classifyTrialFailure(t) })) })
      : methodNotAllowed(res, 'GET'))],
    [/^\/runs\/([^/]+)\/cancel$/, ({ method, match, res }) => (method === 'POST' ? send(res, 200, scheduler.cancel(needRun(match[1]).id)) : methodNotAllowed(res, 'POST'))],
    [/^\/runs\/([^/]+)\/baseline$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return void methodNotAllowed(res, 'POST');
      const b = await readJson(req);
      send(res, 200, store.setBaseline(needRun(match[1]).id, b.isBaseline !== false, typeof b.tag === 'string' ? b.tag : undefined));
    }],
    [/^\/runs\/([^/]+)\/regrade$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return void methodNotAllowed(res, 'POST');
      const b = await readJson(req);
      send(res, 201, regradeRun(needRun(match[1]), b.criteria as EvalCriteria | undefined, b.subject as EvalSubject | undefined));
    }],
    [/^\/runs\/([^/]+)$/, ({ method, match, res }) => (method === 'GET' ? send(res, 200, needRun(match[1])) : methodNotAllowed(res, 'GET'))],
    [/^\/sessions\/(.+)$/, async ({ method, match, res }) => (method === 'GET' ? send(res, 200, await readEvalSession(decodeParam(match[1]))) : methodNotAllowed(res, 'GET'))],
    [/^\/comparisons$/, async ({ method, req, res }) => {
      if (method === 'GET') return void send(res, 200, { comparisons: store.listComparisons() });
      if (method !== 'POST') return void methodNotAllowed(res, 'GET, POST');
      const b = await readJson(req);
      const [base, cand] = [needRun(requireString(b.baselineRunId, 'baselineRunId')), needRun(requireString(b.candidateRunId, 'candidateRunId'))];
      const caseMap = new Map([...store.getVersionCases(base.datasetId, base.datasetVersion), ...store.getVersionCases(cand.datasetId, cand.datasetVersion)].map((c) => [c.hash, c]));
      const prefs = store.listPreferences({ datasetId: base.datasetId });
      send(res, 201, store.saveComparison(compareRuns(base, store.listTrials(base.id), cand, store.listTrials(cand.id), caseMap, Boolean(b.force), now, prefs)));
    }],
    [/^\/comparisons\/([^/]+)\/markdown$/, ({ method, match, res }) => {
      if (method !== 'GET') return void methodNotAllowed(res, 'GET');
      const cmp = store.getComparison(decodeParam(match[1]));
      if (!cmp) throw new NotFound('no such comparison');
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' }).end(renderComparisonMarkdown(cmp));
    }],
    [/^\/comparisons\/([^/]+)$/, ({ method, match, res }) => {
      if (method !== 'GET') return void methodNotAllowed(res, 'GET');
      const cmp = store.getComparison(decodeParam(match[1]));
      if (!cmp) throw new NotFound('no such comparison');
      send(res, 200, cmp);
    }],
    [/^\/dashboard$/, ({ method, url, res }) => (method === 'GET' ? send(res, 200, buildDashboardView(url)) : methodNotAllowed(res, 'GET'))],
    [/^\/leaderboard$/, ({ method, url, res }) => (method === 'GET' ? send(res, 200, buildLeaderboardView(url)) : methodNotAllowed(res, 'GET'))],
    [/^\/matrix$/, async ({ method, req, res }) => (method === 'POST' ? send(res, 201, { runs: startMatrix(await readJson(req)) }) : methodNotAllowed(res, 'POST'))],
    [/^\/preferences$/, async ({ method, url, req, res }) => {
      if (method === 'GET') {
        return void send(res, 200, { preferences: store.listPreferences({ datasetId: url.searchParams.get('datasetId') ?? undefined, leftRunId: url.searchParams.get('leftRunId') ?? undefined, rightRunId: url.searchParams.get('rightRunId') ?? undefined }) });
      }
      if (method !== 'POST') return void methodNotAllowed(res, 'GET, POST');
      send(res, 201, recordPreference(await readJson(req)));
    }],
    [/^\/ab$/, async ({ method, url, req, res }) => {
      if (method === 'GET') {
        const leftRunId = requireString(url.searchParams.get('leftRunId'), 'leftRunId');
        const rightRunId = requireString(url.searchParams.get('rightRunId'), 'rightRunId');
        const [left, right] = [needRun(leftRunId), needRun(rightRunId)];
        if (left.datasetId !== right.datasetId) throw new BadRequest('leftRunId and rightRunId must belong to the same dataset');
        const prefs = store.listPreferences({ datasetId: left.datasetId, leftRunId: left.id, rightRunId: right.id });
        return void send(res, 200, summarizeAbBySource(left.id, right.id, prefs));
      }
      if (method !== 'POST') return void methodNotAllowed(res, 'GET, POST');
      const b = await readJson(req);
      const [left, right] = [needRun(requireString(b.leftRunId, 'leftRunId')), needRun(requireString(b.rightRunId, 'rightRunId'))];
      if (left.id === right.id) throw new BadRequest('leftRunId and rightRunId must be different runs');
      if (left.datasetId !== right.datasetId) throw new BadRequest('leftRunId and rightRunId must belong to the same dataset');
      if (!isModelRef(b.judgeModel)) throw new BadRequest('judgeModel must have provider and modelId');
      const maxCases = b.maxCases === undefined ? 100 : Number(b.maxCases);
      if (!Number.isInteger(maxCases) || maxCases < 1 || maxCases > 200) throw new BadRequest('maxCases must be an integer between 1 and 200');
      const caseIds = Array.isArray(b.caseIds) ? b.caseIds.filter((c): c is string => typeof c === 'string') : undefined;
      const ac = new AbortController();
      const onClose = () => ac.abort();
      req.once('close', onClose);
      try {
        send(res, 201, await runBlindAbJudge(
          { leftRunId: left.id, rightRunId: right.id, judgeModel: b.judgeModel as ModelRef, caseIds, maxCases },
          { store, models: await modelsOf(), sessionsDir, readOutput: deps.readAbOutput, signal: ac.signal },
        ));
      } finally {
        req.off('close', onClose);
      }
    }],
    [/^\/models$/, async ({ method, res }) => (method === 'GET' ? send(res, 200, await listModels()) : methodNotAllowed(res, 'GET'))],
    [/^\/rates\/([^/]+)\/(.+)$/, async ({ method, match, req, res }) => {
      if (method !== 'PUT') return void methodNotAllowed(res, 'PUT');
      const b = await readJson(req);
      send(res, 200, store.putRate({
        provider: decodeParam(match[1]), modelId: decodeParam(match[2]),
        inputPerMillion: Number(b.inputPerMillion ?? 0), cacheReadPerMillion: Number(b.cacheReadPerMillion ?? 0),
        cacheWritePerMillion: Number(b.cacheWritePerMillion ?? 0), outputPerMillion: Number(b.outputPerMillion ?? 0),
        reasoningPerMillion: Number(b.reasoningPerMillion ?? 0), localEquivalent: Boolean(b.localEquivalent),
      }));
    }],
    [/^\/retention\/sweep$/, ({ method, res }) => (method === 'POST' ? send(res, 200, sweepRetention()) : methodNotAllowed(res, 'POST'))],
  ];

  async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      const url = new URL(req.url ?? '/', 'http://eval');
      const method = req.method ?? 'GET';
      for (const [pattern, fn] of routes) {
        const match = pattern.exec(url.pathname);
        if (match) return await fn({ method, url, match, req, res });
      }
      sendProblem(res, 404, 'not found');
    } catch (err) {
      if (err instanceof TooLarge) return sendProblem(res, 413, 'body too large');
      if (err instanceof BadRequest) return sendProblem(res, 400, err.message);
      if (err instanceof NotFound) return sendProblem(res, 404, err.message);
      sendProblem(res, 500, (err as Error).message);
    }
  }

  return {
    handle,
    start: () => scheduler.start(),
    async stop() {
      for (const close of openStreams) close();
      await scheduler.stop();
      store.close();
    },
    store,
    blobs,
    waitIdle: () => scheduler.waitIdle(),
    sweepRetention,
  };
}
