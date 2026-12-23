import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { gateGenerations, inProcessFetch, type AppContext } from '@quack/sdk';
import { combineSwappedVerdicts, computeAbAgreement, runBlindAbJudge } from '../src/ab-judge.ts';
import { runEvalCli } from '../src/cli.ts';
import { buildDashboard, buildLeaderboard, compareRuns, createEvalApp, emptyTokens, openEvalStore, renderComparisonMarkdown } from '../src/index.ts';
import type { AbPreference, EvalRun, EvalTrial, Suite } from '../src/types.ts';

test('combineSwappedVerdicts resolves consistent winners, leans, ties, and position splits', () => {
  assert.deepEqual(combineSwappedVerdicts('A', 'B'), { outcome: 'left', winner: 'left' });
  assert.deepEqual(combineSwappedVerdicts('B', 'A'), { outcome: 'right', winner: 'right' });
  assert.deepEqual(combineSwappedVerdicts('A', 'TIE'), { outcome: 'lean_left', winner: 'left' });
  assert.deepEqual(combineSwappedVerdicts('TIE', 'B'), { outcome: 'lean_left', winner: 'left' });
  assert.deepEqual(combineSwappedVerdicts('B', 'TIE'), { outcome: 'lean_right', winner: 'right' });
  assert.deepEqual(combineSwappedVerdicts('TIE', 'A'), { outcome: 'lean_right', winner: 'right' });
  assert.deepEqual(combineSwappedVerdicts('TIE', 'TIE'), { outcome: 'tie', winner: 'tie' });
  assert.deepEqual(combineSwappedVerdicts('A', 'A'), { outcome: 'position_split', winner: 'tie' });
  assert.deepEqual(combineSwappedVerdicts('B', 'B'), { outcome: 'position_split', winner: 'tie' });
});

test('computeAbAgreement measures exact and directional human-vs-LLM agreement across orientations', () => {
  const prefs: AbPreference[] = [
    // c1: human says right, llm says right (stored swapped as left) -> exact + directional match
    { id: 'h1', datasetId: 'ds', caseId: 'c1', leftRunId: 'r1', rightRunId: 'r2', winner: 'right', blind: true, source: 'human', createdAt: '2026-12-01T00:00:00Z' },
    { id: 'l1', datasetId: 'ds', caseId: 'c1', leftRunId: 'r2', rightRunId: 'r1', winner: 'left', blind: true, source: 'llm', judgeModel: 'local/j1', createdAt: '2026-12-01T01:00:00Z' },
    // c2: human says left, llm says right -> mismatch
    { id: 'h2', datasetId: 'ds', caseId: 'c2', leftRunId: 'r1', rightRunId: 'r2', winner: 'left', blind: true, source: 'human', createdAt: '2026-12-01T00:00:00Z' },
    { id: 'l2', datasetId: 'ds', caseId: 'c2', leftRunId: 'r1', rightRunId: 'r2', winner: 'right', blind: true, source: 'llm', judgeModel: 'local/j1', createdAt: '2026-12-01T01:00:00Z' },
    // c3: human says tie, llm says tie -> exact match, excluded from directional
    { id: 'h3', datasetId: 'ds', caseId: 'c3', leftRunId: 'r1', rightRunId: 'r2', winner: 'tie', blind: true, source: 'human', createdAt: '2026-12-01T00:00:00Z' },
    { id: 'l3', datasetId: 'ds', caseId: 'c3', leftRunId: 'r1', rightRunId: 'r2', winner: 'tie', blind: true, source: 'llm', judgeModel: 'local/j1', createdAt: '2026-12-01T01:00:00Z' },
  ];
  const ag = computeAbAgreement('r1', 'r2', prefs);
  assert.deepEqual(ag, {
    overlap: 3, exactMatches: 2, exactRate: 0.6667,
    directionalOverlap: 2, directionalMatches: 1, directionalRate: 0.5,
  });
});

function seedTwoRuns(store: ReturnType<typeof openEvalStore>): { datasetId: string; r1: EvalRun; r2: EvalRun } {
  const ds = store.createDataset({ name: 'ab-ds', track: 'agent', description: '' });
  const c1 = store.addDraftCase({
    id: 'case-1', datasetId: ds.id, track: 'agent', title: 'Case One',
    body: { agentKind: 'reviewer', inputs: ['Review PR 1'], fixture: { docs: {} } },
    provenance: { capturedAt: '2026-12-01T00:00:00Z' },
  });
  const c2 = store.addDraftCase({
    id: 'case-2', datasetId: ds.id, track: 'agent', title: 'Case Two',
    body: { agentKind: 'reviewer', inputs: ['Review PR 2'], fixture: { docs: {} } },
    provenance: { capturedAt: '2026-12-01T00:00:00Z' },
  });
  store.pinVersion(ds.id, 'v1');
  const cases = [c1, c2];
  const r1 = store.createRun({
    track: 'agent', name: 'model-alpha-run', gitSha: 'aaaa',
    subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'alpha' } },
    datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1,
  }, cases);
  const r2 = store.createRun({
    track: 'agent', name: 'model-beta-run', gitSha: 'bbbb',
    subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'beta' } },
    datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1,
  }, cases);
  for (const r of [r1, r2]) {
    for (const t of store.listTrials(r.id)) {
      store.updateTrial(t.id, {
        status: 'completed', passed: true, sessionKey: `eval:${r.id}:${t.caseId}:0`,
        metrics: { wallMs: 1000, queueWaitMs: 0, activeMs: 1000, judgeMs: 0, turns: 2, revisions: 0, tokens: emptyTokens(), estimatedCostUsd: 0, requestsByModel: {} },
      });
    }
    store.updateRun(r.id, { status: 'completed' });
  }
  return { datasetId: ds.id, r1: store.getRun(r1.id)!, r2: store.getRun(r2.id)! };
}

test('runBlindAbJudge position-swaps outputs, uses structured record_verdict tool calls, preserves human votes, and surfaces agreement', async () => {
  const store = openEvalStore(':memory:');
  const { datasetId, r1, r2 } = seedTwoRuns(store);

  // Record a human vote on case-1 favoring r2; LLM run must NOT overwrite it.
  store.savePreference({ datasetId, caseId: 'case-1', leftRunId: r1.id, rightRunId: r2.id, winner: 'right', blind: true, source: 'human' });

  const promptsSeen: string[] = [];
  const faux = fauxProvider({ models: [{ id: 'judge-1' }] });
  const verdicts = [
    // case-1: p1=B (r2), p2=A (r2) -> consistent right win
    fauxToolCall('record_verdict', { winner: 'B', reason: 'B catches the real bug' }),
    fauxToolCall('record_verdict', { winner: 'A', reason: 'A catches the real bug' }),
    // case-2: p1=A (r1), p2=A (r2) -> position split -> tie
    fauxToolCall('record_verdict', { winner: 'A', reason: 'A looks nicer' }),
    fauxToolCall('record_verdict', { winner: 'A', reason: 'A looks nicer' }),
  ];
  faux.setResponses(verdicts.map((tc) => (ctx) => {
    const userMsg = ctx.messages.find((m) => m.role === 'user');
    promptsSeen.push(typeof userMsg?.content === 'string' ? userMsg.content : JSON.stringify(userMsg?.content));
    return fauxAssistantMessage(tc, { stopReason: 'toolUse' });
  }));
  const models = createModels();
  models.setProvider(faux.provider);
  const jm = faux.getModel();

  const outputs: Record<string, string> = {
    [`eval:${r1.id}:case-1:0`]: 'LEFT_OUT_C1: shallow review',
    [`eval:${r2.id}:case-1:0`]: 'RIGHT_OUT_C1: deep review with root cause',
    [`eval:${r1.id}:case-2:0`]: 'LEFT_OUT_C2: first answer',
    [`eval:${r2.id}:case-2:0`]: 'RIGHT_OUT_C2: second answer',
  };

  const report = await runBlindAbJudge(
    { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: jm.provider, modelId: jm.id } },
    { store, models, readOutput: async (key) => outputs[key] },
  );
  assert.equal(report.evaluated, 2);
  assert.equal(report.winsLeft, 0);
  assert.equal(report.winsRight, 1);
  assert.equal(report.ties, 1);
  assert.equal(report.positionSplits, 1);
  assert.equal(report.winRateRight, 0.75);
  assert.equal(report.cases[0]!.outcome, 'right');
  assert.equal(report.cases[1]!.outcome, 'position_split');
  assert.equal(report.agreement?.overlap, 1);
  assert.equal(report.agreement?.exactRate, 1);

  // Verify position swapping & blind stripping of model/run names.
  assert.equal(promptsSeen.length, 4);
  assert.ok(promptsSeen[0]!.indexOf('LEFT_OUT_C1') < promptsSeen[0]!.indexOf('RIGHT_OUT_C1'));
  assert.ok(promptsSeen[1]!.indexOf('RIGHT_OUT_C1') < promptsSeen[1]!.indexOf('LEFT_OUT_C1'));
  for (const p of promptsSeen) {
    assert.ok(!p.includes('model-alpha-run') && !p.includes('model-beta-run'), 'run names stripped for blind judging');
  }

  // Human vote on case-1 must still exist alongside the 2 LLM votes (3 total rows).
  const allPrefs = store.listPreferences({ datasetId });
  assert.equal(allPrefs.length, 3);
  assert.equal(allPrefs.filter((p) => (p.source ?? 'human') === 'human').length, 1);
  assert.equal(allPrefs.filter((p) => p.source === 'llm').length, 2);

  // compareRuns deduplicates case-1 (human takes precedence) so combined ab total is 2 (not 3!), and abBySource reports human, llm, and agreement.
  const cmp = compareRuns(
    r1, store.listTrials(r1.id) as EvalTrial[],
    r2, store.listTrials(r2.id) as EvalTrial[],
    new Map(store.getVersionCases(datasetId, 1).map((c) => [c.hash, c])),
    false, () => new Date('2026-12-01T02:00:00Z'), allPrefs,
  );
  assert.equal(cmp.ab?.total, 2);
  assert.equal(cmp.ab?.wins, 1);
  assert.equal(cmp.ab?.ties, 1);
  assert.equal(cmp.abBySource?.human.total, 1);
  assert.equal(cmp.abBySource?.llm.total, 2);
  assert.equal(cmp.abBySource?.agreement?.exactRate, 1);
  assert.equal(cmp.abBySource?.judges.length, 1);
  const md = renderComparisonMarkdown(cmp);
  assert.match(md, /Human A\/B win rate/);
  assert.match(md, /LLM blind A\/B win rate/);
  assert.match(md, /Human↔LLM A\/B agreement/);

  // LLM-only votes must NOT leak into humanWins/preferencesCount on dashboard or leaderboard.
  const llmOnly = allPrefs.filter((p) => p.source === 'llm');
  const trialsMap = new Map<string, EvalTrial[]>([[r1.id, store.listTrials(r1.id)], [r2.id, store.listTrials(r2.id)]]);
  const dash = buildDashboard([r1, r2], trialsMap, new Map(), llmOnly, { datasetId });
  assert.equal(dash.preferencesCount, 0);
  assert.equal(dash.arms[1]!.humanWins, 0);
  const suite: Suite = {
    id: 's1', name: 'ab-suite', track: 'agent', datasetId, datasetVersion: 1, criteria: { track: 'agent' },
    defaultRepeat: 1, baselineRunId: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  };
  const lb = buildLeaderboard([suite], [r1, r2], trialsMap, llmOnly, { track: 'agent', mode: 'latest' });
  assert.equal(lb.preferencesCount, 0);
  assert.ok(lb.models.every((m) => m.humanWins === 0 && m.humanTies === 0 && m.humanLosses === 0));
  store.close();
});

test('openEvalStore migrates legacy ab_preferences tables without source/judge_model/position_outcome columns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-ab-mig-'));
  const dbPath = join(dir, 'eval.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`CREATE TABLE ab_preferences (
      id TEXT PRIMARY KEY, dataset_id TEXT NOT NULL, case_id TEXT NOT NULL,
      left_run_id TEXT NOT NULL, right_run_id TEXT NOT NULL, winner TEXT NOT NULL,
      note TEXT, blind INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    )`);
    raw.prepare('INSERT INTO ab_preferences VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('pref_legacy', 'ds1', 'c1', 'r1', 'r2', 'left', 'legacy note', 1, '2026-11-01T00:00:00Z');
    raw.close();

    const store = openEvalStore(dbPath);
    try {
      const prefs = store.listPreferences({ datasetId: 'ds1' });
      assert.equal(prefs.length, 1);
      assert.equal(prefs[0]!.source, 'human');
      assert.equal(prefs[0]!.judgeModel, undefined);
      store.savePreference({ datasetId: 'ds1', caseId: 'c1', leftRunId: 'r1', rightRunId: 'r2', winner: 'right', blind: true, source: 'llm', judgeModel: 'local/j1', positionOutcome: 'right' });
      assert.equal(store.listPreferences({ datasetId: 'ds1' }).length, 2);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /ab, GET /ab, and quack eval ab CLI run blind A/B judge end-to-end', async () => {
  const faux = fauxProvider({ models: [{ id: 'judge-cli' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'B better' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'A better' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'TIE', reason: 'Even' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'TIE', reason: 'Even' }), { stopReason: 'toolUse' }),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const origGetAll = models.getAllModels.bind(models);
  models.getAllModels = ((provider?: string) => (
    provider === 'clef'
      ? [{ id: 'clef', name: 'clef', type: 'classifier', api: 'typesafe-system-one', provider: 'clef', baseUrl: 'http://clef', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192 }] as never
      : origGetAll(provider)
  )) as typeof models.getAllModels;
  models.classify = (async () => ({ stopReason: 'stop', answers: { better: { type: 'choice', probabilities: { A: 0.5, B: 0.5, TIE: 0 } } } }) as never) as typeof models.classify;
  const jm = faux.getModel();

  const ctx: AppContext = {
    settings: { maxConcurrency: 12, defaultRetainDays: 7 },
    dbPath: ':memory:', distributorUrl: 'http://dist.local',
    fetch: async () => new Response('{}', { status: 200 }),
    peerFetch: () => async () => new Response('{}', { status: 404 }),
    deployment: { providers: {} } as never, env: {}, subscribe: () => () => {},
  };
  const app = createEvalApp(ctx, {
    adapters: [], models,
    readAbOutput: async (key) => `Artifact output for ${key}`,
  });
  const baseFetch = inProcessFetch((r, s) => app.handle(r, s));
  const urlStr = (u: Parameters<typeof fetch>[0]) => (typeof u === 'string' ? u : u instanceof URL ? u.href : u.url);
  const routedFetch: typeof fetch = (url, init) => baseFetch(urlStr(url).replace(/^http:\/\/eval\.test\/apps\/eval/, 'http://eval'), init);
  try {
    const { r1, r2 } = seedTwoRuns(app.store);
    const out: string[] = [];
    const err: string[] = [];
    const code = await runEvalCli(
      ['--url', 'http://eval.test', 'ab', r1.id, r2.id, '--judge', `${jm.provider}/${jm.id}`],
      {}, { stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, routedFetch,
    );
    assert.equal(code, 0, err.join('\n'));
    assert.match(out.join('\n'), /evaluated=2/);
    assert.match(out.join('\n'), /right=1/);

    const getRes = await baseFetch(`http://eval/ab?leftRunId=${r1.id}&rightRunId=${r2.id}`);
    assert.equal(getRes.status, 200);
    const summary = (await getRes.json()) as { llm: { total: number; wins: number; ties: number }; judges: unknown[] };
    assert.equal(summary.llm.total, 2);
    assert.equal(summary.llm.wins, 1);
    assert.equal(summary.llm.ties, 1);
    assert.equal(summary.judges.length, 1);

    // Reject comparing a run against itself.
    const sameRes = await baseFetch('http://eval/ab', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ leftRunId: r1.id, rightRunId: r1.id, judgeModel: { provider: jm.provider, modelId: jm.id } }),
    });
    assert.equal(sameRes.status, 400);
  } finally {
    await app.stop();
  }
});

test('runBlindAbJudge includes case inputs, avoids 14k truncation for large contexts, and defaults reasoning to high', async () => {
  const store = openEvalStore(':memory:');
  const ds = store.createDataset({ name: 'long-ds', track: 'agent', description: '' });
  const c1 = store.addDraftCase({
    id: 'case-long', datasetId: ds.id, track: 'agent', title: 'Bassinet research',
    body: { agentKind: 'quack', inputs: ['Compare bassinets', 'Follow-up: compare Newton vs SNOO'], fixture: { docs: {} } },
    provenance: { capturedAt: '2026-12-01T00:00:00Z' },
  });
  store.pinVersion(ds.id, 'v1');
  const mkRun = (name: string, modelId: string) => {
    const r = store.createRun({
      track: 'agent', name, gitSha: 'aaaa',
      subject: { track: 'agent', agent: 'quack', model: { provider: 'local', modelId } },
      datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1,
    }, [c1]);
    for (const t of store.listTrials(r.id)) {
      store.updateTrial(t.id, {
        status: 'completed', passed: true, sessionKey: `eval:${r.id}:${t.caseId}:0`,
        metrics: { wallMs: 100, queueWaitMs: 0, activeMs: 100, judgeMs: 0, turns: 1, revisions: 0, tokens: emptyTokens(), estimatedCostUsd: 0, requestsByModel: {} },
      });
    }
    store.updateRun(r.id, { status: 'completed' });
    return store.getRun(r.id)!;
  };
  const [r1, r2] = [mkRun('left', 'm1'), mkRun('right', 'm2')];

  const prompts: string[] = [];
  const reasonings: unknown[] = [];
  const faux = fauxProvider({ models: [{ id: 'judge-big', contextWindow: 262144, maxTokens: 32768 }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'B answers follow-up' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'A answers follow-up' }), { stopReason: 'toolUse' }),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const origComplete = models.completeSimple.bind(models);
  models.completeSimple = (async (model, context, opts) => {
    const msg = context.messages[0];
    prompts.push(typeof msg?.content === 'string' ? msg.content : JSON.stringify(msg?.content));
    reasonings.push(opts?.reasoning);
    return origComplete(model, context, opts);
  }) as typeof models.completeSimple;
  const jm = faux.getModel();

  const longL = `${'L'.repeat(24_000)}TAIL_LEFT_MARKER`;
  const longR = `${'R'.repeat(24_000)}TAIL_RIGHT_MARKER`;
  const report = await runBlindAbJudge(
    { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: jm.provider, modelId: jm.id } },
    { store, models, readOutput: async (k) => (k.includes(r1.id) ? longL : longR) },
  );
  assert.equal(report.evaluated, 1);
  assert.equal(report.winsRight, 1);
  assert.match(prompts[0]!, /Follow-up: compare Newton vs SNOO/);
  assert.match(prompts[0]!, /TAIL_LEFT_MARKER/);
  assert.match(prompts[0]!, /TAIL_RIGHT_MARKER/);
  assert.deepEqual(reasonings, ['high', 'high']);
  store.close();
});

test('runBlindAbJudge credits one-sided output as a deterministic win and skips only when both are empty', async () => {
  const store = openEvalStore(':memory:');
  const { r1, r2 } = seedTwoRuns(store);
  const faux = fauxProvider({ models: [{ id: 'judge-unused' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let llmCalls = 0;
  models.completeSimple = (async () => {
    llmCalls++;
    throw new Error('judge LLM should not be called for one-sided or both-empty cases');
  }) as typeof models.completeSimple;
  const jm = faux.getModel();

  const outputs: Record<string, string | undefined> = {
    [`eval:${r1.id}:case-1:0`]: undefined,
    [`eval:${r2.id}:case-1:0`]: 'Complete contract spec',
    [`eval:${r1.id}:case-2:0`]: undefined,
    [`eval:${r2.id}:case-2:0`]: undefined,
  };
  const report = await runBlindAbJudge(
    { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: jm.provider, modelId: jm.id } },
    { store, models, readOutput: async (k) => outputs[k] },
  );
  assert.equal(llmCalls, 0);
  assert.equal(report.evaluated, 1);
  assert.equal(report.skipped, 1);
  assert.equal(report.winsRight, 1);
  assert.equal(report.cases[0]!.winner, 'right');
  assert.equal(report.cases[1]!.status, 'skipped');
  store.close();
});

test('runBlindAbJudge runs cases concurrently up to concurrency limit while keeping sorted case order', async () => {
  const store = openEvalStore(':memory:');
  const { r1, r2 } = seedTwoRuns(store);
  const faux = fauxProvider({ models: [{ id: 'judge-conc' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let inFlight = 0;
  let maxInFlight = 0;
  models.completeSimple = (async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    // Yield a couple microtask turns so concurrent workers and swapped passes overlap in flight.
    await Promise.resolve();
    await Promise.resolve();
    inFlight--;
    return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'TIE', reason: 'even' }), { stopReason: 'toolUse' });
  }) as typeof models.completeSimple;
  const jm = faux.getModel();

  const report = await runBlindAbJudge(
    { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: jm.provider, modelId: jm.id }, concurrency: 2 },
    { store, models, readOutput: async (k) => `output ${k}` },
  );
  assert.equal(report.evaluated, 2);
  assert.ok(maxInFlight >= 4, `expected 2 cases x 2 swapped passes in flight, got ${maxInFlight}`);
  assert.deepEqual(report.cases.map((c) => c.caseId), ['case-1', 'case-2']);
  store.close();
});

test('runBlindAbJudge uses decisionModel fast-path when confident and escalates unsure, split, or over-window cases', async () => {
  const store = openEvalStore(':memory:');
  const ds = store.createDataset({ name: 'clef-ab', track: 'agent', description: '' });
  const cases = ['case-1-confident', 'case-2-unsure', 'case-3-split', 'case-4-overwindow'].map((id) => store.addDraftCase({
    id, datasetId: ds.id, track: 'agent', title: id,
    body: { agentKind: 'quack', inputs: [`Task ${id}`], fixture: { docs: {} } },
    provenance: { capturedAt: '2026-12-01T00:00:00Z' },
  }));
  store.pinVersion(ds.id, 'v1');
  const mkRun = (name: string) => {
    const r = store.createRun({
      track: 'agent', name, gitSha: 'aaaa',
      subject: { track: 'agent', agent: 'quack', model: { provider: 'local', modelId: name } },
      datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1,
    }, cases);
    for (const t of store.listTrials(r.id)) {
      store.updateTrial(t.id, {
        status: 'completed', passed: true, sessionKey: `eval:${r.id}:${t.caseId}:0`,
        metrics: { wallMs: 100, queueWaitMs: 0, activeMs: 100, judgeMs: 0, turns: 1, revisions: 0, tokens: emptyTokens(), estimatedCostUsd: 0, requestsByModel: {} },
      });
    }
    store.updateRun(r.id, { status: 'completed' });
    return store.getRun(r.id)!;
  };
  const [r1, r2] = [mkRun('left'), mkRun('right')];

  const faux = fauxProvider({ models: [{ id: 'judge-esc', contextWindow: 65536, maxTokens: 4096 }] });
  faux.setResponses([
    // case-2 unsure escalated: left wins
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'A better' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'B better' }), { stopReason: 'toolUse' }),
    // case-3 decision split escalated: left wins
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'A better' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'B better' }), { stopReason: 'toolUse' }),
    // case-4 over-window escalated: right wins
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'B better' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'A better' }), { stopReason: 'toolUse' }),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const jm = faux.getModel();

  const classifyCalls: Array<{ task: string; a: string }> = [];
  const origGetAll = models.getAllModels.bind(models);
  models.getAllModels = ((provider?: string) => (
    provider === 'clef'
      ? [{ id: 'clef', name: 'clef', type: 'classifier', api: 'typesafe-system-one', provider: 'clef', baseUrl: 'http://clef', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 400 }] as never
      : origGetAll(provider)
  )) as typeof models.getAllModels;
  models.classify = (async (_m, req) => {
    const st = req.state as { task: string; candidateA: string };
    classifyCalls.push({ task: st.task, a: st.candidateA });
    if (st.task.includes('case-1-confident')) {
      const aIsRight = st.candidateA.includes('RIGHT_1');
      return { stopReason: 'stop', answers: { better: { type: 'choice', probabilities: aIsRight ? { A: 0.94, B: 0.04, TIE: 0.02 } : { A: 0.03, B: 0.95, TIE: 0.02 } } } } as never;
    }
    if (st.task.includes('case-3-split')) {
      return { stopReason: 'stop', answers: { better: { type: 'choice', probabilities: { A: 0.96, B: 0.02, TIE: 0.02 } } } } as never;
    }
    return { stopReason: 'stop', answers: { better: { type: 'choice', probabilities: { A: 0.55, B: 0.40, TIE: 0.05 } } } } as never;
  }) as typeof models.classify;

  const outputs: Record<string, string> = {
    [`eval:${r1.id}:case-1-confident:0`]: 'LEFT_1 short',
    [`eval:${r2.id}:case-1-confident:0`]: 'RIGHT_1 short',
    [`eval:${r1.id}:case-2-unsure:0`]: 'LEFT_2 short',
    [`eval:${r2.id}:case-2-unsure:0`]: 'RIGHT_2 short',
    [`eval:${r1.id}:case-3-split:0`]: 'LEFT_3 short',
    [`eval:${r2.id}:case-3-split:0`]: 'RIGHT_3 short',
    [`eval:${r1.id}:case-4-overwindow:0`]: 'X'.repeat(3000),
    [`eval:${r2.id}:case-4-overwindow:0`]: 'Y'.repeat(3000),
  };

  const report = await runBlindAbJudge(
    {
      leftRunId: r1.id, rightRunId: r2.id,
      judgeModel: { provider: jm.provider, modelId: jm.id },
      decisionModel: { provider: 'clef', modelId: 'clef' },
    },
    { store, models, readOutput: async (k) => outputs[k] },
  );
  assert.equal(report.evaluated, 4);
  assert.equal(report.decisionSettled, 1);
  assert.equal(report.winsRight, 2);
  assert.equal(report.winsLeft, 2);
  // case-4 exceeded 400-token contextWindow so classify was skipped; case-3 split escalated cleanly.
  assert.ok(classifyCalls.every((c) => !c.task.includes('case-4-overwindow')));
  assert.equal(classifyCalls.filter((c) => c.task.includes('case-1-confident')).length, 2);
  assert.equal(classifyCalls.filter((c) => c.task.includes('case-3-split')).length, 2);
  store.close();
});

test('quack eval ab CLI batches POST /ab by caseIds and forwards --decision-model and --reasoning', async () => {
  const faux = fauxProvider({ models: [{ id: 'judge-batch' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'B' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'A' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'A' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'B' }), { stopReason: 'toolUse' }),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const origGetAll = models.getAllModels.bind(models);
  models.getAllModels = ((provider?: string) => (
    provider === 'clef'
      ? [{ id: 'clef', name: 'clef', type: 'classifier', api: 'typesafe-system-one', provider: 'clef', baseUrl: 'http://clef', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192 }] as never
      : origGetAll(provider)
  )) as typeof models.getAllModels;
  models.classify = (async () => ({ stopReason: 'stop', answers: { better: { type: 'choice', probabilities: { A: 0.5, B: 0.5, TIE: 0 } } } }) as never) as typeof models.classify;
  const jm = faux.getModel();

  const ctx: AppContext = {
    settings: { maxConcurrency: 12, defaultRetainDays: 7 },
    dbPath: ':memory:', distributorUrl: 'http://dist.local',
    fetch: async () => new Response('{}', { status: 200 }),
    peerFetch: () => async () => new Response('{}', { status: 404 }),
    deployment: { providers: {} } as never, env: {}, subscribe: () => () => {},
  };
  const app = createEvalApp(ctx, { adapters: [], models, readAbOutput: async (k) => `out ${k}` });
  const baseFetch = inProcessFetch((r, s) => app.handle(r, s));
  const abPosts: Array<Record<string, unknown>> = [];
  const routedFetch: typeof fetch = (url, init) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (init?.method === 'POST' && u.endsWith('/apps/eval/ab') && typeof init.body === 'string') {
      abPosts.push(JSON.parse(init.body) as Record<string, unknown>);
    }
    return baseFetch(u.replace(/^http:\/\/eval\.test\/apps\/eval/, 'http://eval'), init);
  };
  try {
    const { r1, r2 } = seedTwoRuns(app.store);
    const out: string[] = [];
    const err: string[] = [];
    const code = await runEvalCli(
      ['--url', 'http://eval.test', 'ab', r1.id, r2.id, '--judge', `${jm.provider}/${jm.id}`, '--decision-model', 'clef/clef', '--reasoning', 'medium'],
      {}, { stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, routedFetch,
    );
    assert.equal(code, 0, err.join('\n'));
    assert.equal(abPosts.length, 2, 'CLI should batch 1 case per POST /ab request to avoid HTTP timeouts');
    assert.deepEqual(abPosts.map((b) => b.caseIds), [['case-1'], ['case-2']]);
    assert.deepEqual(abPosts[0]!.decisionModel, { provider: 'clef', modelId: 'clef' });
    assert.equal(abPosts[0]!.reasoning, 'medium');
    assert.match(out.join('\n'), /evaluated=2/);
    assert.match(out.join('\n'), /left=1/);
    assert.match(out.join('\n'), /right=1/);
  } finally {
    await app.stop();
  }
});

test('runBlindAbJudge handles missing sessionKey as one-sided, isolates loadOutput errors, and rejects unknown decisionModel', async () => {
  const store = openEvalStore(':memory:');
  const { r1, r2 } = seedTwoRuns(store);
  // Clear left sessionKey on case-1 (simulating a hard-failed trial whose session was never created).
  const c1Left = store.listTrials(r1.id).find((t) => t.caseId === 'case-1')!;
  store.updateTrial(c1Left.id, { status: 'failed', sessionKey: undefined });

  const faux = fauxProvider({ models: [{ id: 'judge-err' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const jm = faux.getModel();

  const report = await runBlindAbJudge(
    { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: jm.provider, modelId: jm.id }, concurrency: 2 },
    {
      store, models,
      readOutput: async (key) => {
        if (key.includes('case-2')) throw new Error('corrupt session sqlite');
        return 'Completed right output';
      },
    },
  );
  assert.equal(report.evaluated, 1);
  assert.equal(report.winsRight, 1);
  assert.equal(report.errors, 1);
  assert.equal(report.cases[0]!.resolver, 'one_sided');
  assert.equal(report.cases[1]!.status, 'error');
  assert.match(report.cases[1]!.reason ?? '', /corrupt session sqlite/);

  await assert.rejects(
    runBlindAbJudge(
      { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: jm.provider, modelId: jm.id }, decisionModel: { provider: 'clef', modelId: 'missing' } },
      { store, models, readOutput: async () => 'out' },
    ),
    /decision model not available/,
  );
  store.close();
});

test('runBlindAbJudge gates both decision-model classify and fallback judge calls with provider and modelId', async () => {
  const store = openEvalStore(':memory:');
  const { r1, r2 } = seedTwoRuns(store);

  const faux = fauxProvider({ models: [{ id: 'judge-gated' }] });
  faux.setResponses([
    () => fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'B is better' }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'A is better' }), { stopReason: 'toolUse' }),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const jm = faux.getModel();

  // Register an unsure classifier on `local/clef` so both classifier passes run and then escalate to the judge model.
  const origGetAll = models.getAllModels.bind(models);
  models.getAllModels = ((provider?: string) => (
    provider === 'local'
      ? [{ id: 'clef', name: 'clef', type: 'classifier', api: 'typesafe-system-one', provider: 'local', baseUrl: 'http://local/v1', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384 }] as never
      : origGetAll(provider)
  )) as typeof models.getAllModels;
  models.classify = (async () => ({
    stopReason: 'stop',
    answers: { better: { type: 'choice', probabilities: { A: 0.55, B: 0.4, TIE: 0.05 } } },
  }) as never) as typeof models.classify;

  const gated: string[] = [];
  const off = gateGenerations({
    before: async (provider, _sig, _shared, modelId) => { gated.push(modelId ? `${provider}/${modelId}` : provider); return undefined; },
    after: () => {},
  });
  try {
    const report = await runBlindAbJudge(
      {
        leftRunId: r1.id, rightRunId: r2.id,
        judgeModel: { provider: jm.provider, modelId: jm.id },
        decisionModel: { provider: 'local', modelId: 'clef' },
        caseIds: ['case-1'],
      },
      { store, models, readOutput: async (key) => `output for ${key}` },
    );
    assert.equal(report.evaluated, 1);
    assert.equal(report.winsRight, 1);
  } finally {
    off();
    store.close();
  }
  // Pass 1 is unsure (0.55 < 0.85), so pass 2 short-circuits and both fallback judge passes run gated.
  assert.deepEqual(gated, ['local/clef', `${jm.provider}/${jm.id}`, `${jm.provider}/${jm.id}`]);
});
