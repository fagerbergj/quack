import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { createModels, createProvider, envApiKeyAuth, fauxProvider } from '@earendil-works/pi-ai';
import { typesafeSystemOneApi } from '@earendil-works/pi-ai/api/typesafe-system-one.lazy';
import { sessionDirName } from '@quack/distributor/containers';
import type { Declaration, Rubric, Verdict } from '@quack/judge';
import { artifactsExtension, inProcessFetch, seal, type ArtifactKind, type EvalAdapter } from '@quack/sdk';
import { jsonRes } from '@quack/sdk/testing';
import { openSession } from '@quack/session';
import { defineWorkflow, runWorkflow, workflowExtension } from '@quack/workflows';
import { manifest, mirrorRunToLangfuse, openBlobStore, readSession, runJudgeTrial, settingsProblems } from '../src/index.ts';
import type { EvalRun } from '../src/types.ts';
import { createEvalHarness, evalReq, mkMetrics, mkRun, mkTrial, seedAgentDataset, urlStr } from './helpers.ts';

const h = createEvalHarness();
afterEach(() => h.cleanup());

const TEST_RUBRIC: Rubric = {
  name: 'test.rubric', version: 1, threshold: 0.8,
  criteria: [{ id: 'quality', checks: [{ id: 'valid', label: 'valid output', weight: 1, code: (a) => ({ met: a.includes('good') ? 1 : 0 }) }] }],
};
const TEST_DECL: Declaration = { scopes: {}, checks: {} };
const TEST_ADAPTER: EvalAdapter = { kind: 'test.artifact', judge: { rubric: TEST_RUBRIC, declaration: TEST_DECL, inputs: async (_s, c) => ({ body: c }) } };
const EXT_DEP = { providers: { local: { models: { qwen: {} } }, clef: { models: { clef: {} } } } } as never;

test('settingsProblems validates eval settings cleanly', () => {
  assert.deepEqual(settingsProblems(undefined), []);
  assert.deepEqual(settingsProblems({ maxConcurrency: 2, defaultRetainDays: 14, upstreamUrl: 'http://100.64.0.6:18081/apps/eval', visualRendererUrl: 'http://crawl4ai:11235', visualRendererTokenEnv: 'CRAWL4AI_API_TOKEN', langfuseMirror: true }), []);
  assert.ok(settingsProblems({ visualRendererUrl: 'ftp://bad' }).length > 0);
  assert.ok(settingsProblems({ visualRendererTokenEnv: 123 }).length > 0);
  assert.ok(settingsProblems({ maxConcurrency: 0 }).length > 0);
  assert.ok(settingsProblems({ bogus: true }).length > 0);
  assert.ok(settingsProblems({ upstreamUrl: 'not-a-url' }).length > 0);

  const schemaKeys = new Map((manifest.configSchema ?? []).map((f) => [f.key, f]));
  assert.equal(schemaKeys.get('visualRendererUrl')?.kind, 'url');
  assert.equal(schemaKeys.get('visualRendererTokenEnv')?.default, 'CRAWL4AI_API_TOKEN');
  assert.equal(schemaKeys.get('visualRendererToken')?.envVar, 'CRAWL4AI_API_TOKEN');
});

test('datasets, immutable versions, judge track execution, baselines, comparison reports, and markdown', async () => {
  let clock = Date.parse('2026-11-28T12:00:00Z');
  const app = h.app({ deployment: EXT_DEP }, { adapters: [TEST_ADAPTER], models: createModels(), now: () => new Date((clock += 1000)), gitSha: 'aaaa1111bbbb2222' });

  assert.equal((await evalReq(app, 'PUT', '/rates/local/qwen', { inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 0.1, localEquivalent: true })).status, 200);
  const modelsRes = await evalReq(app, 'GET', '/models');
  assert.equal(modelsRes.status, 200);
  assert.equal((modelsRes.data.models as Array<{ modelId: string; rate: { inputPerMillion: number } }>).find((m) => m.modelId === 'qwen')?.rate.inputPerMillion, 1);

  const dsRes = await evalReq(app, 'POST', '/datasets', { name: 'judge-core', track: 'judge', description: 'core cases' });
  assert.equal(dsRes.status, 201);
  const dsId = dsRes.data.id;
  assert.equal((await evalReq(app, 'POST', `/datasets/${dsId}/versions`, { note: 'empty' })).status, 500);

  const blob1 = app.blobs.put(JSON.stringify({ body: 'good artifact' }));
  const blob2 = app.blobs.put(JSON.stringify({ body: 'bad artifact' }));
  const c1 = await evalReq(app, 'POST', `/datasets/${dsId}/cases`, { id: 'c1', title: 'Good case', body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good artifact', evidenceInputsBlob: blob1 }] }, labels: { expectedPassed: true } });
  const c2 = await evalReq(app, 'POST', `/datasets/${dsId}/cases`, { id: 'c2', title: 'Bad case', body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'bad artifact', evidenceInputsBlob: blob2 }] }, labels: { expectedPassed: false } });
  assert.deepEqual([c1.status, c2.status], [201, 201]);

  const patched = await evalReq(app, 'PATCH', `/cases/${c2.data.hash}`, { title: 'Bad case updated' });
  assert.deepEqual([patched.status, patched.data.title], [200, 'Bad case updated']);

  const v1 = await evalReq<{ version: number; caseHashes: string[] }>(app, 'POST', `/datasets/${dsId}/versions`, { note: 'initial gold' });
  assert.deepEqual([v1.status, v1.data.version, v1.data.caseHashes.length], [201, 1, 2]);

  const subj = { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' }, decisionModel: null };
  const r1 = await evalReq(app, 'POST', '/runs', { track: 'judge', datasetId: dsId, name: 'base-v1', subject: subj, criteria: { track: 'judge', requireZeroOutages: true }, repeat: 1 });
  assert.equal(r1.status, 201);
  await app.waitIdle();

  const r1Done = (await evalReq<EvalRun>(app, 'GET', `/runs/${r1.data.id}`)).data;
  assert.deepEqual([r1Done.status, r1Done.summary!.passRate, r1Done.summary!.f1], ['completed', 1, 1]);

  const baseRes = await evalReq(app, 'POST', `/runs/${r1.data.id}/baseline`, { isBaseline: true, tag: 'prod-v1' });
  assert.deepEqual([baseRes.data.isBaseline, baseRes.data.baselineTag], [true, 'prod-v1']);

  const suiteRes = await evalReq(app, 'POST', '/suites', { name: 'judge-regression', track: 'judge', datasetId: dsId, datasetVersion: 1, criteria: { track: 'judge', requireZeroOutages: true, maxEscalationRate: 0.2 }, defaultRepeat: 1 });
  assert.equal(suiteRes.status, 201);
  const r2 = await evalReq(app, 'POST', `/suites/${suiteRes.data.id}/run`, { name: 'cand-v2', subject: subj });
  assert.equal(r2.status, 201);
  await app.waitIdle();

  const cmp = await evalReq(app, 'POST', '/comparisons', { baselineRunId: r1.data.id, candidateRunId: r2.data.id });
  assert.deepEqual([cmp.status, cmp.data.verdict], [201, 'pass']);
  assert.ok((cmp.data.warnings as Array<{ code: string }>).some((w) => w.code === 'criteria-drift'));

  const md = await evalReq<string>(app, 'GET', `/comparisons/${cmp.data.id}/markdown`);
  assert.equal(md.status, 200);
  assert.match(md.data, /# Eval Comparison: cand-v2 vs base-v1/);
  assert.match(md.data, /Compatibility Warnings/);

  const regraded = await evalReq(app, 'POST', `/runs/${r1.data.id}/regrade`, { criteria: { track: 'judge', maxEscalationRate: 0.2 } });
  assert.equal(regraded.status, 201);
  await app.waitIdle();
  const doneRegrade = (await evalReq<EvalRun>(app, 'GET', `/runs/${regraded.data.id}`)).data;
  assert.deepEqual([doneRegrade.status, doneRegrade.summary!.completedTrials], ['completed', 2]);
});

test('capture from distributor export, upstream sync to local dev server, and retention sweep', async () => {
  const sessionsDir = h.dir('quack-eval-sessions-');
  let nowMs = Date.parse('2026-11-28T12:00:00Z');
  const prod = h.app({
    deployment: EXT_DEP,
    settings: { defaultRetainDays: 7, sessionsDir },
    fetch: async (url) => (urlStr(url).endsWith('/export')
      ? jsonRes({
        session: { key: 'test:s1', agent: 'reviewer', title: 'PR #101' },
        transcript: [{ kind: 'pi.user', model: [{ role: 'user', content: 'Review PR #101' }] }],
        artifacts: [{ kind: 'test.artifact', version: 1, hash: 'h1', content: 'good artifact', sealedAt: 1000, verdict: null }],
        docs: { 'github.pr': { pr: { owner: 'o', repo: 'r', number: 101, headSha: 'abc', baseSha: 'def', state: 'open' } } },
      })
      : jsonRes({}, 404)),
  }, {
    adapters: [TEST_ADAPTER],
    now: () => new Date(nowMs),
    executeTrial: async (run, trial) => {
      const key = `eval:${run.id}:${trial.caseId}:${trial.repeatIndex}`;
      const dir = join(sessionsDir, key.replace(/[^A-Za-z0-9._-]+/g, '_'));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'marker.txt'), 'kept');
      return {
        sessionKey: key, delivered: [{ ok: true }],
        verdict: { run: '1', passed: true, limitReached: false, score: 1, gatesFailed: [], rubric: 'test@1', checks: [], undecided: [] } as Verdict,
        assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true,
        metrics: mkMetrics({ wallMs: 100, queueWaitMs: 10, activeMs: 90, turns: 2, requestsByModel: { m: 2 }, tokens: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50, reasoning: 0 }, estimatedCostUsd: 0.001 }),
      };
    },
  });

  const seenUpstreamHosts: string[] = [];
  const prodFetch = inProcessFetch((r, s) => prod.handle(r, s));
  const dev = h.app({ deployment: EXT_DEP, settings: { upstreamUrl: 'https://prod.example' }, fetch: async () => new Response('wrong fetch', { status: 500 }) }, {
    adapters: [TEST_ADAPTER],
    now: () => new Date(nowMs),
    upstreamFetch: async (url, init) => (seenUpstreamHosts.push(new URL(urlStr(url)).host), prodFetch(url, init)),
  });

  const ds = (await evalReq(prod, 'POST', '/datasets', { name: 'prod-judge', track: 'judge' })).data;
  assert.equal((await evalReq(prod, 'POST', '/cases/capture', { datasetId: ds.id, sessionKey: 'test:s1', artifactKind: 'test.artifact' })).status, 201);
  await evalReq(prod, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });

  const subj = { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' } };
  const baseRun = (await evalReq<EvalRun>(prod, 'POST', '/runs', { track: 'judge', datasetId: ds.id, name: 'base', subject: subj })).data;
  const tempRun = (await evalReq<EvalRun>(prod, 'POST', '/runs', { track: 'judge', datasetId: ds.id, name: 'temp', subject: subj })).data;
  await prod.waitIdle();
  await evalReq(prod, 'POST', `/runs/${baseRun.id}/baseline`, { isBaseline: true, tag: 'gold' });

  const syncRes = await evalReq(dev, 'POST', '/sync', { upstreamUrl: 'https://prod.example', dataset: 'prod-judge', baselineRunId: baseRun.id });
  assert.deepEqual([syncRes.status, syncRes.data.casesImported, syncRes.data.blobsFetched, syncRes.data.baselineRunId], [200, 1, 1, baseRun.id]);
  assert.ok(seenUpstreamHosts.length > 0 && seenUpstreamHosts.every((host) => host === 'prod.example'));
  assert.equal((await evalReq(dev, 'GET', `/runs/${baseRun.id}`)).status, 200);

  const orphanBlob = prod.blobs.put('unreferenced');
  nowMs += 10 * 86_400_000;
  const sweep = await evalReq(prod, 'POST', '/retention/sweep');
  assert.deepEqual([sweep.status, sweep.data.prunedSessions, sweep.data.deletedBlobs, prod.blobs.has(orphanBlob)], [200, 1, 1, false]);

  const baseTrials = (await evalReq<{ trials: Array<{ sessionKey: string }> }>(prod, 'GET', `/runs/${baseRun.id}/trials`)).data.trials;
  const tempTrials = (await evalReq<{ trials: Array<{ sessionKey: string }> }>(prod, 'GET', `/runs/${tempRun.id}/trials`)).data.trials;
  assert.equal(existsSync(join(sessionsDir, baseTrials[0]!.sessionKey.replace(/[^A-Za-z0-9._-]+/g, '_'))), true);
  assert.equal(existsSync(join(sessionsDir, tempTrials[0]!.sessionKey.replace(/[^A-Za-z0-9._-]+/g, '_'))), false);
});

test('durable scheduler recovers interrupted running trials and supports cancellation', async () => {
  const app = h.app({ deployment: EXT_DEP }, {
    adapters: [TEST_ADAPTER],
    executeTrial: async () => ({ passed: true, metrics: mkMetrics({ wallMs: 10, activeMs: 10, judgeMs: 5, turns: 0 }) }),
  });
  const ds = app.store.createDataset({ name: 'recovery', track: 'judge' });
  const b = app.blobs.put('{}');
  app.store.addDraftCase({ id: 'c1', datasetId: ds.id, track: 'judge', title: 'Case 1', body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good', evidenceInputsBlob: b }] }, provenance: { capturedAt: '2026-11-28T00:00:00Z' } });
  app.store.pinVersion(ds.id, 'v1');
  const cases = app.store.getVersionCases(ds.id, 1);
  const subj = { track: 'judge' as const, artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' } };
  const run = app.store.createRun({ track: 'judge', name: 'interrupted', gitSha: 'abc', subject: subj, datasetId: ds.id, datasetVersion: 1, criteria: { track: 'judge' }, repeat: 1, seed: 1 }, cases);
  app.store.updateRun(run.id, { status: 'running' });
  app.store.updateTrial(app.store.listTrials(run.id)[0]!.id, { status: 'running' });

  await app.start!();
  await app.waitIdle();
  assert.equal(app.store.getRun(run.id)?.status, 'completed');

  const run2 = app.store.createRun({ track: 'judge', name: 'cancel-me', gitSha: 'abc', subject: subj, datasetId: ds.id, datasetVersion: 1, criteria: { track: 'judge' }, repeat: 1, seed: 2 }, cases);
  assert.equal((await evalReq(app, 'POST', `/runs/${run2.id}/cancel`)).data.status, 'cancelled');
});

test('langfuse one-way mirror posts datasets, OTLP traces, run links, scores, and never throws on outage', async () => {
  const calls: string[] = [];
  const okFetch: typeof fetch = async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${new URL(urlStr(url)).pathname}`);
    return urlStr(url).includes('/api/public/v2/datasets/') ? new Response('', { status: 404 }) : jsonRes({ errors: [] });
  };
  const blobs = openBlobStore();
  const c = { hash: 'h1', id: 'c1', datasetId: 'd1', track: 'judge' as const, title: 'Case 1', tags: [], body: { artifactKind: 'k', versions: [{ version: 1, content: 'x', evidenceInputsBlob: blobs.put('{}') }] }, labels: {}, provenance: { capturedAt: '2026-11-28T00:00:00Z' }, draft: false, createdAt: '2026-11-28T00:00:00Z' };
  const run = mkRun('r1', 1, { track: 'judge', name: 'mirror-run', datasetId: 'd1', subject: { track: 'judge', artifactKind: 'k', judgeModel: { provider: 'local', modelId: 'qwen' } }, criteria: { track: 'judge' } });
  const trial = mkTrial({ passed: true, metrics: mkMetrics({ wallMs: 50, activeMs: 50, judgeMs: 50, turns: 0 }), finishedAt: '2026-11-28T00:01:00Z' });

  const res = await mirrorRunToLangfuse({ baseUrl: 'http://lf.local', publicKey: 'pk', secretKey: 'sk' }, 'ds-name', [c], run, [trial], okFetch);
  assert.deepEqual([res.error, res.mirrored], [undefined, 1]);
  for (const expected of ['POST /api/public/otel/v1/traces', 'POST /api/public/dataset-run-items', 'POST /api/public/ingestion']) assert.ok(calls.includes(expected));

  const down = await mirrorRunToLangfuse({ baseUrl: 'http://lf.local', publicKey: 'pk', secretKey: 'sk' }, 'ds-name', [c], run, [trial], async () => new Response('down', { status: 503 }));
  assert.equal(down.mirrored, 0);
  assert.match(down.error ?? '', /503/);
});

test('deployment model prices load automatically and transcript capture reconstructs research and github fixtures', async () => {
  const app = h.app({
    deployment: { providers: { local: { models: { flash: { price: { input: 0.15, output: 0.47, cacheRead: 0.015 } } } } } } as never,
    fetch: async (url) => {
      const u = urlStr(url);
      if (u.includes('research%3Ar1')) {
        return jsonRes({
          session: { key: 'research:r1', agent: 'researcher', title: 'Lint research' },
          transcript: [
            { kind: 'pi.user', model: [{ role: 'user', content: 'Research linters' }] },
            { kind: 'pi.tool-result', model: [{ toolName: 'web_search', content: [{ type: 'text', text: '## ts linter\n1. Oxlint\n   https://oxc.rs/docs\n   Fast linter' }] }] },
            { kind: 'pi.tool-result', model: [{ toolName: 'web_fetch', content: [{ type: 'text', text: '[s1] https://oxc.rs/docs\n\nOxlint is fast.' }] }] },
            { kind: 'pi.tool-result', model: [{ toolName: 'browser_fetch', content: [{ type: 'text', text: '[s2] https://spa.example/bench\n\nRendered benchmark numbers.' }] }] },
            { kind: 'pi.tool-result', model: [{ toolName: 'browser_interact', content: [{ type: 'text', text: '[s3] https://spa.example/bench?page=2\n\nInteractive page 2 numbers.' }] }] },
          ],
          artifacts: [{ kind: 'test.artifact', version: 1, hash: 'h1', content: 'good report', sealedAt: 1000, verdict: null }],
        });
      }
      if (u.includes('github%3A')) {
        return jsonRes({
          session: { key: 'github:acme/demo#42', agent: 'reviewer', title: 'Fix bug' },
          transcript: [
            { kind: 'pi.user', model: [{ role: 'user', content: 'Review PR' }] },
            { kind: 'pi.tool-result', model: [{ toolName: 'checkout_pr', content: [{ type: 'text', text: 'acme/demo#42 by alice: Fix bug\n\nChecked out 1234567890abcdef in ./repo; diff against origin/main\n\nDescription:\nFixes it.' }] }] },
          ],
          artifacts: [],
        });
      }
      return jsonRes({}, 404);
    },
  }, { adapters: [TEST_ADAPTER] });

  const models = (await evalReq(app, 'GET', '/models')).data.models as Array<{ modelId: string; rate?: { inputPerMillion: number; outputPerMillion: number } }>;
  assert.deepEqual([models.find((m) => m.modelId === 'flash')?.rate?.inputPerMillion, models.find((m) => m.modelId === 'flash')?.rate?.outputPerMillion], [0.15, 0.47]);

  const ds = (await evalReq<{ id: string }>(app, 'POST', '/datasets', { name: 'agent-cap', track: 'agent' })).data;
  const rCase = (await evalReq<{ body: { fixture: { docs: { 'research.sources': { sources: Array<{ id: string; url: string }>; found: unknown[] } }; httpCassetteBlob?: string } } }>(app, 'POST', '/cases/capture', { datasetId: ds.id, sessionKey: 'research:r1' })).data;
  assert.deepEqual([rCase.body.fixture.docs['research.sources'].sources.length, rCase.body.fixture.docs['research.sources'].found.length, Boolean(rCase.body.fixture.httpCassetteBlob)], [3, 1, true]);
  assert.deepEqual(rCase.body.fixture.docs['research.sources'].sources.map((s) => `${s.id}:${s.url}`), ['s1:https://oxc.rs/docs', 's2:https://spa.example/bench', 's3:https://spa.example/bench?page=2']);

  const gCase = (await evalReq<{ body: { fixture: { docs: { 'github.pr': { pr: { headSha: string } } }; workspace: { owner: string } } } }>(app, 'POST', '/cases/capture', { datasetId: ds.id, sessionKey: 'github:acme/demo#42' })).data;
  assert.deepEqual([gCase.body.fixture.docs['github.pr'].pr.headSha, gCase.body.fixture.workspace.owner], ['1234567890abcdef', 'acme']);
});

test('watch SSE sends proxy-safe headers and manifest page allowlist covers every web API route', async () => {
  const app = h.app({ deployment: EXT_DEP }, { adapters: [TEST_ADAPTER] });
  const ds = app.store.createDataset({ name: 'sse-ds', track: 'judge' });
  const b = app.blobs.put('{}');
  app.store.addDraftCase({ id: 'c1', datasetId: ds.id, track: 'judge', title: 'C1', body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good', evidenceInputsBlob: b }] }, provenance: { capturedAt: '2026-11-28T00:00:00Z' } });
  app.store.pinVersion(ds.id, 'v1');
  const run = app.store.createRun({
    track: 'judge', name: 'done', gitSha: 'abc', subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'qwen' } },
    datasetId: ds.id, datasetVersion: 1, criteria: { track: 'judge' }, repeat: 1, seed: 1,
  }, app.store.getVersionCases(ds.id, 1));
  app.store.updateRun(run.id, { status: 'completed' });

  const sse = await evalReq<string>(app, 'GET', `/runs/${run.id}/watch`);
  assert.deepEqual([sse.status, sse.headers.get('cache-control'), sse.headers.get('x-accel-buffering')], [200, 'no-cache, no-transform', 'no']);
  assert.match(sse.data, /^event: update\ndata: /);

  const pageRoutes = manifest.pages ?? [];
  for (const [method, path] of [
    ['GET', '/datasets'], ['POST', '/datasets'], ['GET', '/datasets/ds1/versions'], ['POST', '/datasets/ds1/versions'],
    ['POST', '/cases/capture'], ['PATCH', '/cases/h1'],
    ['GET', '/runs'], ['POST', '/runs'], ['DELETE', '/runs/r1'], ['GET', '/runs/r1/watch'], ['POST', '/runs/r1/baseline'], ['POST', '/runs/r1/cancel'],
    ['GET', '/sessions/eval:r1:c1:0'],
    ['POST', '/comparisons'], ['GET', '/comparisons/c1/markdown'],
    ['GET', '/dashboard'], ['POST', '/matrix'], ['GET', '/preferences'], ['POST', '/preferences'],
    ['GET', '/models'], ['PUT', '/rates/local/qwen'],
    ['GET', '/suites'], ['POST', '/suites'], ['POST', '/suites/s1/run'],
  ] as const) {
    assert.ok(pageRoutes.some((r) => r.method === method && (typeof r.path === 'string' ? r.path === path : r.path.test(path))), `manifest.pages missing ${method} ${path}`);
  }

  for (const [m, p, body, want] of [
    ['POST', `/datasets/${ds.id}/cases`, { title: 'Bad', body: { artifactKind: 'test.artifact', versions: [] } }, 400],
    ['POST', '/runs', { track: 'judge', datasetId: ds.id, subject: { track: 'judge', artifactKind: 'test.artifact' } }, 400],
    ['POST', '/cases/capture', { datasetId: ds.id, gitRepoDir: '/etc' }, 400],
    ['POST', '/cases/capture', { datasetId: ds.id, sessionKey: 'k', sourceUrl: 'http://169.254.169.254' }, 400],
    ['POST', '/sync', { dataset: 'x', upstreamUrl: 'http://169.254.169.254' }, 400],
    ['GET', '/sessions/..', undefined, 404],
  ] as const) {
    assert.equal((await evalReq(app, m, p, body)).status, want, `${m} ${p}`);
  }

  const ds2 = app.store.createDataset({ name: 'sse-ds-2', track: 'judge' });
  const c2 = app.store.addDraftCase({ id: 'c1', datasetId: ds2.id, track: 'judge', title: 'C1', body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good', evidenceInputsBlob: b }] }, provenance: { capturedAt: '2026-11-28T00:00:00Z' } });
  assert.notEqual(c2.hash, app.store.getVersionCases(ds.id, 1)[0]!.hash);
  assert.equal(app.store.getVersionCases(ds.id, 1)[0]!.datasetId, ds.id);
});

test('matrix launcher drains one model at a time, dashboard includes failed arms and Pareto frontiers, and A/B preferences upsert', async () => {
  const inFlight = new Map<string, number>();
  const startOrder: string[] = [];
  let overlapDetected = false;
  const app = h.app({ deployment: EXT_DEP, settings: { maxConcurrency: 2 } }, {
    adapters: [TEST_ADAPTER],
    executeTrial: async (run) => {
      const m = run.subject.track === 'judge' ? run.subject.judgeModel.modelId : (run.subject.model?.modelId ?? 'default');
      for (const [k, v] of inFlight) if (k !== m && v > 0) overlapDetected = true;
      inFlight.set(m, (inFlight.get(m) ?? 0) + 1);
      startOrder.push(m);
      try { await Promise.resolve(); await Promise.resolve(); } finally { inFlight.set(m, inFlight.get(m)! - 1); }
      if (m === 'model-fail') return { passed: false, error: 'model unavailable', metrics: mkMetrics({ wallMs: 50, activeMs: 50, turns: 0 }) };
      const fast = m === 'model-a';
      return {
        passed: true,
        metrics: mkMetrics({ wallMs: fast ? 200 : 800, activeMs: fast ? 200 : 800, judgeMs: 50, turns: 2, requestsByModel: { [m]: 2 }, tokens: { input: 1000, cacheRead: 1000, cacheWrite: 0, output: 200, reasoning: 100 }, estimatedCostUsd: fast ? 0.002 : 0.01 }),
      };
    },
  });

  const ds = (await evalReq<{ id: string }>(app, 'POST', '/datasets', { name: 'matrix-ds', track: 'judge' })).data;
  const b = app.blobs.put('{}');
  for (const id of ['c1', 'c2', 'c3']) app.store.addDraftCase({ id, datasetId: ds.id, track: 'judge', title: `Case ${id}`, body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'good', evidenceInputsBlob: b }] }, provenance: { capturedAt: '2026-11-28T00:00:00Z' } });
  await evalReq(app, 'POST', `/datasets/${ds.id}/versions`, { note: 'v1' });
  const suite = (await evalReq<{ id: string }>(app, 'POST', '/suites', { name: 'matrix-suite', track: 'judge', datasetId: ds.id })).data;

  const mkArm = (modelId: string) => ({ label: modelId, subject: { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId }, decisionModel: null } });
  assert.equal((await evalReq(app, 'POST', '/matrix', { suiteId: suite.id, arms: [mkArm('model-a'), { label: 'bad', subject: { track: 'judge', artifactKind: 'test.artifact' } }] })).status, 400);
  assert.equal((await evalReq<{ runs: EvalRun[] }>(app, 'GET', '/runs')).data.runs.length, 0);

  const matrix = await evalReq<{ runs: EvalRun[] }>(app, 'POST', '/matrix', { suiteId: suite.id, arms: ['model-a', 'model-b', 'model-fail'].map(mkArm) });
  assert.deepEqual([matrix.status, matrix.data.runs.length], [201, 3]);
  await app.waitIdle();
  assert.equal(overlapDetected, false);
  assert.deepEqual(startOrder.slice(0, 6), ['model-a', 'model-a', 'model-a', 'model-b', 'model-b', 'model-b']);

  const [rA, rB, rFail] = matrix.data.runs;
  assert.equal((await evalReq(app, 'POST', '/preferences', { caseId: 'c1', leftRunId: rA!.id, rightRunId: rB!.id, winner: 'invalid' })).status, 400);
  assert.equal((await evalReq(app, 'POST', '/preferences', { caseId: 'c1', leftRunId: 'missing', rightRunId: rB!.id, winner: 'left' })).status, 404);
  assert.equal((await evalReq(app, 'POST', '/preferences', { caseId: 'c1', leftRunId: rA!.id, rightRunId: rB!.id, winner: 'right', blind: true })).status, 201);
  assert.equal((await evalReq(app, 'POST', '/preferences', { caseId: 'c1', leftRunId: rA!.id, rightRunId: rB!.id, winner: 'left', blind: true })).status, 201);
  assert.equal((await evalReq<{ preferences: unknown[] }>(app, 'GET', `/preferences?leftRunId=${rA!.id}`)).data.preferences.length, 1);

  type DashArm = { runId: string; paretoCost: boolean; paretoSpeed: boolean; passRate: number; failedTrials: number; cacheHitRate: number; humanWins: number; humanLosses: number };
  const dash = await evalReq<{ arms: DashArm[]; cases: unknown[] }>(app, 'GET', `/dashboard?datasetId=${ds.id}`);
  assert.deepEqual([dash.status, dash.data.arms.length, dash.data.cases.length], [200, 3, 3]);
  const [armA, armB, armFail] = [rA!.id, rB!.id, rFail!.id].map((id) => dash.data.arms.find((a) => a.runId === id)!);
  assert.deepEqual([armA!.paretoCost, armA!.paretoSpeed, armB!.paretoCost, armFail!.passRate, armFail!.failedTrials, armA!.cacheHitRate, armA!.humanWins, armB!.humanLosses], [true, true, false, 0, 3, 0.5, 1, 1]);
});

test('passRate uses totalTrials denominator, runJudgeTrial stops on AbortSignal, and suites validate/propagate timeoutMs', async () => {
  const blobs = openBlobStore();
  const evidence = blobs.put(JSON.stringify({ body: 'good' }));
  const ac = new AbortController();
  const judgedVersions: number[] = [];
  const multiVerCase = {
    hash: 'h-multi', id: 'c-multi', datasetId: 'ds-m', track: 'judge' as const, title: 'Multi', tags: [], labels: {},
    provenance: { capturedAt: '2026-11-30T00:00:00Z' }, draft: false, createdAt: '2026-11-30T00:00:00Z',
    body: { artifactKind: 'test.artifact', versions: [1, 2, 3].map((version) => ({ version, content: 'good', evidenceInputsBlob: evidence })) },
  };
  const judgeSubj = { track: 'judge' as const, artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'm1' }, decisionModel: null };

  await assert.rejects(() => runJudgeTrial(multiVerCase, judgeSubj, { track: 'judge' }, {
    adapters: [TEST_ADAPTER], models: createModels(), blobs, rateOf: () => undefined,
    rejudgeFn: async (_api, _opts, sealed) => (judgedVersions.push(sealed.version), ac.abort(), { rubric: 'test.rubric@1', score: 1, passed: true, limitReached: false, gatesFailed: [], checks: [], undecided: [] } satisfies Verdict),
  }, 'memo-abort', ac.signal), /cancelled/i);
  assert.deepEqual(judgedVersions, [1]);

  await assert.rejects(() => runJudgeTrial(multiVerCase, judgeSubj, { track: 'judge' }, {
    adapters: [TEST_ADAPTER], models: createModels(), blobs, rateOf: () => undefined,
    rejudgeFn: async () => { throw new Error('boom from judge'); },
  }, 'memo-err'), /boom from judge/);

  const baseMetrics = mkMetrics({ wallMs: 50, activeMs: 50, requestsByModel: { m1: 1 }, tokens: { input: 100, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0 }, estimatedCostUsd: 0.01 });
  const app = h.app({ deployment: EXT_DEP, settings: { maxConcurrency: 1 } }, {
    adapters: [TEST_ADAPTER], blobs,
    executeTrial: async (_run, trial) => (trial.caseId === 'c2'
      ? { passed: false, error: 'run timed out', metrics: baseMetrics }
      : { passed: true, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, metrics: baseMetrics }),
  });

  const ds = await seedAgentDataset(app, 'agent-timeout-ds', ['c1', 'c2']);
  for (const [name, env] of [['bad-to-0', { networkMode: 'live', timeoutMs: 0 }], ['bad-to-huge', { networkMode: 'live', timeoutMs: 99_999_999 }], ['bad-sleeper', { networkMode: 'strict-offline', sleeperMode: 'typo' }]] as const) {
    assert.equal((await evalReq(app, 'POST', '/suites', { name, track: 'agent', datasetId: ds.id, environment: env })).status, 400, name);
  }

  const suiteRes = await evalReq<{ id: string; environment: { timeoutMs: number } }>(app, 'POST', '/suites', { name: 'long-agent', track: 'agent', datasetId: ds.id, environment: { networkMode: 'live', timeoutMs: 3_600_000 } });
  assert.deepEqual([suiteRes.status, suiteRes.data.environment.timeoutMs], [201, 3_600_000]);

  const runRes = await evalReq<EvalRun>(app, 'POST', `/suites/${suiteRes.data.id}/run`, { subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'm1' } } });
  assert.deepEqual([runRes.status, runRes.data.environment!.timeoutMs], [201, 3_600_000]);
  await app.waitIdle();

  const finished = (await evalReq<EvalRun>(app, 'GET', `/runs/${runRes.data.id}`)).data;
  assert.deepEqual([finished.summary!.passedTrials, finished.summary!.failedTrials, finished.summary!.totalTrials, finished.summary!.passRate], [1, 1, 2, 0.5]);

  const trialRows = (await evalReq(app, 'GET', `/runs/${runRes.data.id}/trials`)).data.trials as Array<{ caseId: string; score: number | null; failureCategory: string }>;
  const [tPass, tFail] = ['c1', 'c2'].map((id) => trialRows.find((t) => t.caseId === id)!);
  assert.deepEqual([tPass!.score, tPass!.failureCategory, tFail!.score, tFail!.failureCategory], [1, null, null, 'timeout']);
  assert.equal((await evalReq(app, 'DELETE', '/suites/long-agent')).status, 204);
  assert.equal((await evalReq(app, 'GET', '/suites/long-agent')).status, 404);
  assert.equal((await evalReq<{ arms: Array<{ passRate: number }> }>(app, 'GET', `/dashboard?datasetId=${ds.id}`)).data.arms[0]!.passRate, 0.5);

  let started!: () => void;
  const trialStarted = new Promise<void>((r) => { started = r; });
  const cancelApp = h.app({ deployment: EXT_DEP, settings: { maxConcurrency: 1 } }, {
    adapters: [TEST_ADAPTER], blobs,
    executeTrial: (_run, _trial, _case, signal) => new Promise((_res, rej) => {
      started();
      signal?.addEventListener('abort', () => rej(new Error('trial cancelled')), { once: true });
    }),
  });
  const cds = (await evalReq(cancelApp, 'POST', '/datasets', { name: 'cancel-ds', track: 'judge' })).data;
  await evalReq(cancelApp, 'POST', `/datasets/${cds.id}/cases`, { id: 'c1', title: 'c1', body: { artifactKind: 'test.artifact', versions: [{ version: 1, content: 'x', evidenceInputsBlob: evidence }] } });
  await evalReq(cancelApp, 'POST', `/datasets/${cds.id}/versions`, { note: 'v1' });
  const crunRes = await evalReq(cancelApp, 'POST', '/runs', { track: 'judge', datasetId: cds.id, subject: judgeSubj });
  assert.equal(crunRes.status, 201);
  await trialStarted;
  assert.equal((await evalReq(cancelApp, 'POST', `/runs/${crunRes.data.id}/cancel`)).status, 200);
  await cancelApp.waitIdle();
  assert.equal((await evalReq(cancelApp, 'GET', `/runs/${crunRes.data.id}`)).data.status, 'cancelled');
  assert.equal((await evalReq<{ trials: Array<{ status: string }> }>(cancelApp, 'GET', `/runs/${crunRes.data.id}/trials`)).data.trials[0]!.status, 'cancelled');
});

test('local workflow session capture hydrates facts, workflow input, and multi-rubric adapter selection', async () => {
  const dataDir = h.dir('quack-eval-wf-');
  const sessionKey = 'sleeper:L1:13:beta';
  const sessionDir = join(dataDir, sessionDirName(sessionKey));
  const cardKind: ArtifactKind = { kind: 'multi.card', path: 'artifacts/card.json' };
  const wf = defineWorkflow({
    name: 'beta-wf',
    steps: [
      { name: 'facts', kind: 'code', run: async () => ({ league: 'L1', week: 13 }) },
      { name: 'seal', kind: 'code', run: async (c) => (writeFileSync(join(sessionDir, 'workspace', 'artifacts', 'card.json'), JSON.stringify({ kind: 'beta', text: 'good' })), await seal(c.api, cardKind, c.ctx), 'ok') },
    ],
  });
  const failWf = defineWorkflow({ name: 'fail-wf', steps: [{ name: 'boom', kind: 'code', run: async () => { throw new Error('step exploded'); } }] });
  const multiAdapters: EvalAdapter[] = [
    {
      kind: 'multi.card',
      judge: {
        rubric: { name: 'multi.alpha', version: 1, threshold: 0.8, criteria: [{ id: 'q', checks: [{ id: 'ok', label: 'alpha', weight: 1, code: () => ({ met: 0 }) }] }] },
        declaration: TEST_DECL,
        inputs: async (_s, c) => { if (JSON.parse(c).kind !== 'alpha') throw new Error('not an alpha card'); return { card: c }; },
      },
    },
    {
      kind: 'multi.card',
      judge: {
        rubric: { name: 'multi.beta', version: 1, threshold: 0.8, criteria: [{ id: 'q', checks: [{ id: 'ok', label: 'beta', weight: 1, code: (a: string) => ({ met: a.includes('good') ? 1 : 0 }) }] }] },
        declaration: TEST_DECL,
        inputs: async (s, c) => { if (JSON.parse(c).kind !== 'beta') throw new Error('not a beta card'); if (!s.results?.facts) throw new Error('missing workflow facts'); return { facts: JSON.stringify(s.results.facts) }; },
      },
    },
  ];

  const faux = fauxProvider({ models: [{ id: 'm1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();

  mkdirSync(join(sessionDir, 'workspace', 'artifacts'), { recursive: true });
  writeFileSync(join(sessionDir, 'agent'), 'sleeper-beta\n');
  const sess = await openSession({ dir: sessionDir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [artifactsExtension([cardKind]), workflowExtension([wf])] } });
  await runWorkflow(sess.harness, sess.root, wf, JSON.stringify({ league: 'L1', week: 13 }), 'req-1');
  await sess.close();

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
  const exported = { session: { key: sessionKey, agent: 'sleeper-beta', title: 'Week 13 beta' }, transcript: [], artifacts: localRec.artifacts['multi.card'] };

  const app = h.app({ dbPath: join(dataDir, 'eval.db'), deployment: EXT_DEP, settings: { maxConcurrency: 1, defaultRetainDays: 7 }, fetch: async () => jsonRes(exported) }, { adapters: multiAdapters, models });
  const jds = (await evalReq(app, 'POST', '/datasets', { name: 'multi-judge', track: 'judge' })).data;
  const jCap = await evalReq<{ body: { rubricName: string } }>(app, 'POST', '/cases/capture', { datasetId: jds.id, sessionKey });
  assert.deepEqual([jCap.status, jCap.data.body.rubricName], [201, 'multi.beta']);
  await evalReq(app, 'POST', `/datasets/${jds.id}/versions`, { note: 'v1' });

  const runRes = await evalReq(app, 'POST', '/runs', { track: 'judge', datasetId: jds.id, subject: { track: 'judge', artifactKind: 'multi.card', judgeModel: { provider: m.provider, modelId: m.id }, decisionModel: null } });
  assert.equal(runRes.status, 201);
  await app.waitIdle();
  const [tr] = (await evalReq<{ trials: Array<{ status: string; passed: boolean; verdict: { rubric: string } }> }>(app, 'GET', `/runs/${runRes.data.id}/trials`)).data.trials;
  assert.deepEqual([tr!.status, tr!.passed, tr!.verdict.rubric], ['completed', true, 'multi.beta@1']);

  const ads = (await evalReq(app, 'POST', '/datasets', { name: 'multi-agent', track: 'agent' })).data;
  const aCap = await evalReq<{ body: { agentKind: string; inputs: string[]; fixture: { workflowFactsBlob?: string } } }>(app, 'POST', '/cases/capture', { datasetId: ads.id, sessionKey });
  assert.deepEqual([aCap.status, aCap.data.body.agentKind, aCap.data.body.inputs], [201, 'sleeper-beta', [JSON.stringify({ league: 'L1', week: 13 })]]);
  assert.deepEqual(JSON.parse(app.blobs.getText(aCap.data.body.fixture.workflowFactsBlob!)!), { league: 'L1', week: 13 });
});

test('dashboard, comparisons, markdown, and CLI report token breakdown, wall time, timeouts, and A/B win rate', async () => {
  const { compareRuns, renderComparisonMarkdown } = await import('../src/compare.ts');
  const { buildDashboard } = await import('../src/dashboard.ts');
  const { runEvalCli } = await import('../src/cli.ts');
  const baseRun = mkRun('run_base', 1, { name: 'hy4-flash', isBaseline: true, subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'hy4-flash' } } });
  const candRun = mkRun('run_cand', 1, { name: 'qwen4-35b', subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen4-35b' } } });
  const mk = (runId: string, caseId: string, wallMs: number, tok: { input: number; output: number; cacheRead: number }, passed: boolean, error?: string) =>
    mkTrial({ id: `tr_${runId}_${caseId}`, runId, caseId, caseHash: `h_${caseId}`, status: error ? 'failed' : 'completed', passed, error, metrics: mkMetrics({ wallMs, activeMs: wallMs - 100, judgeMs: 100, turns: 5, requestsByModel: { m: 5 }, tokens: { ...tok, cacheWrite: 0, reasoning: 0 }, estimatedCostUsd: 0.01 }) });

  const baseTrials = [mk('run_base', 'c1', 10_000, { input: 1000, output: 400, cacheRead: 9000 }, true), mk('run_base', 'c2', 30_000, { input: 2000, output: 600, cacheRead: 8000 }, false, 'run timed out')];
  const candTrials = [mk('run_cand', 'c1', 6_000, { input: 800, output: 300, cacheRead: 9200 }, true), mk('run_cand', 'c2', 8_000, { input: 1200, output: 500, cacheRead: 8800 }, true)];
  const prefs = [
    { id: 'p1', datasetId: 'ds_1', caseId: 'c1', leftRunId: 'run_base', rightRunId: 'run_cand', winner: 'right' as const, blind: true, createdAt: '2026-12-04T00:00:00Z' },
    { id: 'p2', datasetId: 'ds_1', caseId: 'c2', leftRunId: 'run_cand', rightRunId: 'run_base', winner: 'tie' as const, blind: true, createdAt: '2026-12-04T00:00:00Z' },
  ];
  const cmp = compareRuns(baseRun, baseTrials, candRun, candTrials, new Map(), false, () => new Date('2026-12-04T01:00:00Z'), prefs);
  assert.deepEqual(cmp.ab, { wins: 1, ties: 1, losses: 0, total: 2, winRate: 0.75 });
  assert.deepEqual([cmp.baseline.summary.totalWallMs, cmp.candidate.summary.totalWallMs, cmp.baseline.summary.timeoutTrials, cmp.baseline.summary.tokensPerActiveSec, cmp.candidate.summary.totalTokens, cmp.deltas.totalWallMs], [40_000, 14_000, 1, 25.1, 20_800, -26_000]);

  const md = renderComparisonMarkdown(cmp);
  for (const pat of [/A\/B win rate \(W\/T\/L\) \| — \| 75\.0% \(1\/1\/0\)/, /Total tokens \| 21\.0k \| 20\.8k \| -200/, /Input \/ Output \/ Cache read \| 3\.0k \/ 1\.0k \/ 17\.0k \| 2\.0k \/ 800 \/ 18\.0k/, /Wall time \(total \/ p50\) \| 40000ms \/ 10000ms \| 14000ms \/ 6000ms \| -26000ms/]) assert.match(md, pat);

  const dash = buildDashboard([baseRun, candRun], new Map([['run_base', baseTrials], ['run_cand', candTrials]]), new Map(), prefs);
  const candArm = dash.arms.find((a) => a.runId === 'run_cand')!;
  const baseArm = dash.arms.find((a) => a.runId === 'run_base')!;
  assert.deepEqual([candArm.totalTokens, candArm.totalWallMs, candArm.abWinRate, baseArm.timeoutTrials, baseArm.tokensPerActiveSec], [20_800, 14_000, 0.75, 1, 25.1]);

  const runCli = async (args: string[], body: unknown) => {
    const out: string[] = [];
    const rc = await runEvalCli(['--url', 'http://eval.test', ...args], {}, { stdout: (s) => out.push(s), stderr: (s) => out.push(s) }, (async () => jsonRes(body)) as typeof fetch);
    return { rc, text: out.join('\n') };
  };
  const dOut = await runCli(['dashboard', '--dataset', 'ds_1'], dash);
  assert.equal(dOut.rc, 0);
  assert.match(dOut.text, /A\/B \(W\/T\/L\)/);
  assert.match(dOut.text, /75\.0% \(1\/1\/0\)/);
  assert.match(dOut.text, /20\.8k \(2\.0k\/800\/18\.0k\)/);

  const cOut = await runCli(['compare', 'run_base', 'run_cand'], cmp);
  assert.equal(cOut.rc, 0);
  assert.match(cOut.text, /ab=75\.0%\(1\/1\/0\)\s+wallΔ=-26\.0s\s+tokΔ=-200/);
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
    if (method === 'GET' && path === '/runs/r1') return jsonRes({ id: 'r1', subject: { track: 'judge', artifactKind: 'research.report', judgeModel: { provider: 'local', modelId: 'qwen' }, decisionModel: null } });
    if (method === 'POST' && path === '/runs/r1/cancel') return jsonRes({ id: 'r1', status: 'cancelled' });
    if (method === 'POST' && path === '/runs/r1/regrade') return jsonRes({ id: 'r2', name: 'base (regraded)' });
    if (method === 'POST' && path === '/matrix') return jsonRes({ runs: [{ id: 'm1', name: 'mat · a', status: 'queued' }, { id: 'm2', name: 'mat · b', status: 'queued' }] });
    return jsonRes({ id: 'ok', name: 'ok', track: 'agent' });
  }) as unknown as typeof fetch;

  const invoke = async (args: string[]) => {
    const out: string[] = [];
    const code = await runEvalCli(['--url', 'http://eval.test', ...args], {}, { stdout: (s) => out.push(s), stderr: (s) => out.push(s) }, fakeFetch);
    return { code, text: out.join('\n') };
  };

  const c1 = await invoke(['cancel', 'r1']);
  assert.equal(c1.code, 0);
  assert.match(c1.text, /r1: status=cancelled/);

  assert.equal((await invoke(['regrade', 'r1'])).code, 0);
  assert.deepEqual(calls.at(-1), { method: 'POST', path: '/runs/r1/regrade', body: {} });

  assert.equal((await invoke(['regrade', 'r1', '--judge', 'local/qwen-27b', '--rubric', 'v2', '--reuse'])).code, 0);
  assert.deepEqual(calls.at(-1), { method: 'POST', path: '/runs/r1/regrade', body: { subject: { track: 'judge', artifactKind: 'research.report', rubricName: 'v2', judgeModel: { provider: 'local', modelId: 'qwen-27b' }, decisionModel: null, reuse: true } } });

  const c4 = await invoke(['matrix', '--suite', 's1', '--models', 'local/a,local/b', '--agent', 'sleeper-lineup', '--sleeper-mode', 'pinned-facts']);
  assert.equal(c4.code, 0);
  assert.match(c4.text, /m1\s+mat · a\s+queued/);
  assert.deepEqual(calls.at(-1), {
    method: 'POST', path: '/matrix',
    body: {
      suiteId: 's1', environment: { networkMode: 'strict-offline', sleeperMode: 'pinned-facts' },
      arms: [{ label: 'a', subject: { track: 'agent', agent: 'sleeper-lineup', model: { provider: 'local', modelId: 'a' } } }, { label: 'b', subject: { track: 'agent', agent: 'sleeper-lineup', model: { provider: 'local', modelId: 'b' } } }],
    },
  });

  assert.equal((await invoke(['regrade', 'r1', '--no-reuse', '--no-decision-only'])).code, 0);
  assert.deepEqual(calls.at(-1), { method: 'POST', path: '/runs/r1/regrade', body: { subject: { track: 'judge', artifactKind: 'research.report', judgeModel: { provider: 'local', modelId: 'qwen' }, decisionModel: null, reuse: false, decisionOnly: false } } });

  const cBad = await invoke(['matrix', '--suite', 's1', '--models', 'local/a,local/b']);
  assert.equal(cBad.code, 1);
  assert.match(cBad.text, /matrix needs --agent A or --kind K/);

  const c5 = await invoke(['suite-delete', 's1']);
  assert.equal(c5.code, 0);
  assert.match(c5.text, /deleted suite s1/);

  const c6 = await invoke(['run-delete', 'r1']);
  assert.equal(c6.code, 0);
  assert.match(c6.text, /deleted run r1/);
  assert.deepEqual(calls.at(-1), { method: 'DELETE', path: '/runs/r1', body: undefined });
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
  models.setProvider(createProvider({
    id: 'clef', baseUrl: 'http://clef.local/v1', auth: { apiKey: envApiKeyAuth('clef', ['QUACK_CLEF_KEY']) },
    models: [{ id: 'clef', name: 'clef', type: 'classifier', api: 'typesafe-system-one', provider: 'clef', baseUrl: 'http://clef.local/v1', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384 }] as never,
    classifiers: { 'typesafe-system-one': typesafeSystemOneApi() },
  }));

  const captureCap = async (decisionModel: { provider: string; modelId: string; maxInputTokens?: number }, registry = models) => {
    let seen: number | undefined;
    await runJudgeTrial(evalCase, { track: 'judge', artifactKind: 'test.artifact', judgeModel: { provider: 'local', modelId: 'm1' }, decisionModel }, { track: 'judge' }, {
      adapters: [TEST_ADAPTER], models: registry, blobs, rateOf: () => undefined,
      rejudgeFn: async (_api, opts) => (seen = opts.decisionModel?.maxInputTokens, { rubric: 'test.rubric@1', score: 1, passed: true, limitReached: false, gatesFailed: [], checks: [], undecided: [] } satisfies Verdict),
    }, 'memo-cap');
    return seen;
  };

  assert.equal(await captureCap({ provider: 'clef', modelId: 'clef' }), 16384);
  assert.equal(await captureCap({ provider: 'clef', modelId: 'clef', maxInputTokens: 4096 }), 4096);
  assert.equal(await captureCap({ provider: 'clef', modelId: 'clef' }, createModels()), 8192);
});

test('DELETE /runs/:id rejects active runs with 409 and cascades terminal run deletion across tables and session dirs', async () => {
  const sessionsDir = h.dir('quack-del-sess-');
  let blockTrial = false;
  let releaseTrial!: () => void;
  const gate = new Promise<void>((r) => { releaseTrial = r; });

  const app = h.app({ deployment: EXT_DEP, settings: { sessionsDir } }, {
    adapters: [TEST_ADAPTER],
    executeTrial: async (run, trial) => {
      if (blockTrial) await gate;
      const key = `eval:${run.id}:${trial.caseId}:${trial.repeatIndex}`;
      const dir = join(sessionsDir, sessionDirName(key));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'trace.txt'), 'ok');
      return { sessionKey: key, passed: true, metrics: mkMetrics({ wallMs: 10, activeMs: 10 }) };
    },
  });

  const ds = await seedAgentDataset(app, 'del-ds', ['c1']);
  const suite = (await evalReq<{ id: string }>(app, 'POST', '/suites', { name: 'del-suite', track: 'agent', datasetId: ds.id })).data;
  const mkArm = (modelId: string) => ({ label: modelId, subject: { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId } } });
  const mat = (await evalReq<{ matrixId: string; runs: EvalRun[] }>(app, 'POST', '/matrix', { suiteId: suite.id, arms: [mkArm('m1'), mkArm('m2')] })).data;
  await app.waitIdle();

  const [r1, r2] = mat.runs;
  await evalReq(app, 'POST', `/runs/${r1!.id}/baseline`, { isBaseline: true, tag: 'v1' });
  const cmp = (await evalReq<{ id: string }>(app, 'POST', '/comparisons', { baselineRunId: r1!.id, candidateRunId: r2!.id })).data;
  await evalReq(app, 'POST', '/preferences', { datasetId: ds.id, caseId: 'c1', leftRunId: r1!.id, rightRunId: r2!.id, winner: 'left', blind: true });
  app.store.createBlindPair({ token: 'bp_1', datasetId: ds.id, caseId: 'c1', leftRunId: r1!.id, rightRunId: r2!.id, positionARunId: r1!.id, positionBRunId: r2!.id });

  const sessPath1 = join(sessionsDir, sessionDirName(`eval:${r1!.id}:c1:0`));
  assert.equal(existsSync(sessPath1), true);

  // Active run returns 409 Conflict.
  blockTrial = true;
  const activeRun = (await evalReq<EvalRun>(app, 'POST', '/runs', { track: 'agent', datasetId: ds.id, name: 'active', subject: { track: 'agent', agent: 'reviewer' } })).data;
  assert.equal((await evalReq(app, 'DELETE', `/runs/${activeRun.id}`)).status, 409);
  await evalReq(app, 'POST', `/runs/${activeRun.id}/cancel`);
  releaseTrial();
  await app.waitIdle();
  assert.equal((await evalReq(app, 'DELETE', `/runs/${activeRun.id}`)).status, 204);

  // Terminal run deletes across trials, comparisons, preferences, blind pairs, suite baseline, matrix, and session dir.
  assert.equal((await evalReq(app, 'DELETE', `/runs/${r1!.id}`)).status, 204);
  assert.equal((await evalReq(app, 'DELETE', `/runs/${r1!.id}`)).status, 404);
  assert.equal(app.store.getRun(r1!.id), undefined);
  assert.deepEqual(app.store.listTrials(r1!.id), []);
  assert.equal(app.store.getComparison(cmp.id), undefined);
  assert.deepEqual(app.store.listPreferences({ datasetId: ds.id }), []);
  assert.equal(app.store.getBlindPair('bp_1'), undefined);
  assert.equal(app.store.getSuite(suite.id)?.baselineRunId, null);
  assert.deepEqual(app.store.getMatrix(mat.matrixId)?.runs.map((r) => r.id), [r2!.id]);
  assert.equal(existsSync(sessPath1), false);

  // Deleting the final run in a matrix removes the empty matrix row too.
  assert.equal((await evalReq(app, 'DELETE', `/runs/${r2!.id}`)).status, 204);
  assert.equal(app.store.getMatrix(mat.matrixId), undefined);
});
