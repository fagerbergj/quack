import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inProcessFetch, type AppContext } from '@quack/sdk';
import { createEvalApp } from '../src/index.ts';
import type { BlindPair, EvalMatrix, EvalRun, ModelRate, PostVoteReveal } from '../src/types.ts';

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

async function req(app: ReturnType<typeof createEvalApp>, method: string, path: string, body?: unknown) {
  const f = inProcessFetch((r, s) => app.handle(r, s));
  const res = await f(`http://eval${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') ?? '';
  const data = res.status === 204 ? null : ct.includes('json') ? await res.json() : await res.text();
  return { status: res.status, contentType: ct, data };
}

const BASE_METRICS = {
  wallMs: 80, queueWaitMs: 0, activeMs: 80, judgeMs: 0, turns: 2, revisions: 0,
  requestsByModel: { qwen: 2 },
  tokens: { input: 200, cacheRead: 50, cacheWrite: 0, output: 60, reasoning: 0 },
  estimatedCostUsd: 0.002,
};

async function seedAgentDataset(app: ReturnType<typeof createEvalApp>, name: string, caseIds: string[]) {
  const ds = (await req(app, 'POST', '/datasets', { name, track: 'agent' })).data as { id: string };
  for (const id of caseIds) {
    await req(app, 'POST', `/datasets/${ds.id}/cases`, {
      id, title: `Case ${id}`, body: { agentKind: 'reviewer', inputs: [`Task for ${id}`], fixture: { docs: {} } },
    });
  }
  await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
  return ds.id;
}

test('PUT /rates rejects invalid or negative numbers with 422 Problem JSON and preserves immutable effectiveFrom history', async () => {
  let clock = Date.parse('2026-12-01T00:00:00Z');
  const app = createEvalApp(makeCtx(), { now: () => new Date((clock += 60_000)) });
  try {
    const badPayloads = [
      { inputPerMillion: -0.01 },
      { outputPerMillion: -5 },
      { cacheReadPerMillion: 'NaN' },
      { cacheWritePerMillion: null },
      { reasoningPerMillion: 'Infinity' },
      { inputPerMillion: 1, effectiveFrom: 'not-a-date' },
    ];
    for (const payload of badPayloads) {
      const bad = await req(app, 'PUT', '/rates/local/qwen', payload);
      assert.equal(bad.status, 422, `expected 422 for ${JSON.stringify(payload)}`);
      assert.match(bad.contentType, /application\/problem\+json/);
      assert.equal(bad.data.status, 422);
      assert.equal(typeof bad.data.detail, 'string');
    }

    const r1 = await req(app, 'PUT', '/rates/local/qwen', {
      inputPerMillion: 1.0, outputPerMillion: 2.0, cacheReadPerMillion: 0.1, localEquivalent: true,
      effectiveFrom: '2026-12-01T00:00:00Z',
    });
    assert.equal(r1.status, 200);
    assert.equal((r1.data as ModelRate).effectiveFrom, '2026-12-01T00:00:00.000Z');

    const r2 = await req(app, 'PUT', '/rates/local/qwen', {
      inputPerMillion: 1.5, outputPerMillion: 3.0, cacheReadPerMillion: 0.2, localEquivalent: true,
      effectiveFrom: '2026-12-10T00:00:00Z',
    });
    assert.equal(r2.status, 200);

    // Recording a backdated entry preserves audit history and returns the current effective rate.
    const rBack = await req(app, 'PUT', '/rates/local/qwen', {
      inputPerMillion: 0.8, outputPerMillion: 1.6, effectiveFrom: '2026-11-15T00:00:00Z',
    });
    assert.equal(rBack.status, 200);
    assert.equal((rBack.data as ModelRate).inputPerMillion, 1.5);
    assert.equal((rBack.data as ModelRate).outputPerMillion, 3.0);

    const models = (await req(app, 'GET', '/models')).data as { models: Array<{ modelId: string; rate?: ModelRate }>; rates: ModelRate[] };
    const current = models.models.find((m) => m.modelId === 'qwen')?.rate;
    assert.equal(current?.inputPerMillion, 1.5);
    assert.equal(current?.outputPerMillion, 3.0);

    const histRes = await req(app, 'GET', '/rates/local/qwen/history');
    assert.equal(histRes.status, 200);
    const history = histRes.data.history as ModelRate[];
    assert.equal(history.length, 3);
    assert.deepEqual(history.map((h) => h.inputPerMillion), [1.5, 1.0, 0.8]);

    assert.equal(app.store.getRateAt('local', 'qwen', '2026-11-20T00:00:00Z')?.inputPerMillion, 0.8);
    assert.equal(app.store.getRateAt('local', 'qwen', '2026-12-05T00:00:00Z')?.inputPerMillion, 1.0);
    assert.equal(app.store.getRateAt('local', 'qwen', '2026-12-15T00:00:00Z')?.inputPerMillion, 1.5);
  } finally {
    await app.stop();
  }
});

test('POST /matrix creates a tracked matrix resource, exposes live progress, cancels active arms atomically, and guards terminal run cancels with 409', async () => {
  let releaseArm2!: () => void;
  let arm2Started!: () => void;
  const arm2Ready = new Promise<void>((r) => { arm2Started = r; });
  const app = createEvalApp(makeCtx({ settings: { maxConcurrency: 1 } }), {
    executeTrial: async (run, trial, _c, signal) => {
      if (run.name.includes('fast')) {
        return { passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, metrics: BASE_METRICS };
      }
      if (run.name.includes('fail')) {
        return { passed: false, error: 'boom', metrics: BASE_METRICS };
      }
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
  try {
    const dsId = await seedAgentDataset(app, 'matrix-ds', ['c1', 'c2']);
    const matRes = await req(app, 'POST', '/matrix', {
      track: 'agent',
      datasetId: dsId,
      namePrefix: 'bench',
      arms: [
        { label: 'fast', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen' } } },
        { label: 'slow-a', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'flash' } } },
        { label: 'slow-b', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'flash' } } },
      ],
    });
    assert.equal(matRes.status, 201);
    const { matrixId, runs } = matRes.data as { matrixId: string; runs: EvalRun[] };
    assert.match(matrixId, /^mat_/);
    assert.equal(runs.length, 3);
    assert.ok(runs.every((r) => r.matrixId === matrixId));

    await arm2Ready;
    const mid = await req(app, 'GET', `/matrices/${matrixId}`);
    assert.equal(mid.status, 200);
    const midMat = mid.data as EvalMatrix;
    assert.equal(midMat.matrixId, matrixId);
    assert.equal(midMat.status, 'running');
    const fastArm = midMat.runs.find((r) => r.name.endsWith('fast'))!;
    const activeArm = midMat.runs.find((r) => r.status === 'running')!;
    assert.equal(fastArm.status, 'completed');
    assert.equal(activeArm.progress?.totalTrials, 2);
    assert.equal(activeArm.progress?.runningTrials, 1);

    // Terminal run cancel returns 409 Conflict Problem JSON.
    const cancelDone = await req(app, 'POST', `/runs/${fastArm.id}/cancel`);
    assert.equal(cancelDone.status, 409);
    assert.match(cancelDone.contentType, /application\/problem\+json/);

    // Atomic matrix cancel cancels both remaining active arms while preserving completed fast arm.
    const cancelMat = await req(app, 'POST', `/matrices/${matrixId}/cancel`);
    assert.equal(cancelMat.status, 200);
    assert.equal((cancelMat.data.cancelledRunIds as string[]).length, 2);
    assert.equal(cancelMat.data.status, 'cancelled');
    await app.waitIdle();

    const afterMat = (await req(app, 'GET', `/matrices/${matrixId}`)).data as EvalMatrix;
    assert.equal(afterMat.runs.find((r) => r.id === fastArm.id)?.status, 'completed');
    assert.equal(afterMat.runs.filter((r) => r.status === 'cancelled').length, 2);

    // Re-cancelling an already-cancelled run returns 409 Conflict.
    const cancelledId = afterMat.runs.find((r) => r.status === 'cancelled')!.id;
    assert.equal((await req(app, 'POST', `/runs/${cancelledId}/cancel`)).status, 409);

    // Cancelling a failed run also returns 409 Conflict.
    const failRun = (await req(app, 'POST', '/runs', {
      track: 'agent', datasetId: dsId, name: 'fail-run',
      subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen' } },
    })).data as EvalRun;
    await app.waitIdle();
    assert.equal((await req(app, 'GET', `/runs/${failRun.id}`)).data.status, 'failed');
    assert.equal((await req(app, 'POST', `/runs/${failRun.id}/cancel`)).status, 409);
    assert.equal(typeof releaseArm2, 'function');
  } finally {
    await app.stop();
  }
});

test('server-enforced wire blinding hides run and model identities until vote, records blind preference, and reveals agreement', async () => {
  const flips = [true, false, true];
  let flipIdx = 0;
  const outputs: Record<string, string> = {};
  const app = createEvalApp(makeCtx(), {
    blindCoinFlip: () => flips[flipIdx++ % flips.length]!,
    readAbOutput: async (key) => outputs[key],
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = `Response from ${run.name} for ${trial.caseId}`;
      return {
        sessionKey: key,
        passed: true,
        assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false },
        metrics: BASE_METRICS,
      };
    },
  });
  try {
    const dsId = await seedAgentDataset(app, 'blind-ds', ['c1', 'c2']);
    const baseRun = (await req(app, 'POST', '/runs', {
      track: 'agent', datasetId: dsId, name: 'secret-base-alpha',
      subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen' } },
    })).data as EvalRun;
    const candRun = (await req(app, 'POST', '/runs', {
      track: 'agent', datasetId: dsId, name: 'secret-cand-beta',
      subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'flash' } },
    })).data as EvalRun;
    await app.waitIdle();

    // Seed an LLM preference on c1 favoring candidate ('right') so human-LLM agreement computes on reveal.
    app.store.savePreference({
      datasetId: dsId, caseId: 'c1', leftRunId: baseRun.id, rightRunId: candRun.id,
      winner: 'right', blind: true, source: 'llm', judgeModel: 'local/qwen',
    });

    const cmp = (await req(app, 'POST', '/comparisons', { baselineRunId: baseRun.id, candidateRunId: candRun.id })).data as { id: string };
    // Removed legacy blind endpoints must return 404.
    assert.equal((await req(app, 'GET', `/comparisons/${cmp.id}/blind-queue`)).status, 404);
    assert.equal((await req(app, 'POST', '/ab/blind-pair', { leftRunId: baseRun.id, rightRunId: candRun.id, caseId: 'c1' })).status, 404);
    assert.equal((await req(app, 'POST', '/ab/blind-vote', { pairToken: 'bp_1', winner: 'a' })).status, 404);

    // Arena next returns one blind pair with zero identity or objective-stat leakage on wire.
    const nextRes = await req(app, 'POST', '/arena/next', { comparisonId: cmp.id, sessionKey: 'sess-1' });
    assert.equal(nextRes.status, 200);
    const pair = nextRes.data as BlindPair;
    assert.equal(pair.exhausted, false);
    assert.ok(pair.pairToken?.startsWith('ap_'));
    assert.equal(pair.progress.eligiblePairs, 2);
    assert.equal(pair.progress.votedPairs, 0);

    const metaOnly = JSON.stringify({
      pairToken: pair.pairToken, datasetId: pair.datasetId, caseId: pair.caseId,
      sideA: { position: pair.sideA?.position, kind: pair.sideA?.artifact.kind, previewUrl: pair.sideA?.artifact.previewUrl, sourceUrl: pair.sideA?.artifact.sourceUrl },
      sideB: { position: pair.sideB?.position, kind: pair.sideB?.artifact.kind, previewUrl: pair.sideB?.artifact.previewUrl, sourceUrl: pair.sideB?.artifact.sourceUrl },
    });
    for (const secret of [baseRun.id, candRun.id, 'secret-base-alpha', 'secret-cand-beta', 'local/qwen', 'local/flash', 'eval:']) {
      assert.equal(metaOnly.includes(secret), false, `wire metadata leaked ${secret}`);
    }

    // flips[0] = true (swapped: A = candRun, B = baseRun). Voting score -0.5 leans A (candRun).
    const vote1 = await req(app, 'POST', `/arena/${pair.pairToken}/vote`, { score: -0.5, why: 'clearer', tags: ['clearer'] });
    assert.equal(vote1.status, 200);
    const reveal1 = vote1.data as PostVoteReveal;
    assert.equal(reveal1.score, -0.5);
    assert.equal(reveal1.derivedWinner, 'a');
    assert.equal(reveal1.sideA.runId, candRun.id);
    assert.equal(reveal1.sideA.modelId, 'local/flash');
    assert.equal(reveal1.sideB.runId, baseRun.id);
    assert.equal(reveal1.sideB.modelId, 'local/qwen');
    assert.equal(reveal1.sideA.stats.passed, true);
    assert.equal(reveal1.progress.votedPairs, 1);

    // Consumed pairToken returns 410 Gone on second vote.
    const dup = await req(app, 'POST', `/arena/${pair.pairToken}/vote`, { score: 0.5 });
    assert.equal(dup.status, 410);

    // Invalid score returns 422 Problem JSON.
    const next2 = (await req(app, 'POST', '/arena/next', { comparisonId: cmp.id })).data as BlindPair;
    const badVote = await req(app, 'POST', `/arena/${next2.pairToken}/vote`, { score: 2 });
    assert.equal(badVote.status, 422);

    // Existing POST /preferences continues to work with winner and/or score.
    const legacy = await req(app, 'POST', '/preferences', {
      datasetId: dsId, caseId: 'c2', leftRunId: baseRun.id, rightRunId: candRun.id, winner: 'tie', blind: false,
    });
    assert.equal(legacy.status, 201);
    assert.equal(legacy.data.winner, 'tie');
  } finally {
    await app.stop();
  }
});
