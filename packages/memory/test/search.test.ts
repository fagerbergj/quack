import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { openMemoryDb, type ChunkInput } from '../src/db.ts';
import { cosineSimilarity, createEmbedder, fromEmbeddingBlob, resolveEmbedEndpoint, toEmbeddingBlob, type Embedder } from '../src/embed.ts';
import { buildFtsQuery, readChunkWindow, searchArchive } from '../src/search.ts';

function vec(...nums: number[]): Uint8Array {
  return toEmbeddingBlob(Float32Array.from(nums));
}

function makeChunk(overrides: Partial<ChunkInput> & { id: string; sessionKey: string; chunkIdx: number; text: string }): ChunkInput {
  return {
    sourceKind: 'artifact',
    artifactKind: 'research.report',
    title: 'Report',
    heading: 'Section',
    date: '2026-11-20',
    urls: [],
    embedding: vec(1, 0, 0),
    ...overrides,
  };
}

describe('buildFtsQuery & embeddings', () => {
  test('splits hyphenated identifiers and removes stopwords safely', () => {
    assert.equal(buildFtsQuery('sleeper-waivers-core'), '"sleeper" OR "waivers" OR "core"');
    assert.equal(buildFtsQuery('What is the SG3218XP-M2 switch?'), '"is" OR "sg3218xp" OR "m2" OR "switch"');
    assert.equal(buildFtsQuery('   --- !!!   '), '');
  });

  test('resolves provider endpoint and batches /embeddings requests in groups of 8', async () => {
    const ep = resolveEmbedEndpoint(
      { providers: { local: { baseUrl: 'http://embed.local/v1/' }, custom: { baseUrl: 'https://api.example/v1', apiKeyEnv: 'MY_KEY' } } },
      { QUACK_LOCAL_API_KEY: 'local-tok', MY_KEY: 'secret-tok' },
      'custom',
      'qwen3-embed',
    );
    assert.deepEqual(ep, { baseUrl: 'https://api.example/v1', model: 'qwen3-embed', apiKey: 'secret-tok' });

    const calls: Array<{ url: string; auth: string | null; count: number }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as { input: string[] };
      const headers = new Headers(init?.headers);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, auth: headers.get('authorization'), count: body.input.length });
      const data = body.input.map((_, i) => ({ index: i, embedding: [i + 1, 0.5] })).reverse();
      return new Response(JSON.stringify({ data }), { status: 200 });
    };

    const embedder = createEmbedder(ep, { fetch: fakeFetch, batchSize: 8 });
    const vecs = await embedder(Array.from({ length: 10 }, (_, i) => `text-${i}`));
    assert.equal(vecs.length, 10);
    assert.deepEqual(calls.map((c) => c.count), [8, 2]);
    assert.equal(calls[0]!.url, 'https://api.example/v1/embeddings');
    assert.equal(calls[0]!.auth, 'Bearer secret-tok');
    assert.equal(vecs[0]![0], 1);
    assert.equal(vecs[7]![0], 8);

    const blob = toEmbeddingBlob(Float32Array.from([1, 2, 3]));
    const restored = fromEmbeddingBlob(blob);
    assert.deepEqual([...restored], [1, 2, 3]);
    assert.ok(Math.abs(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([1, 0])) - 1) < 1e-6);
  });
});

describe('MemoryDb & Hybrid RRF search', () => {
  test('supports fts, vector, and rrf modes with maxPerSession=2 diversity cap and filters', async () => {
    const db = openMemoryDb(':memory:');
    try {
      // Session A has 4 chunks matching "rack" to verify maxPerSession = 2 diversity cap.
      db.replaceSessionChunks(
        { sessionKey: 'research:rack', agent: 'researcher', title: '24U Rack Plan', updatedAt: 2000, contentHash: 'h1', indexedAt: 2000 },
        [
          makeChunk({ id: 'research:rack#c0', sessionKey: 'research:rack', chunkIdx: 0, title: '24U Rack Plan', heading: 'Switch', text: 'Omada SG3218XP-M2 rack switch with 10G SFP+ uplink.', urls: ['https://tp-link.example/sg3218xp'], embedding: vec(0.95, 0.05, 0) }),
          makeChunk({ id: 'research:rack#c1', sessionKey: 'research:rack', chunkIdx: 1, title: '24U Rack Plan', heading: 'Rack', text: 'Tripp Lite SR24UBFFD rack cabinet details.', embedding: vec(0.9, 0.1, 0) }),
          makeChunk({ id: 'research:rack#c2', sessionKey: 'research:rack', chunkIdx: 2, title: '24U Rack Plan', heading: 'Cables', text: 'Rack cable drops 6 ft and 24 ft.', embedding: vec(0.88, 0.12, 0) }),
          makeChunk({ id: 'research:rack#c3', sessionKey: 'research:rack', chunkIdx: 3, title: '24U Rack Plan', heading: 'Power', text: 'Rack UPS backup power sizing.', embedding: vec(0.85, 0.15, 0) }),
        ],
      );
      db.replaceSessionChunks(
        { sessionKey: 'home:main', agent: 'quack', title: 'Home', updatedAt: 3000, contentHash: 'h2', indexedAt: 3000 },
        [
          makeChunk({ id: 'home:main#c0', sessionKey: 'home:main', chunkIdx: 0, sourceKind: 'session', artifactKind: null, title: 'Home', heading: 'Owner turn 1', text: 'My rack modem is Hitron CODA-56 with 1 Gbps internet.', embedding: vec(0.8, 0.2, 0) }),
        ],
      );
      db.replaceSessionChunks(
        { sessionKey: 'rm:note1', agent: 'remarkable-ingest', title: 'Home Server', updatedAt: 1000, contentHash: 'h3', indexedAt: 1000 },
        [
          makeChunk({ id: 'rm:note1#c0', sessionKey: 'rm:note1', chunkIdx: 0, sourceKind: 'artifact', artifactKind: 'remarkable.transcript', title: 'Home Server', heading: 'Drives', text: 'Storage server LSI 9300-16i HBA RAID 10 drives.', embedding: vec(0.0, 0.0, 1.0) }),
        ],
      );

      const embedder: Embedder = async (texts) => texts.map((t) => (t.includes('storage') || t.includes('9300') ? Float32Array.from([0, 0, 1]) : Float32Array.from([1, 0, 0])));

      const rrf = await searchArchive(db, embedder, { query: 'SG3218XP-M2 rack', mode: 'rrf', limit: 5 });
      const rackCount = rrf.filter((h) => h.sessionKey === 'research:rack').length;
      assert.equal(rackCount, 2, 'must enforce maxPerSession = 2');
      assert.equal(rrf[0]!.id, 'research:rack#c0');
      assert.ok(rrf.some((h) => h.sessionKey === 'home:main'));

      // Scoping to one sessionKey filters exclusively to that session and lifts maxPerSession to limit.
      const scoped = await searchArchive(db, embedder, { query: 'rack', mode: 'rrf', sessionKey: 'research:rack', limit: 4 });
      assert.equal(scoped.length, 4, 'single-session search lifts the default 2-per-session cap');
      assert.ok(scoped.every((h) => h.sessionKey === 'research:rack'));
      const scopedFts = await searchArchive(db, embedder, { query: 'rack', mode: 'fts', sessionKey: 'home:main', limit: 4 });
      assert.deepEqual(scopedFts.map((h) => h.sessionKey), ['home:main']);

      const ftsOnly = await searchArchive(db, embedder, { query: 'CODA-56', mode: 'fts', sourceKind: 'session' });
      assert.equal(ftsOnly.length, 1);
      assert.equal(ftsOnly[0]!.sessionKey, 'home:main');

      const vecOnly = await searchArchive(db, embedder, { query: 'storage array', mode: 'vector', artifactKind: 'remarkable.transcript' });
      assert.equal(vecOnly.length, 1);
      assert.equal(vecOnly[0]!.sessionKey, 'rm:note1');

      // Exclusions purge chunks immediately and block future queries.
      db.excludeSession('research:rack', true, 4000);
      const afterExclude = await searchArchive(db, embedder, { query: 'SG3218XP-M2 rack', mode: 'fts' });
      assert.ok(afterExclude.every((h) => h.sessionKey !== 'research:rack'));
      assert.equal(db.stats().excludedSessions, 1);
      assert.equal(db.listSessions().some((s) => s.sessionKey === 'research:rack'), false);
      assert.equal(db.listSessions({ includeExcluded: true }).some((s) => s.sessionKey === 'research:rack' && s.excluded), true);
    } finally {
      db.close();
    }
  });

  test('readChunkWindow caps window at 5 chunks and preserves hydrated URLs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quack-mem-db-'));
    const dbPath = join(dir, 'memory.db');
    const db = openMemoryDb(dbPath);
    try {
      const chunks = Array.from({ length: 8 }, (_, i) =>
        makeChunk({
          id: `research:big#c${i}`,
          sessionKey: 'research:big',
          chunkIdx: i,
          heading: `Part ${i}`,
          text: `Verbatim body chunk ${i}`,
          urls: i === 2 ? ['https://verified.example/source-2'] : [],
        }),
      );
      db.replaceSessionChunks({ sessionKey: 'research:big', agent: 'researcher', title: 'Big', updatedAt: 1000, contentHash: 'hb', indexedAt: 1000 }, chunks);

      const win = readChunkWindow(db, 'research:big', 1, 99);
      assert.ok(win);
      assert.equal(win.totalChunks, 8);
      assert.equal(win.startIdx, 1);
      assert.equal(win.endIdx, 5);
      assert.equal(win.chunks.length, 5);
      assert.deepEqual(win.chunks[1]!.urls, ['https://verified.example/source-2']);
      assert.equal(readChunkWindow(db, 'missing:key', 0), undefined);
      assert.ok(db.stats().dbBytes > 0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('migrates a legacy SQLite DB missing the chunks.context column idempotently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quack-mem-legacy-'));
    const dbPath = join(dir, 'memory.sqlite');
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE indexed_sessions (
          session_key TEXT PRIMARY KEY, agent TEXT NOT NULL, title TEXT NOT NULL,
          updated_at INTEGER NOT NULL, content_hash TEXT NOT NULL,
          excluded INTEGER NOT NULL DEFAULT 0, indexed_at INTEGER NOT NULL
        );
        CREATE TABLE chunks (
          id TEXT PRIMARY KEY, session_key TEXT NOT NULL, chunk_idx INTEGER NOT NULL,
          source_kind TEXT NOT NULL, artifact_kind TEXT, title TEXT NOT NULL,
          heading TEXT NOT NULL, date TEXT NOT NULL, text TEXT NOT NULL,
          urls TEXT NOT NULL, embedding BLOB NOT NULL
        );
        CREATE VIRTUAL TABLE chunks_fts USING fts5(id UNINDEXED, title, heading, text, tokenize = 'unicode61 tokenchars ''''');
      `);
      legacy.prepare('INSERT INTO indexed_sessions VALUES (?, ?, ?, ?, ?, 0, ?)').run('home:legacy', 'quack', 'Legacy', 1000, 'oldhash', 1000);
      legacy
        .prepare('INSERT INTO chunks VALUES (?, ?, 0, ?, NULL, ?, ?, ?, ?, ?, ?)')
        .run('home:legacy#c0', 'home:legacy', 'session', 'Legacy', 'Owner turn 1', '2026-08-01', 'Legacy user turn before context column.', '[]', vec(1, 0, 0));
      legacy.prepare('INSERT INTO chunks_fts VALUES (?, ?, ?, ?)').run('home:legacy#c0', 'Legacy', 'Owner turn 1', 'Legacy user turn before context column.');
    } finally {
      legacy.close();
    }

    const db1 = openMemoryDb(dbPath);
    try {
      const win = readChunkWindow(db1, 'home:legacy', 0, 0);
      assert.ok(win);
      assert.equal(win.chunks[0]!.text, 'Legacy user turn before context column.');
      assert.equal(win.chunks[0]!.context, '');
      db1.replaceSessionChunks(
        { sessionKey: 'home:migrated', agent: 'quack', title: 'New', updatedAt: 2000, contentHash: 'h2', indexedAt: 2000 },
        [makeChunk({ id: 'home:migrated#c0', sessionKey: 'home:migrated', chunkIdx: 0, sourceKind: 'session', artifactKind: null, text: 'User turn', context: 'Assistant reply' })],
      );
    } finally {
      db1.close();
    }

    // Re-opening is idempotent and retains migrated rows and context values.
    const db2 = openMemoryDb(dbPath);
    try {
      const win = readChunkWindow(db2, 'home:migrated', 0, 0);
      assert.equal(win?.chunks[0]!.context, 'Assistant reply');
    } finally {
      db2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keeps assistant context out of FTS5 search while returning it verbatim in readChunkWindow', async () => {
    const db = openMemoryDb(':memory:');
    try {
      db.replaceSessionChunks(
        { sessionKey: 'home:chat', agent: 'quack', title: 'Home', updatedAt: 2000, contentHash: 'hc', indexedAt: 2000 },
        [
          makeChunk({
            id: 'home:chat#c0',
            sessionKey: 'home:chat',
            chunkIdx: 0,
            sourceKind: 'session',
            artifactKind: null,
            heading: 'Owner turn 1',
            text: 'We booked the flights to Reykjavik for November.',
            context: 'Assistant mentioned unique-token-xylophone-991 and packing tips.',
            embedding: vec(1, 0, 0),
          }),
        ],
      );

      const embedder: Embedder = async () => [Float32Array.from([0, 1, 0])];
      const ftsContextHit = await searchArchive(db, embedder, { query: 'xylophone-991', mode: 'fts' });
      assert.equal(ftsContextHit.length, 0, 'assistant context must not be indexed in FTS5');

      const ftsUserHit = await searchArchive(db, embedder, { query: 'Reykjavik', mode: 'fts' });
      assert.equal(ftsUserHit.length, 1);

      const win = readChunkWindow(db, 'home:chat', 0, 0);
      assert.equal(win?.chunks[0]!.context, 'Assistant mentioned unique-token-xylophone-991 and packing tips.');
    } finally {
      db.close();
    }
  });

  test('caches Float32Array embeddings in memory and synchronizes on replace and exclude', async () => {
    const db = openMemoryDb(':memory:');
    try {
      db.replaceSessionChunks(
        { sessionKey: 's:a', agent: 'quack', title: 'A', updatedAt: 1000, contentHash: 'ha', indexedAt: 1000 },
        [makeChunk({ id: 's:a#c0', sessionKey: 's:a', chunkIdx: 0, text: 'Alpha topic', embedding: vec(1, 0, 0) })],
      );
      db.replaceSessionChunks(
        { sessionKey: 's:b', agent: 'quack', title: 'B', updatedAt: 1000, contentHash: 'hb', indexedAt: 1000 },
        [makeChunk({ id: 's:b#c0', sessionKey: 's:b', chunkIdx: 0, text: 'Beta topic', embedding: vec(0, 1, 0) })],
      );

      const first = db.listEmbeddings();
      const second = db.listEmbeddings();
      assert.equal(first.length, 2);
      assert.equal(first[0]!.vec, second[0]!.vec, 'repeated queries reuse cached Float32Array instances');

      // Replacing session chunks updates the in-memory embedding cache immediately.
      db.replaceSessionChunks(
        { sessionKey: 's:a', agent: 'quack', title: 'A2', updatedAt: 2000, contentHash: 'ha2', indexedAt: 2000 },
        [makeChunk({ id: 's:a#c0', sessionKey: 's:a', chunkIdx: 0, text: 'Updated alpha', embedding: vec(0, 0, 1) })],
      );
      const embedder: Embedder = async () => [Float32Array.from([0, 0, 1])];
      const vecHits = await searchArchive(db, embedder, { query: 'updated', mode: 'vector', limit: 2 });
      assert.equal(vecHits[0]!.id, 's:a#c0');
      assert.equal(db.getChunksByIds(['s:b#c0', 's:a#c0']).map((c) => c.id).join(','), 's:b#c0,s:a#c0');

      // Excluding a session evicts its vectors from the cache immediately.
      db.excludeSession('s:a', true, 3000);
      assert.deepEqual(db.listEmbeddings().map((e) => e.id), ['s:b#c0']);
      const afterExclude = await searchArchive(db, embedder, { query: 'updated', mode: 'vector', limit: 5 });
      assert.ok(afterExclude.every((h) => h.sessionKey !== 's:a'));
    } finally {
      db.close();
    }
  });

  test('applies after/before date filters across FTS and vector search and breaks equal-relevance ties toward newer dates', async () => {
    const db = openMemoryDb(':memory:');
    try {
      db.replaceSessionChunks(
        { sessionKey: 'home:old', agent: 'quack', title: 'Office', updatedAt: 1000, contentHash: 'h1', indexedAt: 1000 },
        [
          makeChunk({
            id: 'home:old#c0',
            sessionKey: 'home:old',
            chunkIdx: 0,
            sourceKind: 'session',
            artifactKind: null,
            date: '2026-06-10',
            text: 'My standing desk preference is walnut laminate.',
            embedding: vec(1, 0, 0),
          }),
        ],
      );
      db.replaceSessionChunks(
        { sessionKey: 'home:new', agent: 'quack', title: 'Office', updatedAt: 2000, contentHash: 'h2', indexedAt: 2000 },
        [
          makeChunk({
            id: 'home:new#c0',
            sessionKey: 'home:new',
            chunkIdx: 0,
            sourceKind: 'session',
            artifactKind: null,
            date: '2026-11-15',
            text: 'My standing desk preference is bamboo butcher block.',
            embedding: vec(1, 0, 0),
          }),
        ],
      );
      db.replaceSessionChunks(
        { sessionKey: 'home:undated', agent: 'quack', title: 'Misc', updatedAt: 0, contentHash: 'h3', indexedAt: 500 },
        [
          makeChunk({
            id: 'home:undated#c0',
            sessionKey: 'home:undated',
            chunkIdx: 0,
            sourceKind: 'session',
            artifactKind: null,
            date: '',
            text: 'My standing desk preference is undecided.',
            embedding: vec(0.9, 0.1, 0),
          }),
        ],
      );

      const embedder: Embedder = async () => [Float32Array.from([1, 0, 0])];

      // With comparable relevance, the newer dated chunk wins via subtle RRF recency tie-break.
      const rrf = await searchArchive(db, embedder, { query: 'standing desk preference', mode: 'rrf', limit: 3 });
      assert.equal(rrf[0]!.sessionKey, 'home:new');
      assert.equal(rrf[1]!.sessionKey, 'home:old');

      // Date bounds filter both FTS and vector queries and exclude undated chunks.
      const onlyOldFts = await searchArchive(db, embedder, { query: 'standing desk', mode: 'fts', before: '2026-08-01' });
      assert.deepEqual(onlyOldFts.map((h) => h.sessionKey), ['home:old']);

      const onlyNewVec = await searchArchive(db, embedder, { query: 'standing desk', mode: 'vector', after: '2026-10-01' });
      assert.deepEqual(onlyNewVec.map((h) => h.sessionKey), ['home:new']);

      const emptyWindow = await searchArchive(db, embedder, { query: 'standing desk', mode: 'rrf', after: '2026-07-01', before: '2026-10-01' });
      assert.equal(emptyWindow.length, 0);

      // Strong relevance still dominates over recency.
      db.replaceSessionChunks(
        { sessionKey: 'home:exact', agent: 'quack', title: 'Exact Match', updatedAt: 500, contentHash: 'h4', indexedAt: 500 },
        [
          makeChunk({
            id: 'home:exact#c0',
            sessionKey: 'home:exact',
            chunkIdx: 0,
            sourceKind: 'session',
            artifactKind: null,
            date: '2025-01-01',
            text: 'Quarterly obsidian vault backup script uses restic.',
            embedding: vec(0, 1, 0),
          }),
        ],
      );
      const exactEmbedder: Embedder = async () => [Float32Array.from([0, 1, 0])];
      const exactHits = await searchArchive(db, exactEmbedder, { query: 'obsidian vault restic', mode: 'rrf', limit: 3 });
      assert.equal(exactHits[0]!.sessionKey, 'home:exact');
    } finally {
      db.close();
    }
  });

  test('stats counts toolResultChunks separately and listSessions scopes artifactKinds to artifact chunks only', () => {
    const db = openMemoryDb(':memory:');
    try {
      db.replaceSessionChunks(
        { sessionKey: 'github:acme/repo#9', agent: 'quack', title: 'Tool + Artifact', updatedAt: 5000, contentHash: 'ht1', indexedAt: 5000 },
        [
          makeChunk({ id: 'github:acme/repo#9#c0', sessionKey: 'github:acme/repo#9', chunkIdx: 0, sourceKind: 'artifact', artifactKind: 'pr.review', text: 'PR review body' }),
          makeChunk({ id: 'github:acme/repo#9#c1', sessionKey: 'github:acme/repo#9', chunkIdx: 1, sourceKind: 'tool_result', artifactKind: 'bash', text: 'bash output text' }),
          makeChunk({ id: 'github:acme/repo#9#c2', sessionKey: 'github:acme/repo#9', chunkIdx: 2, sourceKind: 'tool_result', artifactKind: 'web_search', text: 'search result text' }),
        ],
      );
      const stats = db.stats();
      assert.equal(stats.artifactChunks, 1);
      assert.equal(stats.toolResultChunks, 2);
      assert.deepEqual(stats.artifactsByKind, { 'pr.review': 1 });

      const sessions = db.listSessions();
      assert.equal(sessions.length, 1);
      assert.deepEqual(sessions[0]!.artifactKinds, ['pr.review']);
      assert.deepEqual([...sessions[0]!.sourceKinds].sort(), ['artifact', 'tool_result']);
    } finally {
      db.close();
    }
  });
});
