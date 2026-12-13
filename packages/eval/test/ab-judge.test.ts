import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { inProcessFetch, type AppContext } from '@quack/sdk';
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
  const jm = faux.getModel();

  const ctx: AppContext = {
    settings: { maxConcurrency: 1, defaultRetainDays: 7 },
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
