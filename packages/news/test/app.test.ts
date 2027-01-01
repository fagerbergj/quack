import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LiveDoc, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { Artifacts, latestSealed, parseSkillMarkdown, sealContent, type DomainEvent, type SealedArtifact } from '@quack/sdk';
import { appClient, jsonRes, makeAppContext, tempDirs } from '@quack/sdk/testing';
import { createNewsApp, NEWS_TOOL_INFOS, newsReportKind, type DispatchRunFn, type NewsApp } from '../src/index.ts';
import type { Item, Mute, NewsReportArtifact, PollCandidatesResult, PublishReportResult, Report, Run, Source, Summary } from '../src/types.ts';

const dirs = tempDirs();
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  dirs.cleanup();
});

function setup(opts: {
  sourceFetch?: typeof fetch;
  distributorFetch?: typeof fetch;
  dispatchRun?: DispatchRunFn;
  automations?: Array<{ id: string; label?: string; action?: string; sessionKey?: string; nextRun?: string | null }>;
  principalOf?: (req: { headers: Record<string, string | string[] | undefined> }) => string | undefined;
  staleRunMs?: number;
} = {}) {
  const dir = dirs.make('quack-news-test-');
  let clock = Date.parse('2026-12-24T07:00:00Z');
  const events: DomainEvent[] = [];
  const sessionSubmissions: Array<{ url: string; body: Record<string, unknown> }> = [];
  const app: NewsApp = createNewsApp(
    makeAppContext({
      dbPath: join(dir, 'news.db'),
      distributorUrl: 'http://distributor',
      fetch: opts.distributorFetch ?? (async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        sessionSubmissions.push({ url, body });
        return jsonRes({ submissionId: `sub_${sessionSubmissions.length}`, status: 'placed' }, 202);
      }),
      emit: (ev) => events.push(ev),
      peerFetch: (name) => async () => (name === 'automations' && opts.automations ? jsonRes({ automations: opts.automations }) : jsonRes({ error: 'no such app' }, 404)),
    }),
    {
      sourceFetch: opts.sourceFetch ?? (async () => new Response('<rss><channel></channel></rss>', { status: 200 })),
      dispatchRun: opts.dispatchRun,
      principalOf: opts.principalOf,
      staleRunMs: opts.staleRunMs,
      now: () => (clock += 1000),
    },
  );
  cleanups.push(() => app.stop());
  const api = appClient(app);

  async function callMcp<T = string>(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean; parsed?: T }> {
    const res = await api.post<{ result?: { content?: Array<{ text?: string }>; isError?: boolean } }>('/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    });
    assert.equal(res.status, 200);
    const text = res.json.result?.content?.[0]?.text ?? '';
    const isError = Boolean(res.json.result?.isError);
    let parsed: T | undefined;
    try { parsed = JSON.parse(text) as T; } catch { /* plain text tool reply */ }
    return { text, isError, parsed };
  }

  return { app, api, callMcp, events, sessionSubmissions, advanceClock: (ms: number) => { clock += ms; } };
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

test('agentic run dispatches news:curator session, polls merged candidates, publishes feed + web-discovered items, hard-enforces exclusions, and supports quiet runs', async () => {
  const { app, api, callMcp, events, sessionSubmissions } = setup({
    automations: [{ id: 'news-digest', label: 'Daily at 7:00 AM', sessionKey: 'news:curator', nextRun: '2026-12-25T07:00:00Z' }],
    sourceFetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('codeberg.org')) return jsonRes([{ id: 1, tag_name: 'v2.4.1', name: 'Engine 2.4.1', body: 'New architecture support', html_url: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1', published_at: '2026-12-24T06:30:00Z' }]);
      if (url.includes('hub.docker.com')) return jsonRes({ results: [{ name: '2.4.1', digest: 'sha256:abc1234567890', last_updated: '2026-12-24T06:35:00Z' }] });
      return new Response('<rss><channel><item><guid>sp1</guid><title>Sponsored roundup #1</title><link>https://example.com/sp1</link><description>Sponsored roundup promo</description><pubDate>Thu, 24 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>', { status: 200 });
    },
  });

  assert.equal((await api.put('/v1/interest-profile', {
    interests: ['Engine architecture releases', 'Local inference'],
    exclusions: ['sponsored roundup'],
    categories: [
      { id: 'releases', name: 'Releases', guidance: 'Engine releases', enabled: true },
      { id: 'local-ai', name: 'Local AI', guidance: 'Local inference and models', enabled: true },
    ],
  })).status, 200);

  const s1 = (await api.post<Source>('/v1/sources', { kind: 'git_releases', name: 'Codeberg Engine', config: { provider: 'codeberg', owner: 'acme', repo: 'engine' } })).json;
  await api.post('/v1/sources', { kind: 'docker_tags', name: 'Docker Engine', config: { registry: 'docker_hub', repository: 'acme/engine' } });
  await api.post('/v1/sources', { kind: 'rss', name: 'Blog RSS', config: { url: 'https://example.com/rss.xml' } });

  const runStart = await api.post<Run>('/v1/runs', { forceAllSources: true });
  assert.deepEqual([runStart.status, runStart.headers.get('location')], [202, `/v1/runs/${runStart.json.id}`]);
  await app.waitIdle();

  assert.equal(sessionSubmissions.length, 1);
  assert.match(sessionSubmissions[0]!.url, /\/sessions\/news%3Acurator\/invocations\?agent=quack$/);
  assert.deepEqual(sessionSubmissions[0]!.body.skills, ['news-curator']);
  assert.match(String(sessionSubmissions[0]!.body.input), new RegExp(`^Run a News Report curation pass for run_id="${runStart.json.id}"`));
  assert.doesNotMatch(String(sessionSubmissions[0]!.body.input), /Load the/i);

  const polled = await callMcp<PollCandidatesResult>('news_poll_candidates', { run_id: runStart.json.id, force_all_sources: true });
  assert.equal(polled.isError, false);
  assert.deepEqual([polled.parsed!.runId, polled.parsed!.sourcesChecked, polled.parsed!.groups.length], [runStart.json.id, 3, 2]);
  assert.equal(polled.parsed!.groups[0]!.mergedFrom.length, 2);
  assert.equal(polled.parsed!.groups[0]!.preFilteredReason, null);
  assert.match(polled.parsed!.groups[1]!.preFilteredReason ?? '', /Excluded by rule/);

  // Re-polling the same curating run returns the already-claimed groups idempotently.
  const polledAgain = await callMcp<PollCandidatesResult>('news_poll_candidates', { run_id: runStart.json.id });
  assert.equal(polledAgain.parsed!.groups.length, 2);

  // Rejects non-HTTPS web-discovered URLs without finalizing the run.
  const badUrl = await callMcp('news_publish_report', {
    run_id: runStart.json.id,
    title: 'Bad URL attempt',
    summary: 'Test',
    discovered_items: [{ title: 'Local', url: 'http://127.0.0.1/bad', whyItMatters: 'Nope' }],
  });
  assert.equal(badUrl.isError, true);

  // Even if the agent marks the excluded groupIndex=1 as curated, hard exclusion overrides it to filtered.
  const published = await callMcp<Extract<PublishReportResult, { status: 'published' }>>('news_publish_report', {
    run_id: runStart.json.id,
    title: 'News Report — Dec 24, 2026',
    summary: 'Engine 2.4.1 shipped with new architecture support alongside a major llama.cpp ROCm speedup.',
    highlights: ['Engine 2.4.1 adds new architecture support', 'llama.cpp FlashAttention on ROCm'],
    decisions: [
      { groupIndex: 0, disposition: 'curated', categoryId: 'releases', whyItMatters: 'Adds new architecture support in both Codeberg release and Docker image.', relevanceScore: 0.92 },
      { groupIndex: 1, disposition: 'curated', categoryId: 'releases', whyItMatters: 'Must be blocked by exclusion rule.' },
    ],
    discovered_items: [
      {
        title: 'llama.cpp adds RDNA4 FlashAttention kernel',
        url: 'https://github.com/ggml-org/llama.cpp/releases/tag/b5000',
        sourceName: 'llama.cpp',
        categoryId: 'local-ai',
        summary: '25% faster prompt processing on RDNA4 GPUs.',
        whyItMatters: 'Directly speeds up local inference on RDNA4 hardware.',
        relevanceScore: 0.95,
      },
      // Duplicate URL of feed group 0 should be deduplicated silently.
      {
        title: 'Duplicate Engine 2.4.1',
        url: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1/',
        whyItMatters: 'Duplicate of feed group.',
      },
    ],
  });
  assert.equal(published.isError, false);
  assert.deepEqual([published.parsed!.status, published.parsed!.keptCount, published.parsed!.filteredCount], ['published', 2, 1]);
  assert.deepEqual(newsReportKind.validate!(JSON.stringify(published.parsed!.artifact)), []);

  // Re-publishing the same finalized run is refused cleanly.
  const doublePub = await callMcp('news_publish_report', { run_id: runStart.json.id, quiet: true });
  assert.equal(doublePub.isError, true);

  const done = (await api.get<Run>(`/v1/runs/${runStart.json.id}`)).json;
  assert.deepEqual([done.status, done.sourcesChecked, done.keptCount, done.filteredCount], ['completed', 3, 2, 1]);
  assert.ok(done.reportId);

  const rep = (await api.get<Report>(`/v1/reports/${done.reportId}`)).json;
  assert.deepEqual([rep.version, rep.keptCount, rep.artifactId], [1, 2, 'news:curator/news.report']);
  for (const t of ['news.report.published', 'news.item.curated', 'news.run.completed']) assert.ok(events.some((e) => e.type === t));

  const curatedPage = (await api.get<{ items: Item[] }>(`/v1/items?reportId=${rep.id}`)).json;
  assert.equal(curatedPage.items.length, 2);
  const feedItem = curatedPage.items.find((i) => i.sourceKind === 'git_releases')!;
  const webItem = curatedPage.items.find((i) => i.sourceKind === 'web')!;
  assert.deepEqual([feedItem.mergedFrom.length, feedItem.categoryId], [2, 'releases']);
  assert.deepEqual([webItem.sourceName, webItem.categoryId], ['llama.cpp', 'local-ai']);

  const batch = (await api.post<{ updated: Item[]; failed: Array<{ itemId: string; code: string }> }>('/v1/items/batch-update', { itemIds: [feedItem.id, 'itm_missing'], state: 'read', saved: true, feedback: 'thumbs_up' })).json;
  assert.deepEqual([batch.updated.length, batch.updated[0]!.state, batch.updated[0]!.saved, batch.failed.length, batch.failed[0]!.itemId], [1, 'read', true, 1, 'itm_missing']);

  const filteredPage = (await api.get<{ items: Item[] }>('/v1/filtered-items')).json;
  assert.equal(filteredPage.items.length, 1);
  const fid = filteredPage.items[0]!.id;
  const restored = (await api.post<Item>(`/v1/items/${fid}/restore`)).json;
  assert.deepEqual([restored.disposition, restored.state], ['curated', 'unread']);
  assert.equal((await api.post(`/v1/items/${fid}/restore`)).status, 409);

  const sum = (await api.get<Summary>('/v1/summary')).json;
  assert.deepEqual([sum.unreadCount, sum.savedCount, sum.activeSourceCount, sum.automationId, sum.nextScheduledRunAt], [2, 1, 3, 'news-digest', '2026-12-25T07:00:00Z']);

  const mute = (await api.post<Mute>('/v1/mutes', { scope: 'source', sourceId: s1.id, reason: 'too frequent' })).json;
  assert.equal(mute.scope, 'source');
  assert.equal((await api.del(`/v1/mutes/${mute.id}`)).status, 204);

  // Quiet agentic run (no new feed candidates and no web discoveries) skips report creation cleanly.
  const quietPoll = await callMcp<PollCandidatesResult>('news_poll_candidates', { force_all_sources: true, triggered_by: 'automations' });
  assert.deepEqual([quietPoll.isError, quietPoll.parsed!.groups.length], [false, 0]);
  const quietPub = await callMcp<Extract<PublishReportResult, { status: 'quiet' }>>('news_publish_report', { run_id: quietPoll.parsed!.runId, quiet: true });
  assert.deepEqual([quietPub.isError, quietPub.parsed!.status, quietPub.parsed!.runStatus], [false, 'quiet', 'completed']);
  const quietRun = (await api.get<Run>(`/v1/runs/${quietPoll.parsed!.runId}`)).json;
  assert.deepEqual([quietRun.status, quietRun.reportId, quietRun.keptCount], ['completed', null, 0]);

  assert.equal((await app.invokeAction!('run', { automationId: 'news-digest', forceAllSources: true }, { trust: 'private' })).ok, true);
  await app.waitIdle();
  assert.equal(sessionSubmissions.length, 2);
});

test('dispatch failure marks run failed and emits news.run.failed; all-sources-failed quiet run marks run failed', async () => {
  const { app, api, callMcp, events } = setup({
    distributorFetch: async () => new Response('unavailable', { status: 503 }),
    sourceFetch: async () => new Response('upstream error', { status: 500 }),
  });
  await api.post('/v1/sources', { kind: 'rss', name: 'Broken Feed', config: { url: 'https://example.com/broken.xml' } });

  const start = await api.post<Run>('/v1/runs', { forceAllSources: true });
  await app.waitIdle();
  const failed = (await api.get<Run>(`/v1/runs/${start.json.id}`)).json;
  assert.deepEqual([failed.status, failed.error?.code], ['failed', 'session_dispatch_failed']);
  assert.ok(events.some((e) => e.type === 'news.run.failed' && e.data.runId === failed.id));

  const poll = await callMcp<PollCandidatesResult>('news_poll_candidates', { force_all_sources: true });
  assert.equal(poll.parsed!.sourceErrors.length, 1);
  const pub = await callMcp<Extract<PublishReportResult, { status: 'quiet' }>>('news_publish_report', { run_id: poll.parsed!.runId, quiet: true });
  assert.deepEqual([pub.isError, pub.parsed!.runStatus], [false, 'failed']);
});

test('concurrent news_poll_candidates calls serialize and atomically claim candidates without duplication', async () => {
  const rss = '<rss><channel><item><guid>u1</guid><title>Unique Story</title><link>https://example.com/u1</link><pubDate>Thu, 24 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>';
  const { api, callMcp } = setup({ sourceFetch: async () => new Response(rss, { status: 200 }) });
  await api.post('/v1/sources', { kind: 'rss', name: 'Concurrent Feed', config: { url: 'https://example.com/feed.xml' } });

  const [p1, p2] = await Promise.all([
    callMcp<PollCandidatesResult>('news_poll_candidates', { force_all_sources: true }),
    callMcp<PollCandidatesResult>('news_poll_candidates', { force_all_sources: true }),
  ]);
  assert.equal(p1.parsed!.groups.length + p2.parsed!.groups.length, 1);
});

test('newsReportKind validates and seals directly via sealContent and news-curator skill declares valid news tools', async () => {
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
  const { artifact } = await sealContent(api as never, newsReportKind, newsReportKind.serialize!(payload), BACKGROUND_CONTEXT);
  assert.deepEqual([artifact.kind, artifact.version], ['news.report', 1]);
  assert.match(latestSealed(doc, 'news.report')?.summary ?? '', /v1 \(1 kept\)/);

  const skillPath = fileURLToPath(new URL('../../../skills/news-curator/SKILL.md', import.meta.url));
  const skill = parseSkillMarkdown(readFileSync(skillPath, 'utf8'), skillPath);
  assert.equal(skill.name, 'news-curator');
  const newsTools = new Set(NEWS_TOOL_INFOS.map((t) => t.name));
  for (const name of skill.tools.filter((t) => t.startsWith('news_'))) {
    assert.ok(newsTools.has(name), `unknown news tool in skill: ${name}`);
  }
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

test('POST /v1/runs forwards note into the dispatched session prompt', async () => {
  const { app, api, sessionSubmissions } = setup();
  await api.post('/v1/sources', { kind: 'rss', name: 'Notes Feed', config: { url: 'https://example.com/notes.xml' } });
  const res = await api.post<Run>('/v1/runs', { forceAllSources: true, note: '  Focus on ROCm kernels  ' });
  assert.equal(res.status, 202);
  await app.waitIdle();
  assert.equal(sessionSubmissions.length, 1);
  assert.match(String(sessionSubmissions[0]!.body.input), /Focus note: Focus on ROCm kernels/);
});

test('stale non-terminal run claims are released when a new poll starts after staleRunMs', async () => {
  const rss = '<rss><channel><item><guid>c1</guid><title>Crashed Turn Item</title><link>https://example.com/c1</link><pubDate>Thu, 24 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>';
  const { api, callMcp, events, advanceClock } = setup({
    sourceFetch: async () => new Response(rss, { status: 200 }),
    staleRunMs: 60_000,
  });
  await api.post('/v1/sources', { kind: 'rss', name: 'Crash Feed', config: { url: 'https://example.com/crash.xml' } });

  // First run claims the candidate and simulates a session crash by never calling news_publish_report.
  const crashedPoll = await callMcp<PollCandidatesResult>('news_poll_candidates', { force_all_sources: true });
  assert.deepEqual([crashedPoll.isError, crashedPoll.parsed!.groups.length], [false, 1]);

  // Before staleRunMs elapses, a concurrent poll does not steal the active run's claims.
  const freshPoll = await callMcp<PollCandidatesResult>('news_poll_candidates', { force_all_sources: true });
  assert.deepEqual([freshPoll.isError, freshPoll.parsed!.groups.length], [false, 0]);
  await callMcp('news_publish_report', { run_id: freshPoll.parsed!.runId, quiet: true });

  // After staleRunMs elapses, the next poll marks the crashed run failed and reclaims its orphaned candidate.
  advanceClock(65_000);
  const recoveryPoll = await callMcp<PollCandidatesResult>('news_poll_candidates', { force_all_sources: true });
  assert.deepEqual([recoveryPoll.isError, recoveryPoll.parsed!.groups.length, recoveryPoll.parsed!.groups[0]!.title], [false, 1, 'Crashed Turn Item']);

  const abandoned = (await api.get<Run>(`/v1/runs/${crashedPoll.parsed!.runId}`)).json;
  assert.deepEqual([abandoned.status, abandoned.error?.code], ['failed', 'run_abandoned']);
  assert.ok(events.some((e) => e.type === 'news.run.failed' && e.data.runId === abandoned.id && e.data.errorCode === 'run_abandoned'));

  const latePub = await callMcp('news_publish_report', { run_id: abandoned.id, quiet: true });
  assert.equal(latePub.isError, true);
});
