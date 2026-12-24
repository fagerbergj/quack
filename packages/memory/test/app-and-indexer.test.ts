import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inProcessFetch, type LoopEvent } from '@quack/sdk';
import { createMemoryApp } from '../src/app.ts';
import type { ArchiveStats, SessionListItem } from '../src/db.ts';
import type { ExportedSession } from '../src/extract.ts';
import type { BackfillStatus } from '../src/indexer.ts';
import { manifest } from '../src/manifest.ts';
import type { ChunkWindow, SearchHit } from '../src/search.ts';
import { resolveSettings, settingsProblems } from '../src/settings.ts';

function makeDeterministicEmbedder() {
  let calls = 0;
  const seenInputs: string[] = [];
  const embedder = async (texts: readonly string[]): Promise<Float32Array[]> => {
    calls++;
    seenInputs.push(...texts);
    return texts.map((t) => {
      const lower = t.toLowerCase();
      return Float32Array.from([
        lower.includes('lint') || lower.includes('clippy') ? 1 : 0.1,
        lower.includes('rack') || lower.includes('omada') ? 1 : 0.1,
        lower.includes('hubbard') || lower.includes('waiver') ? 1 : 0.1,
      ]);
    });
  };
  return { embedder, calls: () => calls, seenInputs };
}

describe('settings validation', () => {
  test('accepts valid settings and rejects invalid keys or values', () => {
    assert.deepEqual(settingsProblems(undefined), []);
    assert.deepEqual(settingsProblems({ embedProvider: 'local', embedModel: 'qwen3-embed', agents: ['quack'], maxConcurrency: 2 }), []);
    assert.ok(settingsProblems('bad').length > 0);
    assert.ok(settingsProblems({ extra: true }).some((p) => p.includes('extra')));
    assert.ok(settingsProblems({ embedProvider: '' }).length > 0);
    assert.ok(settingsProblems({ agents: [123] }).length > 0);
    assert.ok(settingsProblems({ maxConcurrency: 5 }).length > 0);
    assert.equal(resolveSettings(undefined).embedModel, 'qwen3-embed');
  });
});

describe('memory app, run.ended subscriber, backfill, and HTTP API', () => {
  test('indexes via run.ended, deduplicates, backfills across pages idempotently, and handles exclude/restore', async () => {
    let clock = 1_700_000_000_000;
    const exportsByKey: Record<string, ExportedSession> = {
      'research:lint': {
        session: { key: 'research:lint', agent: 'researcher', title: 'Rust & Go Linting', lastActivity: '2026-11-22T10:00:00Z' },
        transcript: [
          { kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'web_fetch', content: [{ type: 'text', text: '[s1] https://rust-lang.github.io/rust-clippy/\n\nClippy docs' }] }] },
        ],
        artifacts: [
          { kind: 'research.report', version: 1, sealedAt: Date.parse('2026-11-22T10:00:00Z'), verdict: { passed: true }, content: '## Findings\nUse clippy for Rust linting and golangci-lint for Go [s1].' },
        ],
      },
      'home:main': {
        session: { key: 'home:main', agent: 'quack', title: 'Home Chat', lastActivity: '2026-11-23T10:00:00Z' },
        transcript: [
          { kind: 'pi.user', model: [{ role: 'user', content: 'Remember my Omada rack switch uses a 10G SFP+ DAC uplink cable.' }] },
          { kind: 'pi.assistant', model: [{ role: 'assistant', content: 'Assistant-only prose that must never be embedded.' }] },
        ],
      },
    };

    const exportFetches: string[] = [];
    const distributorFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/sessions') {
        const token = url.searchParams.get('pageToken');
        if (!token) {
          return new Response(JSON.stringify({
            sessions: [
              { key: 'research:lint', agent: 'researcher', state: 'stopped' },
              { key: 'pr:999', agent: 'reviewer', state: 'stopped' },
              { key: 'home:running', agent: 'quack', state: 'running' },
              { key: 'dogfood:test', agent: 'quack', state: 'stopped' },
              { key: 'canary:daily', agent: 'quack', state: 'stopped' },
            ],
            nextPageToken: 'page2',
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          sessions: [{ key: 'home:main', agent: 'quack', state: 'stopped' }],
        }), { status: 200 });
      }
      const m = /^\/sessions\/([^/]+)\/export$/.exec(url.pathname);
      if (m) {
        const key = decodeURIComponent(m[1]!);
        exportFetches.push(key);
        const found = exportsByKey[key];
        return found ? new Response(JSON.stringify(found), { status: 200 }) : new Response('{}', { status: 404 });
      }
      return new Response('{}', { status: 404 });
    };

    let listener: ((session: string, event: LoopEvent) => void) | undefined;
    const emb = makeDeterministicEmbedder();
    const app = createMemoryApp(
      {
        settings: { embedProvider: 'local', embedModel: 'qwen3-embed', maxConcurrency: 2 },
        dbPath: ':memory:',
        distributorUrl: 'http://distributor.local',
        fetch: distributorFetch,
        deployment: {},
        env: {},
        subscribe: (on) => {
          listener = on;
          return () => { listener = undefined; };
        },
      },
      { embedder: emb.embedder, now: () => (clock += 1000) },
    );

    const api = inProcessFetch((req, res) => app.handle(req, res));

    try {
      // Burst run.ended events for the same session deduplicate cleanly.
      const runEndedEvent: LoopEvent = { seq: 1, id: 'e1', at: clock, type: 'run.ended', data: { run: 1, outcome: 'succeeded', failedSteps: [] } };
      listener!('research:lint', runEndedEvent);
      listener!('research:lint', runEndedEvent);
      await app.indexer.drain();

      assert.equal(exportFetches.filter((k) => k === 'research:lint').length, 1);

      // Backfill paginates all sessions, skips already-indexed unchanged + ineligible/running/dogfood.
      const bfRes = await api('http://memory.local/backfill', { method: 'POST' });
      assert.equal(bfRes.status, 202);
      await app.indexer.drain();

      const stats = (await (await api('http://memory.local/stats')).json()) as ArchiveStats & { backfill: BackfillStatus };
      assert.equal(stats.totalSessions, 2);
      assert.equal(stats.totalChunks, 2);
      assert.equal(stats.artifactsByKind['research.report'], 1);
      assert.equal(stats.backfill.running, false);
      assert.equal(stats.backfill.scanned, 6);
      assert.equal(stats.backfill.indexed, 1);
      assert.equal(stats.backfill.skipped, 5);
      assert.equal(stats.backfill.errors, 0);
      assert.ok(emb.seenInputs.every((t) => !t.includes('Assistant-only prose')), 'assistant context must stay out of embeddings');
      // Ineligible sessions never fetched /export.
      assert.ok(!exportFetches.includes('pr:999'));
      assert.ok(!exportFetches.includes('home:running'));
      assert.ok(!exportFetches.includes('dogfood:test'));
      assert.ok(!exportFetches.includes('canary:daily'));

      // Second backfill is completely idempotent (0 new embeds).
      const embedCallsBefore = emb.calls();
      const bf2 = await app.indexer.runBackfill();
      assert.equal(bf2.indexed, 0);
      assert.equal(bf2.skipped, 6);
      assert.equal(emb.calls(), embedCallsBefore);

      // POST /search + GET /sessions + GET /sessions/:key/chunks work over HTTP.
      const searchRes = await api('http://memory.local/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'clippy rust', mode: 'rrf', sourceKind: 'artifact', artifactKind: 'research.report' }),
      });
      assert.equal(searchRes.status, 200);
      const searchData = (await searchRes.json()) as { hits: SearchHit[] };
      assert.equal(searchData.hits.length, 1);
      assert.equal(searchData.hits[0]!.sessionKey, 'research:lint');
      assert.equal(searchData.hits[0]!.urlsCount, 1);

      const chunksRes = await api(`http://memory.local/sessions/${encodeURIComponent('research:lint')}/chunks?start=0&end=2`);
      assert.equal(chunksRes.status, 200);
      const chunksData = (await chunksRes.json()) as ChunkWindow;
      assert.deepEqual(chunksData.chunks[0]!.urls, ['https://rust-lang.github.io/rust-clippy/']);

      // DELETE excludes and purges chunks (410 Gone, distinct from 404 for unknown); POST /restore un-excludes and re-indexes.
      const delRes = await api(`http://memory.local/sessions/${encodeURIComponent('research:lint')}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      assert.equal((await api(`http://memory.local/sessions/${encodeURIComponent('research:lint')}/chunks`)).status, 410);
      assert.equal((await api(`http://memory.local/sessions/${encodeURIComponent('unknown:session')}/chunks`)).status, 404);

      const restoreRes = await api(`http://memory.local/sessions/${encodeURIComponent('research:lint')}/restore`, { method: 'POST' });
      assert.equal(restoreRes.status, 200);
      await app.indexer.drain();
      assert.equal((await api(`http://memory.local/sessions/${encodeURIComponent('research:lint')}/chunks`)).status, 200);

      // Validation & method checks.
      assert.equal((await api('http://memory.local/stats', { method: 'POST' })).status, 405);
      assert.equal((await api('http://memory.local/search', { method: 'POST', body: JSON.stringify({ query: '' }) })).status, 400);
      assert.equal((await api('http://memory.local/search', { method: 'POST', body: JSON.stringify({ query: 'clippy', after: '2026-13-40' }) })).status, 400);
      assert.equal((await api('http://memory.local/search', { method: 'POST', body: JSON.stringify({ query: 'clippy', before: 'not-a-date' }) })).status, 400);
      const boundedRes = await api('http://memory.local/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'clippy', sourceKind: 'artifact', after: '2026-11-23' }),
      });
      assert.equal(boundedRes.status, 200);
      assert.equal(((await boundedRes.json()) as { hits: SearchHit[] }).hits.length, 0);
      assert.equal((await api('http://memory.local/nope')).status, 404);

      // Semantic search contradictions return 422; invalid maxPerSession returns 400.
      const inverted = await api('http://memory.local/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'clippy', after: '2026-12-01', before: '2026-11-01' }),
      });
      assert.equal(inverted.status, 422);

      const contradictory = await api('http://memory.local/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'clippy', sourceKind: 'session', artifactKind: 'research.report' }),
      });
      assert.equal(contradictory.status, 422);

      for (const badCap of [0, -1, 21, 1.5, '2']) {
        const res = await api('http://memory.local/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: 'clippy', maxPerSession: badCap }),
        });
        assert.equal(res.status, 400, `maxPerSession=${String(badCap)} must be 400`);
      }
    } finally {
      await app.stop();
    }
  });

  test('POST /search forwards maxPerSession to cap per-session hits', async () => {
    const multiExport: ExportedSession = {
      session: { key: 'home:multi', agent: 'quack', title: 'Multi', lastActivity: '2026-11-23T10:00:00Z' },
      transcript: [
        { kind: 'pi.user', model: [{ role: 'user', content: 'Rack switch port 1 uses 10G SFP+ DAC uplink.' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: 'Rack switch port 2 connects to NAS SFP+ uplink.' }] },
        { kind: 'pi.user', model: [{ role: 'user', content: 'Rack switch port 3 connects to Proxmox SFP+ uplink.' }] },
      ],
    };
    const app = createMemoryApp(
      {
        settings: {},
        dbPath: ':memory:',
        distributorUrl: 'http://distributor.local',
        fetch: async () => new Response(JSON.stringify(multiExport), { status: 200 }),
        deployment: {},
        env: {},
        subscribe: () => () => {},
      },
      { embedder: async (texts) => texts.map(() => Float32Array.from([1, 0, 0])) },
    );
    const api = inProcessFetch((req, res) => app.handle(req, res));
    try {
      await app.indexer.indexSession('home:multi');
      const cap1 = await api('http://memory.local/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'rack switch uplink', mode: 'fts', limit: 5, maxPerSession: 1 }),
      });
      assert.equal(cap1.status, 200);
      assert.equal(((await cap1.json()) as { hits: SearchHit[] }).hits.length, 1);

      const cap3 = await api('http://memory.local/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'rack switch uplink', mode: 'fts', limit: 5, maxPerSession: 3 }),
      });
      assert.equal(cap3.status, 200);
      assert.equal(((await cap3.json()) as { hits: SearchHit[] }).hits.length, 3);
    } finally {
      await app.stop();
    }
  });

  test('supports cursor pagination on GET /sessions and POST /search, and GET /backfill + Idempotency-Key on POST /backfill', async () => {
    const exportsByKey: Record<string, ExportedSession> = {
      'home:a': {
        session: { key: 'home:a', agent: 'quack', title: 'Alpha', lastActivity: '2026-11-20T10:00:00Z' },
        transcript: [{ kind: 'pi.user', model: [{ role: 'user', content: 'Rack switch uplink note alpha.' }] }],
      },
      'home:b': {
        session: { key: 'home:b', agent: 'quack', title: 'Bravo', lastActivity: '2026-11-21T10:00:00Z' },
        transcript: [{ kind: 'pi.user', model: [{ role: 'user', content: 'Rack switch uplink note bravo.' }] }],
      },
      'home:c': {
        session: { key: 'home:c', agent: 'quack', title: 'Charlie', lastActivity: '2026-11-21T10:00:00Z' },
        transcript: [{ kind: 'pi.user', model: [{ role: 'user', content: 'Rack switch uplink note charlie.' }] }],
      },
      'home:d': {
        session: { key: 'home:d', agent: 'quack', title: 'Delta', lastActivity: '2026-11-22T10:00:00Z' },
        transcript: [{ kind: 'pi.user', model: [{ role: 'user', content: 'Rack switch uplink note delta.' }] }],
      },
      'home:e': {
        session: { key: 'home:e', agent: 'quack', title: 'Echo', lastActivity: '2026-11-23T10:00:00Z' },
        transcript: [{ kind: 'pi.user', model: [{ role: 'user', content: 'Rack switch uplink note echo.' }] }],
      },
    };
    let listCalls = 0;
    const distFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/sessions') {
        listCalls++;
        return new Response(JSON.stringify({
          sessions: Object.keys(exportsByKey).map((key) => ({ key, agent: 'quack', state: 'stopped' })),
        }), { status: 200 });
      }
      const m = /^\/sessions\/([^/]+)\/export$/.exec(url.pathname);
      if (m) {
        const found = exportsByKey[decodeURIComponent(m[1]!)];
        return found ? new Response(JSON.stringify(found), { status: 200 }) : new Response('{}', { status: 404 });
      }
      return new Response('{}', { status: 404 });
    };

    const app = createMemoryApp(
      {
        settings: {},
        dbPath: ':memory:',
        distributorUrl: 'http://distributor.local',
        fetch: distFetch,
        deployment: {},
        env: {},
        subscribe: () => () => {},
      },
      { embedder: async (texts) => texts.map(() => Float32Array.from([1, 0, 0])) },
    );
    const api = inProcessFetch((req, res) => app.handle(req, res));

    try {
      assert.ok(manifest.pages?.some((p) => p.method === 'GET' && p.path === '/backfill'));

      // GET /backfill exposes current BackfillStatus; unsupported methods answer 405 with GET, POST.
      const beforeBf = await api('http://memory.local/backfill');
      assert.equal(beforeBf.status, 200);
      assert.equal(((await beforeBf.json()) as BackfillStatus).running, false);
      const badMethod = await api('http://memory.local/backfill', { method: 'DELETE' });
      assert.equal(badMethod.status, 405);
      assert.equal(badMethod.headers.get('allow'), 'GET, POST');

      // POST /backfill with Idempotency-Key returns 202 + Location: /backfill and replays without re-triggering.
      const bf1 = await api('http://memory.local/backfill', {
        method: 'POST',
        headers: { 'idempotency-key': 'bf-key-1' },
      });
      assert.equal(bf1.status, 202);
      assert.equal(bf1.headers.get('location'), '/backfill');
      assert.equal(bf1.headers.get('idempotency-replayed'), null);
      const bf1Body = (await bf1.json()) as BackfillStatus;
      await app.indexer.drain();
      assert.equal(listCalls, 1);

      const bfReplay = await api('http://memory.local/backfill', {
        method: 'POST',
        headers: { 'idempotency-key': 'bf-key-1' },
      });
      assert.equal(bfReplay.status, 202);
      assert.equal(bfReplay.headers.get('location'), '/backfill');
      assert.equal(bfReplay.headers.get('idempotency-replayed'), 'true');
      assert.deepEqual(await bfReplay.json(), bf1Body);
      assert.equal(listCalls, 1);

      const bfConflict = await api('http://memory.local/backfill', {
        method: 'POST',
        headers: { 'idempotency-key': 'bf-key-1', 'content-type': 'application/json' },
        body: JSON.stringify({ different: true }),
      });
      assert.equal(bfConflict.status, 409);
      assert.equal((await api('http://memory.local/backfill', { method: 'POST', headers: { 'idempotency-key': '  ' } })).status, 400);

      const afterBf = (await (await api('http://memory.local/backfill')).json()) as BackfillStatus;
      assert.equal(afterBf.running, false);
      assert.equal(afterBf.indexed, 5);

      // Cursor pagination on GET /sessions walks all 5 sessions in (updated_at DESC, session_key ASC) order.
      const seenSessions: SessionListItem[] = [];
      let sessCursor: string | undefined;
      let sessPages = 0;
      do {
        const q = sessCursor ? `?limit=2&cursor=${encodeURIComponent(sessCursor)}` : '?limit=2';
        const res = await api(`http://memory.local/sessions${q}`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as { sessions: SessionListItem[]; nextCursor?: string };
        seenSessions.push(...body.sessions);
        sessCursor = body.nextCursor;
        sessPages++;
      } while (sessCursor);
      assert.equal(sessPages, 3);
      assert.deepEqual(seenSessions.map((s) => s.sessionKey), ['home:e', 'home:d', 'home:b', 'home:c', 'home:a']);
      assert.equal((await api('http://memory.local/sessions?cursor=bad')).status, 400);
      assert.equal((await api('http://memory.local/sessions?cursor=')).status, 400);

      // Cursor pagination on POST /search walks all 5 hits without duplicates or skips.
      const seenHits: SearchHit[] = [];
      let searchCur: string | undefined;
      let searchPages = 0;
      do {
        const res = await api('http://memory.local/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: 'rack switch uplink', mode: 'fts', limit: 2, ...(searchCur && { cursor: searchCur }) }),
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as { hits: SearchHit[]; nextCursor?: string };
        seenHits.push(...body.hits);
        searchCur = body.nextCursor;
        searchPages++;
      } while (searchCur);
      assert.equal(searchPages, 3);
      assert.equal(seenHits.length, 5);
      assert.equal(new Set(seenHits.map((h) => h.id)).size, 5);

      for (const badCursor of ['bogus', '', 123]) {
        const bad = await api('http://memory.local/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: 'rack', cursor: badCursor }),
        });
        assert.equal(bad.status, 400, `cursor=${String(badCursor)} must be 400`);
      }
    } finally {
      await app.stop();
    }
  });
});
