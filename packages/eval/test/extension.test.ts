import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createModels, createProvider, envApiKeyAuth, fauxProvider } from '@earendil-works/pi-ai';
import { typesafeSystemOneApi } from '@earendil-works/pi-ai/api/typesafe-system-one.lazy';
import { sessionDirName } from '@quack/distributor/containers';
import type { Declaration, Rubric, Verdict } from '@quack/judge';
import { artifactsExtension, inProcessFetch, seal, type AppContext, type ArtifactKind, type EvalAdapter } from '@quack/sdk';
import { openSession } from '@quack/session';
import { defineWorkflow, runWorkflow, workflowExtension } from '@quack/workflows';
import { createEvalApp, manifest, mirrorRunToLangfuse, openBlobStore, readSession, runJudgeTrial, settingsProblems } from '../src/index.ts';
import type { EvalRun } from '../src/types.ts';

const TEST_RUBRIC: Rubric = {
  name: 'test.rubric',
  version: 1,
  threshold: 0.8,
  criteria: [{ id: 'quality', checks: [{ id: 'valid', label: 'valid output', weight: 1, code: (a) => ({ met: a.includes('good') ? 1 : 0 }) }] }],
};
const TEST_DECL: Declaration = { scopes: {}, checks: {} };
const TEST_ADAPTER: EvalAdapter = {
  kind: 'test.artifact',
  judge: { rubric: TEST_RUBRIC, declaration: TEST_DECL, inputs: async (_s, c) => ({ body: c }) },
};

function makeCtx(over: Partial<AppContext> = {}): AppContext {
  return {
    settings: { maxConcurrency: 2, defaultRetainDays: 7 },
    dbPath: ':memory:',
    distributorUrl: 'http://dist.local',
    fetch: async () => new Response('{}', { status: 200 }),
    peerFetch: () => async () => new Response('{}', { status: 404 }),
    deployment: { providers: { local: { models: { qwen: {} } }, clef: { models: { clef: {} } } } } as never,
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
  const data = res.status === 204 ? null : ct.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, data };
}

test('settingsProblems validates eval settings cleanly', () => {
  assert.deepEqual(settingsProblems(undefined), []);
  assert.deepEqual(settingsProblems({ maxConcurrency: 2, defaultRetainDays: 14, upstreamUrl: 'http://100.64.0.6:18081/apps/eval', langfuseMirror: true }), []);
  assert.ok(settingsProblems({ maxConcurrency: 0 }).length > 0);
  assert.ok(settingsProblems({ bogus: true }).length > 0);
  assert.ok(settingsProblems({ upstreamUrl: 'not-a-url' }).length > 0);
});

test('datasets, immutable versions, judge track execution, baselines, comparison reports, and markdown', async () => {
  let clock = Date.parse('2026-11-28T12:00:00Z');
  const app = createEvalApp(makeCtx(), {
    adapters: [TEST_ADAPTER],
    models: createModels(),
    now: () => new Date((clock += 1000)),
    gitSha: 'aaaa1111bbbb2222',
  });
  try {
    // Configure model rates
    const rateRes = await req(app, 'PUT', '/rates/local/qwen', { inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.1, localEquivalent: true });
    assert.equal(rateRes.status, 200);
    const modelsRes = await req(app, 'GET', '/models');
    assert.equal(modelsRes.status, 200);
    assert.equal((modelsRes.data.models as Array<{ modelId: string; rate: { inputPerMillion: number } }>).find((m) => m.modelId === 'qwen')?.rate.inputPerMillion, 1);

    // Create Judge dataset and capture 2 cases from fake distributor exports
    const dsRes = await req(app, 'POST', '/datasets', { name: 'judge-core', track: 'judge', description: 'core cases' });
    assert.equal(dsRes.status, 201);
    const dsId = dsRes.data.id;

    // Empty pin is refused
    const emptyPin = await req(app, 'POST', `/datasets/${dsId}/versions`, { note: 'empty' });
    assert.equal(emptyPin.status, 500);

    const blob1 = app.blobs.put(JSON.stringify({ body: 'good artifact' }));
    const blob2 = app.blobs.put(JSON.stringify({ body: 'bad artifact' }));
    const c1 = await req(app, 'POST', `/datasets/${dsId}/cases`, {
      id: 'c1', title: 'Good case',
      body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good artifact', evidenceInputsBlob: blob1 }] },
      labels: { expectedPassed: true },
    });
    const c2 = await req(app, 'POST', `/datasets/${dsId}/cases`, {
      id: 'c2', title: 'Bad case',
      body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'bad artifact', evidenceInputsBlob: blob2 }] },
      labels: { expectedPassed: false },
    });
    assert.equal(c1.status, 201);
    assert.equal(c2.status, 201);

    // Patch draft label and pin v1
    const patched = await req(app, 'PATCH', `/cases/${c2.data.hash}`, { title: 'Bad case updated' });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.title, 'Bad case updated');

    const v1 = await req(app, 'POST', `/datasets/${dsId}/versions`, { note: 'initial gold' });
    assert.equal(v1.status, 201);
    assert.equal(v1.data.version, 1);
    assert.equal(v1.data.caseHashes.length, 2);

    // Start Baseline Judge Run
    const r1 = await req(app, 'POST', '/runs', {
      track: 'judge', datasetId: dsId, name: 'base-v1',
      subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' }, decisionModel: null },
      criteria: { track: 'judge', requireZeroOutages: true },
      repeat: 1,
    });
    assert.equal(r1.status, 201);
    await app.waitIdle();

    const r1Done = await req(app, 'GET', `/runs/${r1.data.id}`);
    assert.equal(r1Done.data.status, 'completed');
    assert.equal(r1Done.data.summary.passRate, 1);
    assert.equal(r1Done.data.summary.f1, 1);

    // Promote to baseline
    const baseRes = await req(app, 'POST', `/runs/${r1.data.id}/baseline`, { isBaseline: true, tag: 'prod-v1' });
    assert.equal(baseRes.data.isBaseline, true);
    assert.equal(baseRes.data.baselineTag, 'prod-v1');

    // Run candidate via Suite with custom criteria that differs -> checks drift warning & comparison
    const suiteRes = await req(app, 'POST', '/suites', {
      name: 'judge-regression', track: 'judge', datasetId: dsId, datasetVersion: 1,
      criteria: { track: 'judge', requireZeroOutages: true, maxEscalationRate: 0.2 }, defaultRepeat: 1,
    });
    assert.equal(suiteRes.status, 201);
    const r2 = await req(app, 'POST', `/suites/${suiteRes.data.id}/run`, {
      name: 'cand-v2',
      subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' }, decisionModel: null },
    });
    assert.equal(r2.status, 201);
    await app.waitIdle();

    const cmp = await req(app, 'POST', '/comparisons', { baselineRunId: r1.data.id, candidateRunId: r2.data.id });
    assert.equal(cmp.status, 201);
    assert.equal(cmp.data.verdict, 'pass');
    assert.ok((cmp.data.warnings as Array<{ code: string }>).some((w) => w.code === 'criteria-drift'));

    const md = await req(app, 'GET', `/comparisons/${cmp.data.id}/markdown`);
    assert.equal(md.status, 200);
    assert.match(md.data, /# Eval Comparison: cand-v2 vs base-v1/);
    assert.match(md.data, /Compatibility Warnings/);

    // Regrade baseline run (enqueues and re-runs judge trials under the new criteria)
    const regraded = await req(app, 'POST', `/runs/${r1.data.id}/regrade`, { criteria: { track: 'judge', maxEscalationRate: 0.2 } });
    assert.equal(regraded.status, 201);
    await app.waitIdle();
    const doneRegrade = await req(app, 'GET', `/runs/${regraded.data.id}`);
    assert.equal(doneRegrade.data.status, 'completed');
    assert.equal(doneRegrade.data.summary.completedTrials, 2);
  } finally {
    await app.stop();
  }
});

const urlStr = (u: Parameters<typeof fetch>[0]) => (typeof u === 'string' ? u : u instanceof URL ? u.href : u.url);

test('capture from distributor export, upstream sync to local dev server, and retention sweep', async () => {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'quack-eval-sessions-'));
  let nowMs = Date.parse('2026-11-28T12:00:00Z');
  const exportFetch: typeof fetch = async (url) => {
    if (urlStr(url).endsWith('/export')) {
      return new Response(JSON.stringify({
        session: { key: 'test:s1', agent: 'reviewer', title: 'PR #101' },
        transcript: [{ kind: 'pi.user', model: [{ role: 'user', content: 'Review PR #101' }] }],
        artifacts: [{ kind: 'test.artifact', version: 1, hash: 'h1', content: 'good artifact', sealedAt: 1000, verdict: null }],
        docs: { 'github.pr': { pr: { owner: 'o', repo: 'r', number: 101, headSha: 'abc', baseSha: 'def', state: 'open' } } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const prod = createEvalApp(makeCtx({ fetch: exportFetch, settings: { defaultRetainDays: 7, sessionsDir } }), {
    adapters: [TEST_ADAPTER],
    now: () => new Date(nowMs),
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:${trial.repeatIndex}`;
      const dir = join(sessionsDir, key.replace(/[^A-Za-z0-9._-]+/g, '_'));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'marker.txt'), 'kept');
      return {
        sessionKey: key, delivered: [{ ok: true }], verdict: { run: '1', passed: true, limitReached: false, score: 1, gatesFailed: [], rubric: 'test@1', checks: [], undecided: [] } as Verdict,
        assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true,
        metrics: { wallMs: 100, queueWaitMs: 10, activeMs: 90, judgeMs: 0, turns: 2, revisions: 0, requestsByModel: { m: 2 }, tokens: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50, reasoning: 0 }, estimatedCostUsd: 0.001 },
      };
    },
  });

  const seenUpstreamHosts: string[] = [];
  const prodFetch = inProcessFetch((r, s) => prod.handle(r, s));
  const dev = createEvalApp(makeCtx({ settings: { upstreamUrl: 'https://prod.example' }, fetch: async () => new Response('wrong fetch', { status: 500 }) }), {
    adapters: [TEST_ADAPTER],
    now: () => new Date(nowMs),
    upstreamFetch: async (url, init) => {
      seenUpstreamHosts.push(new URL(urlStr(url)).host);
      return prodFetch(url, init);
    },
  });
  try {
    // Capture a judge case from distributor export on prod
    const ds = (await req(prod, 'POST', '/datasets', { name: 'prod-judge', track: 'judge' })).data;
    const cap = await req(prod, 'POST', '/cases/capture', { datasetId: ds.id, sessionKey: 'test:s1', artifactKind: 'test.artifact' });
    assert.equal(cap.status, 201);
    await req(prod, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });

    // Run baseline + non-baseline on prod
    const baseRun = (await req(prod, 'POST', '/runs', { track: 'judge', datasetId: ds.id, name: 'base', subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' } } })).data as EvalRun;
    const tempRun = (await req(prod, 'POST', '/runs', { track: 'judge', datasetId: ds.id, name: 'temp', subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' } } })).data as EvalRun;
    await prod.waitIdle();
    await req(prod, 'POST', `/runs/${baseRun.id}/baseline`, { isBaseline: true, tag: 'gold' });

    // Sync dataset + blobs + baseline run from prod into local dev server
    const syncRes = await req(dev, 'POST', '/sync', { upstreamUrl: 'https://prod.example', dataset: 'prod-judge', baselineRunId: baseRun.id });
    assert.equal(syncRes.status, 200);
    assert.ok(seenUpstreamHosts.length > 0 && seenUpstreamHosts.every((h) => h === 'prod.example'));
    assert.equal(syncRes.data.casesImported, 1);
    assert.equal(syncRes.data.blobsFetched, 1);
    assert.equal(syncRes.data.baselineRunId, baseRun.id);
    assert.equal((await req(dev, 'GET', `/runs/${baseRun.id}`)).status, 200);

    // Advance fake clock 10 days -> retention sweep prunes tempRun session & orphan blob, keeps baseRun session!
    const orphanBlob = prod.blobs.put('unreferenced');
    nowMs += 10 * 86_400_000;
    const sweep = await req(prod, 'POST', '/retention/sweep');
    assert.equal(sweep.status, 200);
    assert.equal(sweep.data.prunedSessions, 1);
    assert.equal(sweep.data.deletedBlobs, 1);
    assert.equal(prod.blobs.has(orphanBlob), false);

    const baseTrials = (await req(prod, 'GET', `/runs/${baseRun.id}/trials`)).data.trials;
    const tempTrials = (await req(prod, 'GET', `/runs/${tempRun.id}/trials`)).data.trials;
    assert.equal(existsSync(join(sessionsDir, baseTrials[0].sessionKey.replace(/[^A-Za-z0-9._-]+/g, '_'))), true);
    assert.equal(existsSync(join(sessionsDir, tempTrials[0].sessionKey.replace(/[^A-Za-z0-9._-]+/g, '_'))), false);
  } finally {
    await prod.stop();
    await dev.stop();
    rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test('durable scheduler recovers interrupted running trials and supports cancellation', async () => {
  const app = createEvalApp(makeCtx(), {
    adapters: [TEST_ADAPTER],
    executeTrial: async () => ({
      passed: true,
      metrics: { wallMs: 10, queueWaitMs: 0, activeMs: 10, judgeMs: 5, turns: 0, revisions: 0, requestsByModel: {}, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }, estimatedCostUsd: 0 },
    }),
  });
  try {
    const ds = app.store.createDataset({ name: 'recovery', track: 'judge' });
    const b = app.blobs.put('{}');
    app.store.addDraftCase({ id: 'c1', datasetId: ds.id, track: 'judge', title: 'Case 1', body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good', evidenceInputsBlob: b }] }, provenance: { capturedAt: '2026-11-28T00:00:00Z' } });
    app.store.pinVersion(ds.id, 'v1');
    const cases = app.store.getVersionCases(ds.id, 1);
    const run = app.store.createRun({
      track: 'judge', name: 'interrupted', gitSha: 'abc', subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' } },
      datasetId: ds.id, datasetVersion: 1, criteria: { track: 'judge' }, repeat: 1, seed: 1,
    }, cases);
    const trial = app.store.listTrials(run.id)[0]!;
    app.store.updateRun(run.id, { status: 'running' });
    app.store.updateTrial(trial.id, { status: 'running' });

    await app.start!();
    await app.waitIdle();
    assert.equal(app.store.getRun(run.id)?.status, 'completed');

    // Cancel a queued run
    const run2 = app.store.createRun({
      track: 'judge', name: 'cancel-me', gitSha: 'abc', subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' } },
      datasetId: ds.id, datasetVersion: 1, criteria: { track: 'judge' }, repeat: 1, seed: 2,
    }, cases);
    const cancelled = await req(app, 'POST', `/runs/${run2.id}/cancel`);
    assert.equal(cancelled.data.status, 'cancelled');
  } finally {
    await app.stop();
  }
});

test('langfuse one-way mirror posts datasets, OTLP traces, run links, scores, and never throws on outage', async () => {
  const calls: string[] = [];
  const okFetch: typeof fetch = async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${new URL(urlStr(url)).pathname}`);
    if (urlStr(url).includes('/api/public/v2/datasets/')) return new Response('', { status: 404 });
    return new Response(JSON.stringify({ errors: [] }), { status: 200 });
  };
  const blobs = openBlobStore();
  const c = { hash: 'h1', id: 'c1', datasetId: 'd1', track: 'judge' as const, title: 'Case 1', tags: [], body: { artifactKind: 'k', versions: [{ version: 1, content: 'x', evidenceInputsBlob: blobs.put('{}') }] }, labels: {}, provenance: { capturedAt: '2026-11-28T00:00:00Z' }, draft: false, createdAt: '2026-11-28T00:00:00Z' };
  const run: EvalRun = { id: 'r1', track: 'judge', name: 'mirror-run', status: 'completed', gitSha: 'abc', subject: { track: 'judge', artifactKind: 'k', judgeModel: { provider: 'local', modelId: 'qwen' } }, datasetId: 'd1', datasetVersion: 1, criteria: { track: 'judge' }, repeat: 1, seed: 1, isBaseline: false, createdAt: '2026-11-28T00:00:00Z' };
  const trial = { id: 't1', runId: 'r1', caseId: 'c1', caseHash: 'h1', repeatIndex: 0, status: 'completed' as const, delivered: [], verdict: null, passed: true, metrics: { wallMs: 50, queueWaitMs: 0, activeMs: 50, judgeMs: 50, turns: 0, revisions: 0, requestsByModel: {}, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }, estimatedCostUsd: 0 }, createdAt: '2026-11-28T00:00:00Z', finishedAt: '2026-11-28T00:01:00Z' };

  const res = await mirrorRunToLangfuse({ baseUrl: 'http://lf.local', publicKey: 'pk', secretKey: 'sk' }, 'ds-name', [c], run, [trial], okFetch);
  assert.equal(res.error, undefined);
  assert.equal(res.mirrored, 1);
  assert.ok(calls.includes('POST /api/public/otel/v1/traces'));
  assert.ok(calls.includes('POST /api/public/dataset-run-items'));
  assert.ok(calls.includes('POST /api/public/ingestion'));

  const down = await mirrorRunToLangfuse({ baseUrl: 'http://lf.local', publicKey: 'pk', secretKey: 'sk' }, 'ds-name', [c], run, [trial], async () => new Response('down', { status: 503 }));
  assert.equal(down.mirrored, 0);
  assert.match(down.error ?? '', /503/);
});

test('deployment model prices load automatically and transcript capture reconstructs research and github fixtures', async () => {
  const exportFetch: typeof fetch = async (url) => {
    if (urlStr(url).includes('research%3Ar1')) {
      return new Response(JSON.stringify({
        session: { key: 'research:r1', agent: 'researcher', title: 'Lint research' },
        transcript: [
          { kind: 'pi.user', model: [{ role: 'user', content: 'Research linters' }] },
          { kind: 'pi.tool-result', model: [{ toolName: 'web_search', content: [{ type: 'text', text: '## ts linter\n1. Oxlint\n   https://oxc.rs/docs\n   Fast linter' }] }] },
          { kind: 'pi.tool-result', model: [{ toolName: 'web_fetch', content: [{ type: 'text', text: '[s1] https://oxc.rs/docs\n\nOxlint is fast.' }] }] },
        ],
        artifacts: [{ kind: 'test.artifact', version: 1, hash: 'h1', content: 'good report', sealedAt: 1000, verdict: null }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (urlStr(url).includes('github%3A')) {
      return new Response(JSON.stringify({
        session: { key: 'github:acme/demo#42', agent: 'reviewer', title: 'Fix bug' },
        transcript: [
          { kind: 'pi.user', model: [{ role: 'user', content: 'Review PR' }] },
          { kind: 'pi.tool-result', model: [{ toolName: 'checkout_pr', content: [{ type: 'text', text: 'acme/demo#42 by alice: Fix bug\n\nChecked out 1234567890abcdef in ./repo; diff against origin/main\n\nDescription:\nFixes it.' }] }] },
        ],
        artifacts: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };
  const app = createEvalApp(makeCtx({
    fetch: exportFetch,
    deployment: { providers: { local: { models: { flash: { price: { input: 0.15, output: 0.47, cacheRead: 0.015 } } } } } } as never,
  }), { adapters: [TEST_ADAPTER] });
  try {
    const models = (await req(app, 'GET', '/models')).data.models as Array<{ modelId: string; rate?: { inputPerMillion: number; outputPerMillion: number } }>;
    assert.equal(models.find((m) => m.modelId === 'flash')?.rate?.inputPerMillion, 0.15);
    assert.equal(models.find((m) => m.modelId === 'flash')?.rate?.outputPerMillion, 0.47);

    const ds = (await req(app, 'POST', '/datasets', { name: 'agent-cap', track: 'agent' })).data;
    const rCase = (await req(app, 'POST', '/cases/capture', { datasetId: ds.id, sessionKey: 'research:r1' })).data;
    assert.ok(rCase.body.fixture.docs['research.sources'].sources.length === 1);
    assert.ok(rCase.body.fixture.docs['research.sources'].found.length === 1);
    assert.ok(rCase.body.fixture.httpCassetteBlob);

    const gCase = (await req(app, 'POST', '/cases/capture', { datasetId: ds.id, sessionKey: 'github:acme/demo#42' })).data;
    assert.equal(gCase.body.fixture.docs['github.pr'].pr.headSha, '1234567890abcdef');
    assert.equal(gCase.body.fixture.workspace.owner, 'acme');
  } finally {
    await app.stop();
  }
});

test('watch SSE sends proxy-safe headers and manifest page allowlist covers every web API route', async () => {
  const app = createEvalApp(makeCtx(), { adapters: [TEST_ADAPTER] });
  try {
    const ds = app.store.createDataset({ name: 'sse-ds', track: 'judge' });
    const b = app.blobs.put('{}');
    app.store.addDraftCase({ id: 'c1', datasetId: ds.id, track: 'judge', title: 'C1', body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good', evidenceInputsBlob: b }] }, provenance: { capturedAt: '2026-11-28T00:00:00Z' } });
    app.store.pinVersion(ds.id, 'v1');
    const run = app.store.createRun({
      track: 'judge', name: 'done', gitSha: 'abc', subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' } },
      datasetId: ds.id, datasetVersion: 1, criteria: { track: 'judge' }, repeat: 1, seed: 1,
    }, app.store.getVersionCases(ds.id, 1));
    app.store.updateRun(run.id, { status: 'completed' });

    const f = inProcessFetch((r, s) => app.handle(r, s));
    const sse = await f(`http://eval/runs/${run.id}/watch`);
    assert.equal(sse.status, 200);
    assert.equal(sse.headers.get('cache-control'), 'no-cache, no-transform');
    assert.equal(sse.headers.get('x-accel-buffering'), 'no');
    const body = await sse.text();
    assert.match(body, /^event: update\ndata: /);

    const pageRoutes = manifest.pages ?? [];
    const webCalls: Array<[string, string]> = [
      ['GET', '/datasets'], ['POST', '/datasets'], ['GET', '/datasets/ds1/versions'], ['POST', '/datasets/ds1/versions'],
      ['POST', '/cases/capture'], ['PATCH', '/cases/h1'],
      ['GET', '/runs'], ['POST', '/runs'], ['GET', '/runs/r1/watch'], ['POST', '/runs/r1/baseline'], ['POST', '/runs/r1/cancel'],
      ['GET', '/sessions/eval:r1:c1:0'],
      ['POST', '/comparisons'], ['GET', '/comparisons/c1/markdown'],
      ['GET', '/dashboard'], ['POST', '/matrix'], ['GET', '/preferences'], ['POST', '/preferences'],
      ['GET', '/models'], ['PUT', '/rates/local/qwen'],
      ['GET', '/suites'], ['POST', '/suites'], ['POST', '/suites/s1/run'],
    ];
    for (const [method, path] of webCalls) {
      assert.ok(pageRoutes.some((r) => r.method === method && (typeof r.path === 'string' ? r.path === path : r.path.test(path))), `manifest.pages missing ${method} ${path}`);
    }

    // Per-track body validation rejects malformed case payloads with 400.
    const badCase = await req(app, 'POST', `/datasets/${ds.id}/cases`, { title: 'Bad', body: { artifactKind: 'test.artifact', versions: [] } });
    assert.equal(badCase.status, 400);

    // Subject validation rejects missing judgeModel/agent, and capture/sync refuse host paths & unconfigured origins.
    assert.equal((await req(app, 'POST', '/runs', { track: 'judge', datasetId: ds.id, subject: { track: 'judge', artifactKind: 'test.artifact' } })).status, 400);
    assert.equal((await req(app, 'POST', '/cases/capture', { datasetId: ds.id, gitRepoDir: '/etc' })).status, 400);
    assert.equal((await req(app, 'POST', '/cases/capture', { datasetId: ds.id, sessionKey: 'k', sourceUrl: 'http://169.254.169.254' })).status, 400);
    assert.equal((await req(app, 'POST', '/sync', { dataset: 'x', upstreamUrl: 'http://169.254.169.254' })).status, 400);
    assert.equal((await req(app, 'GET', '/sessions/..')).status, 404);

    // Same case id/body in a second dataset gets a distinct hash and never overwrites the first.
    const ds2 = app.store.createDataset({ name: 'sse-ds-2', track: 'judge' });
    const c2 = app.store.addDraftCase({ id: 'c1', datasetId: ds2.id, track: 'judge', title: 'C1', body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good', evidenceInputsBlob: b }] }, provenance: { capturedAt: '2026-11-28T00:00:00Z' } });
    assert.notEqual(c2.hash, app.store.getVersionCases(ds.id, 1)[0]!.hash);
    assert.equal(app.store.getVersionCases(ds.id, 1)[0]!.datasetId, ds.id);
  } finally {
    await app.stop();
  }
});

test('matrix launcher drains one model at a time, dashboard includes failed arms and Pareto frontiers, and A/B preferences upsert', async () => {
  const inFlight = new Map<string, number>();
  const startOrder: string[] = [];
  let overlapDetected = false;
  const app = createEvalApp(makeCtx({ settings: { maxConcurrency: 2 } }), {
    adapters: [TEST_ADAPTER],
    executeTrial: async (run) => {
      const m = run.subject.track === 'judge' ? run.subject.judgeModel.modelId : (run.subject.model?.modelId ?? 'default');
      for (const [k, v] of inFlight) if (k !== m && v > 0) overlapDetected = true;
      inFlight.set(m, (inFlight.get(m) ?? 0) + 1);
      startOrder.push(m);
      try {
        await Promise.resolve();
        await Promise.resolve();
      } finally {
        inFlight.set(m, inFlight.get(m)! - 1);
      }
      if (m === 'model-fail') {
        return {
          passed: false, error: 'model unavailable',
          metrics: { wallMs: 50, queueWaitMs: 0, activeMs: 50, judgeMs: 0, turns: 0, revisions: 0, requestsByModel: {}, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }, estimatedCostUsd: 0 },
        };
      }
      const fast = m === 'model-a';
      return {
        passed: true,
        metrics: {
          wallMs: fast ? 200 : 800, queueWaitMs: 0, activeMs: fast ? 200 : 800, judgeMs: 50, turns: 2, revisions: 0,
          requestsByModel: { [m]: 2 },
          tokens: { input: 1000, cacheRead: 1000, cacheWrite: 0, output: 200, reasoning: 100 },
          estimatedCostUsd: fast ? 0.002 : 0.01,
        },
      };
    },
  });
  try {
    const ds = (await req(app, 'POST', '/datasets', { name: 'matrix-ds', track: 'judge' })).data;
    const b = app.blobs.put('{}');
    for (const id of ['c1', 'c2', 'c3']) {
      app.store.addDraftCase({ id, datasetId: ds.id, track: 'judge', title: `Case ${id}`, body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good', evidenceInputsBlob: b }] }, provenance: { capturedAt: '2026-11-28T00:00:00Z' } });
    }
    await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
    const suite = (await req(app, 'POST', '/suites', { name: 'matrix-suite', track: 'judge', datasetId: ds.id })).data;

    // Atomic validation: malformed second arm must reject without queueing arm 1.
    const badMatrix = await req(app, 'POST', '/matrix', {
      suiteId: suite.id,
      arms: [
        { label: 'ok', subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'model-a' }, decisionModel: null } },
        { label: 'bad', subject: { track: 'judge', artifactKind: 'test.artifact' } },
      ],
    });
    assert.equal(badMatrix.status, 400);
    assert.equal((await req(app, 'GET', '/runs')).data.runs.length, 0);

    const matrix = await req(app, 'POST', '/matrix', {
      suiteId: suite.id,
      arms: [
        { label: 'model-a', subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'model-a' }, decisionModel: null } },
        { label: 'model-b', subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'model-b' }, decisionModel: null } },
        { label: 'model-fail', subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'model-fail' }, decisionModel: null } },
      ],
    });
    assert.equal(matrix.status, 201);
    assert.equal(matrix.data.runs.length, 3);
    await app.waitIdle();
    assert.equal(overlapDetected, false, 'different models should never overlap concurrently');
    assert.deepEqual(startOrder.slice(0, 6), ['model-a', 'model-a', 'model-a', 'model-b', 'model-b', 'model-b']);

    const [rA, rB, rFail] = matrix.data.runs as EvalRun[];
    assert.equal((await req(app, 'POST', '/preferences', { caseId: 'c1', leftRunId: rA!.id, rightRunId: rB!.id, winner: 'invalid' })).status, 400);
    assert.equal((await req(app, 'POST', '/preferences', { caseId: 'c1', leftRunId: 'missing', rightRunId: rB!.id, winner: 'left' })).status, 404);
    assert.equal((await req(app, 'POST', '/preferences', { caseId: 'c1', leftRunId: rA!.id, rightRunId: rB!.id, winner: 'right', blind: true })).status, 201);
    // Re-voting the same case/pair updates in place rather than double-counting.
    assert.equal((await req(app, 'POST', '/preferences', { caseId: 'c1', leftRunId: rA!.id, rightRunId: rB!.id, winner: 'left', blind: true })).status, 201);
    assert.equal((await req(app, 'GET', `/preferences?leftRunId=${rA!.id}`)).data.preferences.length, 1);

    const dash = await req(app, 'GET', `/dashboard?datasetId=${ds.id}`);
    assert.equal(dash.status, 200);
    assert.equal(dash.data.arms.length, 3);
    const armA = dash.data.arms.find((a: { runId: string }) => a.runId === rA!.id);
    const armB = dash.data.arms.find((a: { runId: string }) => a.runId === rB!.id);
    const armFail = dash.data.arms.find((a: { runId: string }) => a.runId === rFail!.id);
    assert.equal(armA.paretoCost, true);
    assert.equal(armA.paretoSpeed, true);
    assert.equal(armB.paretoCost, false);
    assert.equal(armFail.passRate, 0);
    assert.equal(armFail.failedTrials, 3);
    assert.equal(armA.cacheHitRate, 0.5);
    assert.equal(armA.humanWins, 1);
    assert.equal(armB.humanLosses, 1);
    assert.equal(dash.data.cases.length, 3);
  } finally {
    await app.stop();
  }
});

test('passRate uses totalTrials denominator, runJudgeTrial stops on AbortSignal, and suites validate/propagate timeoutMs', async () => {
  const blobs = openBlobStore();
  const evidence = blobs.put(JSON.stringify({ body: 'good' }));

  // 1. runJudgeTrial stops between versions when AbortSignal aborts.
  const ac = new AbortController();
  const judgedVersions: number[] = [];
  const multiVerCase = {
    hash: 'h-multi', id: 'c-multi', datasetId: 'ds-m', track: 'judge' as const, title: 'Multi', tags: [], labels: {},
    provenance: { capturedAt: '2026-11-30T00:00:00Z' }, draft: false, createdAt: '2026-11-30T00:00:00Z',
    body: {
      artifactKind: 'test.artifact',
      versions: [1, 2, 3].map((version) => ({ version, content: 'good', evidenceInputsBlob: evidence })),
    },
  };
  await assert.rejects(
    () => runJudgeTrial(
      multiVerCase,
      { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'm1' }, decisionModel: null },
      { track: 'judge' },
      {
        adapters: [TEST_ADAPTER], models: createModels(), blobs, rateOf: () => undefined,
        rejudgeFn: async (_api, _opts, sealed) => {
          judgedVersions.push(sealed.version);
          ac.abort();
          return { rubric: 'test.rubric@1', score: 1, passed: true, limitReached: false, gatesFailed: [], checks: [], undecided: [] } satisfies Verdict;
        },
      },
      'memo-abort',
      ac.signal,
    ),
    /cancelled/i,
  );
  assert.deepEqual(judgedVersions, [1]);

  // 1b. driveTool rethrows non-abort tool errors rather than swallowing them as a 'done' turn.
  await assert.rejects(
    () => runJudgeTrial(
      multiVerCase,
      { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'm1' }, decisionModel: null },
      { track: 'judge' },
      { adapters: [TEST_ADAPTER], models: createModels(), blobs, rateOf: () => undefined, rejudgeFn: async () => { throw new Error('boom from judge'); } },
      'memo-err',
    ),
    /boom from judge/,
  );

  // 2. passRate = passedTrials / totalTrials (not completedTrials) + suite timeoutMs validation/propagation.
  const app = createEvalApp(makeCtx({ settings: { maxConcurrency: 1 } }), {
    adapters: [TEST_ADAPTER],
    blobs,
    executeTrial: async (_run, trial) => {
      const baseMetrics = { wallMs: 50, queueWaitMs: 0, activeMs: 50, judgeMs: 0, turns: 1, revisions: 0, requestsByModel: { m1: 1 }, tokens: { input: 100, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0 }, estimatedCostUsd: 0.01 };
      if (trial.caseId === 'c2') return { passed: false, error: 'run timed out', metrics: baseMetrics };
      return { passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, metrics: baseMetrics };
    },
  });
  try {
    const ds = (await req(app, 'POST', '/datasets', { name: 'agent-timeout-ds', track: 'agent' })).data;
    for (const id of ['c1', 'c2']) {
      await req(app, 'POST', `/datasets/${ds.id}/cases`, { id, title: id, body: { agentKind: 'reviewer', inputs: [id], fixture: { docs: {} } } });
    }
    await req(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });

    assert.equal((await req(app, 'POST', '/suites', { name: 'bad-to-0', track: 'agent', datasetId: ds.id, environment: { networkMode: 'live', timeoutMs: 0 } })).status, 400);
    assert.equal((await req(app, 'POST', '/suites', { name: 'bad-to-huge', track: 'agent', datasetId: ds.id, environment: { networkMode: 'live', timeoutMs: 99_999_999 } })).status, 400);
    assert.equal((await req(app, 'POST', '/suites', { name: 'bad-sleeper', track: 'agent', datasetId: ds.id, environment: { networkMode: 'strict-offline', sleeperMode: 'typo' } })).status, 400);

    const suiteRes = await req(app, 'POST', '/suites', { name: 'long-agent', track: 'agent', datasetId: ds.id, environment: { networkMode: 'live', timeoutMs: 3_600_000 } });
    assert.equal(suiteRes.status, 201);
    assert.equal(suiteRes.data.environment.timeoutMs, 3_600_000);

    const runRes = await req(app, 'POST', `/suites/${suiteRes.data.id}/run`, { subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'm1' } } });
    assert.equal(runRes.status, 201);
    assert.equal(runRes.data.environment.timeoutMs, 3_600_000);
    await app.waitIdle();

    const finished = (await req(app, 'GET', `/runs/${runRes.data.id}`)).data;
    assert.equal(finished.summary.passedTrials, 1);
    assert.equal(finished.summary.failedTrials, 1);
    assert.equal(finished.summary.totalTrials, 2);
    assert.equal(finished.summary.passRate, 0.5);

    const trialRows = (await req(app, 'GET', `/runs/${runRes.data.id}/trials`)).data.trials as Array<{ caseId: string; score: number | null; failureCategory: string }>;
    const tPass = trialRows.find((t) => t.caseId === 'c1')!;
    const tFail = trialRows.find((t) => t.caseId === 'c2')!;
    assert.equal(tPass.score, 1);
    assert.equal(tPass.failureCategory, null);
    assert.equal(tFail.score, null);
    assert.equal(tFail.failureCategory, 'timeout');

    const delByName = await req(app, 'DELETE', '/suites/long-agent');
    assert.equal(delByName.status, 204);
    assert.equal((await req(app, 'GET', '/suites/long-agent')).status, 404);

    const dash = (await req(app, 'GET', `/dashboard?datasetId=${ds.id}`)).data;
    assert.equal(dash.arms[0].passRate, 0.5);

    // 3. Cancelling a running run aborts its AbortSignal and keeps trials in 'cancelled' (not 'failed').
    let started!: () => void;
    const trialStarted = new Promise<void>((r) => { started = r; });
    const cancelApp = createEvalApp(makeCtx({ settings: { maxConcurrency: 1 } }), {
      adapters: [TEST_ADAPTER],
      blobs,
      executeTrial: (_run, _trial, _case, signal) => new Promise((_res, rej) => {
        started();
        signal?.addEventListener('abort', () => rej(new Error('trial cancelled')), { once: true });
      }),
    });
    try {
      const cds = (await req(cancelApp, 'POST', '/datasets', { name: 'cancel-ds', track: 'judge' })).data;
      await req(cancelApp, 'POST', `/datasets/${cds.id}/cases`, { id: 'c1', title: 'c1', body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'x', evidenceInputsBlob: evidence }] } });
      await req(cancelApp, 'POST', `/datasets/${cds.id}/versions`, { note: 'v1' });
      const crunRes = await req(cancelApp, 'POST', '/runs', {
        track: 'judge',
        datasetId: cds.id,
        subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'm1' }, decisionModel: null },
      });
      assert.equal(crunRes.status, 201);
      const crun = crunRes.data;
      await trialStarted;
      assert.equal((await req(cancelApp, 'POST', `/runs/${crun.id}/cancel`)).status, 200);
      await cancelApp.waitIdle();
      const after = (await req(cancelApp, 'GET', `/runs/${crun.id}`)).data;
      const afterTrials = (await req(cancelApp, 'GET', `/runs/${crun.id}/trials`)).data.trials;
      assert.equal(after.status, 'cancelled');
      assert.equal(afterTrials[0].status, 'cancelled');
    } finally {
      await cancelApp.stop();
    }
  } finally {
    await app.stop();
  }
});

test('local workflow session capture hydrates facts, workflow input, and multi-rubric adapter selection', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'quack-eval-wf-'));
  const sessionKey = 'sleeper:L1:13:beta';
  const sessionDir = join(dataDir, sessionDirName(sessionKey));
  const cardKind: ArtifactKind = { kind: 'multi.card', path: 'artifacts/card.json' };
  const cardContent = JSON.stringify({ kind: 'beta', text: 'good' });
  const wf = defineWorkflow({
    name: 'beta-wf',
    steps: [
      { name: 'facts', kind: 'code', run: async () => ({ league: 'L1', week: 13 }) },
      {
        name: 'seal', kind: 'code',
        run: async (c) => {
          writeFileSync(join(sessionDir, 'workspace', 'artifacts', 'card.json'), cardContent);
          await seal(c.api, cardKind, c.ctx);
          return 'ok';
        },
      },
    ],
  });
  const failWf = defineWorkflow({
    name: 'fail-wf',
    steps: [{ name: 'boom', kind: 'code', run: async () => { throw new Error('step exploded'); } }],
  });
  const alphaRubric: Rubric = {
    name: 'multi.alpha', version: 1, threshold: 0.8,
    criteria: [{ id: 'q', checks: [{ id: 'ok', label: 'alpha', weight: 1, code: () => ({ met: 0 }) }] }],
  };
  const betaRubric: Rubric = {
    name: 'multi.beta', version: 1, threshold: 0.8,
    criteria: [{ id: 'q', checks: [{ id: 'ok', label: 'beta', weight: 1, code: (a) => ({ met: a.includes('good') ? 1 : 0 }) }] }],
  };
  const multiAdapters: EvalAdapter[] = [
    {
      kind: 'multi.card',
      judge: {
        rubric: alphaRubric, declaration: TEST_DECL,
        inputs: async (_s, c) => {
          if (JSON.parse(c).kind !== 'alpha') throw new Error('not an alpha card');
          return { card: c };
        },
      },
    },
    {
      kind: 'multi.card',
      judge: {
        rubric: betaRubric, declaration: TEST_DECL,
        inputs: async (s, c) => {
          if (JSON.parse(c).kind !== 'beta') throw new Error('not a beta card');
          if (!s.results?.facts) throw new Error('missing workflow facts');
          return { facts: JSON.stringify(s.results.facts) };
        },
      },
    },
  ];

  const faux = fauxProvider({ models: [{ id: 'm1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();

  try {
    mkdirSync(join(sessionDir, 'workspace', 'artifacts'), { recursive: true });
    writeFileSync(join(sessionDir, 'agent'), 'sleeper-beta\n');
    const sess = await openSession({ dir: sessionDir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [artifactsExtension([cardKind]), workflowExtension([wf])] } });
    await runWorkflow(sess.harness, sess.root, wf, JSON.stringify({ league: 'L1', week: 13 }), 'req-1');
    await sess.close();

    // Failed workflow records unanswered outcome with the step error.
    const failDir = join(dataDir, 'failed-wf');
    mkdirSync(failDir, { recursive: true });
    const failSess = await openSession({ dir: failDir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [workflowExtension([failWf])] } });
    await runWorkflow(failSess.harness, failSess.root, failWf, '{"week":13}', 'req-fail');
    await failSess.close();
    const failRec = await readSession(failDir);
    assert.equal(failRec.outcome.status, 'unanswered');
    assert.match(failRec.outcome.reason, /step exploded/);

    const localRec = await readSession(sessionDir);
    assert.equal(localRec.outcome.status, 'done');
    const exported = {
      session: { key: sessionKey, agent: 'sleeper-beta', title: 'Week 13 beta' },
      transcript: [],
      artifacts: localRec.artifacts['multi.card'],
    };

    const app = createEvalApp(makeCtx({
      dbPath: join(dataDir, 'eval.db'),
      settings: { maxConcurrency: 1, defaultRetainDays: 7 },
      fetch: async () => new Response(JSON.stringify(exported), { status: 200, headers: { 'content-type': 'application/json' } }),
    }), { adapters: multiAdapters, models });
    try {
      const jds = (await req(app, 'POST', '/datasets', { name: 'multi-judge', track: 'judge' })).data;
      const jCap = await req(app, 'POST', '/cases/capture', { datasetId: jds.id, sessionKey });
      assert.equal(jCap.status, 201);
      assert.equal(jCap.data.body.rubricName, 'multi.beta');
      await req(app, 'POST', `/datasets/${jds.id}/versions`, { note: 'v1' });

      // Running without subject.rubricName resolves multi.beta from body.rubricName (not matching[0] multi.alpha).
      const runRes = await req(app, 'POST', '/runs', {
        track: 'judge', datasetId: jds.id,
        subject: { track: 'judge', artifactKind: 'multi.card', judgeModel: { provider: m.provider, modelId: m.id }, decisionModel: null },
      });
      assert.equal(runRes.status, 201);
      await app.waitIdle();
      const trials = (await req(app, 'GET', `/runs/${runRes.data.id}/trials`)).data.trials;
      assert.equal(trials[0].status, 'completed');
      assert.equal(trials[0].passed, true);
      assert.equal(trials[0].verdict.rubric, 'multi.beta@1');

      // Agent track capture hydrates workflow input and workflowFactsBlob without allowHostPaths.
      const ads = (await req(app, 'POST', '/datasets', { name: 'multi-agent', track: 'agent' })).data;
      const aCap = await req(app, 'POST', '/cases/capture', { datasetId: ads.id, sessionKey });
      assert.equal(aCap.status, 201);
      assert.equal(aCap.data.body.agentKind, 'sleeper-beta');
      assert.deepEqual(aCap.data.body.inputs, [JSON.stringify({ league: 'L1', week: 13 })]);
      assert.ok(aCap.data.body.fixture.workflowFactsBlob);
      assert.deepEqual(JSON.parse(app.blobs.getText(aCap.data.body.fixture.workflowFactsBlob)!), { league: 'L1', week: 13 });
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('dashboard, comparisons, markdown, and CLI report token breakdown, wall time, timeouts, and A/B win rate', async () => {
  const { compareRuns, renderComparisonMarkdown } = await import('../src/compare.ts');
  const { buildDashboard } = await import('../src/dashboard.ts');
  const { runEvalCli } = await import('../src/cli.ts');
  const baseRun = {
    id: 'run_base', track: 'agent' as const, name: 'hy4-flash', status: 'completed' as const, gitSha: 'aaaaaaaa1111',
    subject: { track: 'agent' as const, agent: 'reviewer', model: { provider: 'local', modelId: 'hy4-flash' } },
    datasetId: 'ds_1', datasetVersion: 1, criteria: { track: 'agent' as const }, repeat: 1, seed: 1, isBaseline: true, createdAt: '2026-12-04T00:00:00Z',
  };
  const candRun = { ...baseRun, id: 'run_cand', name: 'qwen4-35b', isBaseline: false, subject: { track: 'agent' as const, agent: 'reviewer', model: { provider: 'local', modelId: 'qwen4-35b' } } };
  const mkTrial = (runId: string, caseId: string, wallMs: number, tok: { input: number; output: number; cacheRead: number }, passed: boolean, error?: string) => ({
    id: `tr_${runId}_${caseId}`, runId, caseId, caseHash: `h_${caseId}`, repeatIndex: 0,
    status: error ? ('failed' as const) : ('completed' as const), delivered: [], passed, error,
    metrics: { wallMs, queueWaitMs: 0, activeMs: wallMs - 100, judgeMs: 100, turns: 5, revisions: 0, requestsByModel: { m: 5 }, tokens: { ...tok, cacheWrite: 0, reasoning: 0 }, estimatedCostUsd: 0.01 },
    createdAt: '2026-12-04T00:00:00Z',
  });
  const baseTrials = [
    mkTrial('run_base', 'c1', 10_000, { input: 1000, output: 400, cacheRead: 9000 }, true),
    mkTrial('run_base', 'c2', 30_000, { input: 2000, output: 600, cacheRead: 8000 }, false, 'run timed out'),
  ];
  const candTrials = [
    mkTrial('run_cand', 'c1', 6_000, { input: 800, output: 300, cacheRead: 9200 }, true),
    mkTrial('run_cand', 'c2', 8_000, { input: 1200, output: 500, cacheRead: 8800 }, true),
  ];
  const prefs = [
    { id: 'p1', datasetId: 'ds_1', caseId: 'c1', leftRunId: 'run_base', rightRunId: 'run_cand', winner: 'right' as const, blind: true, createdAt: '2026-12-04T00:00:00Z' },
    { id: 'p2', datasetId: 'ds_1', caseId: 'c2', leftRunId: 'run_cand', rightRunId: 'run_base', winner: 'tie' as const, blind: true, createdAt: '2026-12-04T00:00:00Z' },
  ];
  const cmp = compareRuns(baseRun, baseTrials, candRun, candTrials, new Map(), false, () => new Date('2026-12-04T01:00:00Z'), prefs);
  assert.deepEqual(cmp.ab, { wins: 1, ties: 1, losses: 0, total: 2, winRate: 0.75 });
  assert.equal(cmp.baseline.summary.totalWallMs, 40_000);
  assert.equal(cmp.candidate.summary.totalWallMs, 14_000);
  assert.equal(cmp.baseline.summary.timeoutTrials, 1);
  assert.equal(cmp.baseline.summary.tokensPerActiveSec, 25.1);
  assert.equal(cmp.candidate.summary.totalTokens, 20_800);
  assert.equal(cmp.deltas.totalWallMs, -26_000);
  const md = renderComparisonMarkdown(cmp);
  assert.match(md, /A\/B win rate \(W\/T\/L\) \| — \| 75\.0% \(1\/1\/0\)/);
  assert.match(md, /Total tokens \| 21\.0k \| 20\.8k \| -200/);
  assert.match(md, /Input \/ Output \/ Cache read \| 3\.0k \/ 1\.0k \/ 17\.0k \| 2\.0k \/ 800 \/ 18\.0k/);
  assert.match(md, /Wall time \(total \/ p50\) \| 40000ms \/ 10000ms \| 14000ms \/ 6000ms \| -26000ms/);

  const dash = buildDashboard([baseRun, candRun], new Map([['run_base', baseTrials], ['run_cand', candTrials]]), new Map(), prefs);
  const candArm = dash.arms.find((a) => a.runId === 'run_cand')!;
  const baseArm = dash.arms.find((a) => a.runId === 'run_base')!;
  assert.equal(candArm.totalTokens, 20_800);
  assert.equal(candArm.totalWallMs, 14_000);
  assert.equal(candArm.abWinRate, 0.75);
  assert.equal(baseArm.timeoutTrials, 1);
  assert.equal(baseArm.tokensPerActiveSec, 25.1);

  const lines: string[] = [];
  const rc = await runEvalCli(
    ['--url', 'http://eval.test', 'dashboard', '--dataset', 'ds_1'],
    {},
    { stdout: (s) => lines.push(s), stderr: (s) => lines.push(s) },
    (async () => new Response(JSON.stringify(dash), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  );
  assert.equal(rc, 0);
  assert.match(lines.join('\n'), /A\/B \(W\/T\/L\)/);
  assert.match(lines.join('\n'), /75\.0% \(1\/1\/0\)/);
  assert.match(lines.join('\n'), /20\.8k \(2\.0k\/800\/18\.0k\)/);

  const cmpLines: string[] = [];
  const rc2 = await runEvalCli(
    ['--url', 'http://eval.test', 'compare', 'run_base', 'run_cand'],
    {},
    { stdout: (s) => cmpLines.push(s), stderr: (s) => cmpLines.push(s) },
    (async () => new Response(JSON.stringify(cmp), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  );
  assert.equal(rc2, 0);
  assert.match(cmpLines.join('\n'), /ab=75\.0%\(1\/1\/0\)\s+wallΔ=-26\.0s\s+tokΔ=-200/);
});

test('eval CLI exposes cancel, regrade, matrix, suite-delete, --rubric, and --sleeper-mode', async () => {
  const { runEvalCli } = await import('../src/cli.ts');
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/apps\/eval/, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, path, body });
    if (method === 'DELETE' && path === '/suites/s1') return new Response(null, { status: 204 });
    if (method === 'GET' && path === '/runs/r1') return Response.json({ id: 'r1', subject: { track: 'judge', artifactKind: 'research.report', judgeModel: { provider: 'local', modelId: 'qwen' }, decisionModel: null } });
    if (method === 'POST' && path === '/runs/r1/cancel') return Response.json({ id: 'r1', status: 'cancelled' });
    if (method === 'POST' && path === '/runs/r1/regrade') return Response.json({ id: 'r2', name: 'base (regraded)' });
    if (method === 'POST' && path === '/matrix') return Response.json({ runs: [{ id: 'm1', name: 'mat · a', status: 'queued' }, { id: 'm2', name: 'mat · b', status: 'queued' }] });
    return Response.json({ id: 'ok', name: 'ok', track: 'agent' });
  }) as unknown as typeof fetch;

  const invoke = async (args: string[]) => {
    const out: string[] = [];
    const code = await runEvalCli(['--url', 'http://eval.test', ...args], {}, { stdout: (s) => out.push(s), stderr: (s) => out.push(s) }, fakeFetch);
    return { code, text: out.join('\n') };
  };

  const c1 = await invoke(['cancel', 'r1']);
  assert.equal(c1.code, 0);
  assert.match(c1.text, /r1: status=cancelled/);

  const c2 = await invoke(['regrade', 'r1']);
  assert.equal(c2.code, 0);
  assert.deepEqual(calls.at(-1), { method: 'POST', path: '/runs/r1/regrade', body: {} });

  const c3 = await invoke(['regrade', 'r1', '--judge', 'local/qwen-27b', '--rubric', 'v2', '--reuse']);
  assert.equal(c3.code, 0);
  assert.deepEqual(calls.at(-1), {
    method: 'POST',
    path: '/runs/r1/regrade',
    body: { subject: { track: 'judge', artifactKind: 'research.report', rubricName: 'v2', judgeModel: { provider: 'local', modelId: 'qwen-27b' }, decisionModel: null, reuse: true } },
  });

  const c4 = await invoke(['matrix', '--suite', 's1', '--models', 'local/a,local/b', '--agent', 'sleeper-lineup', '--sleeper-mode', 'pinned-facts']);
  assert.equal(c4.code, 0);
  assert.match(c4.text, /m1\s+mat · a\s+queued/);
  assert.deepEqual(calls.at(-1), {
    method: 'POST',
    path: '/matrix',
    body: {
      suiteId: 's1',
      environment: { networkMode: 'strict-offline', sleeperMode: 'pinned-facts' },
      arms: [
        { label: 'a', subject: { track: 'agent', agent: 'sleeper-lineup', model: { provider: 'local', modelId: 'a' } } },
        { label: 'b', subject: { track: 'agent', agent: 'sleeper-lineup', model: { provider: 'local', modelId: 'b' } } },
      ],
    },
  });

  const c3b = await invoke(['regrade', 'r1', '--no-reuse', '--no-decision-only']);
  assert.equal(c3b.code, 0);
  assert.deepEqual(calls.at(-1), {
    method: 'POST',
    path: '/runs/r1/regrade',
    body: { subject: { track: 'judge', artifactKind: 'research.report', judgeModel: { provider: 'local', modelId: 'qwen' }, decisionModel: null, reuse: false, decisionOnly: false } },
  });

  const cBadMatrix = await invoke(['matrix', '--suite', 's1', '--models', 'local/a,local/b']);
  assert.equal(cBadMatrix.code, 1);
  assert.match(cBadMatrix.text, /matrix needs --agent A or --kind K/);

  const c5 = await invoke(['suite-delete', 's1']);
  assert.equal(c5.code, 0);
  assert.match(c5.text, /deleted suite s1/);
});

test('runJudgeTrial inherits decisionModel maxInputTokens from registered classifier contextWindow', async () => {
  const blobs = openBlobStore();
  const evidence = blobs.put(JSON.stringify({ body: 'good' }));
  const evalCase = {
    hash: 'h-cap', id: 'c-cap', datasetId: 'ds-cap', track: 'judge' as const, title: 'Cap', tags: [], labels: {},
    provenance: { capturedAt: '2026-12-15T00:00:00Z' }, draft: false, createdAt: '2026-12-15T00:00:00Z',
    body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good', evidenceInputsBlob: evidence }] },
  };
  const models = createModels();
  const clefModel = {
    id: 'clef', name: 'clef', type: 'classifier', api: 'typesafe-system-one', provider: 'clef',
    baseUrl: 'http://clef.local/v1', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384,
  };
  models.setProvider(createProvider({ id: 'clef', baseUrl: 'http://clef.local/v1', auth: { apiKey: envApiKeyAuth('clef', ['QUACK_CLEF_KEY']) }, models: [clefModel] as never, classifiers: { 'typesafe-system-one': typesafeSystemOneApi() } }));

  const captureCap = async (decisionModel: { provider: string; modelId: string; maxInputTokens?: number }, registry = models) => {
    let seen: number | undefined;
    await runJudgeTrial(
      evalCase,
      { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'm1' }, decisionModel },
      { track: 'judge' },
      {
        adapters: [TEST_ADAPTER], models: registry, blobs, rateOf: () => undefined,
        rejudgeFn: async (_api, opts) => {
          seen = opts.decisionModel?.maxInputTokens;
          return { rubric: 'test.rubric@1', score: 1, passed: true, limitReached: false, gatesFailed: [], checks: [], undecided: [] } satisfies Verdict;
        },
      },
      'memo-cap',
    );
    return seen;
  };

  assert.equal(await captureCap({ provider: 'clef', modelId: 'clef' }), 16384);
  assert.equal(await captureCap({ provider: 'clef', modelId: 'clef', maxInputTokens: 4096 }), 4096);
  assert.equal(await captureCap({ provider: 'clef', modelId: 'clef' }, createModels()), 8192);
});
