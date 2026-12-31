import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import { computeBradleyTerryRatings, deriveArenaWinner } from '../src/index.ts';
import type {
  AbJudgeJob, ABVerdict, AgreementReport, ArenaStats, BaselineRefreshJob,
  BlindPair, EvalRun, LeaderboardSummary, PostVoteReveal, TasteProfile,
  TasteProfileRefreshJob, TasteTrait,
} from '../src/types.ts';
import { attachClassifierStub, createEvalHarness, evalReq, mkMetrics, seedAgentDataset, seedDatasetAndSuite, verdictMsg } from './helpers.ts';

const h = createEvalHarness();
afterEach(() => h.cleanup());

const ARENA_DEPLOYMENT = { providers: { local: { models: { 'qwen-a': {}, 'qwen-b': {}, 'qwen-embed': {} } }, clef: { models: { 'clef-v1': {} } } } } as never;
const ARENA_METRICS = mkMetrics({ wallMs: 1200, activeMs: 1000, turns: 2, requestsByModel: { m: 2 }, tokens: { input: 200, cacheRead: 800, cacheWrite: 0, output: 100, reasoning: 0 }, estimatedCostUsd: 0.004 });

async function runPair(
  app: ReturnType<typeof h.app>,
  datasetId: string,
  arms: Array<{ name: string; modelId: string; agent?: string }>,
  extra: { suiteId?: string; datasetVersion?: number } = {},
) {
  const runs: EvalRun[] = [];
  for (const a of arms) {
    runs.push((await evalReq<EvalRun>(app, 'POST', '/runs', {
      track: 'agent', datasetId, ...extra, name: a.name,
      subject: { track: 'agent', agent: a.agent ?? 'reviewer', model: { provider: 'local', modelId: a.modelId } },
    })).data);
  }
  await app.waitIdle();
  return runs;
}

test('Bradley-Terry ratings center around 1500 with CIs and enforce min 5 human votes provisional rule', () => {
  assert.deepEqual([-0.24, 0.24, -0.25, 0.25].map(deriveArenaWinner), ['tie', 'tie', 'a', 'b']);
  const ratings = computeBradleyTerryRatings([
    ...Array.from({ length: 6 }, () => ({ modelA: 'alpha', modelB: 'beta', score: -0.75 })),
    ...Array.from({ length: 2 }, () => ({ modelA: 'alpha', modelB: 'gamma', score: -0.5 })),
  ], 5);
  const [alpha, beta, gamma] = ['alpha', 'beta', 'gamma'].map((k) => ratings.get(k)!);
  assert.deepEqual([alpha!.provisional, beta!.provisional, gamma!.provisional, gamma!.rating, gamma!.ratingCi], [false, false, true, null, null]);
  assert.ok(alpha!.rating! > beta!.rating!);
  assert.ok(alpha!.ratingCi && alpha!.ratingCi.low < alpha!.rating! && alpha!.ratingCi.high > alpha!.rating!);
});

test('Arena blind UI artifacts serve token-scoped CSP previews/source, expire/410 on vote, support skip and Idempotency-Key', async () => {
  let clock = Date.parse('2026-12-24T00:00:00Z');
  const outputs: Record<string, string> = {};
  const app = h.app({ deployment: ARENA_DEPLOYMENT }, {
    now: () => new Date(clock),
    blindCoinFlip: () => false,
    readAbOutput: async (k) => outputs[k],
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = `<!doctype html><html><head><title>UI</title></head><body><h1>${run.name}</h1></body></html>`;
      return { sessionKey: key, passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 0.92, regraded: false }, metrics: ARENA_METRICS };
    },
  });

  const { ds, suite } = await seedDatasetAndSuite(app, 'ui-ds', ['ui-1', 'ui-2'], ['ui']);
  await runPair(app, ds.id, [{ name: 'run-a', modelId: 'qwen-a', agent: 'designer' }, { name: 'run-b', modelId: 'qwen-b', agent: 'designer' }], { suiteId: suite.id });

  const first = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { suiteId: suite.id, sessionKey: 's1' })).data;
  assert.deepEqual([first.exhausted, first.sideA?.artifact.renderModality, first.sideA?.artifact.content], [false, 'html', null]);
  assert.ok(first.sideA?.artifact.previewUrl?.includes(first.pairToken!) && !first.sideA?.artifact.previewUrl?.includes('eval:'));

  const prevJson = await evalReq(app, 'GET', `/arena/${first.pairToken}/sides/a/preview`);
  assert.deepEqual([prevJson.status, prevJson.data.renderModality], [200, 'html']);
  assert.match(prevJson.headers.get('content-security-policy') ?? '', /default-src 'none'/);

  const prevRaw = await evalReq<string>(app, 'GET', `/arena/${first.pairToken}/sides/a/preview?raw=1&theme=dark`);
  assert.equal(prevRaw.status, 200);
  assert.match(prevRaw.contentType, /text\/html/);
  assert.match(prevRaw.data, /data-theme="dark"/);

  const srcJson = await evalReq<{ content: string }>(app, 'GET', `/arena/${first.pairToken}/sides/a/source`);
  assert.equal(srcJson.status, 200);
  assert.match(srcJson.data.content, /<h1>/);

  const skipped = await evalReq(app, 'POST', `/arena/${first.pairToken}/skip`, { sessionKey: 's1' });
  assert.deepEqual([skipped.status, skipped.data.skipped], [200, true]);
  const second = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { suiteId: suite.id, sessionKey: 's1' })).data;
  assert.notEqual(second.caseId, first.caseId);

  const votePayload = { score: 0.2, why: 'both calm', tags: ['Calm style'] };
  const voteRes = await evalReq<PostVoteReveal>(app, 'POST', `/arena/${second.pairToken}/vote`, votePayload, { 'idempotency-key': 'vote-k1' });
  const reveal = voteRes.data;
  assert.deepEqual([voteRes.status, reveal.score, reveal.derivedWinner, reveal.sideA.stats.passed, reveal.sideA.stats.cacheHitRate], [200, 0.2, 'tie', true, 0.8]);

  const replay = await evalReq<PostVoteReveal>(app, 'POST', `/arena/${second.pairToken}/vote`, votePayload, { 'idempotency-key': 'vote-k1' });
  assert.deepEqual([replay.status, replay.headers.get('idempotency-replayed'), replay.data.preferenceId], [200, 'true', reveal.preferenceId]);

  assert.equal((await evalReq(app, 'GET', `/arena/${second.pairToken}/sides/a/preview`)).status, 410);
  assert.equal((await evalReq(app, 'GET', `/arena/${second.pairToken}/sides/a/source`)).status, 410);
  assert.equal((await evalReq(app, 'POST', `/arena/${second.pairToken}/vote`, { score: 0.5 })).status, 410);

  clock += 31 * 60_000;
  assert.equal((await evalReq(app, 'POST', `/arena/${first.pairToken}/vote`, { score: -0.5 })).status, 410);

  const stats = (await evalReq<ArenaStats>(app, 'GET', `/arena/stats?suiteId=${suite.id}`)).data;
  assert.deepEqual([stats.totalVotes, stats.distribution.tie, stats.votesByModality.ui], [1, 1, 1]);
});

test('Living Taste Profile versions traits immutably, preserves pinned/manual traits across refresh, and auto-refreshes at threshold', async () => {
  let clock = Date.parse('2026-12-24T01:00:00Z');
  let synthCalls = 0;
  const app = h.app({ deployment: ARENA_DEPLOYMENT }, {
    now: () => new Date((clock += 1000)),
    tasteAutoRefreshThreshold: 2,
    synthesizeTasteProfile: async ({ humanVotes }) => (synthCalls++, {
      guidance: `Synthesized from ${humanVotes.length} votes`,
      traits: [{ text: 'Prefer direct opening sentence', modalities: ['prose'], importance: 'high', evidenceVoteIds: humanVotes.map((v) => v.id) }],
    }),
    readAbOutput: async (k) => `Answer text for ${k}`,
    executeTrial: async (run, trial) => ({ sessionKey: `eval:${run.id}:${trial.caseId}:0`, passed: true, metrics: ARENA_METRICS }),
  });

  const { ds, suite } = await seedDatasetAndSuite(app, 'taste-ds', ['c1', 'c2']);
  await runPair(app, ds.id, [{ name: 'ra', modelId: 'qwen-a', agent: 'writer' }, { name: 'rb', modelId: 'qwen-b', agent: 'writer' }], { suiteId: suite.id });
  assert.equal((await evalReq(app, 'GET', `/taste-profile?scope=suite&suiteId=${suite.id}`)).status, 404);

  const created = (await evalReq<TasteTrait>(app, 'POST', '/taste-profile/traits', { text: 'Never pad status updates', modalities: ['prose'], pinned: true, importance: 'high' })).data;
  assert.deepEqual([created.pinned, created.origin], [true, 'manual']);

  for (let i = 0; i < 2; i++) {
    const p = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { suiteId: suite.id })).data;
    await evalReq(app, 'POST', `/arena/${p.pairToken}/vote`, { score: 0.75, why: 'direct opening', tags: ['Clearer'] });
  }
  await app.waitIdle();
  assert.equal(synthCalls, 1);

  const profile = (await evalReq<TasteProfile>(app, 'GET', '/taste-profile')).data;
  assert.deepEqual([profile.status, profile.pendingVoteCount, profile.basedOnVoteCount], ['fresh', 0, 2]);
  assert.ok(profile.traits.some((t) => t.id === created.id && t.pinned));
  const synthTrait = profile.traits.find((t) => t.origin === 'synthesized')!;
  assert.ok(synthTrait);

  const ev = await evalReq<{ data: unknown[] }>(app, 'GET', `/taste-profile/traits/${synthTrait.id}/evidence`);
  assert.deepEqual([ev.status, ev.data.data.length], [200, 2]);
  assert.equal((await evalReq(app, 'DELETE', `/taste-profile/traits/${synthTrait.id}`)).status, 204);
  assert.equal((await evalReq(app, 'GET', `/taste-profile/traits/${synthTrait.id}/evidence`)).status, 404);

  const ref1 = await evalReq<TasteProfileRefreshJob>(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global', suiteId: null } }, { 'idempotency-key': 'tp-ref-1' });
  const refReplay = await evalReq<TasteProfileRefreshJob>(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global', suiteId: null } }, { 'idempotency-key': 'tp-ref-1' });
  assert.deepEqual([ref1.status, refReplay.status, refReplay.headers.get('idempotency-replayed')], [202, 202, 'true']);
  await app.waitIdle();
  assert.equal((await evalReq<TasteProfileRefreshJob>(app, 'GET', `/taste-profile/refresh/jobs/${ref1.data.jobId}`)).data.status, 'completed');

  const versions = await evalReq<{ data: unknown[]; nextCursor: string | null }>(app, 'GET', '/taste-profile/versions?limit=2');
  assert.deepEqual([versions.status, versions.data.data.length, Boolean(versions.data.nextCursor)], [200, 2, true]);
});

test('Taste-fed A/B judge supports classifier+fallback, vision 422 & auto escalation, and with/without taste agreement', async () => {
  const outputs: Record<string, string> = {};
  const classifyCalls: Array<{ state: Record<string, unknown>; instructions: string }> = [];
  const visualCapturesCalled: string[] = [];

  const textFaux = fauxProvider({ provider: 'textp', models: [{ id: 'text-judge', input: ['text'] }] });
  const visionFaux = fauxProvider({ provider: 'visp', models: [{ id: 'vision-judge', input: ['text', 'image'] }] });
  textFaux.setResponses([
    verdictMsg('A', 'no-taste picks A', -0.8), verdictMsg('B', 'no-taste picks A swapped', 0.8),
    verdictMsg('B', 'with-taste picks B', 0.9), verdictMsg('A', 'with-taste picks B swapped', -0.9),
  ]);
  visionFaux.setResponses([verdictMsg('B', 'calm UI', 0.8), verdictMsg('A', 'calm UI swapped', -0.8)]);

  const models = createModels();
  models.setProvider(textFaux.provider);
  models.setProvider(visionFaux.provider);
  attachClassifierStub(models, {
    id: 'clef-1',
    classify: async (_m, context) => {
      const q = context.questions.better as { instructions?: string };
      classifyCalls.push({ state: context.state as Record<string, unknown>, instructions: q.instructions ?? '' });
      return {
        api: 'typesafe-system-one', provider: 'clef', model: 'clef-1', timestamp: Date.now(), stopReason: 'stop',
        usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        answers: { better: { type: 'choice', value: 'B', probabilities: { A: 0.05, B: 0.92, TIE: 0.03 } } },
      };
    },
  });

  const app = h.app({ deployment: ARENA_DEPLOYMENT }, {
    models,
    readAbOutput: async (k) => outputs[k],
    renderVisual: async ({ html, viewports, colorSchemes }) => {
      visualCapturesCalled.push(html);
      return viewports.flatMap((viewport) => colorSchemes.map((colorScheme) => ({ viewport, colorScheme, mimeType: 'image/png', base64: 'iVBORw0KGgo=' })));
    },
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = trial.caseId === 'ui-1' ? `<!doctype html><html><body><h1>${run.name}</h1></body></html>` : `Prose answer from ${run.name} on ${trial.caseId}`;
      return { sessionKey: key, passed: true, metrics: ARENA_METRICS };
    },
  });

  const { ds, suite } = await seedDatasetAndSuite(app, 'judge-ds', ['c1', 'ui-1']);
  const [r1, r2] = await runPair(app, ds.id, [{ name: 'r1', modelId: 'qwen-a', agent: 'a' }, { name: 'r2', modelId: 'qwen-b', agent: 'a' }], { suiteId: suite.id });

  await evalReq(app, 'POST', '/taste-profile/traits', { text: 'Prefer calm concise answers', modalities: ['all'], pinned: true });
  await evalReq(app, 'POST', '/preferences', { datasetId: ds.id, caseId: 'c1', leftRunId: r1!.id, rightRunId: r2!.id, score: 0.8, modality: 'prose' });

  const vis422 = await evalReq(app, 'POST', '/ab', { leftRunId: r1!.id, rightRunId: r2!.id, caseId: 'ui-1', judge: { kind: 'llm', modelId: 'textp/text-judge' }, evaluationMode: 'visual' });
  assert.deepEqual([vis422.status, vis422.data.code], [422, 'visual-judge-unsupported']);

  const visAuto = await evalReq<ABVerdict>(app, 'POST', '/ab', {
    leftRunId: r1!.id, rightRunId: r2!.id, caseId: 'ui-1', judge: { kind: 'llm', modelId: 'textp/text-judge' },
    evaluationMode: 'auto', visual: { viewports: ['desktop'], colorSchemes: ['light'] }, tasteProfile: { scope: 'global' },
  });
  assert.deepEqual(
    [visAuto.status, visAuto.data.evaluationMode, visAuto.data.judgeResolution.reason, visAuto.data.judgeResolution.effectiveJudge.modelId, visAuto.data.visual?.capturesUsed, visAuto.data.tasteProfile?.scope, visualCapturesCalled.length],
    [200, 'visual', 'visual-escalation', 'visp/vision-judge', 2, 'global', 2],
  );

  const batchRes = await evalReq<AbJudgeJob>(app, 'POST', '/ab', {
    leftRunId: r1!.id, rightRunId: r2!.id, caseIds: ['c1'], judge: { kind: 'llm', modelId: 'textp/text-judge' },
    decisionModel: { kind: 'classifier', modelId: 'clef/clef-1' }, decisionConfidenceThreshold: 0.8, tasteProfile: { scope: 'global' }, positionSwap: false,
  });
  assert.equal(batchRes.status, 202);
  await app.waitIdle();
  const job = (await evalReq<AbJudgeJob>(app, 'GET', `/ab/jobs/${batchRes.data.jobId}`)).data;
  assert.deepEqual([job.status, job.verdicts.length, job.verdicts[0]!.tasteProfile?.compiledInto, job.verdicts[0]!.escalatedFromDecisionModel], ['completed', 1, 'classifier-instructions', false]);
  assert.match(classifyCalls[0]!.instructions, /Prefer calm concise answers/);

  assert.equal((await evalReq(app, 'POST', '/ab', { leftRunId: r1!.id, rightRunId: r2!.id, caseId: 'c1', judge: { kind: 'llm', modelId: 'textp/text-judge' }, evaluationMode: 'text' })).status, 200);
  assert.equal((await evalReq(app, 'POST', '/ab', { leftRunId: r1!.id, rightRunId: r2!.id, caseId: 'c1', judge: { kind: 'llm', modelId: 'textp/text-judge' }, evaluationMode: 'text', tasteProfile: { scope: 'global' } })).status, 200);

  const ag = (await evalReq<AgreementReport>(app, 'GET', `/agreement?datasetId=${ds.id}&judgeModel=textp/text-judge`)).data;
  assert.deepEqual([ag.tasteComparison.withoutTaste?.observedAgreement, ag.tasteComparison.withTaste?.observedAgreement, ag.tasteComparison.deltaObservedAgreement], [0, 1, 1]);
  assert.ok(ag.byModality.length >= 1);
});

test('3-pillar Leaderboard exposes freshness & freshOnly, and Baseline Refresh skips current cells and supports cancel', async () => {
  let releaseSecondRun!: () => void;
  const gate = new Promise<void>((r) => { releaseSecondRun = r; });
  let blockRuns = false;
  const app = h.app({ settings: { maxConcurrency: 1 }, deployment: ARENA_DEPLOYMENT }, {
    executeTrial: async (run, trial) => {
      if (blockRuns) await gate;
      return { sessionKey: `eval:${run.id}:${trial.caseId}:0`, passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false }, metrics: ARENA_METRICS };
    },
  });

  const { ds, suite } = await seedDatasetAndSuite(app, 'fresh-ds', ['c1']);
  await runPair(app, ds.id, [{ name: 'qa-v1', modelId: 'qwen-a', agent: 'a' }, { name: 'qb-v1', modelId: 'qwen-b', agent: 'a' }], { suiteId: suite.id, datasetVersion: 1 });

  await evalReq(app, 'POST', `/datasets/${ds.id}/cases`, { id: 'c2', title: 'Case c2', body: { agentKind: 'reviewer', inputs: ['Prompt c2'], fixture: { docs: {} } } });
  await evalReq(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v2' });
  await runPair(app, ds.id, [{ name: 'qa-v2', modelId: 'qwen-a', agent: 'a' }], { suiteId: suite.id, datasetVersion: 2 });

  const lb = (await evalReq<LeaderboardSummary>(app, 'GET', '/leaderboard?track=agent')).data;
  const qb = lb.entries.find((e) => e.modelId === 'local/qwen-b')!;
  assert.deepEqual([lb.minVotesForRating, lb.freshnessSummary.current, lb.freshnessSummary.stale, qb.suites[0]!.freshness, qb.suites[0]!.evaluatedDatasetVersion, qb.suites[0]!.latestDatasetVersion], [5, 1, 1, 'stale', 1, 2]);

  const freshLb = (await evalReq<LeaderboardSummary>(app, 'GET', '/leaderboard?track=agent&freshOnly=true')).data;
  assert.deepEqual([freshLb.freshOnly, freshLb.entries.length, freshLb.entries[0]!.modelId], [true, 1, 'local/qwen-a']);

  const refRes = await evalReq<BaselineRefreshJob>(app, 'POST', '/baseline/refresh', { suiteIds: [suite.id] }, { 'idempotency-key': 'base-1' });
  const refJob = refRes.data;
  assert.deepEqual(
    [refRes.status, refJob.plannedCount, refJob.skippedCount, refJob.planned[0]!.modelKey, refJob.skipped[0]!.modelKey, refJob.modelKeys.includes('local/qwen-embed'), refJob.modelKeys.includes('clef/clef-v1')],
    [202, 1, 1, 'local/qwen-b', 'local/qwen-a', false, false],
  );

  const refReplay = await evalReq<BaselineRefreshJob>(app, 'POST', '/baseline/refresh', { suiteIds: [suite.id] }, { 'idempotency-key': 'base-1' });
  assert.deepEqual([refReplay.status, refReplay.headers.get('idempotency-replayed'), refReplay.data.jobId], [202, 'true', refJob.jobId]);

  await app.waitIdle();
  const done = (await evalReq<BaselineRefreshJob>(app, 'GET', `/baseline/refresh/${refJob.jobId}`)).data;
  assert.deepEqual([done.status, done.progress.completedRuns, done.spawnedRunIds.length], ['completed', 1, 1]);
  assert.equal((await evalReq(app, 'POST', `/baseline/refresh/${refJob.jobId}/cancel`, {})).status, 409);

  blockRuns = true;
  const forceRes = await evalReq<BaselineRefreshJob>(app, 'POST', '/baseline/refresh', { mode: 'force_all', suiteIds: [suite.id], concurrency: 1 });
  assert.equal(forceRes.status, 202);
  const cancelRes = await evalReq<BaselineRefreshJob>(app, 'POST', `/baseline/refresh/${forceRes.data.jobId}/cancel`, {});
  assert.deepEqual([cancelRes.status, cancelRes.data.status], [200, 'cancelled']);
  releaseSecondRun();
  await app.waitIdle();
  const afterCancel = (await evalReq<BaselineRefreshJob>(app, 'GET', `/baseline/refresh/${forceRes.data.jobId}`)).data;
  assert.equal(afterCancel.status, 'cancelled');
  assert.ok(afterCancel.spawnedRunIds.length <= 1);
});

test('review fixes: concurrent taste refresh deduplicates, composite judgeModel filters match, and a2ui preview renders components', async () => {
  let releaseSynth!: () => void;
  const gate = new Promise<void>((r) => { releaseSynth = r; });
  let synthCalls = 0;
  const a2uiPayload = JSON.stringify({ surfaceUpdate: { surfaceId: 's1', components: [{ id: 't1', Text: { text: 'Calm Notification Settings' } }, { id: 'b1', Button: { label: 'Save' } }] } });
  const app = h.app({ deployment: ARENA_DEPLOYMENT }, {
    executeTrial: async (run, trial) => ({ sessionKey: `eval:${run.id}:${trial.caseId}:0`, passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false }, metrics: ARENA_METRICS }),
    readAbOutput: async () => a2uiPayload,
    synthesizeTasteProfile: async () => (synthCalls++, await gate, { guidance: 'Keep calm UI.', traits: [{ text: 'Calm UI', modalities: ['ui'], domains: ['ui'], importance: 'high', evidenceVoteIds: [] }] }),
  });

  const j1 = (await evalReq<TasteProfileRefreshJob>(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global' } })).data;
  const j2 = (await evalReq<TasteProfileRefreshJob>(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global' } })).data;
  assert.equal(j2.jobId, j1.jobId);
  releaseSynth();
  await app.waitIdle();
  assert.deepEqual([synthCalls, (await evalReq<TasteProfileRefreshJob>(app, 'GET', `/taste-profile/refresh/jobs/${j1.jobId}`)).data.status], [1, 'completed']);

  const ds = await seedAgentDataset(app, 'a2ui-ds', ['a2ui-1'], { tags: ['a2ui'], agentKind: 'designer' });
  const [rA, rB] = await runPair(app, ds.id, [{ name: 'm1', modelId: 'qwen-a', agent: 'designer' }, { name: 'm2', modelId: 'qwen-b', agent: 'designer' }], { datasetVersion: 1 });
  const pair = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { datasetId: ds.id })).data;
  assert.equal(pair.sideA!.artifact.renderModality, 'a2ui');
  const previewRes = await evalReq<string>(app, 'GET', `/arena/${pair.pairToken}/sides/a/preview?raw=1`, undefined, { accept: 'text/html' });
  assert.equal(previewRes.status, 200);
  assert.match(previewRes.data, /data-a2ui-preview="true"/);
  assert.match(previewRes.data, /Calm Notification Settings/);

  await evalReq(app, 'POST', '/preferences', { datasetId: ds.id, caseId: 'a2ui-1', leftRunId: rA!.id, rightRunId: rB!.id, winner: 'left', score: -1, source: 'human' });
  await evalReq(app, 'POST', '/preferences', { datasetId: ds.id, caseId: 'a2ui-1', leftRunId: rA!.id, rightRunId: rB!.id, winner: 'left', score: -1, source: 'llm', judgeModel: 'clef/clef-v1 + textp/text-judge' });
  assert.equal((await evalReq<AgreementReport>(app, 'GET', `/agreement?datasetId=${ds.id}&judgeModel=textp/text-judge`)).data.pairedCount, 1);
  assert.equal((await evalReq<{ data: unknown[] }>(app, 'GET', `/ab?leftRunId=${rA!.id}&rightRunId=${rB!.id}&judgeModel=textp/text-judge`)).data.data.length, 1);
});

test('Arena propagates artifactKind, keeps a2ui sandboxed via previewUrl, and preserves includeRetired scope on vote/skip', async () => {
  const sleeperCard = JSON.stringify({ kind: 'lineup', week: 8, summary: 'Start Nabers over Allen.', starters: [] });
  const a2uiPayload = JSON.stringify({ title: 'Settings', surfaceId: 's1', messages: [{ surfaceUpdate: { surfaceId: 's1', components: [{ id: 't1', Text: { text: 'Sandbox A2UI' } }] } }] });
  const app = h.app({ deployment: { providers: { local: { models: { 'active-a': {}, 'active-b': {} } } } } as never }, {
    executeTrial: async (run, trial) => ({ sessionKey: `eval:${run.id}:${trial.caseId}:0`, passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false }, metrics: ARENA_METRICS }),
    readAbOutput: async (key) => (key.includes('A2UI-1') ? a2uiPayload : sleeperCard),
  });

  const ds = (await evalReq<{ id: string }>(app, 'POST', '/datasets', { name: 'sleeper-cards-ds', track: 'agent', description: '' })).data;
  await evalReq(app, 'POST', `/datasets/${ds.id}/cases`, { id: 'SL-1', title: 'Week 8 lineup', tags: ['sleeper'], body: { agentKind: 'sleeper', artifactKind: 'sleeper.cards', inputs: ['Set week 8 lineup'], fixture: { docs: {} } } });
  await evalReq(app, 'POST', `/datasets/${ds.id}/cases`, { id: 'A2UI-1', title: 'A2UI surface', tags: ['a2ui'], body: { agentKind: 'designer', artifactKind: 'a2ui.surface', inputs: ['Build settings'], fixture: { docs: {} } } });
  await evalReq(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
  await runPair(app, ds.id, [{ name: 'active-a', modelId: 'active-a', agent: 'sleeper' }, { name: 'active-b', modelId: 'active-b', agent: 'sleeper' }, { name: 'retired-c', modelId: 'retired-c', agent: 'sleeper' }], { datasetVersion: 1 });

  const defaultPair = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { datasetId: ds.id, modality: 'prose' })).data;
  assert.deepEqual([defaultPair.exhausted, defaultPair.progress.eligiblePairs, defaultPair.sideA!.artifact.artifactKind, defaultPair.sideA!.artifact.content], [false, 1, 'sleeper.cards', sleeperCard]);

  const a2uiPair = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { datasetId: ds.id, modality: 'ui' })).data;
  assert.deepEqual([a2uiPair.sideA!.artifact.artifactKind, a2uiPair.sideA!.artifact.renderModality, a2uiPair.sideA!.artifact.content], ['a2ui.surface', 'a2ui', null]);
  assert.ok(a2uiPair.sideA!.artifact.previewUrl?.includes('/preview'));
  const wrappedPreview = await evalReq<string>(app, 'GET', `${a2uiPair.sideA!.artifact.previewUrl!.replace('/apps/eval', '')}?raw=1&theme=dark`);
  assert.match(wrappedPreview.data, /data-a2ui-preview="true"/);
  assert.match(wrappedPreview.data, /Sandbox A2UI/);
  assert.doesNotMatch(wrappedPreview.data, /A2UI Source/);

  const retiredPair = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { datasetId: ds.id, includeRetired: true })).data;
  assert.equal(retiredPair.progress.eligiblePairs, 6);
  const reveal = (await evalReq<PostVoteReveal>(app, 'POST', `/arena/${retiredPair.pairToken}/vote`, { score: -1, includeRetired: true })).data;
  assert.deepEqual([reveal.progress.eligiblePairs, reveal.progress.remainingPairs], [6, 5]);
});

test('Arena prioritizes apples-to-apples passing pairs with matching verdicts over correctness disagreements, empty outputs, and near-identical pairs', async () => {
  const outputs = new Map<string, string>();
  const app = h.app({ deployment: { providers: { local: { models: { 'm-a': {}, 'm-b': {} } } } } as never }, {
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      const isA = run.name === 'run-a';
      const passed = trial.caseId === 'CASE-CCC-FAIL-SPLIT' ? isA : true;
      const bodyMap: Record<string, string> = {
        'CASE-AAA-SAME': '## Verdict\napprove\n\n## Takeaway\nAll checks passed cleanly.',
        'CASE-BBB-EMPTY': isA ? '' : 'Substantial response when the other side failed with empty output.',
        'CASE-CCC-FAIL-SPLIT': isA ? 'Passing detailed analysis of the PR.' : 'Failed broken output missing everything.',
        'CASE-DDD-OPPOSING-VERDICT': isA
          ? '## Verdict\napprove\n\n## Takeaway\nLooks good to merge, all edge cases handled.'
          : '## Verdict\nrequest_changes\n\n## Takeaway\nBlocking race condition in session startup.',
        'CASE-EEE-WAIVER-SPLIT': JSON.stringify({
          kind: 'waivers',
          summary: isA ? 'Claim Gardner Minshew II at priority 8.' : 'Claim Brandon Aubrey first to fill the open kicker slot.',
          candidates: [{ rank: 1, player: { name: isA ? 'Gardner Minshew II' : 'Brandon Aubrey' }, why: isA ? 'Only named starter available.' : 'Top kicker projection ahead of bye weeks.' }],
        }),
      };
      outputs.set(key, bodyMap[trial.caseId] ?? (isA
        ? '## Verdict\napprove\n\n## Takeaway\nReady to merge: retries now clear flushing before scheduling the next timer, closing the dropped-retry race.'
        : '## Verdict\napprove\n\n## Takeaway\nOverall this pull request looks solid and addresses the timing issue well. Specifically, clearing the flushing set before calling retry prevents any immediate timer callback from being skipped when the previous promise settles, and the test suite now waits deterministically for both retry timers before moving the fake clock forward.'));
      return {
        sessionKey: key, passed,
        assertions: { delivered: true, codeScores: {}, finalScore: passed ? 0.9 : 0.2, regraded: false },
        metrics: trial.caseId === 'CASE-BBB-EMPTY' && isA ? { ...ARENA_METRICS, tokens: { ...ARENA_METRICS.tokens, output: 0 } } : ARENA_METRICS,
      };
    },
    readAbOutput: async (key) => outputs.get(key),
  });

  const ds = await seedAgentDataset(app, 'taste-apples-ds', ['CASE-AAA-SAME', 'CASE-BBB-EMPTY', 'CASE-CCC-FAIL-SPLIT', 'CASE-DDD-OPPOSING-VERDICT', 'CASE-EEE-WAIVER-SPLIT', 'CASE-ZZZ-APPLES'], { artifactKind: 'github.review' });
  await runPair(app, ds.id, [{ name: 'run-a', modelId: 'm-a' }, { name: 'run-b', modelId: 'm-b' }], { datasetVersion: 1 });
  assert.equal((await evalReq<BlindPair>(app, 'POST', '/arena/next', { datasetId: ds.id })).data.caseId, 'CASE-ZZZ-APPLES');
});

test('Vision/defect cases tagged ui with prose output render as text analysis, never HTML iframe previews', async () => {
  const outputs = new Map<string, string>();
  const app = h.app({ deployment: { providers: { local: { models: { 'm-a': {}, 'm-b': {} } } } } as never }, {
    blindCoinFlip: () => false,
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs.set(key, run.name === 'run-a'
        ? 'I inspected screenshot.png.\n\n- Cards are clipped mid-word ("305 THR").\n- Footer contradicts critical alerts.'
        : 'Visual audit of screenshot.png:\n\n- Header badges wrap inconsistently.\n- Contrast on RETRYING fails WCAG AA.');
      return { sessionKey: key, passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false }, metrics: ARENA_METRICS };
    },
    readAbOutput: async (key) => outputs.get(key),
  });

  const ds = await seedAgentDataset(app, 'vision-ui-core', ['case_vision_mobile_overflow'], { tags: ['agent', 'defects', 'mobile', 'ui', 'vision'], agentKind: 'general' });
  await runPair(app, ds.id, [{ name: 'run-a', modelId: 'm-a', agent: 'general' }, { name: 'run-b', modelId: 'm-b', agent: 'general' }], { datasetVersion: 1 });

  const pair = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { datasetId: ds.id })).data;
  assert.deepEqual(
    [pair.exhausted, pair.sideA?.artifact.renderModality, pair.sideB?.artifact.renderModality, pair.sideA?.artifact.modality, pair.sideA?.artifact.previewUrl, pair.sideB?.artifact.previewUrl],
    [false, 'text', 'text', 'analysis', null, null],
  );
  const combined = `${pair.sideA?.artifact.content ?? ''}\n${pair.sideB?.artifact.content ?? ''}`;
  assert.match(combined, /Cards are clipped/);
  assert.match(combined, /Header badges wrap/);

  const { inferModality } = await import('../src/modality.ts');
  assert.equal(inferModality({ tags: ['mockups'] } as never, 'output', '<div class="card">Hi</div>').renderModality, 'html');
  assert.equal(inferModality({ tags: ['defects'] } as never, 'output', '```ts\nconst x = 1;\n```').modality, 'code');
  const prReview = inferModality({ tags: ['agent', 'review'] } as never, 'github.review', '## Review\n- Blocking defect in handler.');
  assert.deepEqual([prReview.modality, prReview.renderModality, prReview.kind], ['code', 'text', 'markdown']);
  assert.equal(inferModality({ tags: ['digest'] } as never, 'weekly.preview', '## Preview').modality, 'prose');
});

test('selectSessionArtifact ignores secondary contract.changes audit JSON and Taste synthesis dedupes multi-tag votes cleanly', async () => {
  const { selectSessionArtifact } = await import('../src/arena.ts');
  const specJson = JSON.stringify({ kind: 'rest', title: 'Sessions API', version: 1, intent: { purpose: 'Manage sessions' }, document: { openapi: '3.1.0', paths: {} }, choices: [] });
  const changesJson = JSON.stringify({ entries: [{ changeHash: 'abc123', summary: 'internal audit' }] });
  const picked = selectSessionArtifact(
    {
      inputs: [], outcome: { status: 'done', answer: '' }, turns: 2, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0 },
      artifacts: { 'contract.changes': [{ version: 1, content: changesJson } as never], 'contract.spec': [{ version: 1, content: specJson } as never] },
      docs: {}, runs: [],
    },
    { body: { artifactKind: 'contract.changes' } } as never,
  );
  assert.deepEqual([picked?.artifactKey, picked?.rawContent], ['contract.spec', specJson]);
  assert.doesNotMatch(picked?.rawContent ?? '', /### contract\.changes/);

  const app = h.app({ deployment: ARENA_DEPLOYMENT }, {
    readAbOutput: async (k) => `Response text for ${k}`,
    executeTrial: async (run, trial) => ({ sessionKey: `eval:${run.id}:${trial.caseId}:0`, passed: true, metrics: ARENA_METRICS }),
  });
  const { ds, suite } = await seedDatasetAndSuite(app, 'taste-dedupe', ['c1', 'c2', 'c3', 'c4', 'c5']);
  await runPair(app, ds.id, [{ name: 'ra', modelId: 'qwen-a', agent: 'writer' }, { name: 'rb', modelId: 'qwen-b', agent: 'writer' }], { suiteId: suite.id });

  for (const vote of [
    { score: -1, why: 'Too much jargony nonsense in b', tags: ['Clearer', 'Too verbose'] },
    { score: 0.5, why: 'I prefer A but wish it was blocking', tags: [] },
    { score: 0.5, why: 'Prefer a direct answer', tags: [] },
    { score: -0.5, why: 'Packed with four rows of buttons', tags: ['Too cluttered'] },
  ]) {
    const p = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { suiteId: suite.id })).data;
    if (!p.pairToken) break;
    await evalReq(app, 'POST', `/arena/${p.pairToken}/vote`, vote);
  }

  await evalReq(app, 'PATCH', '/taste-profile', { scope: { type: 'global', suiteId: null }, guidance: 'Short, direct, no fluff.' });
  const job = (await evalReq<TasteProfileRefreshJob>(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global', suiteId: null } })).data;
  assert.ok(['queued', 'running', 'completed'].includes(job.status));
  await app.waitIdle();

  const refreshed = (await evalReq<TasteProfile>(app, 'GET', '/taste-profile?scope=global')).data;
  const texts = refreshed.traits.map((t) => t.text);
  assert.equal(refreshed.guidance, 'Short, direct, no fluff.');
  assert.ok(!texts.some((t) => /in b|I prefer A/.test(t)));
  assert.ok(texts.includes('Prefer a direct answer'));
  assert.ok(!texts.some((t) => t.startsWith('general:')));
  assert.ok(texts.some((t) => /Avoid outputs that are too verbose/i.test(t)));

  // Delete a synthesized tag trait, cast a new vote with a different sample for the same tag, and verify refresh does not resurrect it.
  const doomed = refreshed.traits.find((t) => /too verbose/i.test(t.text))!;
  assert.equal((await evalReq(app, 'DELETE', `/taste-profile/traits/${doomed.id}`)).status, 204);
  const nextPair = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { suiteId: suite.id })).data;
  await evalReq(app, 'POST', `/arena/${nextPair.pairToken}/vote`, { score: -0.75, why: 'Way too wordy overall', tags: ['Too verbose'] });
  await evalReq(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global', suiteId: null } });
  await app.waitIdle();
  const afterDelete = (await evalReq<TasteProfile>(app, 'GET', '/taste-profile?scope=global')).data.traits.map((t) => t.text);
  assert.ok(!afterDelete.some((t) => /too verbose|wordy overall/i.test(t)));
});

test('POST /agreement/check and POST /arena/automate run Clef with Taste Constitution and surface disagreements', async () => {
  const outputs: Record<string, string> = {};
  const classifyCalls: Array<{ instructions: string }> = [];
  const llmFaux = fauxProvider({ provider: 'local', models: [{ id: 'qwen-judge', input: ['text'] }] });
  const models = createModels();
  models.setProvider(llmFaux.provider);
  attachClassifierStub(models, {
    provider: 'local',
    id: 'clef',
    classify: async (_m, context) => {
      const q = context.questions.better as { instructions?: string };
      classifyCalls.push({ instructions: q.instructions ?? '' });
      return {
        api: 'typesafe-system-one', provider: 'local', model: 'clef', timestamp: Date.now(), stopReason: 'stop',
        usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        answers: { better: { type: 'choice', value: 'A', probabilities: { A: 0.94, B: 0.04, TIE: 0.02 } } },
      };
    },
  });

  const app = h.app({ deployment: { providers: { local: { models: { 'qwen-a': {}, 'qwen-b': {}, 'qwen-judge': {}, clef: { api: 'systemone' } } } } } as never }, {
    models,
    readAbOutput: async (k) => outputs[k],
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = `Output from ${run.name} for ${trial.caseId}`;
      return { sessionKey: key, passed: true, metrics: ARENA_METRICS };
    },
  });

  const { ds, suite } = await seedDatasetAndSuite(app, 'align-ds', ['c1', 'c2']);
  const [r1, r2] = await runPair(app, ds.id, [{ name: 'ra', modelId: 'qwen-a', agent: 'writer' }, { name: 'rb', modelId: 'qwen-b', agent: 'writer' }], { suiteId: suite.id });

  await evalReq(app, 'PATCH', '/taste-profile', { scope: { type: 'global', suiteId: null }, guidance: 'Core principles:\n- Never pad answers' });
  await evalReq(app, 'POST', '/taste-profile/traits', { text: 'No flowery language', modalities: ['prose'], importance: 'high' });
  const [leftRun, rightRun] = r1!.id < r2!.id ? [r1!, r2!] : [r2!, r1!];
  await evalReq(app, 'POST', '/preferences', { datasetId: ds.id, caseId: 'c1', leftRunId: leftRun.id, rightRunId: rightRun.id, score: 0.8, why: 'B was cleaner', modality: 'prose' });

  const alignRes = await evalReq<AbJudgeJob>(app, 'POST', '/agreement/check', {
    judge: { kind: 'llm', modelId: 'local/qwen-judge' },
    decisionModel: { kind: 'classifier', modelId: 'local/clef' },
    tasteProfile: { scope: 'global', suiteId: null },
    positionSwap: false,
    maxCases: 10,
  });
  assert.equal(alignRes.status, 202);
  await app.waitIdle();

  const ag = (await evalReq<AgreementReport>(app, 'GET', `/agreement?datasetId=${ds.id}`)).data;
  assert.equal(ag.tasteComparison.withTaste?.pairedCount, 1);
  assert.equal(ag.judges[0]?.judgeKind, 'classifier');
  assert.equal(ag.disagreements?.length, 1);
  assert.equal(ag.disagreements?.[0]?.humanWhy, 'B was cleaner');
  assert.match(classifyCalls[0]!.instructions, /Never pad answers/);
  assert.match(classifyCalls[0]!.instructions, /No flowery language/);

  // Suite-scoped automate without a suite override falls back to global Constitution cleanly.
  const autoRes = await evalReq<AbJudgeJob>(app, 'POST', '/arena/automate', {
    suiteId: suite.id,
    judge: { kind: 'llm', modelId: 'local/qwen-judge' },
    decisionModel: { kind: 'classifier', modelId: 'local/clef' },
    positionSwap: false,
    maxCases: 10,
  });
  assert.equal(autoRes.status, 202);
  await app.waitIdle();
  const autoJob = (await evalReq<AbJudgeJob>(app, 'GET', `/ab/jobs/${autoRes.data.jobId}`)).data;
  assert.deepEqual([autoJob.status, autoJob.progress.evaluated], ['completed', 1]);
});

test('eval.settings.constitution seeds global preferences from config and respects dismissals on sync', async () => {
  const app = h.app({
    settings: {
      constitution: {
        guidance: 'Short, accurate, direct.',
        preferences: [
          { text: 'Do not leak investigation steps into the answer', modalities: ['all'], importance: 'high' },
          { text: 'No flowery language', modalities: ['prose'], importance: 'medium' },
        ],
      },
    },
    deployment: ARENA_DEPLOYMENT,
  });

  const seeded = (await evalReq<TasteProfile>(app, 'GET', '/taste-profile')).data;
  assert.equal(seeded.guidance, 'Short, accurate, direct.');
  assert.equal(seeded.hasConfigDefaults, true);
  assert.deepEqual(seeded.traits.map((t) => t.text), ['Do not leak investigation steps into the answer', 'No flowery language']);

  const doomed = seeded.traits[1]!;
  assert.equal((await evalReq(app, 'DELETE', `/taste-profile/traits/${doomed.id}`)).status, 204);
  const synced = (await evalReq<TasteProfile>(app, 'POST', '/taste-profile/seed-config', { scope: { type: 'global', suiteId: null } })).data;
  assert.deepEqual(synced.traits.map((t) => t.text), ['Do not leak investigation steps into the answer']);
});

test('A/B judge and /agreement/check fall back to trial.delivered when preserved session directories are missing', async () => {
  const classifyStates: Array<Record<string, unknown>> = [];
  const llmFaux = fauxProvider({ provider: 'local', models: [{ id: 'qwen-judge', input: ['text'] }] });
  const models = createModels();
  models.setProvider(llmFaux.provider);
  attachClassifierStub(models, {
    provider: 'local',
    id: 'clef',
    classify: async (_m, context) => {
      classifyStates.push(context.state as Record<string, unknown>);
      return {
        api: 'typesafe-system-one', provider: 'local', model: 'clef', timestamp: Date.now(), stopReason: 'stop',
        usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        answers: { better: { type: 'choice', value: 'B', probabilities: { A: 0.05, B: 0.92, TIE: 0.03 } } },
      };
    },
  });

  const app = h.app({ deployment: { providers: { local: { models: { 'qwen-a': {}, 'qwen-b': {}, 'qwen-judge': {}, clef: { api: 'systemone' } } } } } as never }, {
    models,
    executeTrial: async (run, trial) => ({
      sessionKey: `eval:${run.id}:${trial.caseId}:0`,
      passed: true,
      delivered: [{ commitId: 'abc123', event: 'APPROVE', body: `Review from ${run.name}`, comments: [] }],
      metrics: ARENA_METRICS,
    }),
  });

  const { ds, suite } = await seedDatasetAndSuite(app, 'delivered-ab-ds', ['c1']);
  const [r1, r2] = await runPair(app, ds.id, [{ name: 'ra', modelId: 'qwen-a', agent: 'reviewer' }, { name: 'rb', modelId: 'qwen-b', agent: 'reviewer' }], { suiteId: suite.id });
  const [leftRun, rightRun] = r1!.id < r2!.id ? [r1!, r2!] : [r2!, r1!];
  await evalReq(app, 'POST', '/preferences', { datasetId: ds.id, caseId: 'c1', leftRunId: leftRun.id, rightRunId: rightRun.id, score: 0.8, modality: 'prose' });

  const res = await evalReq<AbJudgeJob>(app, 'POST', '/agreement/check', {
    judge: { kind: 'llm', modelId: 'local/qwen-judge' },
    decisionModel: { kind: 'classifier', modelId: 'local/clef' },
    tasteProfile: { scope: 'global', suiteId: null },
    positionSwap: false,
    maxCases: 10,
  });
  assert.equal(res.status, 202);
  await app.waitIdle();
  const job = (await evalReq<AbJudgeJob>(app, 'GET', `/ab/jobs/${res.data.jobId}`)).data;
  assert.deepEqual([job.status, job.progress.evaluated, job.progress.skipped], ['completed', 1, 0]);
  const candA = classifyStates[0]?.candidateA;
  assert.equal(typeof candA, 'string');
  assert.match(candA as string, /## Verdict\napprove/);
});

test('Arena unwraps delivered artifact envelopes and formats GitHub review delivery JSON into canonical github.review markdown', async () => {
  const app = h.app({ deployment: { providers: { local: { models: { 'm-a': {}, 'm-b': {} } } } } as never }, {
    blindCoinFlip: () => false,
    executeTrial: async (run, trial) => {
      const delivered = trial.caseId === 'case-review'
        ? [{
          commitId: '91a1f0683697d7aeca819e1387922b3e7096a10', event: 'APPROVE',
          body: run.name === 'run-a'
            ? 'Looks solid: ENOENT only.\n\n1 nit inline.\n\n<details><summary>What I checked</summary>Verified</details>'
            : 'Clean fix: only swallows ENOENT and rethrows the rest.\n\n<details><summary>What I checked</summary>Read diff</details>',
          comments: [{ path: 'pr.cjs', line: 12, body: run.name === 'run-a' ? '**nit**: rename helper' : '**nit**: clarify helper name' }],
        }]
        : [1, 2].map((version) => ({
          kind: 'mockup.html', version, hash: `h${version}`,
          content: `<!doctype html><html><body><h1>${run.name === 'run-a' ? 'A' : 'B'}-v${version}</h1></body></html>`,
        }));
      return { sessionKey: `eval:${run.id}:${trial.caseId}:0`, passed: true, delivered, metrics: ARENA_METRICS };
    },
  });

  const ds = (await evalReq<{ id: string }>(app, 'POST', '/datasets', { name: 'delivered-unwrap', track: 'agent', description: '' })).data;
  await evalReq(app, 'POST', `/datasets/${ds.id}/cases`, { id: 'case-review', title: 'Review PR', tags: [], body: { agentKind: 'reviewer', inputs: ['Review PR'], fixture: { docs: {} } } });
  await evalReq(app, 'POST', `/datasets/${ds.id}/cases`, { id: 'case-mockup', title: 'Mockup UI', tags: ['mockups'], body: { agentKind: 'general', inputs: ['Design UI'], fixture: { docs: {} } } });
  await evalReq(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
  await runPair(app, ds.id, [{ name: 'run-a', modelId: 'm-a' }, { name: 'run-b', modelId: 'm-b' }], { datasetVersion: 1 });

  const p1 = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { datasetId: ds.id, modality: 'prose' })).data;
  assert.deepEqual([p1.caseId, p1.sideA?.artifact.artifactKind], ['case-review', 'github.review']);
  assert.doesNotMatch(p1.sideA?.artifact.content ?? '', /commitId/);
  assert.match(p1.sideA?.artifact.content ?? '', /## Verdict\napprove/);
  assert.match(p1.sideA?.artifact.content ?? '', /- nit: pr\.cjs:12 —/);

  const p2 = (await evalReq<BlindPair>(app, 'POST', '/arena/next', { datasetId: ds.id, modality: 'ui' })).data;
  assert.deepEqual([p2.caseId, p2.sideA?.artifact.artifactKind, p2.sideA?.artifact.renderModality, Boolean(p2.sideA?.artifact.previewUrl)], ['case-mockup', 'mockup.html', 'html', true]);
  const srcA = (await evalReq<{ content?: string }>(app, 'GET', `/arena/${p2.pairToken}/sides/a/source`)).data;
  const srcText = typeof srcA === 'string' ? srcA : (srcA.content ?? JSON.stringify(srcA));
  assert.match(srcText, /[AB]-v2/);
  assert.doesNotMatch(srcText, /[AB]-v1/);
});

test('renderA2uiPreviewHtml renders updateComponents trees with Callout/EventRow children, Details open, and template ChildList', async () => {
  const { renderA2uiPreviewHtml } = await import('../src/modality.ts');
  const payload = JSON.stringify({
    title: 'Morning Briefing',
    surfaceId: 'dashboard',
    messages: [
      {
        version: '1.0',
        updateComponents: {
          surfaceId: 'dashboard',
          components: [
            { id: 'root', component: 'Column', children: ['stats', 'alert', 'tabs', 'notes', 'empty_list'] },
            { id: 'stats', component: 'Grid', columns: 3, children: ['st1'] },
            { id: 'st1', component: 'StatTile', label: 'Today', value: '2', detail: '1 conflict' },
            { id: 'alert', component: 'Callout', title: 'Schedule conflict', body: 'Check overlap.', tone: 'warning', child: 'alert_btn' },
            { id: 'alert_btn', component: 'Button', child: 'alert_lbl' },
            { id: 'alert_lbl', component: 'Text', text: 'Inspect conflict' },
            { id: 'tabs', component: 'Tabs', tabs: [{ title: 'Agenda', child: 'ev_list' }] },
            { id: 'ev_list', component: 'List', children: { path: '/events', componentId: 'ev_tmpl' } },
            { id: 'ev_tmpl', component: 'EventRow', day: { '@path': 'day' }, time: { '@path': 'time' }, title: { '@path': 'title' }, location: 'Room 4', child: 'ev_btn' },
            { id: 'ev_btn', component: 'Button', label: 'RSVP' },
            { id: 'notes', component: 'Details', summary: 'Open Notes', open: true, child: 'notes_body' },
            { id: 'notes_body', component: 'Text', text: 'Visible when open' },
            { id: 'empty_list', component: 'List', children: { path: '/missing', componentId: 'ev_tmpl' } },
          ],
        },
      },
      {
        version: '1.0',
        updateDataModel: {
          surfaceId: 'dashboard',
          path: '/',
          value: { events: [{ day: 'Mon', time: '9:00 AM', title: 'Standup' }, { day: 'Mon', time: '2:00 PM', title: 'Design Review' }] },
        },
      },
    ],
  });

  const html = renderA2uiPreviewHtml(payload, 'light');
  assert.match(html, /a2ui-grid-3/);
  assert.match(html, /Inspect conflict/);
  assert.match(html, /<details open class="a2ui-card">/);
  assert.match(html, /Visible when open/);
  assert.match(html, /Standup/);
  assert.match(html, /Design Review/);
  assert.match(html, /RSVP/);
  assert.match(html, /Template items \(\/missing\)/);
});

test('GET /models respects provider apis and active model filtering excludes all canonical decision APIs', async () => {
  const app = h.app({
    deployment: {
      providers: {
        mixed: { apis: ['openai-completions', 'openai-decisions'], models: { 'chat-v1': {}, 'decider-v1': { api: 'pi-decision' } } },
        clsOnly: { apis: ['llama-cpp-classify'], models: { 'ranker-v1': {} } },
        decOnly: { apis: ['openai-decisions'], models: { 'judge-v1': {} } },
        legacy: { api: 'systemone', models: { 'sys1-v1': {} } },
      },
    } as never,
  }, {
    executeTrial: async () => ({ passed: true, metrics: ARENA_METRICS }),
  });

  const modelsRes = await evalReq<{ models: Array<{ provider: string; modelId: string; api?: string }> }>(app, 'GET', '/models');
  const byKey = new Map(modelsRes.data.models.map((m) => [`${m.provider}/${m.modelId}`, m.api]));
  assert.deepEqual(
    [byKey.get('mixed/chat-v1'), byKey.get('mixed/decider-v1'), byKey.get('clsOnly/ranker-v1'), byKey.get('decOnly/judge-v1'), byKey.get('legacy/sys1-v1')],
    ['openai-completions', 'pi-decision', 'llama-cpp-classify', 'openai-decisions', 'systemone'],
  );

  const { suite } = await seedDatasetAndSuite(app, 'decision-filter-ds', ['c1']);
  const ref = await evalReq<BaselineRefreshJob>(app, 'POST', '/baseline/refresh', { suiteIds: [suite.id] });
  assert.deepEqual(ref.data.modelKeys, ['mixed/chat-v1']);
  await app.waitIdle();
});

test('Arena does not treat two empty waiver cards as agreeing decisions', async () => {
  const outputs = new Map<string, string>();
  const app = h.app({ deployment: { providers: { local: { models: { 'm-a': {}, 'm-b': {} } } } } as never }, {
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      const isA = run.name === 'run-a';
      const summary = isA
        ? 'Hold FAAB this week and keep current bench depth intact.'
        : 'Wait until waivers clear before spending budget on depth stashes.';
      outputs.set(
        key,
        trial.caseId === 'CASE-AAA-EMPTY-WAIVERS'
          ? JSON.stringify({ kind: 'waivers', summary, candidates: [] })
          : JSON.stringify({ kind: 'waivers', summary, candidates: [{ rank: 1, player: { name: 'Rico Dowdle' } }] }),
      );
      return { sessionKey: key, passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false }, metrics: ARENA_METRICS };
    },
    readAbOutput: async (key) => outputs.get(key),
  });

  const ds = await seedAgentDataset(app, 'empty-waiver-ds', ['CASE-AAA-EMPTY-WAIVERS', 'CASE-ZZZ-AGREEING-WAIVERS']);
  await runPair(app, ds.id, [{ name: 'run-a', modelId: 'm-a' }, { name: 'run-b', modelId: 'm-b' }], { datasetVersion: 1 });
  assert.equal((await evalReq<BlindPair>(app, 'POST', '/arena/next', { datasetId: ds.id })).data.caseId, 'CASE-ZZZ-AGREEING-WAIVERS');
});

test('POST /baseline/refresh filters suites by track when suiteIds is omitted and GET /baseline/refresh lists active and recent jobs', async () => {
  let releaseTrial!: () => void;
  const gate = new Promise<void>((r) => { releaseTrial = r; });
  let blockRuns = false;

  const app = h.app({
    deployment: {
      providers: {
        local: { models: { 'm-a': {}, 'm-b': {}, clef: { api: 'systemone' } } },
      },
    } as never,
  }, {
    executeTrial: async () => {
      if (blockRuns) await gate;
      return { passed: true, metrics: ARENA_METRICS };
    },
  });

  const { suite: agentSuite } = await seedDatasetAndSuite(app, 'agent-bake-ds', ['c1']);
  const judgeDs = (await evalReq<{ id: string }>(app, 'POST', '/datasets', { name: 'judge-bake-ds', track: 'judge', description: '' })).data;
  await evalReq(app, 'POST', `/datasets/${judgeDs.id}/cases`, {
    id: 'j1', title: 'Judge case', tags: [],
    body: { artifactKind: 'research.report', versions: [{ version: 1, content: 'Report', evidenceInputsBlob: '0'.repeat(64) }] },
  });
  await evalReq(app, 'POST', `/datasets/${judgeDs.id}/versions`, { note: 'v1' });
  const judgeSuite = (await evalReq<{ id: string }>(app, 'POST', '/suites', { name: 'judge-bake-suite', track: 'judge', datasetId: judgeDs.id, defaultRepeat: 1 })).data;

  // Agent track scopes only to agent suites and excludes decision/clef models.
  const agentJob = await evalReq<BaselineRefreshJob>(app, 'POST', '/baseline/refresh', { track: 'agent', mode: 'force_all' });
  assert.deepEqual([agentJob.status, agentJob.data.track, agentJob.data.suiteIds], [202, 'agent', [agentSuite.id]]);
  assert.deepEqual(agentJob.data.modelKeys, ['local/m-a', 'local/m-b']);
  await app.waitIdle();

  // Judge track scopes only to judge suites and stays active while gated.
  blockRuns = true;
  const judgeJob = await evalReq<BaselineRefreshJob>(app, 'POST', '/baseline/refresh', { track: 'judge', mode: 'force_all', modelKeys: ['local/m-a'] });
  assert.deepEqual([judgeJob.status, judgeJob.data.track, judgeJob.data.suiteIds], [202, 'judge', [judgeSuite.id]]);

  // GET /baseline/refresh lists active job first, followed by recent completed jobs.
  const listed = await evalReq<{ jobs: BaselineRefreshJob[] }>(app, 'GET', '/baseline/refresh');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.jobs.map((j) => j.jobId), [judgeJob.data.jobId, agentJob.data.jobId]);
  assert.ok(listed.data.jobs[0]!.status === 'queued' || listed.data.jobs[0]!.status === 'running');
  assert.equal(listed.data.jobs[1]!.status, 'completed');

  releaseTrial();
  await app.waitIdle();

  const after = await evalReq<{ jobs: BaselineRefreshJob[] }>(app, 'GET', '/baseline/refresh');
  assert.equal(after.data.jobs.every((j) => j.status === 'completed'), true);
  assert.equal((await evalReq(app, 'POST', '/baseline/refresh', { track: 'bogus' })).status, 422);

  // Verify manifest registers GET /baseline/refresh in EVAL_PAGES.
  const { manifest } = await import('../src/manifest.ts');
  assert.ok(manifest.pages?.some((p) => p.method === 'GET' && p.path === '/baseline/refresh'));
});

test('POST /baseline/refresh/:id/cancel cascades cancellation to all spawned runs and aborts in-flight trials', async () => {
  let trialStarted!: () => void;
  const started = new Promise<void>((r) => { trialStarted = r; });
  let abortedSignals = 0;

  const app = h.app({ settings: { maxConcurrency: 1 }, deployment: ARENA_DEPLOYMENT }, {
    executeTrial: async (_run, _trial, _evalCase, signal) => {
      trialStarted();
      await new Promise<void>((resolve) => {
        if (signal?.aborted) { abortedSignals++; return resolve(); }
        signal?.addEventListener('abort', () => { abortedSignals++; resolve(); }, { once: true });
      });
      return { passed: false, error: 'cancelled', metrics: ARENA_METRICS };
    },
  });

  const { suite } = await seedDatasetAndSuite(app, 'cascade-cancel-ds', ['c1']);
  const startRes = await evalReq<BaselineRefreshJob>(app, 'POST', '/baseline/refresh', {
    mode: 'force_all', suiteIds: [suite.id], modelKeys: ['local/qwen-a', 'local/qwen-b'], concurrency: 1,
  });
  assert.equal(startRes.status, 202);
  await started;

  const cancelRes = await evalReq<BaselineRefreshJob>(app, 'POST', `/baseline/refresh/${startRes.data.jobId}/cancel`, {});
  assert.deepEqual([cancelRes.status, cancelRes.data.status], [200, 'cancelled']);
  assert.equal(cancelRes.data.spawnedRunIds.length, 1);

  await app.waitIdle();
  const after = (await evalReq<BaselineRefreshJob>(app, 'GET', `/baseline/refresh/${startRes.data.jobId}`)).data;
  assert.deepEqual([after.status, after.spawnedRunIds.length, abortedSignals], ['cancelled', 1, 1]);
  for (const runId of after.spawnedRunIds) {
    assert.equal((await evalReq<EvalRun>(app, 'GET', `/runs/${runId}`)).data.status, 'cancelled');
  }
});
