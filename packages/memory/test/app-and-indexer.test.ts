import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { LoopEvent } from '@quack/sdk';
import { appClient, jsonRes, makeAppContext } from '@quack/sdk/testing';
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
      const l = t.toLowerCase();
      return Float32Array.from([l.includes('lint') || l.includes('clippy') ? 1 : 0.1, l.includes('rack') || l.includes('omada') ? 1 : 0.1, l.includes('hubbard') || l.includes('waiver') ? 1 : 0.1]);
    });
  };
  return { embedder, calls: () => calls, seenInputs };
}

const flatEmbed = async (texts: readonly string[]) => texts.map(() => Float32Array.from([1, 0, 0]));

describe('settings validation', () => {
  test('accepts valid settings and rejects invalid keys or values', () => {
    assert.deepEqual(settingsProblems(undefined), []);
    assert.deepEqual(settingsProblems({ embedProvider: 'local', embedModel: 'qwen3-embed', agents: ['quack'], maxConcurrency: 2 }), []);
    for (const bad of ['bad', { embedProvider: '' }, { agents: [123] }, { maxConcurrency: 5 }]) assert.ok(settingsProblems(bad).length > 0);
    assert.ok(settingsProblems({ extra: true }).some((p) => p.includes('extra')));
    assert.equal(resolveSettings(undefined).embedModel, 'qwen3-embed');
  });
});

describe('memory app, run.ended subscriber, backfill, and HTTP API', () => {
  test('indexes via run.ended, deduplicates, backfills across pages idempotently, and handles exclude/restore', async () => {
    let clock = 1_700_000_000_000;
    const exportsByKey: Record<string, ExportedSession> = {
      'research:lint': {
        session: { key: 'research:lint', agent: 'researcher', title: 'Rust & Go Linting', lastActivity: '2026-11-22T10:00:00Z' },
        transcript: [{ kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'web_fetch', content: [{ type: 'text', text: '[s1] https://rust-lang.github.io/rust-clippy/\n\nClippy docs' }] }] }],
        artifacts: [{ kind: 'research.report', version: 1, sealedAt: Date.parse('2026-11-22T10:00:00Z'), verdict: { passed: true }, content: '## Findings\nUse clippy for Rust linting and golangci-lint for Go [s1].' }],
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
        if (!url.searchParams.get('pageToken')) {
          return jsonRes({
            sessions: [
              { key: 'research:lint', agent: 'researcher', state: 'stopped' },
              { key: 'pr:999', agent: 'reviewer', state: 'stopped' },
              { key: 'home:running', agent: 'quack', state: 'running' },
              { key: 'dogfood:test', agent: 'quack', state: 'stopped' },
              { key: 'canary:daily', agent: 'quack', state: 'stopped' },
            ],
            nextPageToken: 'page2',
          });
        }
        return jsonRes({ sessions: [{ key: 'home:main', agent: 'quack', state: 'stopped' }] });
      }
      const m = /^\/sessions\/([^/]+)\/export$/.exec(url.pathname);
      if (m) {
        const key = decodeURIComponent(m[1]!);
        exportFetches.push(key);
        return exportsByKey[key] ? jsonRes(exportsByKey[key]) : jsonRes({}, 404);
      }
      return jsonRes({}, 404);
    };

    let listener: ((session: string, event: LoopEvent) => void) | undefined;
    const emb = makeDeterministicEmbedder();
    const app = createMemoryApp(
      makeAppContext({
        settings: { embedProvider: 'local', embedModel: 'qwen3-embed', maxConcurrency: 2 },
        distributorUrl: 'http://distributor.local',
        fetch: distributorFetch,
        subscribe: (on) => { listener = on; return () => { listener = undefined; }; },
      }),
      { embedder: emb.embedder, now: () => (clock += 1000) },
    );
    const api = appClient(app);

    try {
      const runEndedEvent: LoopEvent = { seq: 1, id: 'e1', at: clock, type: 'run.ended', data: { run: 1, outcome: 'succeeded', failedSteps: [] } };
      listener!('research:lint', runEndedEvent);
      listener!('research:lint', runEndedEvent);
      await app.indexer.drain();
      assert.equal(exportFetches.filter((k) => k === 'research:lint').length, 1);

      assert.equal((await api.post('/backfill')).status, 202);
      await app.indexer.drain();

      const stats = (await api.get<ArchiveStats & { backfill: BackfillStatus }>('/stats')).json;
      assert.deepEqual([stats.totalSessions, stats.totalChunks, stats.artifactsByKind['research.report']], [2, 2, 1]);
      assert.deepEqual([stats.backfill.running, stats.backfill.scanned, stats.backfill.indexed, stats.backfill.skipped, stats.backfill.errors], [false, 6, 1, 5, 0]);
      assert.ok(emb.seenInputs.every((t) => !t.includes('Assistant-only prose')), 'assistant context must stay out of embeddings');
      for (const skipped of ['pr:999', 'home:running', 'dogfood:test', 'canary:daily']) assert.ok(!exportFetches.includes(skipped));

      const embedCallsBefore = emb.calls();
      const bf2 = await app.indexer.runBackfill();
      assert.deepEqual([bf2.indexed, bf2.skipped, emb.calls()], [0, 6, embedCallsBefore]);

      const search = await api.post<{ hits: SearchHit[] }>('/search', { query: 'clippy rust', mode: 'rrf', sourceKind: 'artifact', artifactKind: 'research.report' });
      assert.equal(search.status, 200);
      assert.deepEqual([search.json.hits.length, search.json.hits[0]!.sessionKey, search.json.hits[0]!.urlsCount], [1, 'research:lint', 1]);

      const encLint = encodeURIComponent('research:lint');
      const chunks = await api.get<ChunkWindow>(`/sessions/${encLint}/chunks?start=0&end=2`);
      assert.equal(chunks.status, 200);
      assert.deepEqual(chunks.json.chunks[0]!.urls, ['https://rust-lang.github.io/rust-clippy/']);

      assert.equal((await api.del(`/sessions/${encLint}`)).status, 200);
      assert.equal((await api.get(`/sessions/${encLint}/chunks`)).status, 410);
      assert.equal((await api.get(`/sessions/${encodeURIComponent('unknown:session')}/chunks`)).status, 404);

      assert.equal((await api.post(`/sessions/${encLint}/restore`)).status, 200);
      await app.indexer.drain();
      assert.equal((await api.get(`/sessions/${encLint}/chunks`)).status, 200);

      assert.equal((await api.post('/stats')).status, 405);
      assert.equal((await api.get('/nope')).status, 404);
      const bounded = await api.post<{ hits: SearchHit[] }>('/search', { query: 'clippy', sourceKind: 'artifact', after: '2026-11-23' });
      assert.deepEqual([bounded.status, bounded.json.hits.length], [200, 0]);

      for (const [body, status] of [
        [{ query: '' }, 400],
        [{ query: 'clippy', after: '2026-13-40' }, 400],
        [{ query: 'clippy', before: 'not-a-date' }, 400],
        [{ query: 'clippy', after: '2026-12-01', before: '2026-11-01' }, 422],
        [{ query: 'clippy', sourceKind: 'session', artifactKind: 'research.report' }, 422],
        ...[0, -1, 21, 1.5, '2'].map((maxPerSession) => [{ query: 'clippy', maxPerSession }, 400] as const),
      ] as const) {
        assert.equal((await api.post('/search', body)).status, status, JSON.stringify(body));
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
    const app = createMemoryApp(makeAppContext({ distributorUrl: 'http://distributor.local', fetch: async () => jsonRes(multiExport) }), { embedder: flatEmbed });
    const api = appClient(app);
    try {
      await app.indexer.indexSession('home:multi');
      for (const cap of [1, 3]) {
        const res = await api.post<{ hits: SearchHit[] }>('/search', { query: 'rack switch uplink', mode: 'fts', limit: 5, maxPerSession: cap });
        assert.deepEqual([res.status, res.json.hits.length], [200, cap]);
      }
    } finally {
      await app.stop();
    }
  });

  test('supports cursor pagination on GET /sessions and POST /search, and GET /backfill + Idempotency-Key on POST /backfill', async () => {
    const entries: Array<[string, string, string]> = [
      ['home:a', 'Alpha', '2026-11-20T10:00:00Z'],
      ['home:b', 'Bravo', '2026-11-21T10:00:00Z'],
      ['home:c', 'Charlie', '2026-11-21T10:00:00Z'],
      ['home:d', 'Delta', '2026-11-22T10:00:00Z'],
      ['home:e', 'Echo', '2026-11-23T10:00:00Z'],
    ];
    const exportsByKey: Record<string, ExportedSession> = Object.fromEntries(entries.map(([key, title, lastActivity]) => [
      key,
      { session: { key, agent: 'quack', title, lastActivity }, transcript: [{ kind: 'pi.user', model: [{ role: 'user', content: `Rack switch uplink note ${title.toLowerCase()}.` }] }] },
    ]));
    let listCalls = 0;
    const distFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/sessions') {
        listCalls++;
        return jsonRes({ sessions: Object.keys(exportsByKey).map((key) => ({ key, agent: 'quack', state: 'stopped' })) });
      }
      const m = /^\/sessions\/([^/]+)\/export$/.exec(url.pathname);
      const found = m ? exportsByKey[decodeURIComponent(m[1]!)] : undefined;
      return found ? jsonRes(found) : jsonRes({}, 404);
    };

    const app = createMemoryApp(makeAppContext({ distributorUrl: 'http://distributor.local', fetch: distFetch }), { embedder: flatEmbed });
    const api = appClient(app);
    try {
      assert.ok(manifest.pages?.some((p) => p.method === 'GET' && p.path === '/backfill'));
      const beforeBf = await api.get<BackfillStatus>('/backfill');
      assert.deepEqual([beforeBf.status, beforeBf.json.running], [200, false]);
      const badMethod = await api.del('/backfill');
      assert.deepEqual([badMethod.status, badMethod.headers.get('allow')], [405, 'GET, POST']);

      const bf1 = await api.post<BackfillStatus>('/backfill', undefined, { 'idempotency-key': 'bf-key-1' });
      assert.deepEqual([bf1.status, bf1.headers.get('location'), bf1.headers.get('idempotency-replayed')], [202, '/backfill', null]);
      await app.indexer.drain();
      assert.equal(listCalls, 1);

      const bfReplay = await api.post<BackfillStatus>('/backfill', undefined, { 'idempotency-key': 'bf-key-1' });
      assert.deepEqual([bfReplay.status, bfReplay.headers.get('location'), bfReplay.headers.get('idempotency-replayed')], [202, '/backfill', 'true']);
      assert.deepEqual(bfReplay.json, bf1.json);
      assert.equal(listCalls, 1);

      assert.equal((await api.post('/backfill', { different: true }, { 'idempotency-key': 'bf-key-1' })).status, 409);
      assert.equal((await api.post('/backfill', undefined, { 'idempotency-key': '  ' })).status, 400);
      const afterBf = (await api.get<BackfillStatus>('/backfill')).json;
      assert.deepEqual([afterBf.running, afterBf.indexed], [false, 5]);

      const seenSessions: SessionListItem[] = [];
      let sessCursor: string | undefined;
      let sessPages = 0;
      do {
        const res = await api.get<{ sessions: SessionListItem[]; nextCursor?: string }>(`/sessions?limit=2${sessCursor ? `&cursor=${encodeURIComponent(sessCursor)}` : ''}`);
        assert.equal(res.status, 200);
        seenSessions.push(...res.json.sessions);
        sessCursor = res.json.nextCursor;
        sessPages++;
      } while (sessCursor);
      assert.equal(sessPages, 3);
      assert.deepEqual(seenSessions.map((s) => s.sessionKey), ['home:e', 'home:d', 'home:b', 'home:c', 'home:a']);
      assert.equal((await api.get('/sessions?cursor=bad')).status, 400);
      assert.equal((await api.get('/sessions?cursor=')).status, 400);

      const seenHits: SearchHit[] = [];
      let searchCur: string | undefined;
      let searchPages = 0;
      do {
        const res = await api.post<{ hits: SearchHit[]; nextCursor?: string }>('/search', { query: 'rack switch uplink', mode: 'fts', limit: 2, ...(searchCur && { cursor: searchCur }) });
        assert.equal(res.status, 200);
        seenHits.push(...res.json.hits);
        searchCur = res.json.nextCursor;
        searchPages++;
      } while (searchCur);
      assert.deepEqual([searchPages, seenHits.length, new Set(seenHits.map((h) => h.id)).size], [3, 5, 5]);

      for (const cursor of ['bogus', '', 123]) {
        assert.equal((await api.post('/search', { query: 'rack', cursor })).status, 400, `cursor=${String(cursor)} must be 400`);
      }
    } finally {
      await app.stop();
    }
  });
});
