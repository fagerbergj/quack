import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { BlindPair, EvalMatrix, EvalRun, ModelRate, PostVoteReveal } from '../src/types.ts';
import { BASE_METRICS, createEvalHarness, evalReq, seedAgentDataset } from './helpers.ts';

const h = createEvalHarness();
afterEach(() => h.cleanup());

test('PUT /rates rejects invalid or negative numbers with 422 Problem JSON and preserves immutable effectiveFrom history', async () => {
  let clock = Date.parse('2026-12-01T00:00:00Z');
  const app = h.app({}, { now: () => new Date((clock += 60_000)) });

  for (const payload of [
    { inputPerMillion: -0.01 }, { outputPerMillion: -5 }, { cacheReadPerMillion: 'NaN' },
    { cacheWritePerMillion: null }, { reasoningPerMillion: 'Infinity' }, { inputPerMillion: 1, effectiveFrom: 'not-a-date' },
  ]) {
    const bad = await evalReq(app, 'PUT', '/rates/local/qwen', payload);
    assert.deepEqual([bad.status, bad.data.status, typeof bad.data.detail], [422, 422, 'string'], JSON.stringify(payload));
    assert.match(bad.contentType, /application\/problem\+json/);
  }

  const r1 = await evalReq<ModelRate>(app, 'PUT', '/rates/local/qwen', { inputPerMillion: 1.0, outputPerMillion: 2.0, cacheReadPerMillion: 0.1, localEquivalent: true, effectiveFrom: '2026-12-01T00:00:00Z' });
  assert.deepEqual([r1.status, r1.data.effectiveFrom], [200, '2026-12-01T00:00:00.000Z']);
  assert.equal((await evalReq(app, 'PUT', '/rates/local/qwen', { inputPerMillion: 1.5, outputPerMillion: 3.0, cacheReadPerMillion: 0.2, localEquivalent: true, effectiveFrom: '2026-12-10T00:00:00Z' })).status, 200);

  const rBack = await evalReq<ModelRate>(app, 'PUT', '/rates/local/qwen', { inputPerMillion: 0.8, outputPerMillion: 1.6, effectiveFrom: '2026-11-15T00:00:00Z' });
  assert.deepEqual([rBack.status, rBack.data.inputPerMillion, rBack.data.outputPerMillion], [200, 1.5, 3.0]);

  const current = ((await evalReq(app, 'GET', '/models')).data.models as Array<{ modelId: string; rate?: ModelRate }>).find((m) => m.modelId === 'qwen')?.rate;
  assert.deepEqual([current?.inputPerMillion, current?.outputPerMillion], [1.5, 3.0]);

  const histRes = await evalReq(app, 'GET', '/rates/local/qwen/history');
  assert.equal(histRes.status, 200);
  assert.deepEqual((histRes.data.history as ModelRate[]).map((x) => x.inputPerMillion), [1.5, 1.0, 0.8]);

  assert.equal(app.store.getRateAt('local', 'qwen', '2026-11-20T00:00:00Z')?.inputPerMillion, 0.8);
  assert.equal(app.store.getRateAt('local', 'qwen', '2026-12-05T00:00:00Z')?.inputPerMillion, 1.0);
  assert.equal(app.store.getRateAt('local', 'qwen', '2026-12-15T00:00:00Z')?.inputPerMillion, 1.5);
});

test('POST /matrix creates a tracked matrix resource, exposes live progress, cancels active arms atomically, and guards terminal run cancels with 409', async () => {
  let releaseArm2!: () => void;
  let arm2Started!: () => void;
  const arm2Ready = new Promise<void>((r) => { arm2Started = r; });
  const app = h.app({ settings: { maxConcurrency: 1 } }, {
    executeTrial: async (run, trial, _c, signal) => {
      if (run.name.includes('fast')) return { passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, metrics: BASE_METRICS };
      if (run.name.includes('fail')) return { passed: false, error: 'boom', metrics: BASE_METRICS };
      if (trial.caseId === 'c1') {
        arm2Started();
        return new Promise((res, rej) => {
          releaseArm2 = () => res({ passed: true, metrics: BASE_METRICS });
          signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        });
      }
      return { passed: true, metrics: BASE_METRICS };
    },
  });

  const ds = await seedAgentDataset(app, 'matrix-ds', ['c1', 'c2']);
  const matRes = await evalReq<{ matrixId: string; runs: EvalRun[] }>(app, 'POST', '/matrix', {
    track: 'agent', datasetId: ds.id, namePrefix: 'bench',
    arms: [
      { label: 'fast', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen' } } },
      { label: 'slow-a', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'flash' } } },
      { label: 'slow-b', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'flash' } } },
    ],
  });
  assert.equal(matRes.status, 201);
  const { matrixId, runs } = matRes.data;
  assert.match(matrixId, /^mat_/);
  assert.equal(runs.length, 3);
  assert.ok(runs.every((r) => r.matrixId === matrixId));

  await arm2Ready;
  const mid = await evalReq<EvalMatrix>(app, 'GET', `/matrices/${matrixId}`);
  const fastArm = mid.data.runs.find((r) => r.name.endsWith('fast'))!;
  const activeArm = mid.data.runs.find((r) => r.status === 'running')!;
  assert.deepEqual([mid.status, mid.data.matrixId, mid.data.status, fastArm.status, activeArm.progress?.totalTrials, activeArm.progress?.runningTrials], [200, matrixId, 'running', 'completed', 2, 1]);

  const cancelDone = await evalReq(app, 'POST', `/runs/${fastArm.id}/cancel`);
  assert.equal(cancelDone.status, 409);
  assert.match(cancelDone.contentType, /application\/problem\+json/);

  const cancelMat = await evalReq(app, 'POST', `/matrices/${matrixId}/cancel`);
  assert.deepEqual([cancelMat.status, (cancelMat.data.cancelledRunIds as string[]).length, cancelMat.data.status], [200, 2, 'cancelled']);
  await app.waitIdle();

  const afterMat = (await evalReq<EvalMatrix>(app, 'GET', `/matrices/${matrixId}`)).data;
  assert.equal(afterMat.runs.find((r) => r.id === fastArm.id)?.status, 'completed');
  assert.equal(afterMat.runs.filter((r) => r.status === 'cancelled').length, 2);

  const cancelledId = afterMat.runs.find((r) => r.status === 'cancelled')!.id;
  assert.equal((await evalReq(app, 'POST', `/runs/${cancelledId}/cancel`)).status, 409);

  const failRun = (await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'fail-run', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen' } } })).data;
  await app.waitIdle();
  assert.equal((await evalReq(app, 'GET', `/runs/${failRun.id}`)).data.status, 'failed');
  assert.equal((await evalReq(app, 'POST', `/runs/${failRun.id}/cancel`)).status, 409);
  assert.equal(typeof releaseArm2, 'function');
});

test('server-enforced wire blinding hides run and model identities until vote, records blind preference, and reveals agreement', async () => {
  const flips = [true, false, true];
  let flipIdx = 0;
  const outputs: Record<string, string> = {};
  const app = h.app({}, {
    blindCoinFlip: () => flips[flipIdx++ % flips.length]!,
    readAbOutput: async (key) => outputs[key],
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = `Response from ${run.name} for ${trial.caseId}`;
      return { sessionKey: key, passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false }, metrics: BASE_METRICS };
    },
  });

  const ds = await seedAgentDataset(app, 'blind-ds', ['c1', 'c2']);
  const baseRun = (await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'secret-base-alpha', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen' } } })).data;
  const candRun = (await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'secret-cand-beta', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'flash' } } })).data;
  await app.waitIdle();

  app.store.savePreference({ datasetId: ds.id, caseId: 'c1', leftRunId: baseRun.id, rightRunId: candRun.id, winner: 'right', blind: true, source: 'llm', judgeModel: 'local/qwen' });

  const cmp = (await evalReq<{ id: string }>(app, 'POST', '/comparisons', { baselineRunId: baseRun.id, candidateRunId: candRun.id })).data;
  assert.equal((await evalReq(app, 'GET', `/comparisons/${cmp.id}/blind-queue`)).status, 404);
  assert.equal((await evalReq(app, 'POST', '/ab/blind-pair', { leftRunId: baseRun.id, rightRunId: candRun.id, caseId: 'c1' })).status, 404);
  assert.equal((await evalReq(app, 'POST', '/ab/blind-vote', { pairToken: 'bp_1', winner: 'a' })).status, 404);

  const nextRes = await evalReq<BlindPair>(app, 'POST', '/arena/next', { comparisonId: cmp.id, sessionKey: 'sess-1' });
  const pair = nextRes.data;
  assert.deepEqual([nextRes.status, pair.exhausted, pair.progress.eligiblePairs, pair.progress.votedPairs], [200, false, 2, 0]);
  assert.ok(pair.pairToken?.startsWith('ap_'));

  const metaOnly = JSON.stringify({
    pairToken: pair.pairToken, datasetId: pair.datasetId, caseId: pair.caseId,
    sideA: { position: pair.sideA?.position, kind: pair.sideA?.artifact.kind, previewUrl: pair.sideA?.artifact.previewUrl, sourceUrl: pair.sideA?.artifact.sourceUrl },
    sideB: { position: pair.sideB?.position, kind: pair.sideB?.artifact.kind, previewUrl: pair.sideB?.artifact.previewUrl, sourceUrl: pair.sideB?.artifact.sourceUrl },
  });
  for (const secret of [baseRun.id, candRun.id, 'secret-base-alpha', 'secret-cand-beta', 'local/qwen', 'local/flash', 'eval:']) {
    assert.equal(metaOnly.includes(secret), false, `wire metadata leaked ${secret}`);
  }

  const vote1 = await evalReq<PostVoteReveal>(app, 'POST', `/arena/${pair.pairToken}/vote`, { score: -0.5, why: 'clearer', tags: ['clearer'] });
  const r = vote1.data;
  assert.deepEqual(
    [vote1.status, r.score, r.derivedWinner, r.sideA.runId, r.sideA.modelId, r.sideB.runId, r.sideB.modelId, r.sideA.stats.passed, r.progress.votedPairs],
    [200, -0.5, 'a', candRun.id, 'local/flash', baseRun.id, 'local/qwen', true, 1],
  );
  assert.equal((await evalReq(app, 'POST', `/arena/${pair.pairToken}/vote`, { score: 0.5 })).status, 410);

  const next2 = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { comparisonId: cmp.id })).data;
  assert.equal((await evalReq(app, 'POST', `/arena/${next2.pairToken}/vote`, { score: 2 })).status, 422);

  const legacy = await evalReq(app, 'POST', '/preferences', { datasetId: ds.id, caseId: 'c2', leftRunId: baseRun.id, rightRunId: candRun.id, winner: 'tie', blind: false });
  assert.deepEqual([legacy.status, legacy.data.winner], [201, 'tie']);
});
