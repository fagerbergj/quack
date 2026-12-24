import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LiveDoc, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { Artifacts, inProcessFetch, latestSealed, type DomainEvent, type SealedArtifact } from '@quack/sdk';
import { createNewsApp, newsPublishWorkflow, type NewsApp } from '../src/index.ts';
import type { Item, Mute, NewsReportArtifact, Report, Run, Source, Summary } from '../src/types.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function setup(opts: {
  sourceFetch?: typeof fetch;
  automations?: Array<{ id: string; label?: string; action?: string; nextRun?: string | null }>;
  principalOf?: (req: { headers: Record<string, string | string[] | undefined> }) => string | undefined;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'quack-news-test-'));
  let clock = Date.parse('2026-12-24T07:00:00Z');
  const events: DomainEvent[] = [];
  const sealedSubmissions: Array<{ url: string; body: string }> = [];
  let sealVersion = 0;
  const app: NewsApp = createNewsApp(
    {
      settings: {},
      dbPath: join(dir, 'news.db'),
      distributorUrl: 'http://distributor',
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body = typeof init?.body === 'string' ? init.body : '';
        sealedSubmissions.push({ url, body });
        sealVersion += 1;
        return new Response(JSON.stringify({ status: 'done', answer: JSON.stringify({ seal: { kind: 'news.report', version: sealVersion, hash: `h${sealVersion}` } }) }), { status: 200 });
      },
      deployment: {},
      env: {},
      emit: (ev) => events.push(ev),
      peerFetch: (name) => async () => {
        if (name === 'automations' && opts.automations) {
          return new Response(JSON.stringify({ automations: opts.automations }), { status: 200 });
        }
        return new Response('{"error":"no such app"}', { status: 404 });
      },
    },
    {
      sourceFetch: opts.sourceFetch ?? (async () => new Response('<rss><channel></channel></rss>', { status: 200 })),
      principalOf: opts.principalOf,
      now: () => (clock += 1000),
    },
  );
  cleanups.push(async () => {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const req = inProcessFetch((r, s) => app.handle(r, s));
  return { app, req, events, sealedSubmissions };
}

const JSON_H = { 'content-type': 'application/json' };

test('sources CRUD, draft test, SSRF/422 validation, Idempotency-Key replay & 409 conflict, and principal isolation', async () => {
  const rssBody = `<rss version="2.0"><channel><item><guid>i1</guid><title>Hello News</title><link>https://example.com/1</link><pubDate>Thu, 24 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>`;
  const { req } = setup({
    principalOf: (r) => {
      const user = r.headers['x-test-principal'];
      return typeof user === 'string' && user ? `person:${user}` : undefined;
    },
    sourceFetch: async () => new Response(rssBody, { status: 200 }),
  });

  const alice = { ...JSON_H, 'x-test-principal': 'alice' };
  const bob = { ...JSON_H, 'x-test-principal': 'bob' };

  // Missing principal override is rejected with 401.
  const unauth = await req('http://news/v1/sources');
  assert.equal(unauth.status, 401);

  // Private URL is rejected with RFC 9457 422 Problem Details.
  const bad = await req('http://news/v1/sources', {
    method: 'POST',
    headers: alice,
    body: JSON.stringify({ kind: 'rss', name: 'Bad', config: { url: 'http://127.0.0.1/feed.xml' } }),
  });
  assert.equal(bad.status, 422);
  assert.equal(bad.headers.get('content-type'), 'application/problem+json');
  const badBody = (await bad.json()) as { errors: Array<{ field: string; code: string }> };
  assert.equal(badBody.errors[0]!.code, 'source_url_not_https');

  // Draft test succeeds without persisting a source.
  const draft = await req('http://news/v1/sources/test', {
    method: 'POST',
    headers: alice,
    body: JSON.stringify({ kind: 'rss', config: { url: 'https://example.com/feed.xml' } }),
  });
  assert.equal(draft.status, 200);
  const draftRes = (await draft.json()) as { sourceId: string | null; valid: boolean; itemCount: number };
  assert.equal(draftRes.sourceId, null);
  assert.equal(draftRes.valid, true);
  assert.equal(draftRes.itemCount, 1);

  // Create source with Idempotency-Key.
  const payload = { kind: 'rss', name: 'Example Feed', config: { url: 'https://example.com/feed.xml' } };
  const created = await req('http://news/v1/sources', {
    method: 'POST',
    headers: { ...alice, 'idempotency-key': 'idem-src-1' },
    body: JSON.stringify(payload),
  });
  assert.equal(created.status, 201);
  const src = (await created.json()) as Source;
  assert.equal(src.status, 'active');

  // Same key + same payload replays 201 with Idempotency-Replayed: true.
  const replay = await req('http://news/v1/sources', {
    method: 'POST',
    headers: { ...alice, 'idempotency-key': 'idem-src-1' },
    body: JSON.stringify(payload),
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get('idempotency-replayed'), 'true');
  assert.equal(((await replay.json()) as Source).id, src.id);

  // Same key + different payload returns 409 Conflict.
  const conflict = await req('http://news/v1/sources', {
    method: 'POST',
    headers: { ...alice, 'idempotency-key': 'idem-src-1' },
    body: JSON.stringify({ ...payload, name: 'Different Name' }),
  });
  assert.equal(conflict.status, 409);

  // Foreign principal sees 404 on Alice's source.
  const bobGet = await req(`http://news/v1/sources/${src.id}`, { headers: bob });
  assert.equal(bobGet.status, 404);

  // Pause, resume, patch, and idempotent delete.
  const paused = (await (await req(`http://news/v1/sources/${src.id}/pause`, { method: 'POST', headers: alice })).json()) as Source;
  assert.equal(paused.status, 'paused');
  const resumed = (await (await req(`http://news/v1/sources/${src.id}/resume`, { method: 'POST', headers: alice })).json()) as Source;
  assert.equal(resumed.status, 'active');
  const patched = (await (await req(`http://news/v1/sources/${src.id}`, {
    method: 'PATCH',
    headers: alice,
    body: JSON.stringify({ name: 'Renamed Feed' }),
  })).json()) as Source;
  assert.equal(patched.name, 'Renamed Feed');
  assert.equal((await req(`http://news/v1/sources/${src.id}`, { method: 'DELETE', headers: alice })).status, 204);
  // Deleting again is idempotent (204), while GET returns 404.
  assert.equal((await req(`http://news/v1/sources/${src.id}`, { method: 'DELETE', headers: alice })).status, 204);
  assert.equal((await req(`http://news/v1/sources/${src.id}`, { headers: alice })).status, 404);
});

test('async 202 run merges cross-source releases, filters excluded items, restores filtered items, supports batch-update, and quiet runs skip report', async () => {
  const { app, req, events, sealedSubmissions } = setup({
    automations: [{ id: 'news-daily', label: 'Daily at 7:00 AM', action: 'news.run', nextRun: '2026-12-25T07:00:00Z' }],
    sourceFetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('codeberg.org')) {
        return new Response(JSON.stringify([
          { id: 1, tag_name: 'v2.4.1', name: 'Engine 2.4.1', body: 'New architecture support', html_url: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1', published_at: '2026-12-24T06:30:00Z' },
        ]), { status: 200 });
      }
      if (url.includes('hub.docker.com')) {
        return new Response(JSON.stringify({
          results: [{ name: '2.4.1', digest: 'sha256:abc1234567890', last_updated: '2026-12-24T06:35:00Z' }],
        }), { status: 200 });
      }
      return new Response(`<rss><channel><item><guid>sp1</guid><title>Sponsored roundup #1</title><link>https://example.com/sp1</link><description>Sponsored roundup promo</description><pubDate>Thu, 24 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>`, { status: 200 });
    },
  });

  // Configure interest profile.
  const putProf = await req('http://news/v1/interest-profile', {
    method: 'PUT',
    headers: JSON_H,
    body: JSON.stringify({
      interests: ['Engine architecture releases'],
      exclusions: ['sponsored roundup'],
      categories: [{ id: 'releases', name: 'Releases', guidance: 'Engine releases', enabled: true }],
    }),
  });
  assert.equal(putProf.status, 200);

  // Add 3 sources (Codeberg + Docker Hub + RSS).
  const s1 = (await (await req('http://news/v1/sources', {
    method: 'POST', headers: JSON_H,
    body: JSON.stringify({ kind: 'git_releases', name: 'Codeberg Engine', config: { provider: 'codeberg', owner: 'acme', repo: 'engine' } }),
  })).json()) as Source;
  await req('http://news/v1/sources', {
    method: 'POST', headers: JSON_H,
    body: JSON.stringify({ kind: 'docker_tags', name: 'Docker Engine', config: { registry: 'docker_hub', repository: 'acme/engine' } }),
  });
  await req('http://news/v1/sources', {
    method: 'POST', headers: JSON_H,
    body: JSON.stringify({ kind: 'rss', name: 'Blog RSS', config: { url: 'https://example.com/rss.xml' } }),
  });

  // Start run -> 202 with Location header.
  const runStart = await req('http://news/v1/runs', { method: 'POST', headers: JSON_H, body: JSON.stringify({ forceAllSources: true }) });
  assert.equal(runStart.status, 202);
  const started = (await runStart.json()) as Run;
  assert.equal(runStart.headers.get('location'), `/v1/runs/${started.id}`);

  await app.waitIdle();

  const done = (await (await req(`http://news/v1/runs/${started.id}`)).json()) as Run;
  assert.equal(done.status, 'completed');
  assert.equal(done.sourcesChecked, 3);
  assert.equal(done.keptCount, 1);
  assert.equal(done.filteredCount, 1);
  assert.ok(done.reportId);

  // Verify immutable report, real workflow artifact sealing, and emitted events.
  const rep = (await (await req(`http://news/v1/reports/${done.reportId}`)).json()) as Report;
  assert.equal(rep.version, 1);
  assert.equal(rep.keptCount, 1);
  assert.equal(rep.artifactId, 'news:reports/news.report/1');
  assert.equal(rep.artifactVersion, 1);
  assert.equal(sealedSubmissions.length, 1);
  assert.match(sealedSubmissions[0]!.url, /\/sessions\/news%3Areports\/invocations\?workflow=news\.publish/);
  assert.ok(events.some((e) => e.type === 'news.report.published'));
  assert.ok(events.some((e) => e.type === 'news.item.curated'));
  assert.ok(events.some((e) => e.type === 'news.run.completed'));

  // Curated item merged Codeberg + Docker Hub.
  const curatedPage = (await (await req(`http://news/v1/items?reportId=${rep.id}`)).json()) as { items: Item[] };
  assert.equal(curatedPage.items.length, 1);
  const item = curatedPage.items[0]!;
  assert.equal(item.mergedFrom.length, 2);
  assert.equal(item.categoryId, 'releases');

  // Batch update reports valid updates and per-item failures.
  const batch = (await (await req('http://news/v1/items/batch-update', {
    method: 'POST', headers: JSON_H,
    body: JSON.stringify({ itemIds: [item.id, 'itm_missing'], state: 'read', saved: true, feedback: 'thumbs_up' }),
  })).json()) as { updated: Item[]; failed: Array<{ itemId: string; code: string }> };
  assert.equal(batch.updated.length, 1);
  assert.equal(batch.updated[0]!.state, 'read');
  assert.equal(batch.updated[0]!.saved, true);
  assert.equal(batch.failed.length, 1);
  assert.equal(batch.failed[0]!.itemId, 'itm_missing');

  // Filtered item can be inspected and restored; restoring again returns 409.
  const filteredPage = (await (await req('http://news/v1/filtered-items')).json()) as { items: Item[] };
  assert.equal(filteredPage.items.length, 1);
  const fid = filteredPage.items[0]!.id;
  const restored = (await (await req(`http://news/v1/items/${fid}/restore`, { method: 'POST' })).json()) as Item;
  assert.equal(restored.disposition, 'curated');
  assert.equal(restored.state, 'unread');
  assert.equal((await req(`http://news/v1/items/${fid}/restore`, { method: 'POST' })).status, 409);

  // Summary surfaces linked automation and counts.
  const sum = (await (await req('http://news/v1/summary')).json()) as Summary;
  assert.equal(sum.unreadCount, 1);
  assert.equal(sum.savedCount, 1);
  assert.equal(sum.activeSourceCount, 3);
  assert.equal(sum.automationId, 'news-daily');
  assert.equal(sum.nextScheduledRunAt, '2026-12-25T07:00:00Z');

  // Mutes CRUD + source mute validation.
  const mute = (await (await req('http://news/v1/mutes', {
    method: 'POST', headers: JSON_H,
    body: JSON.stringify({ scope: 'source', sourceId: s1.id, reason: 'too frequent' }),
  })).json()) as Mute;
  assert.equal(mute.scope, 'source');
  assert.equal((await req(`http://news/v1/mutes/${mute.id}`, { method: 'DELETE' })).status, 204);

  // Quiet run with no new candidates completes with reportId: null.
  const quietStart = (await (await req('http://news/v1/runs', { method: 'POST', headers: JSON_H, body: JSON.stringify({ forceAllSources: true }) })).json()) as Run;
  await app.waitIdle();
  const quietDone = (await (await req(`http://news/v1/runs/${quietStart.id}`)).json()) as Run;
  assert.equal(quietDone.status, 'completed');
  assert.equal(quietDone.reportId, null);
  assert.equal(quietDone.keptCount, 0);

  // Trigger action starts an automations-triggered run.
  const actRes = await app.invokeAction!('run', { automationId: 'news-daily', forceAllSources: true }, { trust: 'private' });
  assert.equal(actRes.ok, true);
  await app.waitIdle();
});

test('concurrent runs for the same principal serialize and atomically claim candidates without duplicating items or reports', async () => {
  const rss = '<rss><channel><item><guid>u1</guid><title>Unique Story</title><link>https://example.com/u1</link><pubDate>Thu, 24 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>';
  const { app, req } = setup({ sourceFetch: async () => new Response(rss, { status: 200 }) });

  await req('http://news/v1/sources', {
    method: 'POST', headers: JSON_H,
    body: JSON.stringify({ kind: 'rss', name: 'Concurrent Feed', config: { url: 'https://example.com/feed.xml' } }),
  });

  const [r1Res, r2Res] = await Promise.all([
    req('http://news/v1/runs', { method: 'POST', headers: JSON_H, body: JSON.stringify({ forceAllSources: true }) }),
    req('http://news/v1/runs', { method: 'POST', headers: JSON_H, body: JSON.stringify({ forceAllSources: true }) }),
  ]);
  assert.equal(r1Res.status, 202);
  assert.equal(r2Res.status, 202);
  await app.waitIdle();

  const items = (await (await req('http://news/v1/items')).json()) as { items: Item[] };
  const reports = (await (await req('http://news/v1/reports')).json()) as { items: Report[] };
  assert.equal(items.items.length, 1);
  assert.equal(reports.items.length, 1);
});

test('newsPublishWorkflow seals a valid news.report artifact directly into the session Artifacts doc', async () => {
  const wf = newsPublishWorkflow();
  const step = wf.steps[0]!;
  assert.equal(step.kind, 'code');
  const doc = { kinds: {} as Record<string, { versions: SealedArtifact[] }> };
  const api = {
    conversationId: ROOT_CONVERSATION_ID,
    now: () => 1766560000000,
    snapshot: async (token: unknown) => (token === LiveDoc ? { run: { inputs: ['in-1'] } } : token === Artifacts ? structuredClone(doc) : undefined),
    commit: async (change: (tx: unknown) => unknown) => change({ doc: async () => doc }),
  };
  const payload: NewsReportArtifact = {
    reportId: 'rep_1', version: 1, runId: 'run_1', title: 'News Report', summary: 'One item.',
    highlights: ['Engine 2.4.1'], generatedAt: '2026-12-24T07:00:00Z', keptCount: 1, filteredCount: 0, sourcesChecked: 1,
    items: [{ id: 'itm_1', title: 'Engine 2.4.1', url: 'https://example.com/1', categoryId: 'releases', whyItMatters: 'Important.', sourceName: 'Codeberg', mergedCount: 1 }],
  };
  const out = (await step.run({ input: JSON.stringify(payload), prior: {}, api: api as never, ctx: BACKGROUND_CONTEXT, signal: new AbortController().signal, report: async () => {} })) as { kind: string; version: number; hash: string };
  assert.equal(out.kind, 'news.report');
  assert.equal(out.version, 1);
  const sealed = latestSealed(doc, 'news.report');
  assert.ok(sealed);
  assert.equal(sealed.version, 1);
  assert.match(sealed.summary ?? '', /v1 \(1 kept\)/);
});

test('Authentik-forwarded requests succeed without QUACK_PROXY_SECRET in extension env and share the single-tenant tailnet/automation feed', async () => {
  const { req } = setup();

  // Seed a source via tailnet/CLI (same principal used by MCP tools and automations triggers).
  const created = await req('http://news/v1/sources', {
    method: 'POST',
    headers: JSON_H,
    body: JSON.stringify({ kind: 'rss', name: 'Radiance Feed', config: { url: 'https://example.com/feed.xml' } }),
  });
  assert.equal(created.status, 201);
  const src = (await created.json()) as Source;

  // Distributor already validated x-quack-proxy-secret at the edge and intentionally withholds QUACK_PROXY_SECRET from ctx.env.
  const authentikHeaders = { 'x-authentik-username': 'jason', 'x-quack-proxy-secret': 'edge-verified-secret' };
  const summaryRes = await req('http://news/v1/summary', { headers: authentikHeaders });
  assert.equal(summaryRes.status, 200);
  const listRes = await req('http://news/v1/sources', { headers: authentikHeaders });
  assert.equal(listRes.status, 200);
  const body = (await listRes.json()) as { items: Source[] };
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0]!.id, src.id);
});
