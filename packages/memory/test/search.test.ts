import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), auth: headers.get('authorization'), count: body.input.length });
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
});
