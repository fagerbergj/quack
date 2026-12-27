import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LiveDoc, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { Artifacts, latestSealed, type DomainEvent, type SealedArtifact } from '@quack/sdk';
import { appClient, jsonRes, makeAppContext, tempDirs } from '@quack/sdk/testing';
import { createNewsApp, newsPublishWorkflow, type NewsApp } from '../src/index.ts';
import type { Item, Mute, NewsReportArtifact, Report, Run, Source, Summary } from '../src/types.ts';

const dirs = tempDirs();
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  dirs.cleanup();
});

function setup(opts: {
  sourceFetch?: typeof fetch;
  automations?: Array<{ id: string; label?: string; action?: string; nextRun?: string | null }>;
  principalOf?: (req: { headers: Record<string, string | string[] | undefined> }) => string | undefined;
} = {}) {
  const dir = dirs.make('quack-news-test-');
  let clock = Date.parse('2026-12-24T07:00:00Z');
  const events: DomainEvent[] = [];
  const sealedSubmissions: Array<{ url: string; body: string }> = [];
  let sealVersion = 0;
  const app: NewsApp = createNewsApp(
    makeAppContext({
      dbPath: join(dir, 'news.db'),
      distributorUrl: 'http://distributor',
      fetch: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        sealedSubmissions.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
        sealVersion += 1;
        return jsonRes({ status: 'done', answer: JSON.stringify({ seal: { kind: 'news.report', version: sealVersion, hash: `h${sealVersion}` } }) });
      },
      emit: (ev) => events.push(ev),
      peerFetch: (name) => async () => (name === 'automations' && opts.automations ? jsonRes({ automations: opts.automations }) : jsonRes({ error: 'no such app' }, 404)),
    }),
    { sourceFetch: opts.sourceFetch ?? (async () => new Response('<rss><channel></channel></rss>', { status: 200 })), principalOf: opts.principalOf, now: () => (clock += 1000) },
  );
  cleanups.push(() => app.stop());
  return { app, api: appClient(app), events, sealedSubmissions };
}

test('sources CRUD, draft test, SSRF/422 validation, Idempotency-Key replay & 409 conflict, and principal isolation', async () => {
  const rssBody = '<rss version="2.0"><channel><item><guid>i1</guid><title>Hello News</title><link>https://example.com/1</link><pubDate>Thu, 24 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>';
  const { api } = setup({
    principalOf: (r) => (typeof r.headers['x-test-principal'] === 'string' && r.headers['x-test-principal'] ? `person:${r.headers['x-test-principal']}` : undefined),
    sourceFetch: async () => new Response(rssBody, { status: 200 }),
  });
  const alice = { 'x-test-principal': 'alice' };
  const bob = { 'x-test-principal': 'bob' };

  assert.equal((await api.get('/v1/sources')).status, 401);

  const bad = await api.post<{ errors: Array<{ field: string; code: string }> }>('/v1/sources', { kind: 'rss', name: 'Bad', config: { url: 'http://127.0.0.1/feed.xml' } }, alice);
  assert.deepEqual([bad.status, bad.headers.get('content-type'), bad.json.errors[0]!.code], [422, 'application/problem+json', 'source_url_not_https']);

  const draft = await api.post<{ sourceId: string | null; valid: boolean; itemCount: number }>('/v1/sources/test', { kind: 'rss', config: { url: 'https://example.com/feed.xml' } }, alice);
  assert.deepEqual([draft.status, draft.json.sourceId, draft.json.valid, draft.json.itemCount], [200, null, true, 1]);

  const payload = { kind: 'rss', name: 'Example Feed', config: { url: 'https://example.com/feed.xml' } };
  const created = await api.post<Source>('/v1/sources', payload, { ...alice, 'idempotency-key': 'idem-src-1' });
  assert.deepEqual([created.status, created.json.status], [201, 'active']);
  const src = created.json;

  const replay = await api.post<Source>('/v1/sources', payload, { ...alice, 'idempotency-key': 'idem-src-1' });
  assert.deepEqual([replay.status, replay.headers.get('idempotency-replayed'), replay.json.id], [201, 'true', src.id]);
  assert.equal((await api.post('/v1/sources', { ...payload, name: 'Different Name' }, { ...alice, 'idempotency-key': 'idem-src-1' })).status, 409);
  assert.equal((await api.get(`/v1/sources/${src.id}`, bob)).status, 404);

  assert.equal((await api.post<Source>(`/v1/sources/${src.id}/pause`, undefined, alice)).json.status, 'paused');
  assert.equal((await api.post<Source>(`/v1/sources/${src.id}/resume`, undefined, alice)).json.status, 'active');
  assert.equal((await api.patch<Source>(`/v1/sources/${src.id}`, { name: 'Renamed Feed' }, alice)).json.name, 'Renamed Feed');
  assert.equal((await api.del(`/v1/sources/${src.id}`, undefined, alice)).status, 204);
  assert.equal((await api.del(`/v1/sources/${src.id}`, undefined, alice)).status, 204);
  assert.equal((await api.get(`/v1/sources/${src.id}`, alice)).status, 404);
});

test('async 202 run merges cross-source releases, filters excluded items, restores filtered items, supports batch-update, and quiet runs skip report', async () => {
  const { app, api, events, sealedSubmissions } = setup({
    automations: [{ id: 'news-daily', label: 'Daily at 7:00 AM', action: 'news.run', nextRun: '2026-12-25T07:00:00Z' }],
    sourceFetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('codeberg.org')) return jsonRes([{ id: 1, tag_name: 'v2.4.1', name: 'Engine 2.4.1', body: 'New architecture support', html_url: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1', published_at: '2026-12-24T06:30:00Z' }]);
      if (url.includes('hub.docker.com')) return jsonRes({ results: [{ name: '2.4.1', digest: 'sha256:abc1234567890', last_updated: '2026-12-24T06:35:00Z' }] });
      return new Response('<rss><channel><item><guid>sp1</guid><title>Sponsored roundup #1</title><link>https://example.com/sp1</link><description>Sponsored roundup promo</description><pubDate>Thu, 24 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>', { status: 200 });
    },
  });

  assert.equal((await api.put('/v1/interest-profile', {
    interests: ['Engine architecture releases'],
    exclusions: ['sponsored roundup'],
    categories: [{ id: 'releases', name: 'Releases', guidance: 'Engine releases', enabled: true }],
  })).status, 200);

  const s1 = (await api.post<Source>('/v1/sources', { kind: 'git_releases', name: 'Codeberg Engine', config: { provider: 'codeberg', owner: 'acme', repo: 'engine' } })).json;
  await api.post('/v1/sources', { kind: 'docker_tags', name: 'Docker Engine', config: { registry: 'docker_hub', repository: 'acme/engine' } });
  await api.post('/v1/sources', { kind: 'rss', name: 'Blog RSS', config: { url: 'https://example.com/rss.xml' } });

  const runStart = await api.post<Run>('/v1/runs', { forceAllSources: true });
  assert.deepEqual([runStart.status, runStart.headers.get('location')], [202, `/v1/runs/${runStart.json.id}`]);
  await app.waitIdle();

  const done = (await api.get<Run>(`/v1/runs/${runStart.json.id}`)).json;
  assert.deepEqual([done.status, done.sourcesChecked, done.keptCount, done.filteredCount], ['completed', 3, 1, 1]);
  assert.ok(done.reportId);

  const rep = (await api.get<Report>(`/v1/reports/${done.reportId}`)).json;
  assert.deepEqual([rep.version, rep.keptCount, rep.artifactId, rep.artifactVersion, sealedSubmissions.length], [1, 1, 'news:reports/news.report/1', 1, 1]);
  assert.match(sealedSubmissions[0]!.url, /\/sessions\/news%3Areports\/invocations\?workflow=news\.publish/);
  for (const t of ['news.report.published', 'news.item.curated', 'news.run.completed']) assert.ok(events.some((e) => e.type === t));

  const curatedPage = (await api.get<{ items: Item[] }>(`/v1/items?reportId=${rep.id}`)).json;
  const item = curatedPage.items[0]!;
  assert.deepEqual([curatedPage.items.length, item.mergedFrom.length, item.categoryId], [1, 2, 'releases']);

  const batch = (await api.post<{ updated: Item[]; failed: Array<{ itemId: string; code: string }> }>('/v1/items/batch-update', { itemIds: [item.id, 'itm_missing'], state: 'read', saved: true, feedback: 'thumbs_up' })).json;
  assert.deepEqual([batch.updated.length, batch.updated[0]!.state, batch.updated[0]!.saved, batch.failed.length, batch.failed[0]!.itemId], [1, 'read', true, 1, 'itm_missing']);

  const filteredPage = (await api.get<{ items: Item[] }>('/v1/filtered-items')).json;
  assert.equal(filteredPage.items.length, 1);
  const fid = filteredPage.items[0]!.id;
  const restored = (await api.post<Item>(`/v1/items/${fid}/restore`)).json;
  assert.deepEqual([restored.disposition, restored.state], ['curated', 'unread']);
  assert.equal((await api.post(`/v1/items/${fid}/restore`)).status, 409);

  const sum = (await api.get<Summary>('/v1/summary')).json;
  assert.deepEqual([sum.unreadCount, sum.savedCount, sum.activeSourceCount, sum.automationId, sum.nextScheduledRunAt], [1, 1, 3, 'news-daily', '2026-12-25T07:00:00Z']);

  const mute = (await api.post<Mute>('/v1/mutes', { scope: 'source', sourceId: s1.id, reason: 'too frequent' })).json;
  assert.equal(mute.scope, 'source');
  assert.equal((await api.del(`/v1/mutes/${mute.id}`)).status, 204);

  const quietStart = (await api.post<Run>('/v1/runs', { forceAllSources: true })).json;
  await app.waitIdle();
  const quietDone = (await api.get<Run>(`/v1/runs/${quietStart.id}`)).json;
  assert.deepEqual([quietDone.status, quietDone.reportId, quietDone.keptCount], ['completed', null, 0]);

  assert.equal((await app.invokeAction!('run', { automationId: 'news-daily', forceAllSources: true }, { trust: 'private' })).ok, true);
  await app.waitIdle();
});

test('concurrent runs for the same principal serialize and atomically claim candidates without duplicating items or reports', async () => {
  const rss = '<rss><channel><item><guid>u1</guid><title>Unique Story</title><link>https://example.com/u1</link><pubDate>Thu, 24 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>';
  const { app, api } = setup({ sourceFetch: async () => new Response(rss, { status: 200 }) });
  await api.post('/v1/sources', { kind: 'rss', name: 'Concurrent Feed', config: { url: 'https://example.com/feed.xml' } });
  const [r1, r2] = await Promise.all([api.post('/v1/runs', { forceAllSources: true }), api.post('/v1/runs', { forceAllSources: true })]);
  assert.deepEqual([r1.status, r2.status], [202, 202]);
  await app.waitIdle();
  assert.equal((await api.get<{ items: Item[] }>('/v1/items')).json.items.length, 1);
  assert.equal((await api.get<{ items: Report[] }>('/v1/reports')).json.items.length, 1);
});

test('newsPublishWorkflow seals a valid news.report artifact directly into the session Artifacts doc', async () => {
  const step = newsPublishWorkflow().steps[0]!;
  assert.equal(step.kind, 'code');
  const doc = { kinds: {} as Record<string, { versions: SealedArtifact[] }> };
  const api = {
    conversationId: ROOT_CONVERSATION_ID, now: () => 1766560000000,
    snapshot: async (token: unknown) => (token === LiveDoc ? { run: { inputs: ['in-1'] } } : token === Artifacts ? structuredClone(doc) : undefined),
    commit: async (change: (tx: unknown) => unknown) => change({ doc: async () => doc }),
  };
  const payload: NewsReportArtifact = {
    reportId: 'rep_1', version: 1, runId: 'run_1', title: 'News Report', summary: 'One item.',
    highlights: ['Engine 2.4.1'], generatedAt: '2026-12-24T07:00:00Z', keptCount: 1, filteredCount: 0, sourcesChecked: 1,
    items: [{ id: 'itm_1', title: 'Engine 2.4.1', url: 'https://example.com/1', categoryId: 'releases', whyItMatters: 'Important.', sourceName: 'Codeberg', mergedCount: 1 }],
  };
  const out = (await step.run({ input: JSON.stringify(payload), prior: {}, api: api as never, ctx: BACKGROUND_CONTEXT, signal: new AbortController().signal, report: async () => {} })) as { kind: string; version: number; hash: string };
  assert.deepEqual([out.kind, out.version], ['news.report', 1]);
  const sealed = latestSealed(doc, 'news.report');
  assert.equal(sealed?.version, 1);
  assert.match(sealed?.summary ?? '', /v1 \(1 kept\)/);
});

test('Authentik-forwarded requests succeed without QUACK_PROXY_SECRET in extension env and share the single-tenant tailnet/automation feed', async () => {
  const { api } = setup();
  const created = await api.post<Source>('/v1/sources', { kind: 'rss', name: 'Radiance Feed', config: { url: 'https://example.com/feed.xml' } });
  assert.equal(created.status, 201);
  const authentikHeaders = { 'x-authentik-username': 'jason', 'x-quack-proxy-secret': 'edge-verified-secret' };
  assert.equal((await api.get('/v1/summary', authentikHeaders)).status, 200);
  const listRes = await api.get<{ items: Source[] }>('/v1/sources', authentikHeaders);
  assert.deepEqual([listRes.status, listRes.json.items.length, listRes.json.items[0]!.id], [200, 1, created.json.id]);
});
