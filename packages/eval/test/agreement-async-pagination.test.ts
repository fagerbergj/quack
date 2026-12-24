import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { inProcessFetch, type AppContext } from '@quack/sdk';
import { computeAgreement, createEvalApp } from '../src/index.ts';
import type { AbJudgeJob, AbPreference, AgreementReport, ComparisonReport, Dataset, EvalMatrix, EvalRun } from '../src/types.ts';

function makeCtx(over: Partial<AppContext> = {}): AppContext {
  return {
    settings: { maxConcurrency: 2, defaultRetainDays: 7 },
    dbPath: ':memory:',
    distributorUrl: 'http://dist.local',
    fetch: async () => new Response('{}', { status: 200 }),
    peerFetch: () => async () => new Response('{}', { status: 404 }),
    deployment: { providers: { local: { models: { qwen: {}, flash: {} } } } } as never,
    env: {},
    subscribe: () => () => {},
    ...over,
  };
}

async function req(
  app: ReturnType<typeof createEvalApp>,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const f = inProcessFetch((r, s) => app.handle(r, s));
  const res = await f(`http://eval${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') ?? '';
  const data = res.status === 204 ? null : ct.includes('json') ? await res.json() : await res.text();
  return { status: res.status, headers: res.headers, contentType: ct, data };
}

const BASE_METRICS = {
  wallMs: 60, queueWaitMs: 0, activeMs: 60, judgeMs: 0, turns: 1, revisions: 0,
  requestsByModel: { qwen: 1 },
  tokens: { input: 100, cacheRead: 20, cacheWrite: 0, output: 40, reasoning: 0 },
  estimatedCostUsd: 0.001,
};

function pref(over: Partial<AbPreference> & { caseId: string; winner: AbPreference['winner'] }): AbPreference {
  return {
    id: `p_${over.caseId}_${over.source ?? 'human'}_${over.judgeModel ?? ''}`,
    datasetId: 'ds1',
    leftRunId: 'r1',
    rightRunId: 'r2',
    blind: true,
    source: 'human',
    createdAt: '2026-12-01T00:00:00Z',
    ...over,
  };
}

async function seedDataset(app: ReturnType<typeof createEvalApp>, name: string, caseIds: string[]) {
  const ds = (await req(app, 'POST', '/datasets', { name, track: 'agent' })).data as Dataset;
  for (const id of caseIds) {
    await req(app, 'POST', `/datasets/${ds.id}/cases`, {
      id, title: `Case ${id}`, body: { agentKind: 'reviewer', inputs: [`Task ${id}`], fixture: { docs: {} } },
    });
  }
  await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
  return ds;
}

test('computeAgreement handles empty/unpaired inputs, perfect kappa=1, chance kappa=0, constant 1-pe=0, and orientation flips', () => {
  const empty = computeAgreement([]);
  assert.equal(empty.pairedCount, 0);
  assert.equal(empty.humanCount, 0);
  assert.equal(empty.llmCount, 0);
  assert.equal(empty.observedAgreement, null);
  assert.equal(empty.expectedAgreement, null);
  assert.equal(empty.kappa, null);
  assert.deepEqual(empty.byJudge, {});

  // Non-overlapping cases stay unpaired (pairedCount = 0).
  const noOverlap = computeAgreement([
    pref({ caseId: 'c1', winner: 'left', source: 'human' }),
    pref({ caseId: 'c2', winner: 'left', source: 'llm', judgeModel: 'local/qwen' }),
  ]);
  assert.equal(noOverlap.pairedCount, 0);
  assert.equal(noOverlap.humanCount, 1);
  assert.equal(noOverlap.llmCount, 1);
  assert.equal(noOverlap.kappa, null);

  // Perfect agreement across left/right/tie, including reverse-stored LLM preferences.
  const perfect = computeAgreement([
    pref({ caseId: 'c1', winner: 'left', source: 'human' }),
    pref({ caseId: 'c1', leftRunId: 'r2', rightRunId: 'r1', winner: 'right', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c2', winner: 'right', source: 'human' }),
    pref({ caseId: 'c2', leftRunId: 'r2', rightRunId: 'r1', winner: 'left', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c3', winner: 'tie', source: 'human' }),
    pref({ caseId: 'c3', leftRunId: 'r2', rightRunId: 'r1', winner: 'tie', source: 'llm', judgeModel: 'local/j1' }),
  ]);
  assert.equal(perfect.pairedCount, 3);
  assert.equal(perfect.observedAgreement, 1);
  assert.equal(perfect.kappa, 1);
  assert.deepEqual(perfect.confusionMatrix, {
    left: { left: 1, right: 0, tie: 0 },
    right: { left: 0, right: 1, tie: 0 },
    tie: { left: 0, right: 0, tie: 1 },
  });
  assert.equal(perfect.byJudge['local/j1']?.kappa, 1);

  // Independent raters (2x2 balanced confusion matrix) yield po = 0.5, pe = 0.5, kappa = 0.
  const chance = computeAgreement([
    pref({ caseId: 'c1', winner: 'left', source: 'human' }),
    pref({ caseId: 'c1', winner: 'left', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c2', winner: 'left', source: 'human' }),
    pref({ caseId: 'c2', winner: 'right', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c3', winner: 'right', source: 'human' }),
    pref({ caseId: 'c3', winner: 'left', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c4', winner: 'right', source: 'human' }),
    pref({ caseId: 'c4', winner: 'right', source: 'llm', judgeModel: 'local/j1' }),
  ]);
  assert.equal(chance.pairedCount, 4);
  assert.equal(chance.observedAgreement, 0.5);
  assert.equal(chance.expectedAgreement, 0.5);
  assert.equal(chance.kappa, 0);

  // Degenerate all-same labels: pe = 1 so 1 - pe = 0 -> kappa is null.
  const degenerate = computeAgreement([
    pref({ caseId: 'c1', winner: 'left', source: 'human' }),
    pref({ caseId: 'c1', winner: 'left', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c2', winner: 'left', source: 'human' }),
    pref({ caseId: 'c2', winner: 'left', source: 'llm', judgeModel: 'local/j1' }),
  ]);
  assert.equal(degenerate.observedAgreement, 1);
  assert.equal(degenerate.expectedAgreement, 1);
  assert.equal(degenerate.kappa, null);

  // Multi-judge breakdown separates judges cleanly.
  const multi = computeAgreement([
    pref({ caseId: 'c1', winner: 'left', source: 'human' }),
    pref({ caseId: 'c2', winner: 'right', source: 'human' }),
    pref({ caseId: 'c1', winner: 'left', source: 'llm', judgeModel: 'local/good' }),
    pref({ caseId: 'c2', winner: 'right', source: 'llm', judgeModel: 'local/good' }),
    pref({ caseId: 'c1', winner: 'right', source: 'llm', judgeModel: 'local/bad' }),
    pref({ caseId: 'c2', winner: 'left', source: 'llm', judgeModel: 'local/bad' }),
  ]);
  assert.equal(multi.byJudge['local/good']?.kappa, 1);
  assert.equal(multi.byJudge['local/bad']?.kappa, -1);
  assert.equal(multi.pairedCount, 4);
  assert.equal(multi.observedAgreement, 0.5);
});

test('GET /comparisons/:id/agreement and GET /agreement compute Cohen kappa with orientation normalization', async () => {
  const app = createEvalApp(makeCtx(), {
    executeTrial: async () => ({ passed: true, metrics: BASE_METRICS }),
  });
  try {
    const ds = await seedDataset(app, 'agree-ds', ['c1', 'c2', 'c3']);
    const r1 = (await req(app, 'POST', '/runs', {
      track: 'agent', datasetId: ds.id, name: 'base', subject: { track: 'agent', agent: 'reviewer' },
    })).data as EvalRun;
    const r2 = (await req(app, 'POST', '/runs', {
      track: 'agent', datasetId: ds.id, name: 'cand', subject: { track: 'agent', agent: 'reviewer' },
    })).data as EvalRun;
    await app.waitIdle();

    app.store.savePreference({ datasetId: ds.id, caseId: 'c1', leftRunId: r1.id, rightRunId: r2.id, winner: 'left', blind: true, source: 'human' });
    app.store.savePreference({ datasetId: ds.id, caseId: 'c2', leftRunId: r1.id, rightRunId: r2.id, winner: 'right', blind: true, source: 'human' });
    app.store.savePreference({ datasetId: ds.id, caseId: 'c3', leftRunId: r1.id, rightRunId: r2.id, winner: 'tie', blind: true, source: 'human' });
    // Store LLM votes in reverse run orientation to verify normalization through HTTP endpoints.
    app.store.savePreference({ datasetId: ds.id, caseId: 'c1', leftRunId: r2.id, rightRunId: r1.id, winner: 'right', blind: true, source: 'llm', judgeModel: 'local/qwen' });
    app.store.savePreference({ datasetId: ds.id, caseId: 'c2', leftRunId: r2.id, rightRunId: r1.id, winner: 'left', blind: true, source: 'llm', judgeModel: 'local/qwen' });
    app.store.savePreference({ datasetId: ds.id, caseId: 'c3', leftRunId: r2.id, rightRunId: r1.id, winner: 'tie', blind: true, source: 'llm', judgeModel: 'local/qwen' });

    const cmp = (await req(app, 'POST', '/comparisons', { baselineRunId: r1.id, candidateRunId: r2.id })).data as ComparisonReport;
    const cmpAg = await req(app, 'GET', `/comparisons/${cmp.id}/agreement`);
    assert.equal(cmpAg.status, 200);
    const body = cmpAg.data as AgreementReport & { comparisonId: string; leftRunId: string; rightRunId: string };
    assert.equal(body.comparisonId, cmp.id);
    assert.equal(body.leftRunId, r1.id);
    assert.equal(body.rightRunId, r2.id);
    assert.equal(body.pairedCount, 3);
    assert.equal(body.observedAgreement, 1);
    assert.equal(body.kappa, 1);
    assert.equal(body.confusionMatrix.left.left, 1);
    assert.equal(body.confusionMatrix.right.right, 1);
    assert.equal(body.confusionMatrix.tie.tie, 1);
    assert.equal(body.byJudge['local/qwen']?.kappa, 1);

    const missing = await req(app, 'GET', '/comparisons/nope/agreement');
    assert.equal(missing.status, 404);

    const filtered = await req(app, 'GET', `/agreement?datasetId=${ds.id}&leftRunId=${r1.id}&rightRunId=${r2.id}`);
    assert.equal(filtered.status, 200);
    assert.equal((filtered.data as AgreementReport).kappa, 1);

    const all = await req(app, 'GET', '/agreement');
    assert.equal(all.status, 200);
    assert.equal((all.data as AgreementReport).pairedCount, 3);
  } finally {
    await app.stop();
  }
});

test('POST /ab supports Prefer: respond-async and ?async=true with 202 Location/Retry-After, job polling, failures, and sync 201 default', async () => {
  const outputs: Record<string, string> = {};
  let judgeCalls = 0;
  let releaseSecondPass!: () => void;
  const gate = new Promise<void>((r) => { releaseSecondPass = r; });

  const faux = fauxProvider({ models: [{ id: 'judge-1' }] });
  faux.setResponses([
    () => { judgeCalls++; return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'B better' }), { stopReason: 'toolUse' }); },
    () => { judgeCalls++; return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'A better' }), { stopReason: 'toolUse' }); },
    () => { judgeCalls++; return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'B better' }), { stopReason: 'toolUse' }); },
    () => { judgeCalls++; return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'A better' }), { stopReason: 'toolUse' }); },
    () => { judgeCalls++; return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'TIE', reason: 'tie' }), { stopReason: 'toolUse' }); },
    () => { judgeCalls++; return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'TIE', reason: 'tie' }), { stopReason: 'toolUse' }); },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const jm = faux.getModel();

  let gated = false;
  const app = createEvalApp(makeCtx(), {
    models,
    readAbOutput: async (key) => {
      if (gated) await gate;
      return outputs[key];
    },
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = `Output of ${run.name} on ${trial.caseId}`;
      return { sessionKey: key, passed: true, metrics: BASE_METRICS };
    },
  });
  try {
    const ds = await seedDataset(app, 'ab-async-ds', ['c1']);
    const r1 = (await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'left', subject: { track: 'agent', agent: 'reviewer' } })).data as EvalRun;
    const r2 = (await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'right', subject: { track: 'agent', agent: 'reviewer' } })).data as EvalRun;
    await app.waitIdle();

    // Default sync POST /ab remains 201.
    const syncRes = await req(app, 'POST', '/ab', { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: jm.provider, modelId: jm.id } });
    assert.equal(syncRes.status, 201);
    assert.equal(syncRes.data.evaluated, 1);
    assert.equal(syncRes.data.winsRight, 1);

    // Prefer: respond-async returns 202 + Location + Retry-After, then completes in background.
    gated = true;
    const asyncRes = await req(
      app, 'POST', '/ab',
      { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: jm.provider, modelId: jm.id } },
      { prefer: 'respond-async' },
    );
    assert.equal(asyncRes.status, 202);
    const loc = asyncRes.headers.get('location');
    assert.ok(loc && loc.startsWith('/ab/jobs/abjob_'), `expected Location header, got ${loc}`);
    assert.equal(asyncRes.headers.get('retry-after'), '2');
    assert.equal((asyncRes.data as AbJudgeJob).status, 'running');

    const running = await req(app, 'GET', loc!);
    assert.equal(running.status, 200);
    assert.equal((running.data as AbJudgeJob).status, 'running');
    assert.equal(running.headers.get('retry-after'), '2');

    releaseSecondPass();
    await app.waitIdle();

    const done = await req(app, 'GET', loc!);
    assert.equal(done.status, 200);
    const job = done.data as AbJudgeJob;
    assert.equal(job.status, 'succeeded');
    assert.equal(job.progress.completed, 1);
    assert.equal(job.progress.evaluated, 1);
    assert.equal(job.result?.winsRight, 1);
    assert.ok(job.finishedAt);

    // ?async=true triggers background job too.
    gated = false;
    const qsAsync = await req(app, 'POST', '/ab?async=true', { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: jm.provider, modelId: jm.id } });
    assert.equal(qsAsync.status, 202);
    await app.waitIdle();
    const qsDone = (await req(app, 'GET', qsAsync.headers.get('location')!)).data as AbJudgeJob;
    assert.equal(qsDone.status, 'succeeded');
    assert.equal(qsDone.result?.ties, 1);
    assert.equal(judgeCalls, 6);

    // Failed background job (unavailable model) transitions to status: failed.
    const badJobRes = await req(app, 'POST', '/ab?async=true', { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: 'local', modelId: 'missing-model' } });
    assert.equal(badJobRes.status, 202);
    await app.waitIdle();
    const badJob = (await req(app, 'GET', badJobRes.headers.get('location')!)).data as AbJudgeJob;
    assert.equal(badJob.status, 'failed');
    assert.match(badJob.error ?? '', /not available/);

    assert.equal((await req(app, 'GET', '/ab/jobs/missing')).status, 404);
  } finally {
    await app.stop();
  }
});

test('Idempotency-Key replays identical POST /runs, POST /matrix, and POST /ab payloads with Idempotency-Replayed and rejects mismatches with 409', async () => {
  const outputs: Record<string, string> = {};
  let llmCalls = 0;
  const faux = fauxProvider({ models: [{ id: 'judge-1' }] });
  faux.setResponses([
    () => { llmCalls++; return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', reason: 'better' }), { stopReason: 'toolUse' }); },
    () => { llmCalls++; return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', reason: 'better' }), { stopReason: 'toolUse' }); },
    () => { llmCalls++; return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'TIE', reason: 'tie' }), { stopReason: 'toolUse' }); },
    () => { llmCalls++; return fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'TIE', reason: 'tie' }), { stopReason: 'toolUse' }); },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const jm = faux.getModel();

  const app = createEvalApp(makeCtx(), {
    models,
    readAbOutput: async (k) => outputs[k],
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = `out:${run.name}`;
      return { sessionKey: key, passed: true, metrics: BASE_METRICS };
    },
  });
  try {
    const ds = await seedDataset(app, 'idem-ds', ['c1']);

    // POST /runs idempotency (with key-order independence) and 409 mismatch.
    const run1 = await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'run-a', subject: { track: 'agent', agent: 'reviewer' } }, { 'idempotency-key': 'k-run-1' });
    assert.equal(run1.status, 201);
    assert.equal(run1.headers.get('idempotency-replayed'), null);

    const run1Replay = await req(app, 'POST', '/runs', { name: 'run-a', subject: { agent: 'reviewer', track: 'agent' }, datasetId: ds.id, track: 'agent' }, { 'idempotency-key': 'k-run-1' });
    assert.equal(run1Replay.status, 201);
    assert.equal(run1Replay.headers.get('idempotency-replayed'), 'true');
    assert.equal((run1Replay.data as EvalRun).id, (run1.data as EvalRun).id);
    assert.equal(app.store.listRuns().length, 1);

    const run1Conflict = await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'run-different', subject: { track: 'agent', agent: 'reviewer' } }, { 'idempotency-key': 'k-run-1' });
    assert.equal(run1Conflict.status, 409);
    assert.match(run1Conflict.contentType, /application\/problem\+json/);

    // Empty Idempotency-Key returns 400.
    const badKey = await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'x', subject: { track: 'agent', agent: 'reviewer' } }, { 'idempotency-key': '   ' });
    assert.equal(badKey.status, 400);

    // POST /matrix idempotency + 409 mismatch.
    const matBody = {
      track: 'agent', datasetId: ds.id, namePrefix: 'mat',
      arms: [{ label: 'a', subject: { track: 'agent', agent: 'reviewer' } }, { label: 'b', subject: { track: 'agent', agent: 'reviewer' } }],
    };
    const mat1 = await req(app, 'POST', '/matrix', matBody, { 'idempotency-key': 'k-mat-1' });
    assert.equal(mat1.status, 201);
    const matReplay = await req(app, 'POST', '/matrix', matBody, { 'idempotency-key': 'k-mat-1' });
    assert.equal(matReplay.status, 201);
    assert.equal(matReplay.headers.get('idempotency-replayed'), 'true');
    assert.equal((matReplay.data as EvalMatrix).matrixId, (mat1.data as EvalMatrix).matrixId);
    assert.equal(app.store.listMatrices().length, 1);

    const matConflict = await req(app, 'POST', '/matrix', { ...matBody, namePrefix: 'other' }, { 'idempotency-key': 'k-mat-1' });
    assert.equal(matConflict.status, 409);

    await app.waitIdle();
    const [leftRun, rightRun] = (mat1.data as EvalMatrix).runs;

    // POST /ab sync idempotency replays without re-calling LLM; mismatch returns 409.
    const abBody = { leftRunId: leftRun!.id, rightRunId: rightRun!.id, judgeModel: { provider: jm.provider, modelId: jm.id } };
    const abSync1 = await req(app, 'POST', '/ab', abBody, { 'idempotency-key': 'k-ab-sync' });
    assert.equal(abSync1.status, 201);
    assert.equal(llmCalls, 2);

    const abSyncReplay = await req(app, 'POST', '/ab', abBody, { 'idempotency-key': 'k-ab-sync' });
    assert.equal(abSyncReplay.status, 201);
    assert.equal(abSyncReplay.headers.get('idempotency-replayed'), 'true');
    assert.deepEqual(abSyncReplay.data, abSync1.data);
    assert.equal(llmCalls, 2);

    // Same key switched from sync to async is a 409 conflict.
    const abSyncVsAsync = await req(app, 'POST', '/ab?async=true', abBody, { 'idempotency-key': 'k-ab-sync' });
    assert.equal(abSyncVsAsync.status, 409);

    // POST /ab async idempotency replays 202 + Location + Retry-After without spawning a second job.
    const abAsync1 = await req(app, 'POST', '/ab', abBody, { prefer: 'respond-async', 'idempotency-key': 'k-ab-async' });
    assert.equal(abAsync1.status, 202);
    const abAsyncReplay = await req(app, 'POST', '/ab', abBody, { prefer: 'respond-async', 'idempotency-key': 'k-ab-async' });
    assert.equal(abAsyncReplay.status, 202);
    assert.equal(abAsyncReplay.headers.get('idempotency-replayed'), 'true');
    assert.equal(abAsyncReplay.headers.get('location'), abAsync1.headers.get('location'));
    assert.equal(abAsyncReplay.headers.get('retry-after'), '2');
    await app.waitIdle();
    assert.equal(llmCalls, 4);
  } finally {
    await app.stop();
  }
});

test('cursor pagination works across GET /datasets, /runs, /comparisons, and /preferences while preserving full arrays when omitted', async () => {
  // Use a frozen clock for part of the inserts to also test identical-timestamp tie-breaking.
  let tick = 0;
  const fixedTimes = ['2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z'];
  const app = createEvalApp(makeCtx(), {
    now: () => new Date(fixedTimes[Math.min(tick++, fixedTimes.length - 1)]!),
    executeTrial: async () => ({ passed: true, metrics: BASE_METRICS }),
  });
  try {
    const d1 = await seedDataset(app, 'alpha-ds', ['c1', 'c2', 'c3', 'c4', 'c5']);
    await seedDataset(app, 'beta-ds', ['c1']);
    await seedDataset(app, 'gamma-ds', ['c1']);
    await seedDataset(app, 'delta-ds', ['c1']);

    async function collectAll<T>(path: string, field: string, limit: number): Promise<T[]> {
      const out: T[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const sep = path.includes('?') ? '&' : '?';
        const url = `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const r = await req(app, 'GET', url);
        assert.equal(r.status, 200);
        out.push(...(r.data[field] as T[]));
        cursor = r.data.nextCursor as string | null;
        pages++;
        assert.ok(pages < 20, 'pagination loop did not terminate');
      } while (cursor !== null);
      return out;
    }

    // Datasets: omitted limit returns full list without nextCursor.
    const dsFull = await req(app, 'GET', '/datasets');
    assert.equal(dsFull.status, 200);
    assert.equal('nextCursor' in dsFull.data, false);
    assert.equal((dsFull.data.datasets as Dataset[]).length, 4);

    const dsPaged = await collectAll<Dataset>('/datasets', 'datasets', 2);
    assert.deepEqual(dsPaged.map((d) => d.id), (dsFull.data.datasets as Dataset[]).map((d) => d.id));

    // Runs: create 5 runs and verify full vs paginated match identically.
    const createdRuns: EvalRun[] = [];
    for (let i = 0; i < 5; i++) {
      createdRuns.push((await req(app, 'POST', '/runs', {
        track: 'agent', datasetId: d1.id, name: `r-${i}`, subject: { track: 'agent', agent: 'reviewer' },
      })).data as EvalRun);
    }
    await app.waitIdle();

    const runsFull = await req(app, 'GET', '/runs');
    assert.equal('nextCursor' in runsFull.data, false);
    assert.equal((runsFull.data.runs as EvalRun[]).length, 5);
    const runsPaged = await collectAll<EvalRun>('/runs', 'runs', 2);
    assert.deepEqual(runsPaged.map((r) => r.id), (runsFull.data.runs as EvalRun[]).map((r) => r.id));

    // Comparisons: create 3 comparisons and paginate with limit=2.
    for (let i = 1; i <= 3; i++) {
      await req(app, 'POST', '/comparisons', { baselineRunId: createdRuns[0]!.id, candidateRunId: createdRuns[i]!.id });
    }
    const cmpFull = await req(app, 'GET', '/comparisons');
    assert.equal('nextCursor' in cmpFull.data, false);
    assert.equal((cmpFull.data.comparisons as ComparisonReport[]).length, 3);
    const cmpPaged = await collectAll<ComparisonReport>('/comparisons', 'comparisons', 2);
    assert.deepEqual(cmpPaged.map((c) => c.id), (cmpFull.data.comparisons as ComparisonReport[]).map((c) => c.id));

    // Preferences: create 5 preferences and paginate with limit=2.
    for (const cid of ['c1', 'c2', 'c3', 'c4', 'c5']) {
      await req(app, 'POST', '/preferences', { leftRunId: createdRuns[0]!.id, rightRunId: createdRuns[1]!.id, caseId: cid, winner: 'right', blind: true });
    }
    const prefFull = await req(app, 'GET', '/preferences');
    assert.equal('nextCursor' in prefFull.data, false);
    assert.equal((prefFull.data.preferences as AbPreference[]).length, 5);
    const prefPaged = await collectAll<AbPreference>('/preferences', 'preferences', 2);
    assert.deepEqual(prefPaged.map((p) => p.id), (prefFull.data.preferences as AbPreference[]).map((p) => p.id));

    // Invalid pagination params return 400 Problem JSON.
    assert.equal((await req(app, 'GET', '/runs?limit=0')).status, 400);
    assert.equal((await req(app, 'GET', '/runs?limit=201')).status, 400);
    assert.equal((await req(app, 'GET', '/runs?limit=abc')).status, 400);
    assert.equal((await req(app, 'GET', '/runs?cursor=not-valid-cursor')).status, 400);
  } finally {
    await app.stop();
  }
});
