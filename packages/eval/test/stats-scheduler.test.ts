import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCapacityService } from '@quack/capacity';
import { inProcessFetch } from '@quack/sdk';
import { classifyTrialFailure, compareRuns, createEvalApp, createScheduler, emptyTokens, mcnemarPValue, openEvalStore, renderComparisonMarkdown, summarizeFailures, summarizeRun, wilsonInterval } from '../src/index.ts';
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

test('compareRuns computes per-check escalation rates accurately when agent runs inherit decisionModel from agent.json', () => {
  const mkCheck = (criterion: string, id: string, resolvers: Record<string, number>, escalated?: Record<string, number>) => ({
    criterion, id, label: id, weight: 1 as const, met: true, units: Object.values(resolvers).reduce((a, b) => a + b, 0),
    resolvers, ...(escalated && { escalated }), notes: [],
  });
  // Legacy agent runs (no subject.inLoopJudge, no verdict.decisionModel): Clef settled vs escalated vs no-clef vs outage vs code-only.
  const baseRun = mkRun('base');
  const candRun = mkRun('cand');
  const baseTrial = mkTrial({
    runId: 'base', passed: true,
    verdict: {
      passed: true, limitReached: false, score: 1, gatesFailed: [], rubric: 'r@1', undecided: [],
      checks: [
        mkCheck('style', 'clef_only', { 'qwen4-35b': 5 }),
        mkCheck('ground', 'partial', { clef: 2, 'qwen4-35b': 2 }, { unsure: 2 }),
        mkCheck('reason', 'declared_esc', { 'qwen4-35b': 4 }, { declared: 4 }),
        mkCheck('outage', 'clef_outage', { clef: 3 }, { outage: 1 }),
        mkCheck('fmt', 'code_only', { code: 1 }),
      ],
    },
  });
  const candTrial = mkTrial({
    runId: 'cand', passed: true,
    verdict: {
      passed: true, limitReached: false, score: 1, gatesFailed: [], rubric: 'r@1', undecided: [],
      checks: [
        mkCheck('style', 'clef_only', { clef: 13 }),
        mkCheck('ground', 'partial', { clef: 3, 'qwen4-35b': 1 }, { 'pass-only-no': 1 }),
        mkCheck('reason', 'declared_esc', { 'qwen4-35b': 6 }, { declared: 6 }),
        mkCheck('outage', 'clef_outage', { clef: 3 }, { outage: 1 }),
        mkCheck('unsettled', 'judge_unanswered', { clef: 5 }, { unsure: 2 }),
        mkCheck('fmt', 'code_only', { code: 1 }),
      ],
    },
  });
  const cmp = compareRuns(baseRun, [baseTrial], candRun, [candTrial], new Map());
  const byKey = new Map(cmp.checks.map((c) => [c.check, c]));
  assert.equal(byKey.get('style.clef_only')?.baselineEscalationRate, 1, 'no-clef agent run settled by judge model is 100%');
  assert.equal(byKey.get('style.clef_only')?.candidateEscalationRate, 0, 'all Clef-settled items report 0% escalation');
  assert.equal(byKey.get('ground.partial')?.baselineEscalationRate, 0.5);
  assert.equal(byKey.get('ground.partial')?.candidateEscalationRate, 0.25);
  assert.equal(byKey.get('reason.declared_esc')?.candidateEscalationRate, 1);
  assert.equal(byKey.get('outage.clef_outage')?.candidateEscalationRate, 0, 'outage is undecided, not a settled escalation');
  assert.equal(byKey.get('unsettled.judge_unanswered')?.candidateEscalationRate, 0, 'unsettled escalations do not inflate settled resolver rate');
  assert.equal(byKey.get('fmt.code_only')?.candidateEscalationRate, null);

  // Explicit CLI inLoopJudge.decisionModel override and inLoopJudge.enabled === false branches.
  const overrideRun: EvalRun = {
    ...candRun,
    subject: { track: 'agent', agent: 'quack', model: { provider: 'local', modelId: 'qwen4-35b' }, inLoopJudge: { decisionModel: { provider: 'custom', modelId: 'mini-decider' } } },
  };
  const disabledJudgeRun: EvalRun = {
    ...candRun,
    subject: { track: 'agent', agent: 'quack', model: { provider: 'local', modelId: 'qwen4-35b' }, inLoopJudge: { enabled: false } },
  };
  const overrideTrial = mkTrial({
    runId: 'cand', passed: true,
    verdict: { passed: true, limitReached: false, score: 1, gatesFailed: [], rubric: 'r@1', undecided: [], checks: [mkCheck('s', 'k', { 'mini-decider': 3, 'qwen4-35b': 1 })] },
  });
  const disabledTrial = mkTrial({
    runId: 'cand', passed: true,
    verdict: { passed: true, limitReached: false, score: 1, gatesFailed: [], rubric: 'r@1', undecided: [], checks: [mkCheck('s', 'k', { clef: 3 })] },
  });
  const overrideCmp = compareRuns(disabledJudgeRun, [disabledTrial], overrideRun, [overrideTrial], new Map());
  assert.equal(overrideCmp.checks[0]?.baselineEscalationRate, 1, 'disabled inLoopJudge does not infer Clef');
  assert.equal(overrideCmp.checks[0]?.candidateEscalationRate, 0.25, 'explicit inLoopJudge.decisionModel counts non-matching resolvers');

  // Self-describing verdict.decisionModel works even without subject.model or inLoopJudge.
  const noModelRun: EvalRun = { ...candRun, subject: { track: 'agent', agent: 'quack' } };
  const selfDescTrial = mkTrial({
    runId: 'cand', passed: true,
    verdict: {
      passed: true, limitReached: false, score: 1, gatesFailed: [], rubric: 'r@1', undecided: [],
      decisionModel: 'custom-clef',
      checks: [mkCheck('style', 'clef_only', { 'custom-clef': 4, 'other-judge': 1 })],
    },
  });
  const selfCmp = compareRuns(noModelRun, [selfDescTrial], noModelRun, [selfDescTrial], new Map());
  assert.equal(selfCmp.checks[0]?.candidateEscalationRate, 0.2);

  // Regraded agent trials follow criteria.evaluatorModels.decisionModel (including when unset).
  const regradedWithClef: EvalRun = {
    ...candRun,
    criteria: { track: 'agent', evaluatorModels: { judgeModel: { provider: 'local', modelId: 'qwen4-35b' }, decisionModel: { provider: 'clef', modelId: 'clef' } } },
  };
  const regradedNoClef: EvalRun = {
    ...candRun,
    criteria: { track: 'agent', evaluatorModels: { judgeModel: { provider: 'local', modelId: 'qwen4-35b' } } },
  };
  const mkRegraded = (resolvers: Record<string, number>) => mkTrial({
    runId: 'cand', passed: true,
    assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: true },
    verdict: { passed: true, limitReached: false, score: 1, gatesFailed: [], rubric: 'r@1', undecided: [], checks: [mkCheck('s', 'k', resolvers)] },
  });
  const regCmp = compareRuns(regradedNoClef, [mkRegraded({ 'other-judge': 3 })], regradedWithClef, [mkRegraded({ clef: 3, 'qwen4-35b': 1 })], new Map());
  assert.equal(regCmp.checks[0]?.baselineEscalationRate, 1);
  assert.equal(regCmp.checks[0]?.candidateEscalationRate, 0.25);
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

test('createEvalApp shares live capacity leases and limits with sessions, falls back to maxConcurrency for ungated models, and cancels queued waits cleanly', async () => {
  const cap = createCapacityService({
    dbPath: ':memory:',
    capacity: { local: 8, 'local/deepseek-v4.1-flash': 1, 'local/ungated-model': 0, small: 3 },
  });
  const capFetch = inProcessFetch((req, res) => cap.handle(req, res));

  // Simulate a live Quack session already holding the sole slot on local/deepseek-v4.1-flash.
  const liveAcquire = await capFetch('http://capacity/endpoints/local%2Fdeepseek-v4.1-flash/leases/session%3Alive', { method: 'PUT' });
  const liveLease = (await liveAcquire.json()) as { state: string; leaseToken?: string };
  assert.equal(liveLease.state, 'granted');

  let inFlight = 0;
  let mixedModels = false;
  let ds41StartedWhileHeld = false;
  let executedCancelled = false;
  let liveHeld = true;
  const activeModels = new Set<string>();
  const peakByModel = new Map<string, number>();

  const app = createEvalApp(
    {
      settings: { maxConcurrency: 2 },
      dbPath: ':memory:',
      distributorUrl: 'http://distributor',
      fetch: async () => new Response('{}', { status: 200 }),
      deployment: { providers: {} },
      env: {},
      peerFetch: (name) => (name === 'capacity' ? capFetch : async () => new Response('{}', { status: 404 })),
      subscribe: () => () => {},
    },
    {
      executeTrial: async (run) => {
        if (run.name === 'ds41-cancel') executedCancelled = true;
        const model = run.subject.track === 'agent' ? `${run.subject.model!.provider}/${run.subject.model!.modelId}` : '';
        if (model === 'local/deepseek-v4.1-flash' && liveHeld) ds41StartedWhileHeld = true;
        inFlight++;
        activeModels.add(model);
        if (activeModels.size > 1) mixedModels = true;
        peakByModel.set(model, Math.max(peakByModel.get(model) ?? 0, inFlight));
        await new Promise((r) => setTimeout(r, 25));
        inFlight--;
        if (inFlight === 0) activeModels.clear();
        return {
          passed: true,
          metrics: { wallMs: 25, queueWaitMs: 0, activeMs: 25, judgeMs: 0, turns: 1, revisions: 0, tokens: emptyTokens(), estimatedCostUsd: 0, requestsByModel: {} },
        };
      },
    },
  );

  try {
    const ds = app.store.createDataset({ name: 'cap-ds', track: 'agent', description: '' });
    const cases = [1, 2, 3].map((i) =>
      app.store.addDraftCase({
        id: `c${i}`, datasetId: ds.id, track: 'agent', title: `C${i}`,
        body: { agentKind: 'reviewer', inputs: [`p${i}`], fixture: { docs: {} } },
        provenance: { capturedAt: '2026-12-01T00:00:00Z' },
      }),
    );
    app.store.pinVersion(ds.id, 'v1');

    const queue = (name: string, provider: string, modelId: string) => app.store.createRun({
      track: 'agent', name, gitSha: 'a',
      subject: { track: 'agent', agent: 'reviewer', model: { provider, modelId } },
      datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1,
    }, cases);

    const ds41Run = queue('ds41', 'local', 'deepseek-v4.1-flash');
    queue('small', 'small', 'mini');
    queue('ungated', 'local', 'ungated-model');

    void app.start();
    // Hold the live session lease for 40ms so ds41 must wait in capacity's FIFO queue before starting.
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(ds41StartedWhileHeld, false, 'eval trial must wait while a live session holds the sole capacity lease');
    liveHeld = false;
    await capFetch('http://capacity/endpoints/local%2Fdeepseek-v4.1-flash/leases/session%3Alive', {
      method: 'DELETE',
      headers: liveLease.leaseToken ? { 'x-lease-token': liveLease.leaseToken } : {},
    });

    await app.waitIdle();

    assert.equal(mixedModels, false, 'must not interleave different models on GPUs while one is active');
    assert.equal(peakByModel.get('local/deepseek-v4.1-flash'), 1, 'per-model capacity: 1 caps concurrent trials to 1');
    assert.equal(peakByModel.get('small/mini'), 3, 'provider capacity: 3 governs eval concurrency directly over fallback maxConcurrency: 2');
    assert.equal(peakByModel.get('local/ungated-model'), 2, 'per-model capacity: 0 opts out and falls back to maxConcurrency: 2');
    const firstDs41Trial = app.store.listTrials(ds41Run.id)[0]!;
    assert.ok((firstDs41Trial.metrics?.queueWaitMs ?? 0) >= 20, 'queueWaitMs records time spent waiting for capacity lease');

    // Cancelling a run while waiting on a held capacity lease drops the queued lease without executing the trial.
    const holdRes = await capFetch('http://capacity/endpoints/local%2Fdeepseek-v4.1-flash/leases/session%3Ablock', { method: 'PUT' });
    const holdLease = (await holdRes.json()) as { state: string; leaseToken?: string };
    assert.equal(holdLease.state, 'granted');
    const evalFetch = inProcessFetch((req, res) => app.handle(req, res));
    const cancelledRun = queue('ds41-cancel', 'local', 'deepseek-v4.1-flash');
    await new Promise((r) => setTimeout(r, 25));
    const cancelRes = await evalFetch(`http://eval/runs/${cancelledRun.id}/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    await capFetch('http://capacity/endpoints/local%2Fdeepseek-v4.1-flash/leases/session%3Ablock', {
      method: 'DELETE',
      headers: holdLease.leaseToken ? { 'x-lease-token': holdLease.leaseToken } : {},
    });
    await app.waitIdle();
    assert.equal(executedCancelled, false);
    assert.equal(app.store.getRun(cancelledRun.id)?.status, 'cancelled');
    assert.ok(app.store.listTrials(cancelledRun.id).every((t) => t.status === 'cancelled'));
  } finally {
    await app.stop();
    cap.stop();
  }
});
