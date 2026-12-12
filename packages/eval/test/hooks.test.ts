import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { inProcessFetch, type AppContext, type DomainEvent } from '@quack/sdk';
import { createEvalApp } from '../src/app.ts';
import { manifest } from '../src/manifest.ts';

const cleanups: Array<() => Promise<void> | void> = [];
after(async () => { for (const fn of cleanups.reverse()) await fn(); });

test('eval app emits eval.run.completed with pass metrics when a run finishes and declares it in manifest.emits', async () => {
  assert.ok(manifest.emits?.some((e) => e.type === 'eval.run.completed'));
  const emitted: DomainEvent[] = [];
  const ctx: AppContext = {
    settings: { maxConcurrency: 1 },
    dbPath: ':memory:',
    distributorUrl: 'http://d',
    fetch: async () => new Response('{}'),
    peerFetch: () => async () => new Response('{}'),
    deployment: {},
    env: {},
    subscribe: () => () => {},
    emit: (ev) => emitted.push(ev),
  };
  const app = createEvalApp(ctx, {
    now: () => new Date('2026-12-12T12:00:00Z'),
    executeTrial: async () => ({
      passed: true,
      metrics: { wallMs: 10, queueWaitMs: 0, activeMs: 10, judgeMs: 0, turns: 1, revisions: 0, requestsByModel: {}, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, estimatedCostUsd: 0 },
    }),
  });
  cleanups.push(() => app.stop());

  const req = inProcessFetch((r, s) => app.handle(r, s));
  const dsRes = await req('http://eval.local/datasets', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'smoke', track: 'judge' }),
  });
  assert.equal(dsRes.status, 201);
  const ds = (await dsRes.json()) as { id: string };

  const blob = app.blobs.put(JSON.stringify({ body: 'ok' }));
  assert.equal((await req(`http://eval.local/datasets/${ds.id}/cases`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'c1', title: 'Case 1', body: { artifactKind: 'github.review', versions: [{ version: 1, content: 'ok', evidenceInputsBlob: blob }] } }),
  })).status, 201);
  assert.equal((await req(`http://eval.local/datasets/${ds.id}/versions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'v1' }),
  })).status, 201);

  const runRes = await req('http://eval.local/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      track: 'judge',
      datasetId: ds.id,
      name: 'smoke-run',
      subject: { track: 'judge', artifactKind: 'github.review', judgeModel: { provider: 'p', modelId: 'm' }, decisionModel: null },
      criteria: { track: 'judge', requireZeroOutages: true },
      repeat: 1,
    }),
  });
  assert.equal(runRes.status, 201);
  const run = (await runRes.json()) as { id: string };
  await app.waitIdle();

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.type, 'eval.run.completed');
  assert.equal(emitted[0]!.trust, 'private');
  assert.equal(emitted[0]!.data.runId, run.id);
  assert.equal(emitted[0]!.data.passed, 1);
  assert.equal(emitted[0]!.data.total, 1);
  assert.equal(emitted[0]!.data.passRate, 1);
});
