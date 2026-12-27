import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { inProcessFetch, type AppContext } from '@quack/sdk';
import { computeBradleyTerryRatings, createEvalApp, deriveArenaWinner } from '../src/index.ts';
import type {
  AbJudgeJob,
  ABVerdict,
  AgreementReport,
  ArenaStats,
  BaselineRefreshJob,
  BlindPair,
  Dataset,
  EvalRun,
  LeaderboardSummary,
  PostVoteReveal,
  Suite,
  TasteProfile,
  TasteProfileRefreshJob,
  TasteTrait,
} from '../src/types.ts';

function makeCtx(over: Partial<AppContext> = {}): AppContext {
  return {
    settings: { maxConcurrency: 2, defaultRetainDays: 7 },
    dbPath: ':memory:',
    distributorUrl: 'http://dist.local',
    fetch: async () => new Response('{}', { status: 200 }),
    peerFetch: () => async () => new Response('{}', { status: 404 }),
    deployment: { providers: { local: { models: { 'qwen-a': {}, 'qwen-b': {}, 'qwen-embed': {} } }, clef: { models: { 'clef-v1': {} } } } } as never,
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
  wallMs: 1200, queueWaitMs: 0, activeMs: 1000, judgeMs: 0, turns: 2, revisions: 0,
  requestsByModel: { m: 2 },
  tokens: { input: 200, cacheRead: 800, cacheWrite: 0, output: 100, reasoning: 0 },
  estimatedCostUsd: 0.004,
};

async function seedDatasetAndSuite(app: ReturnType<typeof createEvalApp>, name: string, caseIds: string[], tags: string[] = []) {
  const ds = (await req(app, 'POST', '/datasets', { name, track: 'agent' })).data as Dataset;
  for (const id of caseIds) {
    await req(app, 'POST', `/datasets/${ds.id}/cases`, {
      id, title: `Case ${id}`, tags, body: { agentKind: 'reviewer', inputs: [`Prompt for ${id}`], fixture: { docs: {} } },
    });
  }
  await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
  const suite = (await req(app, 'POST', '/suites', { name: `${name}-suite`, track: 'agent', datasetId: ds.id })).data as Suite;
  return { ds, suite };
}

test('Bradley-Terry ratings center around 1500 with CIs and enforce min 5 human votes provisional rule', () => {
  assert.equal(deriveArenaWinner(-0.24), 'tie');
  assert.equal(deriveArenaWinner(0.24), 'tie');
  assert.equal(deriveArenaWinner(-0.25), 'a');
  assert.equal(deriveArenaWinner(0.25), 'b');

  const comps = [
    ...Array.from({ length: 6 }, () => ({ modelA: 'alpha', modelB: 'beta', score: -0.75 })),
    ...Array.from({ length: 2 }, () => ({ modelA: 'alpha', modelB: 'gamma', score: -0.5 })),
  ];
  const ratings = computeBradleyTerryRatings(comps, 5);
  const alpha = ratings.get('alpha')!;
  const beta = ratings.get('beta')!;
  const gamma = ratings.get('gamma')!;
  assert.equal(alpha.provisional, false);
  assert.equal(beta.provisional, false);
  assert.ok(alpha.rating! > beta.rating!);
  assert.ok(alpha.ratingCi && alpha.ratingCi.low < alpha.rating! && alpha.ratingCi.high > alpha.rating!);
  assert.equal(gamma.provisional, true);
  assert.equal(gamma.rating, null);
  assert.equal(gamma.ratingCi, null);
});

test('Arena blind UI artifacts serve token-scoped CSP previews/source, expire/410 on vote, support skip and Idempotency-Key', async () => {
  let clock = Date.parse('2026-12-24T00:00:00Z');
  const outputs: Record<string, string> = {};
  const app = createEvalApp(makeCtx(), {
    now: () => new Date(clock),
    blindCoinFlip: () => false,
    readAbOutput: async (k) => outputs[k],
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = `<!doctype html><html><head><title>UI</title></head><body><h1>${run.name}</h1></body></html>`;
      return { sessionKey: key, passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 0.92, regraded: false }, metrics: BASE_METRICS };
    },
  });
  try {
    const { ds, suite } = await seedDatasetAndSuite(app, 'ui-ds', ['ui-1', 'ui-2'], ['ui']);
    await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, name: 'run-a', subject: { track: 'agent', agent: 'designer', model: { provider: 'local', modelId: 'qwen-a' } } });
    await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, name: 'run-b', subject: { track: 'agent', agent: 'designer', model: { provider: 'local', modelId: 'qwen-b' } } });
    await app.waitIdle();

    const first = (await req(app, 'POST', '/arena/next', { suiteId: suite.id, sessionKey: 's1' })).data as BlindPair;
    assert.equal(first.exhausted, false);
    assert.equal(first.sideA?.artifact.renderModality, 'html');
    assert.equal(first.sideA?.artifact.content, null, 'UI artifacts must not dump raw HTML as primary content');
    assert.ok(first.sideA?.artifact.previewUrl?.includes(first.pairToken!));
    assert.equal(first.sideA?.artifact.previewUrl?.includes('eval:'), false);

    // Token-scoped preview sets strict CSP headers (both JSON metadata and raw HTML iframe load).
    const prevJson = await req(app, 'GET', `/arena/${first.pairToken}/sides/a/preview`);
    assert.equal(prevJson.status, 200);
    assert.match(prevJson.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.equal(prevJson.data.renderModality, 'html');

    const prevRaw = await req(app, 'GET', `/arena/${first.pairToken}/sides/a/preview?raw=1&theme=dark`);
    assert.equal(prevRaw.status, 200);
    assert.match(prevRaw.contentType, /text\/html/);
    assert.match(String(prevRaw.data), /data-theme="dark"/);

    const srcJson = await req(app, 'GET', `/arena/${first.pairToken}/sides/a/source`);
    assert.equal(srcJson.status, 200);
    assert.match(srcJson.data.content, /<h1>/);

    // Skip deprioritizes within session s1, so next returns the other case.
    const skipped = await req(app, 'POST', `/arena/${first.pairToken}/skip`, { sessionKey: 's1' });
    assert.equal(skipped.status, 200);
    assert.equal(skipped.data.skipped, true);
    const second = (await req(app, 'POST', '/arena/next', { suiteId: suite.id, sessionKey: 's1' })).data as BlindPair;
    assert.notEqual(second.caseId, first.caseId);

    // Vote with continuous score inside tie dead zone (0.2) -> derivedWinner is tie, exact score 0.2 preserved.
    const voteRes = await req(app, 'POST', `/arena/${second.pairToken}/vote`, { score: 0.2, why: 'both calm', tags: ['Calm style'] }, { 'idempotency-key': 'vote-k1' });
    assert.equal(voteRes.status, 200);
    const reveal = voteRes.data as PostVoteReveal;
    assert.equal(reveal.score, 0.2);
    assert.equal(reveal.derivedWinner, 'tie');
    assert.equal(reveal.sideA.stats.passed, true);
    assert.equal(reveal.sideA.stats.cacheHitRate, 0.8);

    // Idempotency-Key replays original reveal even though pairToken is now consumed.
    const replay = await req(app, 'POST', `/arena/${second.pairToken}/vote`, { score: 0.2, why: 'both calm', tags: ['Calm style'] }, { 'idempotency-key': 'vote-k1' });
    assert.equal(replay.status, 200);
    assert.equal(replay.headers.get('idempotency-replayed'), 'true');
    assert.equal(replay.data.preferenceId, reveal.preferenceId);

    // Consumed token returns 410 on preview, source, and non-idempotent vote.
    assert.equal((await req(app, 'GET', `/arena/${second.pairToken}/sides/a/preview`)).status, 410);
    assert.equal((await req(app, 'GET', `/arena/${second.pairToken}/sides/a/source`)).status, 410);
    assert.equal((await req(app, 'POST', `/arena/${second.pairToken}/vote`, { score: 0.5 })).status, 410);

    // Advancing clock past 30m expires unvoted token -> 410.
    clock += 31 * 60_000;
    assert.equal((await req(app, 'POST', `/arena/${first.pairToken}/vote`, { score: -0.5 })).status, 410);

    const stats = (await req(app, 'GET', `/arena/stats?suiteId=${suite.id}`)).data as ArenaStats;
    assert.equal(stats.totalVotes, 1);
    assert.equal(stats.distribution.tie, 1);
    assert.equal(stats.votesByModality.ui, 1);
  } finally {
    await app.stop();
  }
});

test('Living Taste Profile versions traits immutably, preserves pinned/manual traits across refresh, and auto-refreshes at threshold', async () => {
  let clock = Date.parse('2026-12-24T01:00:00Z');
  let synthCalls = 0;
  const app = createEvalApp(makeCtx(), {
    now: () => new Date((clock += 1000)),
    tasteAutoRefreshThreshold: 2,
    synthesizeTasteProfile: async ({ humanVotes }) => {
      synthCalls++;
      return {
        guidance: `Synthesized from ${humanVotes.length} votes`,
        traits: [{ text: 'Prefer direct opening sentence', modalities: ['prose'], importance: 'high', evidenceVoteIds: humanVotes.map((v) => v.id) }],
      };
    },
    readAbOutput: async (k) => `Answer text for ${k}`,
    executeTrial: async (run, trial) => ({ sessionKey: `eval:${run.id}:${trial.caseId}:0`, passed: true, metrics: BASE_METRICS }),
  });
  try {
    const { ds, suite } = await seedDatasetAndSuite(app, 'taste-ds', ['c1', 'c2']);
    await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, name: 'ra', subject: { track: 'agent', agent: 'writer', model: { provider: 'local', modelId: 'qwen-a' } } });
    await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, name: 'rb', subject: { track: 'agent', agent: 'writer', model: { provider: 'local', modelId: 'qwen-b' } } });
    await app.waitIdle();

    // Missing suite override returns 404.
    assert.equal((await req(app, 'GET', `/taste-profile?scope=suite&suiteId=${suite.id}`)).status, 404);

    // Add a pinned manual trait -> creates v2.
    const created = (await req(app, 'POST', '/taste-profile/traits', { text: 'Never pad status updates', modalities: ['prose'], pinned: true, importance: 'high' })).data as TasteTrait;
    assert.equal(created.pinned, true);
    assert.equal(created.origin, 'manual');

    // Cast 2 Arena votes -> reaches threshold=2 and triggers auto-refresh!
    for (let i = 0; i < 2; i++) {
      const p = (await req(app, 'POST', '/arena/next', { suiteId: suite.id })).data as BlindPair;
      await req(app, 'POST', `/arena/${p.pairToken}/vote`, { score: 0.75, why: 'direct opening', tags: ['Clearer'] });
    }
    await app.waitIdle();
    assert.equal(synthCalls, 1);

    const profile = (await req(app, 'GET', '/taste-profile')).data as TasteProfile;
    assert.equal(profile.status, 'fresh');
    assert.equal(profile.pendingVoteCount, 0);
    assert.equal(profile.basedOnVoteCount, 2);
    assert.ok(profile.traits.some((t) => t.id === created.id && t.pinned), 'pinned manual trait must survive refresh');
    const synthTrait = profile.traits.find((t) => t.origin === 'synthesized')!;
    assert.ok(synthTrait);

    // Evidence endpoint returns anchor votes; deleting trait causes subsequent evidence GET to return 404.
    const ev = await req(app, 'GET', `/taste-profile/traits/${synthTrait.id}/evidence`);
    assert.equal(ev.status, 200);
    assert.equal(ev.data.data.length, 2);

    const delRes = await req(app, 'DELETE', `/taste-profile/traits/${synthTrait.id}`);
    assert.equal(delRes.status, 204);
    assert.equal((await req(app, 'GET', `/taste-profile/traits/${synthTrait.id}/evidence`)).status, 404);

    // Manual async refresh returns 202 + Location and replays via Idempotency-Key.
    const ref1 = await req(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global', suiteId: null } }, { 'idempotency-key': 'tp-ref-1' });
    assert.equal(ref1.status, 202);
    const refReplay = await req(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global', suiteId: null } }, { 'idempotency-key': 'tp-ref-1' });
    assert.equal(refReplay.status, 202);
    assert.equal(refReplay.headers.get('idempotency-replayed'), 'true');
    await app.waitIdle();
    const jobDone = (await req(app, 'GET', `/taste-profile/refresh/jobs/${(ref1.data as TasteProfileRefreshJob).jobId}`)).data as TasteProfileRefreshJob;
    assert.equal(jobDone.status, 'completed');

    // Versions endpoint is cursor-paged and immutable.
    const versions = await req(app, 'GET', '/taste-profile/versions?limit=2');
    assert.equal(versions.status, 200);
    assert.equal(versions.data.data.length, 2);
    assert.ok(versions.data.nextCursor);
  } finally {
    await app.stop();
  }
});

test('Taste-fed A/B judge supports classifier+fallback, vision 422 & auto escalation, and with/without taste agreement', async () => {
  const outputs: Record<string, string> = {};
  const classifyCalls: Array<{ state: Record<string, unknown>; instructions: string }> = [];
  const visualCapturesCalled: string[] = [];

  const textFaux = fauxProvider({ provider: 'textp', models: [{ id: 'text-judge', input: ['text'] }] });
  const visionFaux = fauxProvider({ provider: 'visp', models: [{ id: 'vision-judge', input: ['text', 'image'] }] });
  textFaux.setResponses([
    () => fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', score: -0.8, reason: 'no-taste picks A' }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', score: 0.8, reason: 'no-taste picks A swapped' }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', score: 0.9, reason: 'with-taste picks B' }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', score: -0.9, reason: 'with-taste picks B swapped' }), { stopReason: 'toolUse' }),
  ]);
  visionFaux.setResponses([
    () => fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'B', score: 0.8, reason: 'calm UI' }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(fauxToolCall('record_verdict', { winner: 'A', score: -0.8, reason: 'calm UI swapped' }), { stopReason: 'toolUse' }),
  ]);

  const models = createModels();
  models.setProvider(textFaux.provider);
  models.setProvider(visionFaux.provider);
  const origGetAll = models.getAllModels.bind(models);
  models.getAllModels = ((provider?: string) => (
    provider === 'clef'
      ? [{ id: 'clef-1', name: 'Clef', type: 'classifier', api: 'typesafe-system-one', provider: 'clef', baseUrl: 'http://clef', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192 }] as never
      : origGetAll(provider)
  )) as typeof models.getAllModels;
  models.classify = (async (_m, context) => {
    const q = context.questions.better as { instructions?: string };
    classifyCalls.push({ state: context.state as Record<string, unknown>, instructions: q.instructions ?? '' });
    return {
      api: 'typesafe-system-one', provider: 'clef', model: 'clef-1', timestamp: Date.now(), stopReason: 'stop',
      usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      answers: { better: { type: 'choice', value: 'B', probabilities: { A: 0.05, B: 0.92, TIE: 0.03 } } },
    } as never;
  }) as typeof models.classify;

  const app = createEvalApp(makeCtx(), {
    models,
    readAbOutput: async (k) => outputs[k],
    renderVisual: async ({ html, viewports, colorSchemes }) => {
      visualCapturesCalled.push(html);
      return viewports.flatMap((viewport) => colorSchemes.map((colorScheme) => ({ viewport, colorScheme, mimeType: 'image/png', base64: 'iVBORw0KGgo=' })));
    },
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs[key] = trial.caseId === 'ui-1'
        ? `<!doctype html><html><body><h1>${run.name}</h1></body></html>`
        : `Prose answer from ${run.name} on ${trial.caseId}`;
      return { sessionKey: key, passed: true, metrics: BASE_METRICS };
    },
  });
  try {
    const { ds, suite } = await seedDatasetAndSuite(app, 'judge-ds', ['c1', 'ui-1']);
    const r1 = (await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, name: 'r1', subject: { track: 'agent', agent: 'a', model: { provider: 'local', modelId: 'qwen-a' } } })).data as EvalRun;
    const r2 = (await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, name: 'r2', subject: { track: 'agent', agent: 'a', model: { provider: 'local', modelId: 'qwen-b' } } })).data as EvalRun;
    await app.waitIdle();

    await req(app, 'POST', '/taste-profile/traits', { text: 'Prefer calm concise answers', modalities: ['all'], pinned: true });
    // Human prefers r2 (score +0.8) on c1.
    await req(app, 'POST', '/preferences', { datasetId: ds.id, caseId: 'c1', leftRunId: r1.id, rightRunId: r2.id, score: 0.8, modality: 'prose' });

    // 1. Explicit visual on non-vision judge returns 422 visual-judge-unsupported.
    const vis422 = await req(app, 'POST', '/ab', {
      leftRunId: r1.id, rightRunId: r2.id, caseId: 'ui-1',
      judge: { kind: 'llm', modelId: 'textp/text-judge' }, evaluationMode: 'visual',
    });
    assert.equal(vis422.status, 422);
    assert.equal(vis422.data.code, 'visual-judge-unsupported');

    // 2. Auto mode on UI artifact with text-only judge escalates to vision LLM and renders screenshots.
    const visAuto = await req(app, 'POST', '/ab', {
      leftRunId: r1.id, rightRunId: r2.id, caseId: 'ui-1',
      judge: { kind: 'llm', modelId: 'textp/text-judge' }, evaluationMode: 'auto',
      visual: { viewports: ['desktop'], colorSchemes: ['light'] },
      tasteProfile: { scope: 'global' },
    });
    assert.equal(visAuto.status, 200);
    const vVerdict = visAuto.data as ABVerdict;
    assert.equal(vVerdict.evaluationMode, 'visual');
    assert.equal(vVerdict.judgeResolution.reason, 'visual-escalation');
    assert.equal(vVerdict.judgeResolution.effectiveJudge.modelId, 'visp/vision-judge');
    assert.equal(vVerdict.visual?.capturesUsed, 2);
    assert.equal(vVerdict.tasteProfile?.scope, 'global');
    assert.equal(visualCapturesCalled.length, 2);

    // 3. Classifier judge compiles taste profile into instructions & state; batch mode returns 202.
    const batchRes = await req(app, 'POST', '/ab', {
      leftRunId: r1.id, rightRunId: r2.id, caseIds: ['c1'],
      judge: { kind: 'llm', modelId: 'textp/text-judge' },
      decisionModel: { kind: 'classifier', modelId: 'clef/clef-1' },
      decisionConfidenceThreshold: 0.8,
      tasteProfile: { scope: 'global' },
      positionSwap: false,
    });
    assert.equal(batchRes.status, 202);
    await app.waitIdle();
    const job = (await req(app, 'GET', `/ab/jobs/${(batchRes.data as AbJudgeJob).jobId}`)).data as AbJudgeJob;
    assert.equal(job.status, 'completed');
    assert.equal(job.verdicts.length, 1);
    assert.equal(job.verdicts[0]!.tasteProfile?.compiledInto, 'classifier-instructions');
    assert.equal(job.verdicts[0]!.escalatedFromDecisionModel, false);
    assert.match(classifyCalls[0]!.instructions, /Prefer calm concise answers/);

    // 4. Run text-judge WITHOUT taste (picks A) and WITH taste (picks B) -> agreement tasteComparison shows improvement!
    const noTaste = await req(app, 'POST', '/ab', {
      leftRunId: r1.id, rightRunId: r2.id, caseId: 'c1',
      judge: { kind: 'llm', modelId: 'textp/text-judge' }, evaluationMode: 'text',
    });
    assert.equal(noTaste.status, 200);
    const withTaste = await req(app, 'POST', '/ab', {
      leftRunId: r1.id, rightRunId: r2.id, caseId: 'c1',
      judge: { kind: 'llm', modelId: 'textp/text-judge' }, evaluationMode: 'text',
      tasteProfile: { scope: 'global' },
    });
    assert.equal(withTaste.status, 200);

    const ag = (await req(app, 'GET', `/agreement?datasetId=${ds.id}&judgeModel=textp/text-judge`)).data as AgreementReport;
    assert.equal(ag.tasteComparison.withoutTaste?.observedAgreement, 0);
    assert.equal(ag.tasteComparison.withTaste?.observedAgreement, 1);
    assert.equal(ag.tasteComparison.deltaObservedAgreement, 1);
    assert.ok(ag.byModality.length >= 1);
  } finally {
    await app.stop();
  }
});

test('3-pillar Leaderboard exposes freshness & freshOnly, and Baseline Refresh skips current cells and supports cancel', async () => {
  let releaseSecondRun!: () => void;
  const gate = new Promise<void>((r) => { releaseSecondRun = r; });
  let blockRuns = false;
  const app = createEvalApp(makeCtx({ settings: { maxConcurrency: 1 } }), {
    executeTrial: async (_run, trial) => {
      if (blockRuns) await gate;
      return { sessionKey: `eval:${_run.id}:${trial.caseId}:0`, passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false }, metrics: BASE_METRICS };
    },
  });
  try {
    const { ds, suite } = await seedDatasetAndSuite(app, 'fresh-ds', ['c1']);
    await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, datasetVersion: 1, name: 'qa-v1', subject: { track: 'agent', agent: 'a', model: { provider: 'local', modelId: 'qwen-a' } } });
    await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, datasetVersion: 1, name: 'qb-v1', subject: { track: 'agent', agent: 'a', model: { provider: 'local', modelId: 'qwen-b' } } });
    await app.waitIdle();

    // Bump dataset to v2 and run only qwen-a on v2 -> qwen-a is current, qwen-b is stale.
    await req(app, 'POST', `/datasets/${ds.id}/cases`, { id: 'c2', title: 'Case c2', body: { agentKind: 'reviewer', inputs: ['Prompt c2'], fixture: { docs: {} } } });
    await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v2' });
    await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, datasetVersion: 2, name: 'qa-v2', subject: { track: 'agent', agent: 'a', model: { provider: 'local', modelId: 'qwen-a' } } });
    await app.waitIdle();

    const lb = (await req(app, 'GET', '/leaderboard?track=agent')).data as LeaderboardSummary;
    assert.equal(lb.minVotesForRating, 5);
    assert.equal(lb.freshnessSummary.current, 1);
    assert.equal(lb.freshnessSummary.stale, 1);
    const qb = lb.entries.find((e) => e.modelId === 'local/qwen-b')!;
    assert.equal(qb.suites[0]!.freshness, 'stale');
    assert.equal(qb.suites[0]!.evaluatedDatasetVersion, 1);
    assert.equal(qb.suites[0]!.latestDatasetVersion, 2);

    const freshLb = (await req(app, 'GET', '/leaderboard?track=agent&freshOnly=true')).data as LeaderboardSummary;
    assert.equal(freshLb.freshOnly, true);
    assert.equal(freshLb.entries.length, 1);
    assert.equal(freshLb.entries[0]!.modelId, 'local/qwen-a');

    // Baseline refresh default mode (stale_and_missing) skips current qwen-a and plans stale qwen-b (filtering out qwen-embed & clef!).
    const refRes = await req(app, 'POST', '/baseline/refresh', { suiteIds: [suite.id] }, { 'idempotency-key': 'base-1' });
    assert.equal(refRes.status, 202);
    const refJob = refRes.data as BaselineRefreshJob;
    assert.equal(refJob.plannedCount, 1);
    assert.equal(refJob.skippedCount, 1);
    assert.equal(refJob.planned[0]!.modelKey, 'local/qwen-b');
    assert.equal(refJob.skipped[0]!.modelKey, 'local/qwen-a');
    assert.equal(refJob.modelKeys.includes('local/qwen-embed'), false);
    assert.equal(refJob.modelKeys.includes('clef/clef-v1'), false);

    // Idempotency replay returns identical job.
    const refReplay = await req(app, 'POST', '/baseline/refresh', { suiteIds: [suite.id] }, { 'idempotency-key': 'base-1' });
    assert.equal(refReplay.status, 202);
    assert.equal(refReplay.headers.get('idempotency-replayed'), 'true');
    assert.equal((refReplay.data as BaselineRefreshJob).jobId, refJob.jobId);

    await app.waitIdle();
    const done = (await req(app, 'GET', `/baseline/refresh/${refJob.jobId}`)).data as BaselineRefreshJob;
    assert.equal(done.status, 'completed');
    assert.equal(done.progress.completedRuns, 1);
    assert.equal(done.spawnedRunIds.length, 1);
    // Cancelling terminal job returns 409.
    assert.equal((await req(app, 'POST', `/baseline/refresh/${refJob.jobId}/cancel`, {})).status, 409);

    // Force-all with cancel stops spawning remaining runs.
    blockRuns = true;
    const forceRes = await req(app, 'POST', '/baseline/refresh', { mode: 'force_all', suiteIds: [suite.id], concurrency: 1 });
    assert.equal(forceRes.status, 202);
    const forceId = (forceRes.data as BaselineRefreshJob).jobId;
    const cancelRes = await req(app, 'POST', `/baseline/refresh/${forceId}/cancel`, {});
    assert.equal(cancelRes.status, 200);
    assert.equal((cancelRes.data as BaselineRefreshJob).status, 'cancelled');
    releaseSecondRun();
    await app.waitIdle();
    const afterCancel = (await req(app, 'GET', `/baseline/refresh/${forceId}`)).data as BaselineRefreshJob;
    assert.equal(afterCancel.status, 'cancelled');
    assert.ok(afterCancel.spawnedRunIds.length <= 1);
  } finally {
    await app.stop();
  }
});

test('review fixes: concurrent taste refresh deduplicates, composite judgeModel filters match, and a2ui preview renders components', async () => {
  let releaseSynth!: () => void;
  const gate = new Promise<void>((r) => { releaseSynth = r; });
  let synthCalls = 0;
  const a2uiPayload = JSON.stringify({
    surfaceUpdate: {
      surfaceId: 's1',
      components: [{ id: 't1', Text: { text: 'Calm Notification Settings' } }, { id: 'b1', Button: { label: 'Save' } }],
    },
  });
  const app = createEvalApp(makeCtx(), {
    executeTrial: async (run, trial) => ({
      sessionKey: `eval:${run.id}:${trial.caseId}:0`,
      passed: true,
      assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false },
      metrics: BASE_METRICS,
    }),
    readAbOutput: async () => a2uiPayload,
    synthesizeTasteProfile: async () => {
      synthCalls++;
      await gate;
      return { guidance: 'Keep calm UI.', traits: [{ text: 'Calm UI', modalities: ['ui'], domains: ['ui'], importance: 'high', evidenceVoteIds: [] }] };
    },
  });
  try {
    // 1. Concurrent taste profile refreshes share the in-flight job and avoid UNIQUE version conflicts.
    const j1 = (await req(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global' } })).data as TasteProfileRefreshJob;
    const j2 = (await req(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global' } })).data as TasteProfileRefreshJob;
    assert.equal(j2.jobId, j1.jobId);
    releaseSynth();
    await app.waitIdle();
    assert.equal(synthCalls, 1);
    assert.equal(((await req(app, 'GET', `/taste-profile/refresh/jobs/${j1.jobId}`)).data as TasteProfileRefreshJob).status, 'completed');

    // 2. A2UI preview renders components instead of raw JSON fallback.
    const ds = (await req(app, 'POST', '/datasets', { name: 'a2ui-ds', track: 'agent', description: '' })).data as { id: string };
    await req(app, 'POST', `/datasets/${ds.id}/cases`, { id: 'a2ui-1', title: 'A2UI case', tags: ['a2ui'], body: { agentKind: 'designer', inputs: ['Build A2UI'], fixture: { docs: {} } } });
    await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
    const rA = (await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'm1', subject: { track: 'agent', agent: 'designer', model: { provider: 'local', modelId: 'qwen-a' } } })).data as { id: string };
    const rB = (await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'm2', subject: { track: 'agent', agent: 'designer', model: { provider: 'local', modelId: 'qwen-b' } } })).data as { id: string };
    await app.waitIdle();
    const pair = (await req(app, 'POST', '/arena/next', { datasetId: ds.id })).data as BlindPair;
    assert.equal(pair.sideA!.artifact.renderModality, 'a2ui');
    const previewRes = await req(app, 'GET', `/arena/${pair.pairToken}/sides/a/preview?raw=1`, undefined, { accept: 'text/html' });
    assert.equal(previewRes.status, 200);
    assert.match(String(previewRes.data), /data-a2ui-preview="true"/);
    assert.match(String(previewRes.data), /Calm Notification Settings/);

    // 3. Composite decision+primary judgeModel matches GET /agreement?judgeModel=primary and GET /ab?judgeModel=primary.
    await req(app, 'POST', '/preferences', { datasetId: ds.id, caseId: 'a2ui-1', leftRunId: rA.id, rightRunId: rB.id, winner: 'left', score: -1, source: 'human' });
    await req(app, 'POST', '/preferences', { datasetId: ds.id, caseId: 'a2ui-1', leftRunId: rA.id, rightRunId: rB.id, winner: 'left', score: -1, source: 'llm', judgeModel: 'clef/clef-v1 + textp/text-judge' });
    const ag = (await req(app, 'GET', `/agreement?datasetId=${ds.id}&judgeModel=textp/text-judge`)).data as AgreementReport;
    assert.equal(ag.pairedCount, 1);
    const abList = (await req(app, 'GET', `/ab?leftRunId=${rA.id}&rightRunId=${rB.id}&judgeModel=textp/text-judge`)).data as { data: unknown[] };
    assert.equal(abList.data.length, 1);
  } finally {
    await app.stop();
  }
});

test('Arena propagates artifactKind, keeps a2ui sandboxed via previewUrl, and preserves includeRetired scope on vote/skip', async () => {
  const sleeperCard = JSON.stringify({ kind: 'lineup', week: 8, summary: 'Start Nabers over Allen.', starters: [] });
  const a2uiPayload = JSON.stringify({
    title: 'Settings',
    surfaceId: 's1',
    messages: [{ surfaceUpdate: { surfaceId: 's1', components: [{ id: 't1', Text: { text: 'Sandbox A2UI' } }] } }],
  });
  const app = createEvalApp(makeCtx({
    deployment: {
      providers: {
        local: {
          models: { 'active-a': {}, 'active-b': {} },
        },
      },
    } as never,
  }), {
    executeTrial: async (run, trial) => ({
      sessionKey: `eval:${run.id}:${trial.caseId}:0`,
      passed: true,
      assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false },
      metrics: BASE_METRICS,
    }),
    readAbOutput: async (key) => (key.includes('A2UI-1') ? a2uiPayload : sleeperCard),
  });
  try {
    const ds = (await req(app, 'POST', '/datasets', { name: 'sleeper-cards-ds', track: 'agent', description: '' })).data as { id: string };
    await req(app, 'POST', `/datasets/${ds.id}/cases`, {
      id: 'SL-1',
      title: 'Week 8 lineup',
      tags: ['sleeper'],
      body: { agentKind: 'sleeper', artifactKind: 'sleeper.cards', inputs: ['Set week 8 lineup'], fixture: { docs: {} } },
    });
    await req(app, 'POST', `/datasets/${ds.id}/cases`, {
      id: 'A2UI-1',
      title: 'A2UI surface',
      tags: ['a2ui'],
      body: { agentKind: 'designer', artifactKind: 'a2ui.surface', inputs: ['Build settings'], fixture: { docs: {} } },
    });
    await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
    await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'active-a', subject: { track: 'agent', agent: 'sleeper', model: { provider: 'local', modelId: 'active-a' } } });
    await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'active-b', subject: { track: 'agent', agent: 'sleeper', model: { provider: 'local', modelId: 'active-b' } } });
    await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'retired-c', subject: { track: 'agent', agent: 'sleeper', model: { provider: 'local', modelId: 'retired-c' } } });
    await app.waitIdle();

    // Default excludes retired-c -> 2 cases * 1 pair = 2 eligible pairs; artifactKind is preserved.
    const defaultPair = (await req(app, 'POST', '/arena/next', { datasetId: ds.id, modality: 'prose' })).data as BlindPair;
    assert.equal(defaultPair.exhausted, false);
    assert.equal(defaultPair.progress.eligiblePairs, 1);
    assert.equal(defaultPair.sideA!.artifact.artifactKind, 'sleeper.cards');
    assert.equal(defaultPair.sideA!.artifact.content, sleeperCard);

    // A2UI stays sandboxed behind previewUrl (content is null so live card actions cannot run in Arena).
    const a2uiPair = (await req(app, 'POST', '/arena/next', { datasetId: ds.id, modality: 'ui' })).data as BlindPair;
    assert.equal(a2uiPair.sideA!.artifact.artifactKind, 'a2ui.surface');
    assert.equal(a2uiPair.sideA!.artifact.renderModality, 'a2ui');
    assert.equal(a2uiPair.sideA!.artifact.content, null);
    assert.ok(a2uiPair.sideA!.artifact.previewUrl?.includes('/preview'));

    // includeRetired=true unlocks all 6 cross-model pairs (2 cases * C(3,2) = 6) and vote reveal preserves that count.
    const retiredPair = (await req(app, 'POST', '/arena/next', { datasetId: ds.id, includeRetired: true })).data as BlindPair;
    assert.equal(retiredPair.progress.eligiblePairs, 6);
    const reveal = (await req(app, 'POST', `/arena/${retiredPair.pairToken}/vote`, { score: -1, includeRetired: true })).data as PostVoteReveal;
    assert.equal(reveal.progress.eligiblePairs, 6);
    assert.equal(reveal.progress.remainingPairs, 5);
  } finally {
    await app.stop();
  }
});

test('Arena prioritizes apples-to-apples passing pairs with matching verdicts over correctness disagreements, empty outputs, and near-identical pairs', async () => {
  const outputs = new Map<string, string>();
  const app = createEvalApp(makeCtx({
    deployment: { providers: { local: { models: { 'm-a': {}, 'm-b': {} } } } } as never,
  }), {
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      const isA = run.name === 'run-a';
      let passed = true;
      if (trial.caseId === 'CASE-AAA-SAME') {
        outputs.set(key, '## Verdict\napprove\n\n## Takeaway\nAll checks passed cleanly.');
      } else if (trial.caseId === 'CASE-BBB-EMPTY') {
        outputs.set(key, isA ? '' : 'Substantial response when the other side failed with empty output.');
      } else if (trial.caseId === 'CASE-CCC-FAIL-SPLIT') {
        passed = isA;
        outputs.set(key, isA ? 'Passing detailed analysis of the PR.' : 'Failed broken output missing everything.');
      } else if (trial.caseId === 'CASE-DDD-OPPOSING-VERDICT') {
        outputs.set(key, isA
          ? '## Verdict\napprove\n\n## Takeaway\nLooks good to merge, all edge cases handled.'
          : '## Verdict\nrequest_changes\n\n## Takeaway\nBlocking race condition in session startup.');
      } else if (trial.caseId === 'CASE-EEE-WAIVER-SPLIT') {
        outputs.set(key, JSON.stringify({
          kind: 'waivers',
          summary: isA ? 'Claim Gardner Minshew II at priority 8.' : 'Claim Brandon Aubrey first to fill the open kicker slot.',
          candidates: [{ rank: 1, player: { name: isA ? 'Gardner Minshew II' : 'Brandon Aubrey' }, why: isA ? 'Only named starter available.' : 'Top kicker projection ahead of bye weeks.' }],
        }));
      } else {
        // Both pass and agree on approve, communicating the same takeaway in noticeably different style & length.
        outputs.set(key, isA
          ? '## Verdict\napprove\n\n## Takeaway\nReady to merge: retries now clear flushing before scheduling the next timer, closing the dropped-retry race.'
          : '## Verdict\napprove\n\n## Takeaway\nOverall this pull request looks solid and addresses the timing issue well. Specifically, clearing the flushing set before calling retry prevents any immediate timer callback from being skipped when the previous promise settles, and the test suite now waits deterministically for both retry timers before moving the fake clock forward.');
      }
      return {
        sessionKey: key,
        passed,
        assertions: { delivered: true, codeScores: {}, finalScore: passed ? 0.9 : 0.2, regraded: false },
        metrics: trial.caseId === 'CASE-BBB-EMPTY' && isA
          ? { ...BASE_METRICS, tokens: { ...BASE_METRICS.tokens, output: 0 } }
          : BASE_METRICS,
      };
    },
    readAbOutput: async (key) => outputs.get(key),
  });
  try {
    const ds = (await req(app, 'POST', '/datasets', { name: 'taste-apples-ds', track: 'agent', description: '' })).data as { id: string };
    for (const id of ['CASE-AAA-SAME', 'CASE-BBB-EMPTY', 'CASE-CCC-FAIL-SPLIT', 'CASE-DDD-OPPOSING-VERDICT', 'CASE-EEE-WAIVER-SPLIT', 'CASE-ZZZ-APPLES']) {
      await req(app, 'POST', `/datasets/${ds.id}/cases`, { id, title: id, tags: [], body: { agentKind: 'reviewer', artifactKind: 'github.review', inputs: [`Prompt ${id}`], fixture: { docs: {} } } });
    }
    await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
    await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'run-a', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'm-a' } } });
    await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'run-b', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'm-b' } } });
    await app.waitIdle();

    // Even though CASE-ZZZ-APPLES sorts last alphabetically, it beats identical, empty, pass/fail split, and opposing-verdict pairs.
    const first = (await req(app, 'POST', '/arena/next', { datasetId: ds.id })).data as BlindPair;
    assert.equal(first.caseId, 'CASE-ZZZ-APPLES');
  } finally {
    await app.stop();
  }
});

test('Vision/defect cases tagged ui with prose output render as text analysis, never HTML iframe previews', async () => {
  const outputs = new Map<string, string>();
  const app = createEvalApp(makeCtx({
    deployment: { providers: { local: { models: { 'm-a': {}, 'm-b': {} } } } } as never,
  }), {
    blindCoinFlip: () => false,
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:0`;
      outputs.set(
        key,
        run.name === 'run-a'
          ? 'I inspected screenshot.png.\n\n- Cards are clipped mid-word ("305 THR").\n- Footer contradicts critical alerts.'
          : 'Visual audit of screenshot.png:\n\n- Header badges wrap inconsistently.\n- Contrast on RETRYING fails WCAG AA.',
      );
      return { sessionKey: key, passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 0.9, regraded: false }, metrics: BASE_METRICS };
    },
    readAbOutput: async (key) => outputs.get(key),
  });
  try {
    const ds = (await req(app, 'POST', '/datasets', { name: 'vision-ui-core', track: 'agent', description: '' })).data as { id: string };
    await req(app, 'POST', `/datasets/${ds.id}/cases`, {
      id: 'case_vision_mobile_overflow',
      title: 'Mobile 390px PR Queue: horizontal table overflow',
      tags: ['agent', 'defects', 'mobile', 'ui', 'vision'],
      body: { agentKind: 'general', inputs: ['Inspect screenshot.png'], fixture: { docs: {} } },
    });
    await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
    await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'run-a', subject: { track: 'agent', agent: 'general', model: { provider: 'local', modelId: 'm-a' } } });
    await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'run-b', subject: { track: 'agent', agent: 'general', model: { provider: 'local', modelId: 'm-b' } } });
    await app.waitIdle();

    const pair = (await req(app, 'POST', '/arena/next', { datasetId: ds.id })).data as BlindPair;
    assert.equal(pair.exhausted, false);
    assert.equal(pair.sideA?.artifact.renderModality, 'text');
    assert.equal(pair.sideB?.artifact.renderModality, 'text');
    assert.equal(pair.sideA?.artifact.modality, 'analysis');
    assert.equal(pair.sideA?.artifact.previewUrl, null);
    assert.equal(pair.sideB?.artifact.previewUrl, null);
    const combined = `${pair.sideA?.artifact.content ?? ''}\n${pair.sideB?.artifact.content ?? ''}`;
    assert.match(combined, /Cards are clipped/);
    assert.match(combined, /Header badges wrap/);

    // Mockup-tagged HTML fragments without an html key still render as sandboxed HTML previews, and defects-only code stays code.
    const { inferModality } = await import('../src/modality.ts');
    assert.equal(inferModality({ tags: ['mockups'] } as never, 'output', '<div class="card">Hi</div>').renderModality, 'html');
    assert.equal(inferModality({ tags: ['defects'] } as never, 'output', '```ts\nconst x = 1;\n```').modality, 'code');
  } finally {
    await app.stop();
  }
});

test('selectSessionArtifact ignores secondary contract.changes audit JSON and Taste synthesis dedupes multi-tag votes cleanly', async () => {
  const { selectSessionArtifact } = await import('../src/arena.ts');
  const specJson = JSON.stringify({ kind: 'rest', title: 'Sessions API', version: 1, intent: { purpose: 'Manage sessions' }, document: { openapi: '3.1.0', paths: {} }, choices: [] });
  const changesJson = JSON.stringify({ entries: [{ changeHash: 'abc123', summary: 'internal audit' }] });
  const picked = selectSessionArtifact(
    {
      inputs: [],
      outcome: { status: 'done', answer: '' },
      turns: 2,
      usage: { input: 0, output: 0, cacheRead: 0 },
      artifacts: {
        'contract.changes': [{ version: 1, content: changesJson } as never],
        'contract.spec': [{ version: 1, content: specJson } as never],
      },
      docs: {},
      runs: [],
    },
    { body: { artifactKind: 'contract.changes' } } as never,
  );
  assert.equal(picked?.artifactKey, 'contract.spec');
  assert.equal(picked?.rawContent, specJson);
  assert.doesNotMatch(picked?.rawContent ?? '', /### contract\.changes/);

  // Taste synthesis deduplicates a single vote's `why` across tags, avoids inverted "Prefer ... Too verbose", and drops `general: `.
  const app = createEvalApp(makeCtx(), {
    readAbOutput: async (k) => `Response text for ${k}`,
    executeTrial: async (run, trial) => ({ sessionKey: `eval:${run.id}:${trial.caseId}:0`, passed: true, metrics: BASE_METRICS }),
  });
  try {
    const { ds, suite } = await seedDatasetAndSuite(app, 'taste-dedupe', ['c1', 'c2', 'c3']);
    await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, name: 'ra', subject: { track: 'agent', agent: 'writer', model: { provider: 'local', modelId: 'qwen-a' } } });
    await req(app, 'POST', '/runs', { track: 'agent', suiteId: suite.id, datasetId: ds.id, name: 'rb', subject: { track: 'agent', agent: 'writer', model: { provider: 'local', modelId: 'qwen-b' } } });
    await app.waitIdle();

    const p1 = (await req(app, 'POST', '/arena/next', { suiteId: suite.id })).data as BlindPair;
    await req(app, 'POST', `/arena/${p1.pairToken}/vote`, {
      score: -1, why: 'Too much jargony nonsense in B', tags: ['Clearer', 'Too verbose'],
    });
    const p2 = (await req(app, 'POST', '/arena/next', { suiteId: suite.id })).data as BlindPair;
    await req(app, 'POST', `/arena/${p2.pairToken}/vote`, {
      score: 0.5, why: 'Lead with the direct answer', tags: [],
    });
    const p3 = (await req(app, 'POST', '/arena/next', { suiteId: suite.id })).data as BlindPair;
    await req(app, 'POST', `/arena/${p3.pairToken}/vote`, {
      score: -0.5, why: 'Packed with four rows of buttons', tags: ['Too cluttered'],
    });

    const job = (await req(app, 'POST', '/taste-profile/refresh', { scope: { type: 'global', suiteId: null } })).data as TasteProfileRefreshJob;
    assert.equal(job.status === 'queued' || job.status === 'running' || job.status === 'completed', true);
    await app.waitIdle();

    const profile = (await req(app, 'GET', '/taste-profile?scope=global')).data as TasteProfile;
    const texts = profile.traits.map((t) => t.text);
    assert.equal(texts.filter((t) => t.includes('Too much jargony nonsense')).length, 1);
    assert.ok(texts.some((t) => t === 'Lead with the direct answer'), `expected raw untagged sample without general: prefix, got ${JSON.stringify(texts)}`);
    assert.ok(!texts.some((t) => t.startsWith('general:')), `unexpected general: prefix in ${JSON.stringify(texts)}`);
    assert.ok(texts.some((t) => /Avoid outputs that are too verbose/i.test(t)), `expected negative phrasing for Too verbose, got ${JSON.stringify(texts)}`);
    assert.ok(texts.some((t) => t === 'Avoid too cluttered — Packed with four rows of buttons'), `expected negative phrasing with sample, got ${JSON.stringify(texts)}`);
  } finally {
    await app.stop();
  }
});

test('Arena unwraps delivered artifact envelopes and formats GitHub review delivery JSON into canonical github.review markdown', async () => {
  const app = createEvalApp(makeCtx({
    deployment: { providers: { local: { models: { 'm-a': {}, 'm-b': {} } } } } as never,
  }), {
    blindCoinFlip: () => false,
    executeTrial: async (run, trial) => {
      if (trial.caseId === 'case-review') {
        const delivered = [{
          commitId: '91a1f0683697d7aeca819e1387922b3e7096a10',
          event: 'APPROVE',
          body: run.name === 'run-a'
            ? 'Looks solid: ENOENT only.\n\n1 nit inline.\n\n<details><summary>What I checked</summary>Verified</details>'
            : 'Clean fix: only swallows ENOENT and rethrows the rest.\n\n<details><summary>What I checked</summary>Read diff</details>',
          comments: [{ path: 'pr.cjs', line: 12, body: run.name === 'run-a' ? '**nit**: rename helper' : '**nit**: clarify helper name' }],
        }];
        return { sessionKey: `eval:${run.id}:${trial.caseId}:0`, passed: true, delivered, metrics: BASE_METRICS };
      }
      const delivered = [
        {
          kind: 'mockup.html',
          version: 1,
          hash: 'h1',
          content: run.name === 'run-a' ? '<!doctype html><html><body><h1>A-v1</h1></body></html>' : '<!doctype html><html><body><h1>B-v1</h1></body></html>',
        },
        {
          kind: 'mockup.html',
          version: 2,
          hash: 'h2',
          content: run.name === 'run-a' ? '<!doctype html><html><body><h1>A-v2</h1></body></html>' : '<!doctype html><html><body><h1>B-v2</h1></body></html>',
        },
      ];
      return { sessionKey: `eval:${run.id}:${trial.caseId}:0`, passed: true, delivered, metrics: BASE_METRICS };
    },
  });
  try {
    const ds = (await req(app, 'POST', '/datasets', { name: 'delivered-unwrap', track: 'agent', description: '' })).data as { id: string };
    await req(app, 'POST', `/datasets/${ds.id}/cases`, { id: 'case-review', title: 'Review PR', tags: [], body: { agentKind: 'reviewer', inputs: ['Review PR'], fixture: { docs: {} } } });
    await req(app, 'POST', `/datasets/${ds.id}/cases`, { id: 'case-mockup', title: 'Mockup UI', tags: ['mockups'], body: { agentKind: 'general', inputs: ['Design UI'], fixture: { docs: {} } } });
    await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
    await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'run-a', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'm-a' } } });
    await req(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, datasetVersion: 1, name: 'run-b', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'm-b' } } });
    await app.waitIdle();

    const p1 = (await req(app, 'POST', '/arena/next', { datasetId: ds.id, modality: 'prose' })).data as BlindPair;
    assert.equal(p1.caseId, 'case-review');
    assert.equal(p1.sideA?.artifact.artifactKind, 'github.review');
    assert.doesNotMatch(p1.sideA?.artifact.content ?? '', /commitId/);
    assert.match(p1.sideA?.artifact.content ?? '', /## Verdict\napprove/);
    assert.match(p1.sideA?.artifact.content ?? '', /- nit: pr\.cjs:12 —/);

    const p2 = (await req(app, 'POST', '/arena/next', { datasetId: ds.id, modality: 'ui' })).data as BlindPair;
    assert.equal(p2.caseId, 'case-mockup');
    assert.equal(p2.sideA?.artifact.artifactKind, 'mockup.html');
    assert.equal(p2.sideA?.artifact.renderModality, 'html');
    assert.ok(p2.sideA?.artifact.previewUrl);
    const srcA = (await req(app, 'GET', `/arena/${p2.pairToken}/sides/a/source`)).data as { content?: string };
    const srcText = typeof srcA === 'string' ? srcA : (srcA.content ?? JSON.stringify(srcA));
    assert.match(srcText, /[AB]-v2/);
    assert.doesNotMatch(srcText, /[AB]-v1/);
  } finally {
    await app.stop();
  }
});
