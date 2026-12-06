import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyTrialFailure, compareRuns, createScheduler, emptyTokens, mcnemarPValue, openEvalStore, renderComparisonMarkdown, summarizeFailures, summarizeRun, wilsonInterval } from '../src/index.ts';
import type { EvalRun, EvalTrial } from '../src/types.ts';

function mkTrial(overrides: Partial<EvalTrial> = {}): EvalTrial {
  return {
    id: 't1', runId: 'r1', caseId: 'c1', caseHash: 'h1', repeatIndex: 0,
    status: 'completed', delivered: [], verdict: null, passed: false,
    metrics: { wallMs: 1000, queueWaitMs: 0, activeMs: 1000, judgeMs: 0, turns: 2, revisions: 0, tokens: emptyTokens(), estimatedCostUsd: 0, requestsByModel: {} },
    createdAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function mkRun(id: string, repeat = 1): EvalRun {
  return {
    id, track: 'agent', name: id, status: 'completed', gitSha: 'aaaa',
    subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen4-35b' } },
    datasetId: 'ds1', datasetVersion: 1, criteria: { track: 'agent' }, repeat, seed: 1,
    isBaseline: false, createdAt: '2026-12-01T00:00:00Z',
  };
}

test('classifyTrialFailure categorizes timeouts, revision caps, links, severity, code gates, sandbox errors, and passing trials', () => {
  assert.equal(classifyTrialFailure(mkTrial({ passed: true })), null);
  assert.equal(classifyTrialFailure(mkTrial({ status: 'failed', error: 'trial timed out after 30m' })), 'timeout');
  assert.equal(classifyTrialFailure(mkTrial({ status: 'failed', error: 'docker container exited with code 137' })), 'sandbox_error');
  assert.equal(
    classifyTrialFailure(mkTrial({ verdict: { passed: false, score: 0.5, limitReached: true, rubric: 'r@1', gatesFailed: [], checks: [], undecided: [] } })),
    'revision_cap',
  );
  assert.equal(
    classifyTrialFailure(mkTrial({ verdict: { passed: false, score: 0.5, limitReached: false, rubric: 'r@1', gatesFailed: ['grounding.unverified_link'], checks: [], undecided: [] } })),
    'unverified_link',
  );
  assert.equal(
    classifyTrialFailure(mkTrial({ assertions: { delivered: true, falseBlock: true, codeScores: {}, finalScore: 0.8, regraded: false } })),
    'severity_miscalibration',
  );
  assert.equal(
    classifyTrialFailure(mkTrial({ verdict: { passed: false, score: 0.4, limitReached: false, rubric: 'r@1', gatesFailed: ['format.json_schema'], checks: [], undecided: [] } })),
    'code_gate',
  );
  assert.equal(classifyTrialFailure(mkTrial({ passed: false })), 'other');
  // Non-sandbox harness/provider errors must fall into 'other', never 'sandbox_error'.
  assert.equal(classifyTrialFailure(mkTrial({ status: 'failed', error: 'ProviderError: 429 rate limit exceeded' })), 'other');
  assert.equal(classifyTrialFailure(mkTrial({ status: 'failed', error: 'no agent bundle for "reviewer"' })), 'other');

  const counts = summarizeFailures([
    mkTrial({ id: 't1', passed: true }),
    mkTrial({ id: 't2', status: 'failed', error: 'timed out' }),
    mkTrial({ id: 't3', status: 'failed', error: 'timed out' }),
    mkTrial({ id: 't4', verdict: { passed: false, score: 0.4, limitReached: false, rubric: 'r@1', gatesFailed: ['format.schema'], checks: [], undecided: [] } }),
  ]);
  assert.deepEqual(counts, { timeout: 2, code_gate: 1 });
});

test('wilsonInterval and mcnemarPValue compute accurate confidence intervals and paired significance', () => {
  assert.equal(wilsonInterval(0, 0), null);
  const w = wilsonInterval(44, 49)!;
  assert.ok(w[0] > 0.77 && w[0] < 0.80, `low bound ~0.782, got ${w[0]}`);
  assert.ok(w[1] > 0.95 && w[1] < 0.97, `high bound ~0.956, got ${w[1]}`);

  // No discordant pairs -> p = 1.
  assert.equal(mcnemarPValue(0, 0), 1);
  // 0 regressed, 9 improved -> exact 2 * (0.5^9) = 0.00390625 < 0.05.
  const pSig = mcnemarPValue(0, 9);
  assert.ok(pSig < 0.005 && pSig > 0.003, `expected ~0.0039, got ${pSig}`);
  // 2 regressed, 3 improved -> not significant (p = 1.0).
  assert.equal(mcnemarPValue(2, 3), 1);
});

test('summarizeRun computes pass@k, pass^k, and failureCounts; compareRuns includes passRateStats and markdown significance', () => {
  const rBase = mkRun('base', 2);
  const rCand = mkRun('cand', 2);
  // 10 cases, 2 repeats each: base fails c1..c9 on both repeats (passes c10), cand passes c1..c10 on both repeats (except c10 flaky 1/2).
  const baseTrials: EvalTrial[] = [];
  const candTrials: EvalTrial[] = [];
  for (let i = 1; i <= 10; i++) {
    const cid = `c${i}`;
    baseTrials.push(
      mkTrial({ id: `b-${cid}-0`, runId: 'base', caseId: cid, caseHash: `h-${cid}`, repeatIndex: 0, passed: i === 10, error: i < 10 ? 'timed out' : undefined, status: i < 10 ? 'failed' : 'completed' }),
      mkTrial({ id: `b-${cid}-1`, runId: 'base', caseId: cid, caseHash: `h-${cid}`, repeatIndex: 1, passed: i === 10, error: i < 10 ? 'timed out' : undefined, status: i < 10 ? 'failed' : 'completed' }),
    );
    candTrials.push(
      mkTrial({ id: `c-${cid}-0`, runId: 'cand', caseId: cid, caseHash: `h-${cid}`, repeatIndex: 0, passed: true }),
      mkTrial({ id: `c-${cid}-1`, runId: 'cand', caseId: cid, caseHash: `h-${cid}`, repeatIndex: 1, passed: i !== 10 }),
    );
  }
  const candSum = summarizeRun(rCand, candTrials);
  assert.equal(candSum.passAtK, 1, 'all 10 cases passed at least 1 repeat');
  assert.equal(candSum.passPowerK, 0.9, '9/10 cases passed all repeats');
  assert.deepEqual(candSum.failureCounts, { other: 1 });

  const cmp = compareRuns(rBase, baseTrials, rCand, candTrials, new Map());
  assert.ok(cmp.passRateStats?.baselineCi && cmp.passRateStats?.candidateCi);
  assert.equal(cmp.passRateStats?.discordant.improved, 9);
  assert.equal(cmp.passRateStats?.discordant.regressed, 0);
  assert.equal(cmp.passRateStats?.significant, true);
  assert.ok((cmp.passRateStats?.mcnemarP ?? 1) < 0.01);

  const md = renderComparisonMarkdown(cmp);
  assert.match(md, /95% CI/);
  assert.match(md, /McNemar/);
  assert.match(md, /Repeat pass@k \/ pass\^k/);
  assert.match(md, /timeout/);
});

test('scheduler drains all queued runs of the currently hot model across interleaved runs before swapping GPUs', async () => {
  const store = openEvalStore(':memory:');
  try {
    const ds = store.createDataset({ name: 'sched-ds', track: 'agent', description: '' });
    const c1 = store.addDraftCase({ id: 'c1', datasetId: ds.id, track: 'agent', title: 'C1', body: { agentKind: 'reviewer', inputs: ['a'], fixture: { docs: {} } }, provenance: { capturedAt: '2026-12-01T00:00:00Z' } });
    const c2 = store.addDraftCase({ id: 'c2', datasetId: ds.id, track: 'agent', title: 'C2', body: { agentKind: 'reviewer', inputs: ['b'], fixture: { docs: {} } }, provenance: { capturedAt: '2026-12-01T00:00:00Z' } });
    store.pinVersion(ds.id, 'v1');
    const cases = [c1, c2];

    // Queue 4 runs in interleaved model order: A1, B1, A2, B2.
    const mk = (name: string, modelId: string) => store.createRun({
      track: 'agent', name, gitSha: 'a',
      subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId } },
      datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1,
    }, cases);
    mk('A1', 'model-a');
    mk('B1', 'model-b');
    mk('A2', 'model-a');
    mk('B2', 'model-b');

    const seenModels: string[] = [];
    // maxConcurrency: 1 forces active.size === 0 between every trial, exercising lastModel affinity!
    const scheduler = createScheduler({
      store,
      maxConcurrency: 1,
      execute: async (run) => {
        seenModels.push(run.subject.track === 'agent' ? run.subject.model!.modelId : '');
        return {
          passed: true,
          metrics: { wallMs: 10, queueWaitMs: 0, activeMs: 10, judgeMs: 0, turns: 1, revisions: 0, tokens: emptyTokens(), estimatedCostUsd: 0, requestsByModel: {} },
        };
      },
    });
    scheduler.start();
    await scheduler.waitIdle();
    await scheduler.stop();

    assert.deepEqual(seenModels, ['model-a', 'model-a', 'model-a', 'model-a', 'model-b', 'model-b', 'model-b', 'model-b']);
  } finally {
    store.close();
  }
});

test('scheduler drains queued runs older than the newest-100 runs window without starving', async () => {
  const store = openEvalStore(':memory:');
  try {
    const ds = store.createDataset({ name: 'deep-ds', track: 'agent', description: '' });
    const c1 = store.addDraftCase({ id: 'c1', datasetId: ds.id, track: 'agent', title: 'C1', body: { agentKind: 'reviewer', inputs: ['a'], fixture: { docs: {} } }, provenance: { capturedAt: '2026-12-01T00:00:00Z' } });
    store.pinVersion(ds.id, 'v1');
    const oldRun = store.createRun({
      track: 'agent', name: 'old-queued', gitSha: 'a',
      subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'model-old' } },
      datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1,
    }, [c1]);
    // Insert 105 newer completed runs so oldRun falls outside listRuns()'s default 100-row limit.
    for (let i = 0; i < 105; i++) {
      const r = store.createRun({
        track: 'agent', name: `done-${i}`, gitSha: 'a',
        subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'model-new' } },
        datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1,
      }, [c1]);
      for (const t of store.listTrials(r.id)) store.updateTrial(t.id, { status: 'completed', passed: true });
      store.updateRun(r.id, { status: 'completed' });
    }
    const ran: string[] = [];
    const scheduler = createScheduler({
      store, maxConcurrency: 1,
      execute: async (run) => {
        ran.push(run.id);
        return { passed: true, metrics: { wallMs: 5, queueWaitMs: 0, activeMs: 5, judgeMs: 0, turns: 1, revisions: 0, tokens: emptyTokens(), estimatedCostUsd: 0, requestsByModel: {} } };
      },
    });
    scheduler.start();
    await scheduler.waitIdle();
    await scheduler.stop();
    assert.deepEqual(ran, [oldRun.id]);
  } finally {
    store.close();
  }
});
