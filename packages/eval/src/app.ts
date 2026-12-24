import { randomInt } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MutableModels } from '@earendil-works/pi-ai';
import { checkedSettings, methodNotAllowed, sendProblem, workflowBundles, type App, type AppContext, type EvalAdapter } from '@quack/sdk';
import { buildModels, parseDeployment, resolveDeployment } from '@quack/session';
import { createAbJobManager, isAsyncAbRequest, parseAbRequest } from './ab-jobs.ts';
import { runBlindAbJudge, summarizeAbBySource } from './ab-judge.ts';
import { adaptersOf } from './adapters.ts';
import { computeAgreement } from './agreement.ts';
import { defaultAgentsDir, evalSessionDir, resolveEvalSessionDir, runAgentTrial, type AgentTrialOutput, type PreparedAgentRun } from './agent-runner.ts';
import { BadRequest, Conflict, decodeParam, deploymentRateOf, formatDeploymentModels, langfuseFromEnv, localSessionLookup, NotFound, readJson, requireString, requireTrack, resolveAllowedUrl, resolveRunInputs, send, TooLarge, UnprocessableEntity, validateCaseBody, validateEnvironment, validateRateInput, validateSubject, type JsonBody, type ProviderMap, type Route, type RouteCtx } from './app-validation.ts';
import { buildBlindQueue, createBlindPairForCase, submitBlindVote } from './blind-ab.ts';
import { blobDirFor, isBlobHash, openBlobStore, type BlobStore } from './blobs.ts';
import { captureCase, hydrateDatasetBundles } from './capture.ts';
import { compareRuns, renderComparisonMarkdown } from './compare.ts';
import { buildDashboard, trialScore } from './dashboard.ts';
import { createIdempotencyGuard } from './idempotency.ts';
import { buildLeaderboard } from './leaderboard.ts';
import { runJudgeTrial } from './judge-runner.ts';
import { mirrorRunToLangfuse } from './langfuse-mirror.ts';
import { sendPage } from './pagination.ts';
import { readSession } from './record.ts';
import { createScheduler, type TrialExecutor } from './scheduler.ts';
import { settingsProblems, type EvalSettings } from './settings.ts';
import { classifyTrialFailure } from './stats.ts';
import { openEvalStore, type EvalStore } from './store.ts';
import { syncFromUpstream } from './sync.ts';
import type { AbWinner, AgentCriteria, AgentSubject, EvalCriteria, EvalMatrix, EvalRun, EvalSubject, EvalTrack, JudgeCriteria, JudgeSubject, RunStatus } from './types.ts';

const TERMINAL_RUN_STATUSES = new Set<RunStatus>(['completed', 'failed', 'cancelled']);

const MODELS_CACHE_MS = 60_000;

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
  blindCoinFlip?: () => boolean;
};

export type EvalApp = App & {
  start: () => void;
  stop: () => Promise<void>;
  store: EvalStore;
  blobs: BlobStore;
  waitIdle: () => Promise<void>;
  sweepRetention: () => { prunedSessions: number; deletedBlobs: number };
};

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
      adapters, blobs, deployment: ctx.deployment, models: await modelsOf(), rateOf: effectiveRate, agentsDir, workflows, sessionsDir, runtimePath: settings.runtimePath,
      embedProvider: settings.embedProvider, embedModel: settings.embedModel, now: () => +now(), hostEnv: ctx.env, executeTrial: deps.executeAgentTrial,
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

  function resolveRepeat(raw: unknown): number {
    const repeat = raw === undefined ? 1 : Number(raw);
    if (!Number.isInteger(repeat) || repeat < 1) throw new BadRequest('repeat must be a positive integer');
    return repeat;
  }

  function startRun(raw: JsonBody): EvalRun {
    const { track, ds, version, cases } = resolveRunInputs(store, raw);
    const repeat = resolveRepeat(raw.repeat);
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

  function parseMatrixArm(
    entry: Record<string, unknown>,
    idx: number,
    shared: { track: EvalTrack; suiteId?: string; prefix: string; datasetId: string; datasetVersion: number; environment?: EvalRun['environment']; criteria: EvalCriteria; repeat: number; baseSeed: unknown },
  ) {
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : `arm-${idx + 1}`;
    const subject = validateSubject(shared.track, entry.subject);
    return {
      track: shared.track,
      suiteId: shared.suiteId,
      name: `${shared.prefix} · ${label}`,
      gitSha,
      subject,
      datasetId: shared.datasetId,
      datasetVersion: shared.datasetVersion,
      environment: shared.environment,
      criteria: shared.criteria,
      repeat: shared.repeat,
      seed: shared.baseSeed === undefined ? randomInt(2 ** 31) : Number(shared.baseSeed),
    };
  }

  function startMatrix(raw: JsonBody): EvalMatrix {
    if (!Array.isArray(raw.arms) || !raw.arms.length) throw new BadRequest('arms must be a non-empty array');
    if (raw.arms.length > 24) throw new BadRequest('arms cannot exceed 24 per matrix');
    const suite = typeof raw.suiteId === 'string' && raw.suiteId ? needSuite(raw.suiteId) : undefined;
    const prefix = typeof raw.namePrefix === 'string' && raw.namePrefix.trim() ? raw.namePrefix.trim() : (suite?.name ?? 'matrix');
    const base = suiteRunBase(suite, raw);
    const { track, ds, version, cases } = resolveRunInputs(store, base);
    const shared = {
      track,
      suiteId: typeof base.suiteId === 'string' ? base.suiteId : undefined,
      prefix,
      datasetId: ds.id,
      datasetVersion: version,
      environment: track === 'agent' ? (validateEnvironment(base.environment) ?? { networkMode: 'strict-offline' }) : undefined,
      criteria: (base.criteria ?? { track }) as EvalCriteria,
      repeat: resolveRepeat(base.repeat),
      baseSeed: base.seed,
    };
    const armInputs = (raw.arms as Array<Record<string, unknown>>).map((entry, idx) => ({ input: parseMatrixArm(entry, idx, shared), cases }));
    const matrix = store.createMatrix({ name: prefix, track, suiteId: shared.suiteId, datasetId: ds.id, datasetVersion: version }, armInputs);
    void scheduler.kick();
    return matrix;
  }

  const blindCtx = { store, sessionsDir, readAbOutput: deps.readAbOutput, coinFlip: deps.blindCoinFlip };
  const idempotency = createIdempotencyGuard(store);
  const abJobs = createAbJobManager({ store, modelsOf, sessionsDir, readAbOutput: deps.readAbOutput, now });

  function handleAbPost({ url, req, res }: RouteCtx) {
    return readJson(req).then((body) => {
      const asyncMode = isAsyncAbRequest(req, url);
      return idempotency.run(req, res, 'POST /ab', { async: asyncMode, body }, async () => {
        const abReq = parseAbRequest(store, body, settings.maxConcurrency);
        if (asyncMode) {
          const job = abJobs.startAsync(abReq);
          return { status: 202, headers: { location: `/ab/jobs/${job.id}`, 'retry-after': '2' }, body: job };
        }
        const ac = new AbortController();
        const onClose = () => ac.abort();
        req.once('close', onClose);
        try {
          const report = await runBlindAbJudge(abReq, { store, models: await modelsOf(), sessionsDir, readOutput: deps.readAbOutput, signal: ac.signal });
          return { status: 201, body: report };
        } finally {
          req.off('close', onClose);
        }
      });
    });
  }

  const needMatrix = (raw: string | undefined) => {
    const m = store.getMatrix(decodeParam(raw));
    if (!m) throw new NotFound('no such matrix');
    return m;
  };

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
    const failed = trials.filter((t) => t.status === 'failed').length;
    const passed = trials.filter((t) => t.status === 'completed' && t.passed === true).length;
    res.write(`event: update\ndata: ${JSON.stringify({ type: 'snapshot', run, completed, failed, passed, total: trials.length })}\n\n`);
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
      if (method === 'GET') {
        const track = (url.searchParams.get('track') as EvalTrack | null) ?? undefined;
        return sendPage(res, url, 'datasets', (p) => store.listDatasets(track, p), (d) => ({ k: d.name, id: d.id }));
      }
      if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
      const b = await readJson(req);
      send(res, 201, store.createDataset({ name: requireString(b.name, 'name'), track: requireTrack(b.track), description: typeof b.description === 'string' ? b.description : '' }));
    }],
    [/^\/datasets\/([^/]+)\/versions\/(\d+)$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const ds = needDataset(match[1]);
      const ver = Number(match[2]);
      const v = store.listVersions(ds.id).find((x) => x.version === ver);
      if (!v) throw new NotFound(`no version ${ver}`);
      send(res, 200, { version: v, cases: store.getVersionCases(ds.id, ver) });
    }],
    [/^\/datasets\/([^/]+)\/versions$/, async ({ method, match, req, res }) => {
      const ds = needDataset(match[1]);
      if (method === 'GET') return send(res, 200, { versions: store.listVersions(ds.id), drafts: store.listDraftCases(ds.id) });
      if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
      const b = await readJson(req);
      send(res, 201, store.pinVersion(ds.id, typeof b.note === 'string' ? b.note : '', Array.isArray(b.caseHashes) ? b.caseHashes : undefined));
    }],
    [/^\/datasets\/([^/]+)\/hydrate-bundles$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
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
        return send(res, 200, { cases });
      }
      if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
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
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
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
        return send(res, 200, c);
      }
      if (method !== 'PATCH') return methodNotAllowed(res, 'GET, PATCH');
      const updated = store.patchDraftCase(h, await readJson(req));
      if (!updated) throw new NotFound('no such case');
      send(res, 200, updated);
    }],
    [/^\/blobs\/([0-9a-f]{64})$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const buf = isBlobHash(match[1]!) ? blobs.get(match[1]!) : undefined;
      if (!buf) throw new NotFound('no such blob');
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length }).end(buf);
    }],
    [/^\/sync$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const b = await readJson(req);
      const upstreamUrl = resolveAllowedUrl(b.upstreamUrl, settings.upstreamUrl, settings.allowHostPaths, 'upstreamUrl');
      if (!upstreamUrl) throw new BadRequest('upstreamUrl is required in eval.settings.upstreamUrl');
      const token = typeof b.token === 'string' ? b.token : (settings.upstreamTokenEnv ? ctx.env[settings.upstreamTokenEnv] : undefined);
      send(res, 200, await syncFromUpstream({ upstreamUrl, token, datasetIdOrName: requireString(b.dataset, 'dataset'), version: b.version ? Number(b.version) : undefined, baselineRunId: typeof b.baselineRunId === 'string' ? b.baselineRunId : undefined }, store, blobs, deps.upstreamFetch ?? fetch));
    }],
    [/^\/suites$/, async ({ method, req, res }) => {
      if (method === 'GET') return send(res, 200, { suites: store.listSuites() });
      if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
      const b = await readJson(req);
      const track = requireTrack(b.track);
      send(res, 201, store.putSuite({
        name: requireString(b.name, 'name'), track, datasetId: requireString(b.datasetId, 'datasetId'),
        datasetVersion: (b.datasetVersion as number | 'latest' | undefined) ?? 'latest', environment: track === 'agent' ? validateEnvironment(b.environment) : undefined,
        criteria: (b.criteria as EvalCriteria | undefined) ?? { track }, defaultRepeat: Number(b.defaultRepeat ?? 1), baselineRunId: typeof b.baselineRunId === 'string' ? b.baselineRunId : null,
      }));
    }],
    [/^\/suites\/([^/]+)\/run$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const s = needSuite(match[1]);
      const b = await readJson(req);
      send(res, 201, startRun({ ...suiteRunBase(s, b), name: b.name ?? s.name }));
    }],
    [/^\/suites\/([^/]+)$/, ({ method, match, res }) => {
      if (method === 'GET') return send(res, 200, needSuite(match[1]));
      if (method !== 'DELETE') return methodNotAllowed(res, 'GET, DELETE');
      if (!store.deleteSuite(needSuite(match[1]).id)) throw new NotFound('no such suite');
      res.writeHead(204).end();
    }],
    [/^\/runs$/, async ({ method, url, req, res }) => {
      if (method === 'GET') {
        const filter = { track: (url.searchParams.get('track') as EvalTrack | null) ?? undefined, suiteId: url.searchParams.get('suiteId') ?? undefined, datasetId: url.searchParams.get('datasetId') ?? undefined, baselineOnly: url.searchParams.get('baselineOnly') === 'true' };
        return sendPage(res, url, 'runs', (p) => store.listRuns({ ...filter, ...p }), (r) => ({ k: r.createdAt, id: r.id }));
      }
      if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
      const body = await readJson(req);
      await idempotency.run(req, res, 'POST /runs', body, () => ({ status: 201, body: startRun(body) }));
    }],
    [/^\/runs\/([^/]+)\/watch$/, (c) => (c.method === 'GET' ? watchRun(c) : methodNotAllowed(c.res, 'GET'))],
    [/^\/runs\/([^/]+)\/trials$/, ({ method, match, res }) => (method === 'GET'
      ? send(res, 200, { trials: store.listTrials(needRun(match[1]).id).map((t) => ({ ...t, score: trialScore(t), failureCategory: classifyTrialFailure(t) })) })
      : methodNotAllowed(res, 'GET'))],
    [/^\/runs\/([^/]+)\/cancel$/, ({ method, match, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const run = needRun(match[1]);
      if (TERMINAL_RUN_STATUSES.has(run.status)) throw new Conflict(`run ${run.id} is already in terminal state "${run.status}"`);
      send(res, 200, scheduler.cancel(run.id));
    }],
    [/^\/runs\/([^/]+)\/baseline$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const b = await readJson(req);
      send(res, 200, store.setBaseline(needRun(match[1]).id, b.isBaseline !== false, typeof b.tag === 'string' ? b.tag : undefined));
    }],
    [/^\/runs\/([^/]+)\/regrade$/, async ({ method, match, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const b = await readJson(req);
      send(res, 201, regradeRun(needRun(match[1]), b.criteria as EvalCriteria | undefined, b.subject as EvalSubject | undefined));
    }],
    [/^\/runs\/([^/]+)$/, ({ method, match, res }) => (method === 'GET' ? send(res, 200, needRun(match[1])) : methodNotAllowed(res, 'GET'))],
    [/^\/sessions\/(.+)$/, async ({ method, match, res }) => (method === 'GET' ? send(res, 200, await readEvalSession(decodeParam(match[1]))) : methodNotAllowed(res, 'GET'))],
    [/^\/comparisons$/, async ({ method, url, req, res }) => {
      if (method === 'GET') return sendPage(res, url, 'comparisons', (p) => store.listComparisons(p?.limit, p?.cursor), (c) => ({ k: c.createdAt, id: c.id }));
      if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
      const b = await readJson(req);
      const [base, cand] = [needRun(requireString(b.baselineRunId, 'baselineRunId')), needRun(requireString(b.candidateRunId, 'candidateRunId'))];
      const caseMap = new Map([...store.getVersionCases(base.datasetId, base.datasetVersion), ...store.getVersionCases(cand.datasetId, cand.datasetVersion)].map((c) => [c.hash, c]));
      const prefs = store.listPreferences({ datasetId: base.datasetId });
      send(res, 201, store.saveComparison(compareRuns(base, store.listTrials(base.id), cand, store.listTrials(cand.id), caseMap, Boolean(b.force), now, prefs)));
    }],
    [/^\/comparisons\/([^/]+)\/agreement$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const cmp = store.getComparison(decodeParam(match[1]));
      if (!cmp) throw new NotFound('no such comparison');
      const prefs = store.listPreferences({ leftRunId: cmp.baselineRunId, rightRunId: cmp.candidateRunId });
      send(res, 200, {
        comparisonId: cmp.id,
        leftRunId: cmp.baselineRunId,
        rightRunId: cmp.candidateRunId,
        ...computeAgreement(prefs, { leftRunId: cmp.baselineRunId, rightRunId: cmp.candidateRunId }),
      });
    }],
    [/^\/agreement$/, ({ method, url, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const datasetId = url.searchParams.get('datasetId') ?? undefined;
      const leftRunId = url.searchParams.get('leftRunId') ?? undefined;
      const rightRunId = url.searchParams.get('rightRunId') ?? undefined;
      const prefs = store.listPreferences({ datasetId, leftRunId, rightRunId });
      const fixed = leftRunId && rightRunId ? { leftRunId, rightRunId } : undefined;
      send(res, 200, { ...(datasetId && { datasetId }), ...(leftRunId && { leftRunId }), ...(rightRunId && { rightRunId }), ...computeAgreement(prefs, fixed) });
    }],
    [/^\/comparisons\/([^/]+)\/blind-queue$/, async ({ method, match, url, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      send(res, 200, await buildBlindQueue(blindCtx, decodeParam(match[1]), url.searchParams.get('unvotedOnly') === 'true'));
    }],
    [/^\/comparisons\/([^/]+)\/markdown$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const cmp = store.getComparison(decodeParam(match[1]));
      if (!cmp) throw new NotFound('no such comparison');
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' }).end(renderComparisonMarkdown(cmp));
    }],
    [/^\/comparisons\/([^/]+)$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const cmp = store.getComparison(decodeParam(match[1]));
      if (!cmp) throw new NotFound('no such comparison');
      send(res, 200, cmp);
    }],
    [/^\/dashboard$/, ({ method, url, res }) => (method === 'GET' ? send(res, 200, buildDashboardView(url)) : methodNotAllowed(res, 'GET'))],
    [/^\/leaderboard$/, ({ method, url, res }) => (method === 'GET' ? send(res, 200, buildLeaderboardView(url)) : methodNotAllowed(res, 'GET'))],
    [/^\/matrix$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const body = await readJson(req);
      await idempotency.run(req, res, 'POST /matrix', body, () => {
        const matrix = startMatrix(body);
        return { status: 201, body: { matrixId: matrix.matrixId, runs: matrix.runs } };
      });
    }],
    [/^\/matrices$/, ({ method, res }) => (method === 'GET' ? send(res, 200, { matrices: store.listMatrices() }) : methodNotAllowed(res, 'GET'))],
    [/^\/matrices\/([^/]+)\/cancel$/, ({ method, match, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const result = store.cancelMatrix(decodeParam(match[1]));
      if (!result) throw new NotFound('no such matrix');
      if (result.cancelledRunIds.length) scheduler.abortRuns(result.cancelledRunIds);
      send(res, 200, { ...result.matrix, cancelledRunIds: result.cancelledRunIds });
    }],
    [/^\/matrices\/([^/]+)$/, ({ method, match, res }) => (method === 'GET' ? send(res, 200, needMatrix(match[1])) : methodNotAllowed(res, 'GET'))],
    [/^\/ab\/blind-pair$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const b = await readJson(req);
      send(res, 201, await createBlindPairForCase(blindCtx, {
        leftRunId: requireString(b.leftRunId, 'leftRunId'),
        rightRunId: requireString(b.rightRunId, 'rightRunId'),
        caseId: requireString(b.caseId, 'caseId'),
      }));
    }],
    [/^\/ab\/blind-vote$/, async ({ method, req, res }) => {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const b = await readJson(req);
      send(res, 201, submitBlindVote(store, {
        pairToken: requireString(b.pairToken, 'pairToken'),
        winner: b.winner,
        note: typeof b.note === 'string' ? b.note : undefined,
      }));
    }],
    [/^\/preferences$/, async ({ method, url, req, res }) => {
      if (method === 'GET') {
        const filter = { datasetId: url.searchParams.get('datasetId') ?? undefined, leftRunId: url.searchParams.get('leftRunId') ?? undefined, rightRunId: url.searchParams.get('rightRunId') ?? undefined };
        return sendPage(res, url, 'preferences', (p) => store.listPreferences({ ...filter, ...p }), (pref) => ({ k: pref.createdAt, id: pref.id }));
      }
      if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
      send(res, 201, recordPreference(await readJson(req)));
    }],
    [/^\/ab\/jobs\/([^/]+)$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const job = abJobs.get(decodeParam(match[1]));
      if (!job) throw new NotFound('no such ab job');
      if (job.status === 'running') res.setHeader('retry-after', '2');
      send(res, 200, job);
    }],
    [/^\/ab$/, async (c) => {
      if (c.method === 'GET') {
        const leftRunId = requireString(c.url.searchParams.get('leftRunId'), 'leftRunId');
        const rightRunId = requireString(c.url.searchParams.get('rightRunId'), 'rightRunId');
        const [left, right] = [needRun(leftRunId), needRun(rightRunId)];
        if (left.datasetId !== right.datasetId) throw new BadRequest('leftRunId and rightRunId must belong to the same dataset');
        const prefs = store.listPreferences({ datasetId: left.datasetId, leftRunId: left.id, rightRunId: right.id });
        return send(c.res, 200, summarizeAbBySource(left.id, right.id, prefs));
      }
      if (c.method !== 'POST') return methodNotAllowed(c.res, 'GET, POST');
      await handleAbPost(c);
    }],
    [/^\/models$/, async ({ method, res }) => (method === 'GET' ? send(res, 200, await listModels()) : methodNotAllowed(res, 'GET'))],
    [/^\/rates$/, ({ method, url, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      send(res, 200, { rates: url.searchParams.get('history') === 'true' ? store.listRateHistory() : store.listRates() });
    }],
    [/^\/rates\/([^/]+)\/(.+)\/history$/, ({ method, match, res }) => {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      const [provider, modelId] = [decodeParam(match[1]), decodeParam(match[2])];
      send(res, 200, { provider, modelId, history: store.listRateHistory(provider, modelId) });
    }],
    [/^\/rates\/([^/]+)\/(.+)$/, async ({ method, match, req, res }) => {
      if (method !== 'PUT') return methodNotAllowed(res, 'PUT');
      const b = await readJson(req);
      send(res, 200, store.putRate(validateRateInput(decodeParam(match[1]), decodeParam(match[2]), b)));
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
      if (err instanceof Conflict) return sendProblem(res, 409, err.message);
      if (err instanceof UnprocessableEntity) return sendProblem(res, 422, err.message);
      sendProblem(res, 500, (err as Error).message);
    }
  }

  return {
    handle,
    start: () => scheduler.start(),
    async stop() {
      for (const close of openStreams) close();
      await abJobs.stop();
      await scheduler.stop();
      store.close();
    },
    store,
    blobs,
    waitIdle: async () => {
      await Promise.all([scheduler.waitIdle(), abJobs.waitIdle()]);
    },
    sweepRetention,
  };
}
