import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import { computeAgreement } from '../src/index.ts';
import type { AbJudgeJob, AbPreference, AgreementReport, ComparisonReport, EvalMatrix, EvalRun } from '../src/types.ts';
import { BASE_METRICS, createEvalHarness, evalReq, seedAgentDataset, verdictMsg } from './helpers.ts';

const h = createEvalHarness();
afterEach(() => h.cleanup());

const pref = (over: Partial<AbPreference> & { caseId: string; winner: AbPreference['winner'] }): AbPreference => ({
  id: `p_${over.caseId}_${over.source ?? 'human'}_${over.judgeModel ?? ''}`,
  datasetId: 'ds1', leftRunId: 'r1', rightRunId: 'r2', blind: true, source: 'human', createdAt: '2026-12-01T00:00:00Z',
  ...over,
});

test('computeAgreement handles empty/unpaired inputs, perfect kappa=1, chance kappa=0, constant 1-pe=0, and orientation flips', () => {
  const empty = computeAgreement([]);
  assert.deepEqual([empty.pairedCount, empty.humanCount, empty.llmCount, empty.observedAgreement, empty.expectedAgreement, empty.kappa, empty.byJudge], [0, 0, 0, null, null, null, {}]);

  const noOverlap = computeAgreement([
    pref({ caseId: 'c1', winner: 'left', source: 'human' }),
    pref({ caseId: 'c2', winner: 'left', source: 'llm', judgeModel: 'local/qwen' }),
  ]);
  assert.deepEqual([noOverlap.pairedCount, noOverlap.humanCount, noOverlap.llmCount, noOverlap.kappa], [0, 1, 1, null]);

  const perfect = computeAgreement([
    pref({ caseId: 'c1', winner: 'left', source: 'human' }),
    pref({ caseId: 'c1', leftRunId: 'r2', rightRunId: 'r1', winner: 'right', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c2', winner: 'right', source: 'human' }),
    pref({ caseId: 'c2', leftRunId: 'r2', rightRunId: 'r1', winner: 'left', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c3', winner: 'tie', source: 'human' }),
    pref({ caseId: 'c3', leftRunId: 'r2', rightRunId: 'r1', winner: 'tie', source: 'llm', judgeModel: 'local/j1' }),
  ]);
  assert.deepEqual([perfect.pairedCount, perfect.observedAgreement, perfect.kappa, perfect.byJudge['local/j1']?.kappa], [3, 1, 1, 1]);
  assert.deepEqual(perfect.confusionMatrix, { left: { left: 1, right: 0, tie: 0 }, right: { left: 0, right: 1, tie: 0 }, tie: { left: 0, right: 0, tie: 1 } });

  const chance = computeAgreement([
    pref({ caseId: 'c1', winner: 'left' }), pref({ caseId: 'c1', winner: 'left', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c2', winner: 'left' }), pref({ caseId: 'c2', winner: 'right', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c3', winner: 'right' }), pref({ caseId: 'c3', winner: 'left', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c4', winner: 'right' }), pref({ caseId: 'c4', winner: 'right', source: 'llm', judgeModel: 'local/j1' }),
  ]);
  assert.deepEqual([chance.pairedCount, chance.observedAgreement, chance.expectedAgreement, chance.kappa], [4, 0.5, 0.5, 0]);

  const degenerate = computeAgreement([
    pref({ caseId: 'c1', winner: 'left' }), pref({ caseId: 'c1', winner: 'left', source: 'llm', judgeModel: 'local/j1' }),
    pref({ caseId: 'c2', winner: 'left' }), pref({ caseId: 'c2', winner: 'left', source: 'llm', judgeModel: 'local/j1' }),
  ]);
  assert.deepEqual([degenerate.observedAgreement, degenerate.expectedAgreement, degenerate.kappa], [1, 1, null]);

  const multi = computeAgreement([
    pref({ caseId: 'c1', winner: 'left' }), pref({ caseId: 'c2', winner: 'right' }),
    pref({ caseId: 'c1', winner: 'left', source: 'llm', judgeModel: 'local/good' }),
    pref({ caseId: 'c2', winner: 'right', source: 'llm', judgeModel: 'local/good' }),
    pref({ caseId: 'c1', winner: 'right', source: 'llm', judgeModel: 'local/bad' }),
    pref({ caseId: 'c2', winner: 'left', source: 'llm', judgeModel: 'local/bad' }),
  ]);
  assert.deepEqual([multi.byJudge['local/good']?.kappa, multi.byJudge['local/bad']?.kappa, multi.pairedCount, multi.observedAgreement], [1, -1, 4, 0.5]);

  // Historical human votes saved with default 'prose' modality inherit specific LLM modalities (e.g. 'code'), while explicit non-prose human modalities win.
  const modResolved = computeAgreement([
    pref({ caseId: 'rev1', winner: 'left', modality: 'prose' }),
    pref({ caseId: 'rev1', winner: 'left', source: 'llm', judgeModel: 'local/j1', modality: 'code' }),
    pref({ caseId: 'ui1', winner: 'right', modality: 'ui' }),
    pref({ caseId: 'ui1', winner: 'right', source: 'llm', judgeModel: 'local/j1', modality: 'prose' }),
  ]);
  assert.deepEqual(modResolved.byModality.map((m) => [m.modality, m.metrics.pairedCount]), [['code', 1], ['ui', 1]]);

  // Disagreements surface reason chips in humanWhy even when free-text why is null, and combine why + tags cleanly.
  const tagDisagreements = computeAgreement([
    pref({ caseId: 'tag-only', winner: 'left', why: null, tags: ['Less clutter', 'Better layout'], modality: 'ui' }),
    pref({ caseId: 'tag-only', winner: 'right', source: 'llm', judgeModel: 'local/j1', why: 'Right had more detail', modality: 'ui' }),
    pref({ caseId: 'why-and-tag', winner: 'left', why: 'Cleaner card', tags: ['Clearer hierarchy'], modality: 'ui' }),
    pref({ caseId: 'why-and-tag', winner: 'right', source: 'llm', judgeModel: 'local/j1', why: 'Right was longer', modality: 'ui' }),
  ]);
  const byCase = new Map(tagDisagreements.disagreements?.map((d) => [d.caseId, d.humanWhy]));
  assert.equal(byCase.get('tag-only'), 'Less clutter, Better layout');
  assert.equal(byCase.get('why-and-tag'), 'Cleaner card — Clearer hierarchy');
});

test('GET /comparisons/:id/agreement and GET /agreement compute Cohen kappa with orientation normalization', async () => {
  const app = h.app({}, { executeTrial: async () => ({ passed: true, metrics: BASE_METRICS }) });
  const ds = await seedAgentDataset(app, 'agree-ds', ['c1', 'c2', 'c3']);
  const r1 = (await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'base', subject: { track: 'agent', agent: 'reviewer' } })).data;
  const r2 = (await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'cand', subject: { track: 'agent', agent: 'reviewer' } })).data;
  await app.waitIdle();

  for (const [caseId, hw, lw] of [['c1', 'left', 'right'], ['c2', 'right', 'left'], ['c3', 'tie', 'tie']] as const) {
    app.store.savePreference({ datasetId: ds.id, caseId, leftRunId: r1.id, rightRunId: r2.id, winner: hw, blind: true, source: 'human' });
    app.store.savePreference({ datasetId: ds.id, caseId, leftRunId: r2.id, rightRunId: r1.id, winner: lw, blind: true, source: 'llm', judgeModel: 'local/qwen' });
  }

  const cmp = (await evalReq<ComparisonReport>(app, 'POST', '/comparisons', { baselineRunId: r1.id, candidateRunId: r2.id })).data;
  const cmpAg = await evalReq<AgreementReport & { comparisonId: string; leftRunId: string; rightRunId: string }>(app, 'GET', `/comparisons/${cmp.id}/agreement`);
  assert.equal(cmpAg.status, 200);
  const body = cmpAg.data;
  assert.deepEqual([body.comparisonId, body.leftRunId, body.rightRunId, body.pairedCount, body.observedAgreement, body.kappa], [cmp.id, r1.id, r2.id, 3, 1, 1]);
  assert.deepEqual([body.confusionMatrix.left.left, body.confusionMatrix.right.right, body.confusionMatrix.tie.tie, body.byJudge['local/qwen']?.kappa], [1, 1, 1, 1]);
  assert.equal((await evalReq(app, 'GET', '/comparisons/nope/agreement')).status, 404);

  const filtered = await evalReq<AgreementReport>(app, 'GET', `/agreement?datasetId=${ds.id}&leftRunId=${r1.id}&rightRunId=${r2.id}`);
  assert.deepEqual([filtered.status, filtered.data.kappa], [200, 1]);
  const all = await evalReq<AgreementReport>(app, 'GET', '/agreement');
  assert.deepEqual([all.status, all.data.pairedCount], [200, 3]);
});

test('POST /ab supports Prefer: respond-async and ?async=true with 202 Location/Retry-After, job polling, failures, and sync 201 default', async () => {
  const outputs: Record<string, string> = {};
  let judgeCalls = 0;
  let releaseSecondPass!: () => void;
  const _gate = new Promise<void>((r) => { releaseSecondPass = r; });

  const faux = fauxProvider({ models: [{ id: 'judge-1' }] });
  faux.setResponses([['B', 'B better'], ['A', 'A better'], ['B', 'B better'], ['A', 'A better'], ['TIE', 'tie'], ['TIE', 'tie']].map(([w, r]) => () => (judgeCalls++, verdictMsg(w as 'A' | 'B' | 'TIE', r!))));
  const models = createModels();
  models.setProvider(faux.provider);
  const jm = faux.getModel();

  let gated = false;
  const app = h.app({}, {
    models,
    readAbOutput: async (key) => (gated && (await _gate), outputs[key]),
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = `Output of ${run.name} on ${trial.caseId}`;
      return { sessionKey: key, passed: true, metrics: BASE_METRICS };
    },
  });

  const ds = await seedAgentDataset(app, 'ab-async-ds', ['c1']);
  const r1 = (await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'left', subject: { track: 'agent', agent: 'reviewer' } })).data;
  const r2 = (await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'right', subject: { track: 'agent', agent: 'reviewer' } })).data;
  await app.waitIdle();

  const abPayload = { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: jm.provider, modelId: jm.id } };
  const syncRes = await evalReq(app, 'POST', '/ab', abPayload);
  assert.deepEqual([syncRes.status, syncRes.data.evaluated, syncRes.data.winsRight], [201, 1, 1]);

  gated = true;
  const asyncRes = await evalReq<AbJudgeJob>(app, 'POST', '/ab', abPayload, { prefer: 'respond-async' });
  const loc = asyncRes.headers.get('location')!;
  assert.equal(asyncRes.status, 202);
  assert.ok(loc.startsWith('/ab/jobs/abjob_'));
  assert.deepEqual([asyncRes.headers.get('retry-after'), asyncRes.data.status], ['2', 'running']);

  const running = await evalReq<AbJudgeJob>(app, 'GET', loc);
  assert.deepEqual([running.status, running.data.status, running.headers.get('retry-after')], [200, 'running', '2']);

  releaseSecondPass();
  await app.waitIdle();

  const done = (await evalReq<AbJudgeJob>(app, 'GET', loc)).data;
  assert.deepEqual([done.status, done.progress.completed, done.progress.evaluated, done.result?.winsRight, Boolean(done.finishedAt)], ['succeeded', 1, 1, 1, true]);

  gated = false;
  const qsAsync = await evalReq<AbJudgeJob>(app, 'POST', '/ab?async=true', abPayload);
  assert.equal(qsAsync.status, 202);
  await app.waitIdle();
  const qsDone = (await evalReq<AbJudgeJob>(app, 'GET', qsAsync.headers.get('location')!)).data;
  assert.deepEqual([qsDone.status, qsDone.result?.ties, judgeCalls], ['succeeded', 1, 6]);

  const badJobRes = await evalReq<AbJudgeJob>(app, 'POST', '/ab?async=true', { leftRunId: r1.id, rightRunId: r2.id, judgeModel: { provider: 'local', modelId: 'missing-model' } });
  assert.equal(badJobRes.status, 202);
  await app.waitIdle();
  const badJob = (await evalReq<AbJudgeJob>(app, 'GET', badJobRes.headers.get('location')!)).data;
  assert.equal(badJob.status, 'failed');
  assert.match(badJob.error ?? '', /not available/);
  assert.equal((await evalReq(app, 'GET', '/ab/jobs/missing')).status, 404);
});

test('Idempotency-Key replays identical POST /runs, POST /matrix, and POST /ab payloads with Idempotency-Replayed and rejects mismatches with 409', async () => {
  const outputs: Record<string, string> = {};
  let llmCalls = 0;
  const faux = fauxProvider({ models: [{ id: 'judge-1' }] });
  faux.setResponses([['B', 'better'], ['A', 'better'], ['TIE', 'tie'], ['TIE', 'tie']].map(([w, r]) => () => (llmCalls++, verdictMsg(w as 'A' | 'B' | 'TIE', r!))));
  const models = createModels();
  models.setProvider(faux.provider);
  const jm = faux.getModel();

  const app = h.app({}, {
    models,
    readAbOutput: async (k) => outputs[k],
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = `out:${run.name}`;
      return { sessionKey: key, passed: true, metrics: BASE_METRICS };
    },
  });
  const ds = await seedAgentDataset(app, 'idem-ds', ['c1']);

  const run1 = await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'run-a', subject: { track: 'agent', agent: 'reviewer' } }, { 'idempotency-key': 'k-run-1' });
  assert.deepEqual([run1.status, run1.headers.get('idempotency-replayed')], [201, null]);

  const run1Replay = await evalReq<EvalRun>(app, 'POST', '/runs', { name: 'run-a', subject: { agent: 'reviewer', track: 'agent' }, datasetId: ds.id, track: 'agent' }, { 'idempotency-key': 'k-run-1' });
  assert.deepEqual([run1Replay.status, run1Replay.headers.get('idempotency-replayed'), run1Replay.data.id, app.store.listRuns().length], [201, 'true', run1.data.id, 1]);

  const run1Conflict = await evalReq(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'run-different', subject: { track: 'agent', agent: 'reviewer' } }, { 'idempotency-key': 'k-run-1' });
  assert.equal(run1Conflict.status, 409);
  assert.match(run1Conflict.contentType, /application\/problem\+json/);
  assert.equal((await evalReq(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'x', subject: { track: 'agent', agent: 'reviewer' } }, { 'idempotency-key': '   ' })).status, 400);

  const matBody = { track: 'agent', datasetId: ds.id, namePrefix: 'mat', arms: [{ label: 'a', subject: { track: 'agent', agent: 'reviewer' } }, { label: 'b', subject: { track: 'agent', agent: 'reviewer' } }] };
  const mat1 = await evalReq<EvalMatrix>(app, 'POST', '/matrix', matBody, { 'idempotency-key': 'k-mat-1' });
  const matReplay = await evalReq<EvalMatrix>(app, 'POST', '/matrix', matBody, { 'idempotency-key': 'k-mat-1' });
  assert.deepEqual([mat1.status, matReplay.status, matReplay.headers.get('idempotency-replayed'), matReplay.data.matrixId, app.store.listMatrices().length], [201, 201, 'true', mat1.data.matrixId, 1]);
  assert.equal((await evalReq(app, 'POST', '/matrix', { ...matBody, namePrefix: 'other' }, { 'idempotency-key': 'k-mat-1' })).status, 409);

  await app.waitIdle();
  const [leftRun, rightRun] = mat1.data.runs;
  const abBody = { leftRunId: leftRun!.id, rightRunId: rightRun!.id, judgeModel: { provider: jm.provider, modelId: jm.id } };

  const abSync1 = await evalReq(app, 'POST', '/ab', abBody, { 'idempotency-key': 'k-ab-sync' });
  const abSyncReplay = await evalReq(app, 'POST', '/ab', abBody, { 'idempotency-key': 'k-ab-sync' });
  assert.deepEqual([abSync1.status, abSyncReplay.status, abSyncReplay.headers.get('idempotency-replayed'), llmCalls], [201, 201, 'true', 2]);
  assert.deepEqual(abSyncReplay.data, abSync1.data);
  assert.equal((await evalReq(app, 'POST', '/ab?async=true', abBody, { 'idempotency-key': 'k-ab-sync' })).status, 409);

  const abAsync1 = await evalReq(app, 'POST', '/ab', abBody, { prefer: 'respond-async', 'idempotency-key': 'k-ab-async' });
  const abAsyncReplay = await evalReq(app, 'POST', '/ab', abBody, { prefer: 'respond-async', 'idempotency-key': 'k-ab-async' });
  assert.deepEqual([abAsync1.status, abAsyncReplay.status, abAsyncReplay.headers.get('idempotency-replayed'), abAsyncReplay.headers.get('location'), abAsyncReplay.headers.get('retry-after')], [202, 202, 'true', abAsync1.headers.get('location'), '2']);
  await app.waitIdle();
  assert.equal(llmCalls, 4);
});

test('cursor pagination works across GET /datasets, /runs, /comparisons, and /preferences while preserving full arrays when omitted', async () => {
  let tick = 0;
  const fixedTimes = ['2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z'];
  const app = h.app({}, {
    now: () => new Date(fixedTimes[Math.min(tick++, fixedTimes.length - 1)]!),
    executeTrial: async () => ({ passed: true, metrics: BASE_METRICS }),
  });

  const d1 = await seedAgentDataset(app, 'alpha-ds', ['c1', 'c2', 'c3', 'c4', 'c5']);
  for (const name of ['beta-ds', 'gamma-ds', 'delta-ds']) await seedAgentDataset(app, name, ['c1']);

  const createdRuns: EvalRun[] = [];
  for (let i = 0; i < 5; i++) {
    createdRuns.push((await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: d1.id, name: `r-${i}`, subject: { track: 'agent', agent: 'reviewer' } })).data);
  }
  await app.waitIdle();

  for (let i = 1; i <= 3; i++) await evalReq(app, 'POST', '/comparisons', { baselineRunId: createdRuns[0]!.id, candidateRunId: createdRuns[i]!.id });
  for (const cid of ['c1', 'c2', 'c3', 'c4', 'c5']) {
    await evalReq(app, 'POST', '/preferences', { leftRunId: createdRuns[0]!.id, rightRunId: createdRuns[1]!.id, caseId: cid, winner: 'right', blind: true });
  }

  for (const [path, field, wantCount] of [['/datasets', 'datasets', 4], ['/runs', 'runs', 5], ['/comparisons', 'comparisons', 3], ['/preferences', 'preferences', 5]] as const) {
    const full = await evalReq(app, 'GET', path);
    assert.deepEqual([full.status, 'nextCursor' in full.data, (full.data[field] as Array<{ id: string }>).length], [200, false, wantCount], path);
    const paged: Array<{ id: string }> = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 20; pages++) {
      const r: { status: number; data: Record<string, unknown> } = await evalReq(app, 'GET', `${path}?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      assert.equal(r.status, 200);
      paged.push(...(r.data[field] as Array<{ id: string }>));
      cursor = r.data.nextCursor as string | null;
      if (cursor === null) break;
    }
    assert.deepEqual(paged.map((x) => x.id), (full.data[field] as Array<{ id: string }>).map((x) => x.id), path);
  }

  for (const q of ['limit=0', 'limit=201', 'limit=abc', 'cursor=not-valid-cursor']) {
    assert.equal((await evalReq(app, 'GET', `/runs?${q}`)).status, 400, q);
  }
});

test('GET /agreement enriches disagreements with run models and case titles and bounds ?disagreementLimit=', async () => {
  const app = h.app({}, { executeTrial: async () => ({ passed: true, metrics: BASE_METRICS }) });
  const ds = (await evalReq<{ id: string }>(app, 'POST', '/datasets', { name: 'enrich-ds', track: 'agent', description: '' })).data;
  for (let i = 1; i <= 25; i++) {
    const id = `c${String(i).padStart(2, '0')}`;
    await evalReq(app, 'POST', `/datasets/${ds.id}/cases`, {
      id, title: `Case Title ${i}`, tags: [], body: { agentKind: 'reviewer', inputs: [`Prompt ${i}`], fixture: { docs: {} } },
    });
  }
  await evalReq(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });

  const rA = (await evalReq<EvalRun>(app, 'POST', '/runs', {
    track: 'agent', datasetId: ds.id, name: 'run-alpha',
    subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'model-alpha' } },
  })).data;
  const rB = (await evalReq<EvalRun>(app, 'POST', '/runs', {
    track: 'agent', datasetId: ds.id, name: 'run-beta',
    subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'model-beta' } },
  })).data;
  await app.waitIdle();

  const [canonLeft, canonRight] = rA.id < rB.id ? [rA, rB] : [rB, rA];
  const [leftModel, rightModel] = rA.id < rB.id ? ['local/model-alpha', 'local/model-beta'] : ['local/model-beta', 'local/model-alpha'];

  for (let i = 1; i <= 25; i++) {
    const caseId = `c${String(i).padStart(2, '0')}`;
    // Store human votes with reversed run order on odd cases to verify canonical left/right alignment.
    const reversed = i % 2 === 1;
    app.store.savePreference({
      datasetId: ds.id, caseId,
      leftRunId: reversed ? canonRight.id : canonLeft.id,
      rightRunId: reversed ? canonLeft.id : canonRight.id,
      winner: reversed ? 'right' : 'left',
      why: `Human preferred ${leftModel} on ${caseId}`,
      modality: i <= 12 ? 'ui' : 'code', blind: true, source: 'human',
    });
    app.store.savePreference({
      datasetId: ds.id, caseId,
      leftRunId: canonLeft.id, rightRunId: canonRight.id,
      winner: 'right',
      why: `Judge preferred ${rightModel}`,
      modality: i <= 12 ? 'ui' : 'code', blind: true, source: 'llm', judgeModel: 'local/judge-1',
    });
  }

  const def = await evalReq<AgreementReport>(app, 'GET', `/agreement?datasetId=${ds.id}`);
  assert.equal(def.status, 200);
  assert.equal(def.data.disagreements?.length, 20);
  const first = def.data.disagreements![0]!;
  assert.deepEqual(
    [first.leftRunId, first.rightRunId, first.leftModel, first.rightModel, first.humanWinner, first.judgeWinner],
    [canonLeft.id, canonRight.id, leftModel, rightModel, 'left', 'right'],
  );
  assert.match(first.caseTitle ?? '', /^Case Title \d+$/);
  assert.equal(first.judgeReason, `Judge preferred ${rightModel}`);

  const limited = await evalReq<AgreementReport>(app, 'GET', `/agreement?datasetId=${ds.id}&disagreementLimit=3`);
  assert.deepEqual([limited.status, limited.data.disagreements?.length], [200, 3]);

  const max25 = await evalReq<AgreementReport>(app, 'GET', `/agreement?datasetId=${ds.id}&disagreementLimit=50`);
  assert.deepEqual([max25.status, max25.data.disagreements?.length], [200, 25]);

  for (const bad of ['0', '-1', '51', 'abc', '2.5']) {
    assert.equal((await evalReq(app, 'GET', `/agreement?disagreementLimit=${bad}`)).status, 422, bad);
  }
});

test('GET /agreement?modality= backfills legacy null human modalities before filtering and matches byModality counts', async () => {
  const app = h.app({}, { executeTrial: async () => ({ passed: true, metrics: BASE_METRICS }) });
  const ds = await seedAgentDataset(app, 'mod-backfill-ds', ['rev-1', 'rev-2', 'ui-1']);
  const r1 = (await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'base', subject: { track: 'agent', agent: 'reviewer' } })).data;
  const r2 = (await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'cand', subject: { track: 'agent', agent: 'reviewer' } })).data;
  await app.waitIdle();

  // Human votes saved without modality (NULL in SQLite) paired with LLM votes carrying specific modalities.
  for (const [caseId, mod] of [['rev-1', 'code'], ['rev-2', 'code'], ['ui-1', 'ui']] as const) {
    app.store.savePreference({ datasetId: ds.id, caseId, leftRunId: r1.id, rightRunId: r2.id, winner: 'left', blind: true, source: 'human' });
    app.store.savePreference({ datasetId: ds.id, caseId, leftRunId: r1.id, rightRunId: r2.id, winner: 'left', blind: true, source: 'llm', judgeModel: 'local/qwen', modality: mod });
  }

  const all = (await evalReq<AgreementReport>(app, 'GET', `/agreement?datasetId=${ds.id}`)).data;
  const codeBucket = all.byModality.find((m) => m.modality === 'code');
  assert.equal(codeBucket?.metrics.pairedCount, 2);

  const codeOnly = (await evalReq<AgreementReport>(app, 'GET', `/agreement?datasetId=${ds.id}&modality=code`)).data;
  assert.deepEqual([codeOnly.pairedCount, codeOnly.humanCount, codeOnly.llmCount, codeOnly.observedAgreement], [2, 2, 2, 1]);
  assert.deepEqual(codeOnly.byModality.map((m) => [m.modality, m.metrics.pairedCount]), [['code', 2]]);

  const uiOnly = (await evalReq<AgreementReport>(app, 'GET', `/agreement?datasetId=${ds.id}&modality=ui`)).data;
  assert.deepEqual([uiOnly.pairedCount, uiOnly.humanCount, uiOnly.llmCount], [1, 1, 1]);
});

test('computeAgreement resolves humanCount deterministically under conflicting judge modalities regardless of input order', () => {
  const human = pref({ caseId: 'c1', winner: 'left', modality: 'prose' });
  const judgeCode = pref({ caseId: 'c1', winner: 'left', source: 'llm', judgeModel: 'local/j-code', modality: 'code' });
  const judgeUi = pref({ caseId: 'c1', winner: 'right', source: 'llm', judgeModel: 'local/j-ui', modality: 'ui' });

  const orderA = [human, judgeCode, judgeUi];
  const orderB = [human, judgeUi, judgeCode];

  for (const modality of ['code', 'ui'] as const) {
    const a = computeAgreement(orderA, { modality });
    const b = computeAgreement(orderB, { modality });
    assert.deepEqual([a.humanCount, a.pairedCount, a.llmCount], [1, 1, 1], modality);
    assert.deepEqual([b.humanCount, b.pairedCount, b.llmCount], [a.humanCount, a.pairedCount, a.llmCount], modality);
    assert.ok(a.pairedCount <= a.humanCount, modality);
  }

  const proseA = computeAgreement(orderA, { modality: 'prose' });
  const proseB = computeAgreement(orderB, { modality: 'prose' });
  assert.deepEqual([proseA.humanCount, proseA.pairedCount], [0, 0]);
  assert.deepEqual([proseB.humanCount, proseB.pairedCount], [0, 0]);
});
