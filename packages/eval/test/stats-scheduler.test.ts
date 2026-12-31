import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createCapacityService } from '@quack/capacity';
import { inProcessFetch } from '@quack/sdk';
import { appClient } from '@quack/sdk/testing';
import { createTrialCapacity } from '../src/capacity-lease.ts';
import { classifyTrialFailure, compareRuns, createScheduler, mcnemarPValue, renderComparisonMarkdown, summarizeFailures, summarizeRun, wilsonInterval } from '../src/index.ts';
import type { EvalRun, EvalTrial } from '../src/types.ts';
import { createEvalHarness, evalReq, mkMetrics, mkRun, mkTrial, seedStoreRuns, urlStr } from './helpers.ts';

const h = createEvalHarness();
afterEach(() => h.cleanup());

test('classifyTrialFailure categorizes timeouts, revision caps, links, severity, code gates, sandbox errors, and passing trials', () => {
  const verdict = (over: Partial<NonNullable<EvalTrial['verdict']>> = {}) => ({ passed: false, score: 0.5, limitReached: false, rubric: 'r@1', gatesFailed: [], checks: [], undecided: [], ...over });
  for (const [trial, want] of [
    [mkTrial({ passed: true }), null],
    [mkTrial({ status: 'failed', error: 'trial timed out after 30m' }), 'timeout'],
    [mkTrial({ status: 'failed', error: 'docker container exited with code 137' }), 'sandbox_error'],
    [mkTrial({ verdict: verdict({ limitReached: true }) }), 'revision_cap'],
    [mkTrial({ verdict: verdict({ gatesFailed: ['grounding.unverified_link'] }) }), 'unverified_link'],
    [mkTrial({ assertions: { delivered: true, falseBlock: true, codeScores: {}, finalScore: 0.8, regraded: false } }), 'severity_miscalibration'],
    [mkTrial({ verdict: verdict({ score: 0.4, gatesFailed: ['format.json_schema'] }) }), 'code_gate'],
    [mkTrial({ passed: false }), 'other'],
    [mkTrial({ status: 'failed', error: 'ProviderError: 429 rate limit exceeded' }), 'other'],
    [mkTrial({ status: 'failed', error: 'no agent bundle for "reviewer"' }), 'other'],
  ] as const) {
    assert.equal(classifyTrialFailure(trial), want);
  }

  assert.deepEqual(summarizeFailures([
    mkTrial({ id: 't1', passed: true }),
    mkTrial({ id: 't2', status: 'failed', error: 'timed out' }),
    mkTrial({ id: 't3', status: 'failed', error: 'timed out' }),
    mkTrial({ id: 't4', verdict: verdict({ score: 0.4, gatesFailed: ['format.schema'] }) }),
  ]), { timeout: 2, code_gate: 1 });
});

test('wilsonInterval and mcnemarPValue compute accurate confidence intervals and paired significance', () => {
  assert.equal(wilsonInterval(0, 0), null);
  const w = wilsonInterval(44, 49)!;
  assert.ok(w[0] > 0.77 && w[0] < 0.80 && w[1] > 0.95 && w[1] < 0.97);
  assert.equal(mcnemarPValue(0, 0), 1);
  const pSig = mcnemarPValue(0, 9);
  assert.ok(pSig < 0.005 && pSig > 0.003);
  assert.equal(mcnemarPValue(2, 3), 1);
});

test('summarizeRun computes pass@k, pass^k, and failureCounts; compareRuns includes passRateStats and markdown significance', () => {
  const [rBase, rCand] = [mkRun('base', 2), mkRun('cand', 2)];
  const baseTrials: EvalTrial[] = [];
  const candTrials: EvalTrial[] = [];
  for (let i = 1; i <= 10; i++) {
    const cid = `c${i}`;
    for (const r of [0, 1]) {
      baseTrials.push(mkTrial({ id: `b-${cid}-${r}`, runId: 'base', caseId: cid, caseHash: `h-${cid}`, repeatIndex: r, passed: i === 10, error: i < 10 ? 'timed out' : undefined, status: i < 10 ? 'failed' : 'completed' }));
      candTrials.push(mkTrial({ id: `c-${cid}-${r}`, runId: 'cand', caseId: cid, caseHash: `h-${cid}`, repeatIndex: r, passed: r === 0 || i !== 10 }));
    }
  }
  const candSum = summarizeRun(rCand, candTrials);
  assert.deepEqual([candSum.passAtK, candSum.passPowerK, candSum.failureCounts], [1, 0.9, { other: 1 }]);

  const cmp = compareRuns(rBase, baseTrials, rCand, candTrials, new Map());
  assert.ok(cmp.passRateStats?.baselineCi && cmp.passRateStats?.candidateCi && (cmp.passRateStats?.mcnemarP ?? 1) < 0.01);
  assert.deepEqual([cmp.passRateStats?.discordant.improved, cmp.passRateStats?.discordant.regressed, cmp.passRateStats?.significant], [9, 0, true]);

  const md = renderComparisonMarkdown(cmp);
  for (const pat of [/95% CI/, /McNemar/, /Repeat pass@k \/ pass\^k/, /timeout/]) assert.match(md, pat);
});

test('compareRuns computes per-check escalation rates accurately when agent runs inherit decisionModel from agent.json', () => {
  const mkCheck = (criterion: string, id: string, resolvers: Record<string, number>, escalated?: Record<string, number>) => ({
    criterion, id, label: id, weight: 1 as const, met: true, units: Object.values(resolvers).reduce((a, b) => a + b, 0),
    resolvers, ...(escalated && { escalated }), notes: [],
  });
  const mkVerdict = (checks: ReturnType<typeof mkCheck>[], extra: Record<string, unknown> = {}) =>
    ({ passed: true, limitReached: false, score: 1, gatesFailed: [], rubric: 'r@1', undecided: [], checks, ...extra });

  const [baseRun, candRun] = [mkRun('base'), mkRun('cand')];
  const baseTrial = mkTrial({
    runId: 'base', passed: true,
    verdict: mkVerdict([
      mkCheck('style', 'clef_only', { 'qwen4-35b': 5 }), mkCheck('ground', 'partial', { clef: 2, 'qwen4-35b': 2 }, { unsure: 2 }),
      mkCheck('reason', 'declared_esc', { 'qwen4-35b': 4 }, { declared: 4 }), mkCheck('outage', 'clef_outage', { clef: 3 }, { outage: 1 }),
      mkCheck('fmt', 'code_only', { code: 1 }),
    ]),
  });
  const candTrial = mkTrial({
    runId: 'cand', passed: true,
    verdict: mkVerdict([
      mkCheck('style', 'clef_only', { clef: 13 }), mkCheck('ground', 'partial', { clef: 3, 'qwen4-35b': 1 }, { 'pass-only-no': 1 }),
      mkCheck('reason', 'declared_esc', { 'qwen4-35b': 6 }, { declared: 6 }), mkCheck('outage', 'clef_outage', { clef: 3 }, { outage: 1 }),
      mkCheck('unsettled', 'judge_unanswered', { clef: 5 }, { unsure: 2 }), mkCheck('fmt', 'code_only', { code: 1 }),
    ]),
  });
  const byKey = new Map(compareRuns(baseRun, [baseTrial], candRun, [candTrial], new Map()).checks.map((c) => [c.check, c]));
  assert.deepEqual(
    [byKey.get('style.clef_only')?.baselineEscalationRate, byKey.get('style.clef_only')?.candidateEscalationRate, byKey.get('ground.partial')?.baselineEscalationRate, byKey.get('ground.partial')?.candidateEscalationRate, byKey.get('reason.declared_esc')?.candidateEscalationRate, byKey.get('outage.clef_outage')?.candidateEscalationRate, byKey.get('unsettled.judge_unanswered')?.candidateEscalationRate, byKey.get('fmt.code_only')?.candidateEscalationRate],
    [1, 0, 0.5, 0.25, 1, 0, 0, null],
  );

  const overrideRun: EvalRun = { ...candRun, subject: { track: 'agent', agent: 'quack', model: { provider: 'local', modelId: 'qwen4-35b' }, inLoopJudge: { decisionModel: { provider: 'custom', modelId: 'mini-decider' } } } };
  const disabledJudgeRun: EvalRun = { ...candRun, subject: { track: 'agent', agent: 'quack', model: { provider: 'local', modelId: 'qwen4-35b' }, inLoopJudge: { enabled: false } } };
  const overrideCmp = compareRuns(
    disabledJudgeRun, [mkTrial({ runId: 'cand', passed: true, verdict: mkVerdict([mkCheck('s', 'k', { clef: 3 })]) })],
    overrideRun, [mkTrial({ runId: 'cand', passed: true, verdict: mkVerdict([mkCheck('s', 'k', { 'mini-decider': 3, 'qwen4-35b': 1 })]) })],
    new Map(),
  );
  assert.deepEqual([overrideCmp.checks[0]?.baselineEscalationRate, overrideCmp.checks[0]?.candidateEscalationRate], [1, 0.25]);

  const noModelRun: EvalRun = { ...candRun, subject: { track: 'agent', agent: 'quack' } };
  const selfDescTrial = mkTrial({ runId: 'cand', passed: true, verdict: mkVerdict([mkCheck('style', 'clef_only', { 'custom-clef': 4, 'other-judge': 1 })], { decisionModel: 'custom-clef' }) });
  assert.equal(compareRuns(noModelRun, [selfDescTrial], noModelRun, [selfDescTrial], new Map()).checks[0]?.candidateEscalationRate, 0.2);

  const regradedWithClef: EvalRun = { ...candRun, criteria: { track: 'agent', evaluatorModels: { judgeModel: { provider: 'local', modelId: 'qwen4-35b' }, decisionModel: { provider: 'clef', modelId: 'clef' } } } };
  const regradedNoClef: EvalRun = { ...candRun, criteria: { track: 'agent', evaluatorModels: { judgeModel: { provider: 'local', modelId: 'qwen4-35b' } } } };
  const mkRegraded = (resolvers: Record<string, number>) => mkTrial({ runId: 'cand', passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: true }, verdict: mkVerdict([mkCheck('s', 'k', resolvers)]) });
  const regCmp = compareRuns(regradedNoClef, [mkRegraded({ 'other-judge': 3 })], regradedWithClef, [mkRegraded({ clef: 3, 'qwen4-35b': 1 })], new Map());
  assert.deepEqual([regCmp.checks[0]?.baselineEscalationRate, regCmp.checks[0]?.candidateEscalationRate], [1, 0.25]);
});

test('scheduler drains all queued runs of the currently hot model across interleaved runs before swapping GPUs', async () => {
  const store = h.store();
  seedStoreRuns(store, {
    datasetName: 'sched-ds', caseIds: ['c1', 'c2'], complete: false,
    runs: [{ name: 'A1', modelId: 'model-a' }, { name: 'B1', modelId: 'model-b' }, { name: 'A2', modelId: 'model-a' }, { name: 'B2', modelId: 'model-b' }],
  });
  const seenModels: string[] = [];
  const scheduler = createScheduler({
    store, maxConcurrency: 1,
    execute: async (run) => (seenModels.push(run.subject.track === 'agent' ? run.subject.model!.modelId : ''), { passed: true, metrics: mkMetrics({ wallMs: 10, activeMs: 10 }) }),
  });
  scheduler.start();
  await scheduler.waitIdle();
  await scheduler.stop();
  assert.deepEqual(seenModels, ['model-a', 'model-a', 'model-a', 'model-a', 'model-b', 'model-b', 'model-b', 'model-b']);
});

test('scheduler drains queued runs older than the newest-100 runs window without starving', async () => {
  const store = h.store();
  const { datasetId, cases, runs: [oldRun] } = seedStoreRuns(store, { datasetName: 'deep-ds', caseIds: ['c1'], complete: false, runs: [{ name: 'old-queued', modelId: 'model-old' }] });
  for (let i = 0; i < 105; i++) {
    const r = store.createRun({ track: 'agent', name: `done-${i}`, gitSha: 'a', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'model-new' } }, datasetId, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1 }, cases);
    for (const t of store.listTrials(r.id)) store.updateTrial(t.id, { status: 'completed', passed: true });
    store.updateRun(r.id, { status: 'completed' });
  }
  const ran: string[] = [];
  const scheduler = createScheduler({ store, maxConcurrency: 1, execute: async (run) => (ran.push(run.id), { passed: true, metrics: mkMetrics({ wallMs: 5, activeMs: 5 }) }) });
  scheduler.start();
  await scheduler.waitIdle();
  await scheduler.stop();
  assert.deepEqual(ran, [oldRun!.id]);
});

function makeBarriers(targets: Record<string, number>) {
  return new Map(Object.entries(targets).map(([model, target]) => {
    let release = () => {};
    const promise = new Promise<void>((r) => { release = r; });
    return [model, { target, count: 0, release, promise }];
  }));
}

test('createEvalApp shares live capacity leases and limits with sessions, falls back to maxConcurrency for ungated models, and cancels queued waits cleanly', async () => {
  let nowMs = 1_700_000_000_000;
  const cap = createCapacityService({ dbPath: ':memory:', capacity: { local: 8, 'local/deepseek-v4.1-flash': 1, 'local/ungated-model': 0, small: 3 }, now: () => nowMs });
  h.track(() => cap.stop());
  let onQueued: (() => void) | undefined;
  const waitForQueued = () => new Promise<void>((r) => { onQueued = r; });
  const baseCapFetch = inProcessFetch((req, res) => cap.handle(req, res));
  const capFetch: typeof fetch = (url, init) => {
    const res = baseCapFetch(url, init);
    if (urlStr(url).includes('ahead=')) { const notify = onQueued; onQueued = undefined; notify?.(); }
    return res;
  };
  const capApi = appClient(cap);

  const liveLease = (await capApi.put<{ state: string; leaseToken?: string }>('/endpoints/local%2Fdeepseek-v4.1-flash/leases/session%3Alive')).json;
  assert.equal(liveLease.state, 'granted');

  let inFlight = 0;
  let mixedModels = false;
  let ds41StartedWhileHeld = false;
  let executedCancelled = false;
  let liveHeld = true;
  const activeModels = new Set<string>();
  const peakByModel = new Map<string, number>();
  const barriers = makeBarriers({ 'small/mini': 3, 'local/ungated-model': 2 });

  const app = h.app({
    settings: { maxConcurrency: 2 }, deployment: { providers: {} } as never,
    peerFetch: (name) => (name === 'capacity' ? capFetch : async () => new Response('{}', { status: 404 })),
  }, {
    now: () => new Date(nowMs),
    executeTrial: async (run) => {
      if (run.name === 'ds41-cancel') executedCancelled = true;
      const model = run.subject.track === 'agent' ? `${run.subject.model!.provider}/${run.subject.model!.modelId}` : '';
      if (model === 'local/deepseek-v4.1-flash' && liveHeld) ds41StartedWhileHeld = true;
      inFlight++;
      activeModels.add(model);
      if (activeModels.size > 1) mixedModels = true;
      peakByModel.set(model, Math.max(peakByModel.get(model) ?? 0, inFlight));
      const barrier = barriers.get(model);
      if (barrier && barrier.count < barrier.target) {
        if (++barrier.count === barrier.target) barrier.release();
        await barrier.promise;
      }
      inFlight--;
      if (inFlight === 0) activeModels.clear();
      return { passed: true, metrics: mkMetrics({ wallMs: 25, activeMs: 25 }) };
    },
  });

  const { datasetId, runs: [ds41Run] } = seedStoreRuns(app.store, {
    datasetName: 'cap-ds', caseIds: ['c1', 'c2', 'c3'], complete: false,
    runs: [{ name: 'ds41', provider: 'local', modelId: 'deepseek-v4.1-flash' }, { name: 'small', provider: 'small', modelId: 'mini' }, { name: 'ungated', provider: 'local', modelId: 'ungated-model' }],
  });

  const ds41Queued = waitForQueued();
  void app.start();
  await ds41Queued;
  assert.equal(ds41StartedWhileHeld, false);
  nowMs += 25;
  liveHeld = false;
  await capApi.del('/endpoints/local%2Fdeepseek-v4.1-flash/leases/session%3Alive', undefined, liveLease.leaseToken ? { 'x-lease-token': liveLease.leaseToken } : {});
  await app.waitIdle();

  assert.deepEqual([mixedModels, peakByModel.get('local/deepseek-v4.1-flash'), peakByModel.get('small/mini'), peakByModel.get('local/ungated-model')], [false, 1, 3, 2]);
  assert.ok((app.store.listTrials(ds41Run!.id)[0]!.metrics?.queueWaitMs ?? 0) >= 20);

  const holdLease = (await capApi.put<{ state: string; leaseToken?: string }>('/endpoints/local%2Fdeepseek-v4.1-flash/leases/session%3Ablock')).json;
  assert.equal(holdLease.state, 'granted');
  const cancelQueued = waitForQueued();
  const created = await evalReq<{ id: string }>(app, 'POST', '/runs', {
    track: 'agent', name: 'ds41-cancel',
    subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'deepseek-v4.1-flash' } },
    datasetId, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1,
  });
  assert.equal(created.status, 201);
  await cancelQueued;
  assert.equal((await evalReq(app, 'POST', `/runs/${created.data.id}/cancel`)).status, 200);
  await capApi.del('/endpoints/local%2Fdeepseek-v4.1-flash/leases/session%3Ablock', undefined, holdLease.leaseToken ? { 'x-lease-token': holdLease.leaseToken } : {});
  await app.waitIdle();
  assert.deepEqual([executedCancelled, app.store.getRun(created.data.id)?.status, app.store.listTrials(created.data.id).every((t) => t.status === 'cancelled')], [false, 'cancelled', true]);
});

test('createTrialCapacity clears heartbeat timer, marks lease lost, and invokes onLost when heartbeat returns undefined', async () => {
  let tick: (() => void) | undefined;
  let cleared = 0;
  let heartbeats = 0;
  let releases = 0;
  const lostEvents: string[] = [];
  const heartbeatResults: Array<Promise<{ state: 'granted'; expireTime?: string; leaseToken?: string } | undefined>> = [
    Promise.reject(new Error('transient network blip')),
    Promise.resolve(undefined),
  ];

  const cap = createTrialCapacity({ deployment: { providers: {} } as never, peerFetch: () => async () => new Response('{}', { status: 404 }) }, {
    now: () => 1_700_000_000_000,
    onLost: (bucket, holder) => lostEvents.push(`opt:${bucket}:${holder}`),
    setInterval: (fn) => ((tick = fn), 42),
    clearInterval: (id) => {
      if (id === 42) {
        cleared++;
        tick = undefined;
      }
    },
    client: {
      acquire: async () => ({ state: 'granted', expireTime: new Date(1_700_000_030_000).toISOString(), leaseToken: 'tok-1' }),
      heartbeat: () => heartbeatResults[heartbeats++] ?? Promise.resolve(undefined),
      release: async () => { releases++; },
    },
  });

  const lease = await cap.acquire('local/model-a', 'eval:t1', undefined, () => lostEvents.push('acquire:lost'));
  assert.equal(lease.lost, false);
  assert.ok(tick);

  // Transient error must keep the lease alive and timer running.
  tick();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual([lease.lost, cleared, lostEvents.length], [false, 0, 0]);

  // Explicit undefined response (403/404/409) clears timer immediately and notifies callers.
  tick!();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual([lease.lost, cleared, tick, lostEvents], [true, 1, undefined, ['acquire:lost', 'opt:local/model-a:eval:t1']]);

  // Releasing an already-lost lease does not hammer the capacity service again.
  await lease.release();
  assert.deepEqual([heartbeats, releases], [2, 0]);
});

test('scheduler.stop() aborts running trials promptly and leaves interrupted trials running for restart recovery', async () => {
  const store = h.store();
  const { runs: [run] } = seedStoreRuns(store, {
    datasetName: 'stop-ds', caseIds: ['c1', 'c2'], complete: false,
    runs: [{ name: 'stop-run', modelId: 'model-stop' }],
  });

  let entered!: () => void;
  const trialRunning = new Promise<void>((r) => { entered = r; });
  let seenAbort = false;
  let completedHookCalled = false;

  const scheduler = createScheduler({
    store, maxConcurrency: 1,
    onRunComplete: () => { completedHookCalled = true; },
    execute: async (_run, _trial, _evalCase, signal) => {
      entered();
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) { seenAbort = true; return reject(signal.reason ?? new Error('aborted')); }
        signal?.addEventListener('abort', () => { seenAbort = true; reject(signal.reason ?? new Error('aborted')); }, { once: true });
      });
      return { passed: true, metrics: mkMetrics({ wallMs: 5, activeMs: 5 }) };
    },
  });

  scheduler.start();
  await trialRunning;
  await scheduler.stop();

  assert.equal(seenAbort, true);
  assert.equal(completedHookCalled, false);
  assert.equal(store.getRun(run!.id)?.status, 'running');
  const trials = store.listTrials(run!.id);
  assert.deepEqual(trials.map((t) => t.status), ['running', 'queued']);
  assert.equal(store.resetInterrupted(), 1);
  assert.deepEqual(store.listTrials(run!.id).map((t) => t.status), ['queued', 'queued']);
});
