import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { jsonRes, tempDirs } from '@quack/sdk/testing';
import { openMemoryDb, type ChunkInput } from '../src/db.ts';
import { cosineSimilarity, createEmbedder, fromEmbeddingBlob, resolveEmbedEndpoint, toEmbeddingBlob, type Embedder } from '../src/embed.ts';
import { buildFtsQuery, readChunkWindow, searchArchive } from '../src/search.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const vec = (...nums: number[]) => toEmbeddingBlob(Float32Array.from(nums));

const makeChunk = (overrides: Partial<ChunkInput> & { id: string; sessionKey: string; chunkIdx: number; text: string }): ChunkInput => ({
  sourceKind: 'artifact', artifactKind: 'research.report', title: 'Report', heading: 'Section', date: '2026-11-20', urls: [], embedding: vec(1, 0, 0),
  ...overrides,
});

function seedSession(
  db: ReturnType<typeof openMemoryDb>,
  sessionKey: string,
  chunks: Array<Partial<ChunkInput> & { text: string }>,
  meta: { agent?: string; title?: string; updatedAt?: number; contentHash?: string; indexedAt?: number } = {},
) {
  const updatedAt = meta.updatedAt ?? 1000;
  db.replaceSessionChunks(
    { sessionKey, agent: meta.agent ?? 'quack', title: meta.title ?? sessionKey, updatedAt, contentHash: meta.contentHash ?? `h-${sessionKey}`, indexedAt: meta.indexedAt ?? updatedAt },
    chunks.map((c, i) => makeChunk({ id: `${sessionKey}#c${i}`, sessionKey, chunkIdx: i, title: meta.title ?? sessionKey, ...c })),
  );
}

async function withDb(fn: (db: ReturnType<typeof openMemoryDb>) => Promise<void> | void) {
  const db = openMemoryDb(':memory:');
  try { await fn(db); } finally { db.close(); }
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
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, auth: new Headers(init?.headers).get('authorization'), count: body.input.length });
      return jsonRes({ data: body.input.map((_, i) => ({ index: i, embedding: [i + 1, 0.5] })).reverse() });
    };

    const vecs = await createEmbedder(ep, { fetch: fakeFetch, batchSize: 8 })(Array.from({ length: 10 }, (_, i) => `text-${i}`));
    assert.deepEqual([vecs.length, calls.map((c) => c.count), calls[0]!.url, calls[0]!.auth, vecs[0]![0], vecs[7]![0]], [10, [8, 2], 'https://api.example/v1/embeddings', 'Bearer secret-tok', 1, 8]);
    assert.deepEqual([...fromEmbeddingBlob(toEmbeddingBlob(Float32Array.from([1, 2, 3])))], [1, 2, 3]);
    assert.ok(Math.abs(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([1, 0])) - 1) < 1e-6);
  });
});

describe('MemoryDb & Hybrid RRF search', () => {
  test('supports fts, vector, and rrf modes with maxPerSession=2 diversity cap and filters', () => withDb(async (db) => {
    seedSession(db, 'research:rack', [
      { heading: 'Switch', text: 'Omada SG3218XP-M2 rack switch with 10G SFP+ uplink.', urls: ['https://tp-link.example/sg3218xp'], embedding: vec(0.95, 0.05, 0) },
      { heading: 'Rack', text: 'Tripp Lite SR24UBFFD rack cabinet details.', embedding: vec(0.9, 0.1, 0) },
      { heading: 'Cables', text: 'Rack cable drops 6 ft and 24 ft.', embedding: vec(0.88, 0.12, 0) },
      { heading: 'Power', text: 'Rack UPS backup power sizing.', embedding: vec(0.85, 0.15, 0) },
    ], { agent: 'researcher', title: '24U Rack Plan', updatedAt: 2000 });
    seedSession(db, 'home:main', [{ sourceKind: 'session', artifactKind: null, heading: 'Owner turn 1', text: 'My rack modem is Hitron CODA-56 with 1 Gbps internet.', embedding: vec(0.8, 0.2, 0) }], { title: 'Home', updatedAt: 3000 });
    seedSession(db, 'rm:note1', [{ sourceKind: 'artifact', artifactKind: 'remarkable.transcript', heading: 'Drives', text: 'Storage server LSI 9300-16i HBA RAID 10 drives.', embedding: vec(0, 0, 1) }], { agent: 'remarkable-ingest', title: 'Home Server', updatedAt: 1000 });

    const embedder: Embedder = async (texts) => texts.map((t) => (t.includes('storage') || t.includes('9300') ? Float32Array.from([0, 0, 1]) : Float32Array.from([1, 0, 0])));

    const rrf = await searchArchive(db, embedder, { query: 'SG3218XP-M2 rack', mode: 'rrf', limit: 5 });
    assert.equal(rrf.filter((h) => h.sessionKey === 'research:rack').length, 2, 'must enforce maxPerSession = 2');
    assert.equal(rrf[0]!.id, 'research:rack#c0');
    assert.ok(rrf.some((h) => h.sessionKey === 'home:main'));

    const scoped = await searchArchive(db, embedder, { query: 'rack', mode: 'rrf', sessionKey: 'research:rack', limit: 4 });
    assert.equal(scoped.length, 4, 'single-session search lifts the default 2-per-session cap');
    assert.ok(scoped.every((h) => h.sessionKey === 'research:rack'));
    assert.deepEqual((await searchArchive(db, embedder, { query: 'rack', mode: 'fts', sessionKey: 'home:main', limit: 4 })).map((h) => h.sessionKey), ['home:main']);
    assert.deepEqual((await searchArchive(db, embedder, { query: 'CODA-56', mode: 'fts', sourceKind: 'session' })).map((h) => h.sessionKey), ['home:main']);
    assert.deepEqual((await searchArchive(db, embedder, { query: 'storage array', mode: 'vector', artifactKind: 'remarkable.transcript' })).map((h) => h.sessionKey), ['rm:note1']);

    db.excludeSession('research:rack', true, 4000);
    assert.ok((await searchArchive(db, embedder, { query: 'SG3218XP-M2 rack', mode: 'fts' })).every((h) => h.sessionKey !== 'research:rack'));
    assert.equal(db.stats().excludedSessions, 1);
    assert.equal(db.listSessions().some((s) => s.sessionKey === 'research:rack'), false);
    assert.equal(db.listSessions({ includeExcluded: true }).some((s) => s.sessionKey === 'research:rack' && s.excluded), true);
  }));

  test('readChunkWindow caps window at 5 chunks and preserves hydrated URLs', () => {
    const db = openMemoryDb(join(dirs.make('quack-mem-db-'), 'memory.db'));
    try {
      seedSession(db, 'research:big', Array.from({ length: 8 }, (_, i) => ({
        heading: `Part ${i}`, text: `Verbatim body chunk ${i}`, urls: i === 2 ? ['https://verified.example/source-2'] : [],
      })), { agent: 'researcher', title: 'Big' });

      const win = readChunkWindow(db, 'research:big', 1, 99);
      assert.ok(win);
      assert.deepEqual([win.totalChunks, win.startIdx, win.endIdx, win.chunks.length, win.chunks[1]!.urls], [8, 1, 5, 5, ['https://verified.example/source-2']]);
      assert.equal(readChunkWindow(db, 'missing:key', 0), undefined);
      assert.ok(db.stats().dbBytes > 0);
    } finally {
      db.close();
    }
  });

  test('migrates a legacy SQLite DB missing the chunks.context column idempotently', () => {
    const dbPath = join(dirs.make('quack-mem-legacy-'), 'memory.sqlite');
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE indexed_sessions (session_key TEXT PRIMARY KEY, agent TEXT NOT NULL, title TEXT NOT NULL, updated_at INTEGER NOT NULL, content_hash TEXT NOT NULL, excluded INTEGER NOT NULL DEFAULT 0, indexed_at INTEGER NOT NULL);
        CREATE TABLE chunks (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, chunk_idx INTEGER NOT NULL, source_kind TEXT NOT NULL, artifact_kind TEXT, title TEXT NOT NULL, heading TEXT NOT NULL, date TEXT NOT NULL, text TEXT NOT NULL, urls TEXT NOT NULL, embedding BLOB NOT NULL);
        CREATE VIRTUAL TABLE chunks_fts USING fts5(id UNINDEXED, title, heading, text, tokenize = 'unicode61 tokenchars ''''');
      `);
      legacy.prepare('INSERT INTO indexed_sessions VALUES (?, ?, ?, ?, ?, 0, ?)').run('home:legacy', 'quack', 'Legacy', 1000, 'oldhash', 1000);
      legacy.prepare('INSERT INTO chunks VALUES (?, ?, 0, ?, NULL, ?, ?, ?, ?, ?, ?)').run('home:legacy#c0', 'home:legacy', 'session', 'Legacy', 'Owner turn 1', '2026-08-01', 'Legacy user turn before context column.', '[]', vec(1, 0, 0));
      legacy.prepare('INSERT INTO chunks_fts VALUES (?, ?, ?, ?)').run('home:legacy#c0', 'Legacy', 'Owner turn 1', 'Legacy user turn before context column.');
    } finally {
      legacy.close();
    }

    const db1 = openMemoryDb(dbPath);
    try {
      const win = readChunkWindow(db1, 'home:legacy', 0, 0);
      assert.deepEqual([win?.chunks[0]!.text, win?.chunks[0]!.context], ['Legacy user turn before context column.', '']);
      seedSession(db1, 'home:migrated', [{ sourceKind: 'session', artifactKind: null, text: 'User turn', context: 'Assistant reply' }], { title: 'New', updatedAt: 2000 });
    } finally {
      db1.close();
    }

    const db2 = openMemoryDb(dbPath);
    try {
      assert.equal(readChunkWindow(db2, 'home:migrated', 0, 0)?.chunks[0]!.context, 'Assistant reply');
    } finally {
      db2.close();
    }
  });

  test('keeps assistant context out of FTS5 search while returning it verbatim in readChunkWindow', () => withDb(async (db) => {
    seedSession(db, 'home:chat', [{
      sourceKind: 'session', artifactKind: null, heading: 'Owner turn 1',
      text: 'We booked the flights to Reykjavik for November.',
      context: 'Assistant mentioned unique-token-xylophone-991 and packing tips.',
    }], { title: 'Home', updatedAt: 2000 });
    const embedder: Embedder = async () => [Float32Array.from([0, 1, 0])];
    assert.equal((await searchArchive(db, embedder, { query: 'xylophone-991', mode: 'fts' })).length, 0, 'assistant context must not be indexed in FTS5');
    assert.equal((await searchArchive(db, embedder, { query: 'Reykjavik', mode: 'fts' })).length, 1);
    assert.equal(readChunkWindow(db, 'home:chat', 0, 0)?.chunks[0]!.context, 'Assistant mentioned unique-token-xylophone-991 and packing tips.');
  }));

  test('caches Float32Array embeddings in memory and synchronizes on replace and exclude', () => withDb(async (db) => {
    seedSession(db, 's:a', [{ text: 'Alpha topic', embedding: vec(1, 0, 0) }]);
    seedSession(db, 's:b', [{ text: 'Beta topic', embedding: vec(0, 1, 0) }]);
    const first = db.listEmbeddings();
    const second = db.listEmbeddings();
    assert.deepEqual([first.length, first[0]!.vec === second[0]!.vec], [2, true]);

    seedSession(db, 's:a', [{ text: 'Updated alpha', embedding: vec(0, 0, 1) }], { title: 'A2', updatedAt: 2000, contentHash: 'ha2' });
    const embedder: Embedder = async () => [Float32Array.from([0, 0, 1])];
    assert.equal((await searchArchive(db, embedder, { query: 'updated', mode: 'vector', limit: 2 }))[0]!.id, 's:a#c0');
    assert.equal(db.getChunksByIds(['s:b#c0', 's:a#c0']).map((c) => c.id).join(','), 's:b#c0,s:a#c0');

    db.excludeSession('s:a', true, 3000);
    assert.deepEqual(db.listEmbeddings().map((e) => e.id), ['s:b#c0']);
    assert.ok((await searchArchive(db, embedder, { query: 'updated', mode: 'vector', limit: 5 })).every((h) => h.sessionKey !== 's:a'));
  }));

  test('applies after/before date filters across FTS and vector search and breaks equal-relevance ties toward newer dates', () => withDb(async (db) => {
    seedSession(db, 'home:old', [{ sourceKind: 'session', artifactKind: null, date: '2026-06-10', text: 'My standing desk preference is walnut laminate.' }], { title: 'Office', updatedAt: 1000 });
    seedSession(db, 'home:new', [{ sourceKind: 'session', artifactKind: null, date: '2026-11-15', text: 'My standing desk preference is bamboo butcher block.' }], { title: 'Office', updatedAt: 2000 });
    seedSession(db, 'home:undated', [{ sourceKind: 'session', artifactKind: null, date: '', text: 'My standing desk preference is undecided.', embedding: vec(0.9, 0.1, 0) }], { title: 'Misc', updatedAt: 0, indexedAt: 500 });

    const embedder: Embedder = async () => [Float32Array.from([1, 0, 0])];
    const rrf = await searchArchive(db, embedder, { query: 'standing desk preference', mode: 'rrf', limit: 3 });
    assert.deepEqual([rrf[0]!.sessionKey, rrf[1]!.sessionKey], ['home:new', 'home:old']);
    assert.deepEqual((await searchArchive(db, embedder, { query: 'standing desk', mode: 'fts', before: '2026-08-01' })).map((h) => h.sessionKey), ['home:old']);
    assert.deepEqual((await searchArchive(db, embedder, { query: 'standing desk', mode: 'vector', after: '2026-10-01' })).map((h) => h.sessionKey), ['home:new']);
    assert.equal((await searchArchive(db, embedder, { query: 'standing desk', mode: 'rrf', after: '2026-07-01', before: '2026-10-01' })).length, 0);

    seedSession(db, 'home:exact', [{ sourceKind: 'session', artifactKind: null, date: '2025-01-01', text: 'Quarterly obsidian vault backup script uses restic.', embedding: vec(0, 1, 0) }], { title: 'Exact Match', updatedAt: 500 });
    assert.equal((await searchArchive(db, async () => [Float32Array.from([0, 1, 0])], { query: 'obsidian vault restic', mode: 'rrf', limit: 3 }))[0]!.sessionKey, 'home:exact');
  }));

  test('stats counts toolResultChunks separately and listSessions scopes artifactKinds to artifact chunks only', () => withDb((db) => {
    seedSession(db, 'github:acme/repo#9', [
      { sourceKind: 'artifact', artifactKind: 'pr.review', text: 'PR review body' },
      { sourceKind: 'tool_result', artifactKind: 'bash', text: 'bash output text' },
      { sourceKind: 'tool_result', artifactKind: 'web_search', text: 'search result text' },
    ], { title: 'Tool + Artifact', updatedAt: 5000 });
    const stats = db.stats();
    assert.deepEqual([stats.artifactChunks, stats.toolResultChunks, stats.artifactsByKind], [1, 2, { 'pr.review': 1 }]);
    const sessions = db.listSessions();
    assert.deepEqual([sessions.length, sessions[0]!.artifactKinds, [...sessions[0]!.sourceKinds].sort()], [1, ['pr.review'], ['artifact', 'tool_result']]);
  }));
});
