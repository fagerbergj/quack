import { createModels, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { inProcessFetch, type AppContext } from '@quack/sdk';
import { appClient, makeAppContext, tempDirs } from '@quack/sdk/testing';
import { createEvalApp, emptyTokens, openEvalStore } from '../src/index.ts';
import type { Dataset, EvalCase, EvalRun, EvalTrial, Suite, TrialMetrics } from '../src/types.ts';

type EvalApp = ReturnType<typeof createEvalApp>;
type EvalStore = ReturnType<typeof openEvalStore>;

export const BASE_METRICS: TrialMetrics = {
  wallMs: 80, queueWaitMs: 0, activeMs: 80, judgeMs: 0, turns: 2, revisions: 0,
  requestsByModel: { qwen: 2 },
  tokens: { input: 200, cacheRead: 50, cacheWrite: 0, output: 60, reasoning: 0 },
  estimatedCostUsd: 0.002,
};

export const mkMetrics = (over: Partial<TrialMetrics> = {}): TrialMetrics => ({
  wallMs: 100, queueWaitMs: 0, activeMs: 100, judgeMs: 0, turns: 1, revisions: 0,
  requestsByModel: {}, tokens: emptyTokens(), estimatedCostUsd: 0,
  ...over,
});

function makeEvalCtx(over: Partial<AppContext> = {}): AppContext {
  return makeAppContext({
    settings: { maxConcurrency: 2, defaultRetainDays: 7 },
    distributorUrl: 'http://dist.local',
    deployment: { providers: { local: { models: { qwen: {}, flash: {} } } } } as never,
    ...over,
  });
}

export async function evalReq<T = Record<string, unknown> & { id: string; hash: string }>(
  app: EvalApp,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const r = await appClient(app).req<T>(method, path, body, headers);
  const contentType = r.headers.get('content-type') ?? '';
  const data = r.status === 204 ? null : contentType.includes('json') ? r.json : (r.text as unknown as T);
  return { status: r.status, headers: r.headers, contentType, data: data as T };
}

export function createEvalHarness() {
  const dirs = tempDirs();
  const cleanups: Array<() => Promise<void> | void> = [];
  return {
    app(ctxOver: Partial<AppContext> = {}, opts: Parameters<typeof createEvalApp>[1] = {}) {
      const a = createEvalApp(makeEvalCtx(ctxOver), opts);
      cleanups.push(() => a.stop());
      return a;
    },
    store(dbPath = ':memory:') {
      const s = openEvalStore(dbPath);
      cleanups.push(() => s.close());
      return s;
    },
    dir: (prefix = 'quack-eval-') => dirs.make(prefix),
    track: (fn: () => Promise<void> | void) => { cleanups.push(fn); },
    cleanup: async () => {
      for (const fn of cleanups.splice(0).reverse()) await fn();
      dirs.cleanup();
    },
  };
}

export async function seedAgentDataset(
  app: EvalApp,
  name: string,
  caseIds: string[],
  opts: { tags?: string[]; agentKind?: string; artifactKind?: string } = {},
) {
  const ds = (await evalReq<Dataset>(app, 'POST', '/datasets', { name, track: 'agent' })).data;
  for (const id of caseIds) {
    await evalReq(app, 'POST', `/datasets/${ds.id}/cases`, {
      id,
      title: `Case ${id}`,
      ...(opts.tags ? { tags: opts.tags } : {}),
      body: {
        agentKind: opts.agentKind ?? 'reviewer',
        ...(opts.artifactKind ? { artifactKind: opts.artifactKind } : {}),
        inputs: [`Prompt for ${id}`],
        fixture: { docs: {} },
      },
    });
  }
  await evalReq(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
  return ds;
}

export async function seedDatasetAndSuite(
  app: EvalApp,
  name: string,
  caseIds: string[],
  tags: string[] = [],
) {
  const ds = await seedAgentDataset(app, name, caseIds, { tags });
  const suite = (await evalReq<Suite>(app, 'POST', '/suites', { name: `${name}-suite`, track: 'agent', datasetId: ds.id })).data;
  return { ds, suite };
}

export function seedStoreRuns(
  store: EvalStore,
  opts: {
    datasetName?: string;
    caseIds?: string[];
    agent?: string;
    inputsByCase?: Record<string, string[]>;
    runs?: Array<{ name: string; modelId: string; provider?: string }>;
    complete?: boolean;
  } = {},
) {
  const ds = store.createDataset({ name: opts.datasetName ?? 'ab-ds', track: 'agent', description: '' });
  const agent = opts.agent ?? 'reviewer';
  const cases = (opts.caseIds ?? ['case-1', 'case-2']).map((id) =>
    store.addDraftCase({
      id, datasetId: ds.id, track: 'agent', title: `Case ${id}`,
      body: { agentKind: agent, inputs: opts.inputsByCase?.[id] ?? [`Review ${id}`], fixture: { docs: {} } },
      provenance: { capturedAt: '2026-12-01T00:00:00Z' },
    }),
  );
  store.pinVersion(ds.id, 'v1');
  const specs = opts.runs ?? [
    { name: 'model-alpha-run', modelId: 'alpha' },
    { name: 'model-beta-run', modelId: 'beta' },
  ];
  const runs = specs.map((s) => {
    const r = store.createRun({
      track: 'agent', name: s.name, gitSha: 'aaaa',
      subject: { track: 'agent', agent, model: { provider: s.provider ?? 'local', modelId: s.modelId } },
      datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1,
    }, cases);
    if (opts.complete !== false) {
      for (const t of store.listTrials(r.id)) {
        store.updateTrial(t.id, {
          status: 'completed', passed: true, sessionKey: `eval:${r.id}:${t.caseId}:0`,
          metrics: mkMetrics({ wallMs: 1000, activeMs: 1000, turns: 2 }),
        });
      }
      store.updateRun(r.id, { status: 'completed' });
    }
    return store.getRun(r.id)!;
  });
  return { datasetId: ds.id, cases, runs };
}

export const verdictMsg = (winner: 'A' | 'B' | 'TIE', reason: string, score?: number) =>
  fauxAssistantMessage(
    fauxToolCall('record_verdict', { winner, reason, ...(score !== undefined ? { score } : {}) }),
    { stopReason: 'toolUse' },
  );

export function attachClassifierStub(
  models: ReturnType<typeof createModels>,
  opts: {
    provider?: string;
    id?: string;
    contextWindow?: number;
    classify?: (model: unknown, context: { state: unknown; questions: Record<string, unknown> }) => Promise<unknown>;
  } = {},
) {
  const provider = opts.provider ?? 'clef';
  const id = opts.id ?? 'clef';
  const origGetAll = models.getAllModels.bind(models);
  models.getAllModels = ((p?: string) => (
    p === provider
      ? [{ id, name: id, type: 'classifier', api: 'typesafe-system-one', provider, baseUrl: `http://${provider}`, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: opts.contextWindow ?? 8192 }] as never
      : origGetAll(p)
  )) as typeof models.getAllModels;
  models.classify = (opts.classify ?? (async () => ({
    stopReason: 'stop',
    answers: { better: { type: 'choice', probabilities: { A: 0.5, B: 0.5, TIE: 0 } } },
  }))) as typeof models.classify;
}

export const urlStr = (u: Parameters<typeof fetch>[0]) => (typeof u === 'string' ? u : u instanceof URL ? u.href : u.url);

export function routedEvalFetch(app: EvalApp, onReq?: (url: string, init?: RequestInit) => void): typeof fetch {
  const baseFetch = inProcessFetch((r, s) => app.handle(r, s));
  return (url, init) => {
    const u = urlStr(url);
    onReq?.(u, init);
    return baseFetch(u.replace(/^http:\/\/eval\.test\/apps\/eval/, 'http://eval'), init);
  };
}

export function mkAgentCase(id: string, body: EvalCase['body'], over: Partial<EvalCase> = {}): EvalCase {
  return {
    hash: `h-${id}`, id, datasetId: 'ds1', track: 'agent', title: id, tags: [], labels: {},
    provenance: { capturedAt: '2026-12-01T00:00:00Z' }, draft: false, createdAt: '2026-12-01T00:00:00Z',
    body, ...over,
  };
}

export function mkTrial(overrides: Partial<EvalTrial> = {}): EvalTrial {
  return {
    id: 't1', runId: 'r1', caseId: 'c1', caseHash: 'h1', repeatIndex: 0,
    status: 'completed', delivered: [], verdict: null, passed: false,
    metrics: mkMetrics({ wallMs: 1000, activeMs: 1000, turns: 2 }),
    createdAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

export function mkRun(id: string, repeat = 1, over: Partial<EvalRun> = {}): EvalRun {
  return {
    id, track: 'agent', name: id, status: 'completed', gitSha: 'aaaa',
    subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen4-35b' } },
    datasetId: 'ds1', datasetVersion: 1, criteria: { track: 'agent' }, repeat, seed: 1,
    isBaseline: false, createdAt: '2026-12-01T00:00:00Z',
    ...over,
  };
}
