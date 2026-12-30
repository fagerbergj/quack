import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModels } from '@earendil-works/pi-ai';
import { inProcessFetch, type AppContext } from '@quack/sdk';
import { buildLeaderboard, createEvalApp, emptyTokens, subjectLabel } from '../src/index.ts';
import type { AbPreference, EvalRun, EvalTrial, Suite } from '../src/types.ts';

function suite(id: string, name: string, datasetId: string, track: 'agent' | 'judge' = 'agent'): Suite {
  return {
    id, name, track, datasetId, datasetVersion: 1, criteria: { track },
    defaultRepeat: 1, baselineRunId: null,
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  };
}

function agentRun(id: string, suiteId: string, datasetId: string, modelId: string, createdAt: string, over: Partial<EvalRun> = {}): EvalRun {
  return {
    id, track: 'agent', suiteId, name: `${suiteId} · ${modelId}`, status: 'completed',
    gitSha: 'abc1234',
    subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId } },
    datasetId, datasetVersion: 1, criteria: { track: 'agent' },
    repeat: 1, seed: 1, isBaseline: false, createdAt, ...over,
  };
}

function trial(
  runId: string,
  caseId: string,
  passed: boolean,
  opts: { score?: number; activeMs?: number; costUsd?: number; input?: number; cacheRead?: number; output?: number; status?: 'completed' | 'failed'; error?: string } = {},
): EvalTrial {
  const status = opts.status ?? 'completed';
  return {
    id: `${runId}-${caseId}`, runId, caseId, caseHash: `h-${caseId}`, repeatIndex: 0, status,
    delivered: [], passed,
    verdict: opts.score !== undefined ? { passed, score: opts.score, limitReached: false, rubric: 'test@1', gatesFailed: [], checks: [], undecided: [] } : null,
    error: opts.error,
    metrics: {
      wallMs: opts.activeMs ?? 1000, queueWaitMs: 0, activeMs: opts.activeMs ?? 1000, judgeMs: 0, turns: 4, revisions: 0,
      tokens: { ...emptyTokens(), input: opts.input ?? 0, cacheRead: opts.cacheRead ?? 0, output: opts.output ?? 0 },
      estimatedCostUsd: opts.costUsd ?? 0, requestsByModel: { local: 4 },
    },
    createdAt: '2026-12-01T00:00:00Z',
  };
}

test('subjectLabel includes thinkingLevel when configured on agent subject', () => {
  assert.equal(
    subjectLabel({ track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen4-35b', params: { thinkingLevel: 'xhigh' } } }),
    'local/qwen4-35b [xhigh]',
  );
  assert.equal(
    subjectLabel({ track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen4-35b', params: { thinkingLevel: 'high' } }, promptOverride: 'custom' }),
    'local/qwen4-35b [high] [prompt]',
  );
});

test('buildLeaderboard aggregates suites, honors latest vs best mode, handles partial coverage, and rolls up A/B preferences', () => {
  const suites = [
    suite('s-rev', 'reviewer-core', 'ds-rev'),
    suite('s-con', 'contracts-core', 'ds-con'),
    suite('s-slp', 'sleeper-core', 'ds-slp'),
  ];

  // qwen4 has an older worse run (1/2) and a newer better run (2/2) on s-rev, plus 2/2 on s-con, plus 2/2 zero-token sleeper.
  // inkling has an older better run (2/2) and a newer worse run (1/2) on s-rev, plus 2/2 on s-con, plus 1/2 on s-slp.
  // partial-model only ran 1 of 3 suites (2/2 = 100%) — must rank below full-coverage models.
  const runs: EvalRun[] = [
    agentRun('r-q4-rev-old', 's-rev', 'ds-rev', 'qwen4-35b', '2026-12-01T01:00:00Z'),
    agentRun('r-q4-rev-new', 's-rev', 'ds-rev', 'qwen4-35b', '2026-12-02T01:00:00Z'),
    agentRun('r-q4-con', 's-con', 'ds-con', 'qwen4-35b', '2026-12-02T02:00:00Z'),
    agentRun('r-q4-slp', 's-slp', 'ds-slp', 'qwen4-35b', '2026-12-02T03:00:00Z'),
    agentRun('r-q4-cancel', 's-rev', 'ds-rev', 'qwen4-35b', '2026-12-03T00:00:00Z', { status: 'cancelled' }),

    agentRun('r-ink-rev-old', 's-rev', 'ds-rev', 'inkling-2-mini', '2026-12-01T01:00:00Z'),
    agentRun('r-ink-rev-new', 's-rev', 'ds-rev', 'inkling-2-mini', '2026-12-02T01:00:00Z'),
    agentRun('r-ink-con', 's-con', 'ds-con', 'inkling-2-mini', '2026-12-02T02:00:00Z'),
    agentRun('r-ink-slp', 's-slp', 'ds-slp', 'inkling-2-mini', '2026-12-02T03:00:00Z'),

    agentRun('r-part-slp', 's-slp', 'ds-slp', 'one-suite-model', '2026-12-02T04:00:00Z'),
  ];

  const trials = new Map<string, EvalTrial[]>([
    ['r-q4-rev-old', [trial('r-q4-rev-old', 'c1', true, { score: 0.9, activeMs: 4000, costUsd: 0.1, input: 1000, cacheRead: 9000, output: 400 }), trial('r-q4-rev-old', 'c2', false, { score: 0.5, activeMs: 4000, costUsd: 0.1, input: 1000, cacheRead: 9000, output: 400 })]],
    ['r-q4-rev-new', [trial('r-q4-rev-new', 'c1', true, { score: 0.95, activeMs: 2000, costUsd: 0.05, input: 1000, cacheRead: 9000, output: 400 }), trial('r-q4-rev-new', 'c2', true, { score: 0.95, activeMs: 2000, costUsd: 0.05, input: 1000, cacheRead: 9000, output: 400 })]],
    ['r-q4-con', [trial('r-q4-con', 'c3', true, { score: 1.0, activeMs: 3000, costUsd: 0.06, input: 2000, cacheRead: 8000, output: 600 }), trial('r-q4-con', 'c4', true, { score: 1.0, activeMs: 3000, costUsd: 0.06, input: 2000, cacheRead: 8000, output: 600 })]],
    // Zero-token sleeper run must not corrupt cacheHitRate or tokensPerActiveSec.
    ['r-q4-slp', [trial('r-q4-slp', 'c5', true, { score: 1.0, activeMs: 1000 }), trial('r-q4-slp', 'c6', true, { score: 1.0, activeMs: 1000 })]],

    ['r-ink-rev-old', [trial('r-ink-rev-old', 'c1', true, { score: 0.96, activeMs: 2500, costUsd: 0.08, input: 1000, cacheRead: 9000, output: 300 }), trial('r-ink-rev-old', 'c2', true, { score: 0.96, activeMs: 2500, costUsd: 0.08, input: 1000, cacheRead: 9000, output: 300 })]],
    ['r-ink-rev-new', [trial('r-ink-rev-new', 'c1', true, { score: 0.9, activeMs: 2500, costUsd: 0.08, input: 1000, cacheRead: 9000, output: 300 }), trial('r-ink-rev-new', 'c2', false, { score: 0.6, activeMs: 2500, costUsd: 0.08, input: 1000, cacheRead: 9000, output: 300 })]],
    ['r-ink-con', [trial('r-ink-con', 'c3', true, { score: 1.0, activeMs: 5000, costUsd: 0.1, input: 2000, cacheRead: 8000, output: 500 }), trial('r-ink-con', 'c4', true, { score: 1.0, activeMs: 5000, costUsd: 0.1, input: 2000, cacheRead: 8000, output: 500 })]],
    ['r-ink-slp', [trial('r-ink-slp', 'c5', true, { score: 1.0, activeMs: 1500 }), trial('r-ink-slp', 'c6', false, { score: 0.5, activeMs: 1500, status: 'failed', error: 'trial timed out after 30m' })]],

    ['r-part-slp', [trial('r-part-slp', 'c5', true, { score: 1.0, activeMs: 900, input: 500, output: 100 }), trial('r-part-slp', 'c6', true, { score: 1.0, activeMs: 900, input: 500, output: 100 })]],
  ]);

  const prefs: AbPreference[] = [
    { id: 'p1', datasetId: 'ds-rev', caseId: 'c1', leftRunId: 'r-q4-rev-new', rightRunId: 'r-ink-rev-new', winner: 'left', blind: true, createdAt: '2026-12-02T05:00:00Z' },
    { id: 'p2', datasetId: 'ds-rev', caseId: 'c2', leftRunId: 'r-q4-rev-new', rightRunId: 'r-ink-rev-new', winner: 'tie', blind: true, createdAt: '2026-12-02T05:01:00Z' },
    // Same-model preference must be ignored in model-level A/B tallies.
    { id: 'p3', datasetId: 'ds-rev', caseId: 'c1', leftRunId: 'r-q4-rev-old', rightRunId: 'r-q4-rev-new', winner: 'right', blind: true, createdAt: '2026-12-02T05:02:00Z' },
  ];

  const latest = buildLeaderboard(suites, runs, trials, prefs, { track: 'agent', mode: 'latest' });
  assert.equal(latest.models.length, 3);
  assert.equal(latest.models[0]!.modelKey, 'local/qwen4-35b');
  assert.equal(latest.models[0]!.rank, 1);
  assert.equal(latest.models[0]!.suitesCovered, 3);
  assert.equal(latest.models[0]!.passRate, 1);
  assert.equal(latest.models[0]!.suites['s-rev']!.runId, 'r-q4-rev-new');
  assert.equal(latest.models[0]!.cacheHitRate, 0.85);
  assert.equal(latest.models[0]!.humanWins, 1);
  assert.equal(latest.models[0]!.humanTies, 1);
  assert.equal(latest.models[0]!.humanLosses, 0);
  assert.equal(latest.models[0]!.abWinRate, 0.75);
  assert.equal(latest.models[0]!.paretoSpeed, true);
  assert.equal(latest.models[0]!.paretoCost, true);

  // Full-coverage inkling (4/6) must rank ahead of 1/3-coverage partial model (2/2).
  assert.equal(latest.models[1]!.modelKey, 'local/inkling-2-mini');
  assert.equal(latest.models[1]!.suites['s-rev']!.runId, 'r-ink-rev-new');
  assert.equal(latest.models[1]!.timeoutTrials, 1);
  assert.equal(latest.models[2]!.modelKey, 'local/one-suite-model');
  assert.equal(latest.models[2]!.costPerTaskUsd, null);

  // Best mode picks inkling's older 2/2 run on s-rev (raising it to 5/6).
  const best = buildLeaderboard(suites, runs, trials, prefs, { track: 'agent', mode: 'best' });
  const inkBest = best.models.find((m) => m.modelKey === 'local/inkling-2-mini')!;
  assert.equal(inkBest.suites['s-rev']!.runId, 'r-ink-rev-old');
  assert.equal(inkBest.passedTrials, 5);
});

test('buildLeaderboard isolates sibling suites sharing one datasetId and preserves zero-token pricing', () => {
  const suites = [
    suite('s-rev-v1', 'reviewer-v1', 'ds-shared'),
    suite('s-rev-v2', 'reviewer-v2', 'ds-shared'),
  ];
  const runs: EvalRun[] = [
    agentRun('r-v1', 's-rev-v1', 'ds-shared', 'qwen4-35b', '2026-12-01T00:00:00Z'),
    agentRun('r-v2', 's-rev-v2', 'ds-shared', 'qwen4-35b', '2026-12-02T00:00:00Z'),
    // Ad-hoc run without suiteId falls back to matching dataset suites.
    { ...agentRun('r-adhoc', 's-rev-v1', 'ds-shared', 'inkling-2-mini', '2026-12-02T01:00:00Z'), suiteId: undefined },
  ];
  const trials = new Map<string, EvalTrial[]>([
    ['r-v1', [trial('r-v1', 'c1', true, { activeMs: 1000 })]],
    ['r-v2', [trial('r-v2', 'c1', false, { activeMs: 1000, input: 100 })]],
    ['r-adhoc', [trial('r-adhoc', 'c1', true, { activeMs: 500 })]],
  ]);

  const best = buildLeaderboard(suites, runs, trials, [], { track: 'agent', mode: 'best' });
  const q4 = best.models.find((m) => m.modelKey === 'local/qwen4-35b')!;
  assert.equal(q4.suites['s-rev-v1']!.runId, 'r-v1');
  assert.equal(q4.suites['s-rev-v1']!.costPerTaskUsd, 0);
  // r-v1 (100%) must NOT overwrite r-v2 (0%) in s-rev-v2 even in best mode.
  assert.equal(q4.suites['s-rev-v2']!.runId, 'r-v2');
  assert.equal(q4.suites['s-rev-v2']!.passRate, 0);
  assert.equal(q4.suites['s-rev-v2']!.costPerTaskUsd, null);

  // Ad-hoc run without suiteId populates both suites on ds-shared.
  const ink = best.models.find((m) => m.modelKey === 'local/inkling-2-mini')!;
  assert.equal(ink.suitesCovered, 2);
  assert.equal(ink.costPerTaskUsd, 0);
});

test('GET /leaderboard validates mode and returns cross-suite summary', async () => {
  const ctx: AppContext = {
    settings: { maxConcurrency: 2, defaultRetainDays: 7 },
    dbPath: ':memory:',
    distributorUrl: 'http://dist.local',
    fetch: async () => new Response('{}', { status: 200 }),
    peerFetch: () => async () => new Response('{}', { status: 404 }),
    deployment: { providers: { local: { models: { qwen: {} } } } } as never,
    env: {},
    subscribe: () => () => {},
  };
  const app = createEvalApp(ctx, { adapters: [], models: createModels() });
  const f = inProcessFetch((r, s) => app.handle(r, s));

  const bad = await f('http://eval/leaderboard?mode=bogus');
  assert.equal(bad.status, 400);

  const ok = await f('http://eval/leaderboard?track=agent&mode=latest');
  assert.equal(ok.status, 200);
  const body = await ok.json() as { track: string; mode: string; suites: unknown[]; models: unknown[]; preferencesCount: number };
  assert.equal(body.track, 'agent');
  assert.equal(body.mode, 'latest');
  assert.deepEqual(body.suites, []);
  assert.deepEqual(body.models, []);
  assert.equal(body.preferencesCount, 0);
  await app.stop();
});

test('buildLeaderboard hides retired models by default and restores them with includeRetired while scoping freshnessSummary', () => {
  const suites = [suite('s1', 'coding-core', 'ds-1'), suite('s2', 'vision-ui-core', 'ds-2')];
  const runs: EvalRun[] = [
    { ...agentRun('r-active-1', 's1', 'ds-1', 'muse-glimmer-1.5', '2026-12-24T01:00:00Z'), datasetVersion: 2 },
    { ...agentRun('r-active-2', 's2', 'ds-2', 'muse-glimmer-1.5', '2026-12-24T01:00:00Z'), datasetVersion: 2 },
    // Retired model: stale on s1 (v1 < v2) and missing on s2.
    { ...agentRun('r-retired-1', 's1', 'ds-1', 'hy4-flash', '2026-12-20T01:00:00Z'), datasetVersion: 1 },
  ];
  const trials = new Map<string, EvalTrial[]>([
    ['r-active-1', [trial('r-active-1', 'c1', true)]],
    ['r-active-2', [trial('r-active-2', 'c2', true)]],
    ['r-retired-1', [trial('r-retired-1', 'c1', true)]],
  ]);
  const latestVersionByDataset = new Map([['ds-1', 2], ['ds-2', 2]]);

  // Default (includeRetired=false): only actively hosted models appear on the leaderboard.
  const activeOnly = buildLeaderboard(suites, runs, trials, [], {
    track: 'agent',
    mode: 'latest',
    latestVersionByDataset,
    activeModels: new Set(['local/muse-glimmer-1.5']),
  });
  assert.deepEqual(activeOnly.entries.map((e) => e.modelId), ['local/muse-glimmer-1.5']);
  assert.deepEqual(activeOnly.models.map((m) => m.modelKey), ['local/muse-glimmer-1.5']);
  assert.equal(activeOnly.entries[0]!.configured, true);
  assert.deepEqual(activeOnly.freshnessSummary, { current: 2, stale: 0, missing: 0, total: 2 });

  // Opt-in includeRetired=true: retired model reappears tagged configured: false without dirtying freshnessSummary.
  const withRetired = buildLeaderboard(suites, runs, trials, [], {
    track: 'agent',
    mode: 'latest',
    includeRetired: true,
    latestVersionByDataset,
    activeModels: new Set(['local/muse-glimmer-1.5']),
  });
  assert.equal(withRetired.entries.length, 2);
  const retired = withRetired.entries.find((e) => e.modelId === 'local/hy4-flash')!;
  assert.equal(retired.configured, false);
  assert.equal(retired.freshnessSummary.stale, 1);
  assert.equal(retired.freshnessSummary.missing, 1);
  assert.deepEqual(withRetired.freshnessSummary, { current: 2, stale: 0, missing: 0, total: 2 });
});

test('buildLeaderboard computes p95ActiveLatencyMs from completed trials only so timeouts do not contaminate latency', () => {
  const suites = [suite('s1', 'coding-core', 'ds-1')];
  const runs: EvalRun[] = [
    agentRun('r-mixed', 's1', 'ds-1', 'model-a', '2026-12-25T01:00:00Z'),
    agentRun('r-all-fail', 's1', 'ds-1', 'model-b', '2026-12-25T01:00:00Z'),
  ];
  const trials = new Map<string, EvalTrial[]>([
    ['r-mixed', [
      trial('r-mixed', 'c1', true, { activeMs: 1_000 }),
      trial('r-mixed', 'c2', true, { activeMs: 2_000 }),
      trial('r-mixed', 'c3', false, { activeMs: 1_800_000, status: 'failed', error: 'run timed out' }),
    ]],
    ['r-all-fail', [
      trial('r-all-fail', 'c1', false, { activeMs: 1_800_000, status: 'failed', error: 'run timed out' }),
    ]],
  ]);
  const lb = buildLeaderboard(suites, runs, trials, [], { track: 'agent', mode: 'latest' });
  const a = lb.entries.find((e) => e.modelId === 'local/model-a')!;
  const b = lb.entries.find((e) => e.modelId === 'local/model-b')!;
  assert.equal(a.systems.p95ActiveLatencyMs, 2000, 'timed-out 1,800,000ms trial is excluded from p95ActiveLatencyMs');
  assert.equal(a.systems.timeoutTrials, 1);
  assert.equal(a.systems.timeoutRate, 0.3333);
  assert.equal(b.systems.p95ActiveLatencyMs, null, 'no completed trials yields null p95ActiveLatencyMs');
  assert.equal(b.systems.timeoutRate, 1);
});
