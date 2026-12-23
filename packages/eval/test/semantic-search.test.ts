import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { createModels } from '@earendil-works/pi-ai';
import { cosineSimilarity } from '@quack/memory';
import type { EvalAdapter } from '@quack/sdk';
import { validateCaseBody } from '../src/app-validation.ts';
import {
  createLocalEmbedder,
  extractWebSearchDocsFromCassette,
  mergeWebSearchDocs,
  openBlobStore,
  openEvalStore,
  parseWebSearchCorpus,
  runAgentTrial,
  startSemanticSearchServer,
  type ExaSearchResponse,
} from '../src/index.ts';
import type { EvalCase, WebSearchDoc } from '../src/types.ts';
import type { VcrCassette } from '../src/vcr.ts';

const SAMPLE_CORPUS: WebSearchDoc[] = [
  {
    url: 'https://docs.postgres.example/indexing',
    title: 'PostgreSQL Indexing Strategies',
    publishedDate: '2026-05-12T00:00:00.000Z',
    author: 'DB Team',
    text: 'PostgreSQL supports B-tree, GIN, and GiST indexes for relational and full-text query acceleration.',
  },
  {
    url: 'https://security.example/oauth-guide',
    title: 'OAuth2 Authentication Flows',
    publishedDate: '2026-03-01',
    author: 'SecOps',
    text: 'Service clients authenticate using PKCE authorization codes and rotating refresh credentials.',
  },
  {
    url: 'https://cdn.fastedge.example/cache-control',
    title: 'HTTP Edge Caching Guide',
    publishedDate: '2025-11-18T12:30:00Z',
    text: 'Stale-while-revalidate directives keep cached responses fast during origin revalidation.',
  },
  {
    url: 'https://notes.notpostgres.example/recipes',
    title: 'Sourdough Baking Schedule',
    text: 'Autolyse flour and water before folding starter into the dough overnight.',
  },
];

const STUB_METRICS = {
  wallMs: 10, queueWaitMs: 0, activeMs: 10, judgeMs: 0, turns: 1, revisions: 0,
  requestsByModel: {}, tokens: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 }, estimatedCostUsd: 0,
};

test('createLocalEmbedder is deterministic, normalized, and captures morphological similarity offline', async () => {
  const embed = createLocalEmbedder();
  const [pg1, pg2, auth1, auth2, dough, empty] = await embed([
    'postgres index',
    'PostgreSQL indexing',
    'authenticate user',
    'authentication flow',
    'sourdough bread',
    '   ---   ',
  ]);
  const [pg1Again] = await embed(['postgres index']);
  assert.deepEqual(pg1, pg1Again, 'local embedder must be deterministic');
  assert.ok(Math.abs(cosineSimilarity(pg1!, pg1!) - 1) < 1e-5, 'non-empty vectors are unit normalized');
  assert.equal(cosineSimilarity(empty!, pg1!), 0, 'empty text yields a zero vector');
  assert.ok(cosineSimilarity(pg1!, pg2!) > cosineSimilarity(pg1!, dough!), 'morphological variants score above unrelated text');
  assert.ok(cosineSimilarity(auth1!, auth2!) > cosineSimilarity(auth1!, dough!), 'inflected forms share char n-gram overlap');
});

test('startSemanticSearchServer supports FTS5 recall, morphological vector recall, modes, and Exa response shape', async () => {
  const server = await startSemanticSearchServer({ docs: SAMPLE_CORPUS });
  try {
    assert.equal(server.docCount, 4);

    // Exact keyword FTS5 recall via HTTP POST /search.
    const ftsRes = await fetch(`${server.url}/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'eval-vcr' },
      body: JSON.stringify({ query: 'PKCE authorization', numResults: 2, type: 'keyword', contents: { text: { maxCharacters: 45 } } }),
    });
    assert.equal(ftsRes.status, 200);
    const ftsBody = (await ftsRes.json()) as ExaSearchResponse;
    assert.equal(ftsBody.results.length, 1);
    assert.equal(ftsBody.results[0]!.url, 'https://security.example/oauth-guide');
    assert.equal(ftsBody.results[0]!.title, 'OAuth2 Authentication Flows');
    assert.equal(ftsBody.results[0]!.author, 'SecOps');
    assert.equal(ftsBody.results[0]!.publishedDate, '2026-03-01');
    assert.ok((ftsBody.results[0]!.text?.length ?? 0) <= 45, 'respects contents.text.maxCharacters');

    // Morphological query where exact FTS5 fails ("postgres" vs "PostgreSQL", "cached" vs "caching"): hybrid RRF vector recall finds it.
    const semRes = await fetch(`${server.url}/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'postgres', numResults: 2, contents: { text: false } }),
    });
    assert.equal(semRes.status, 200);
    const semBody = (await semRes.json()) as ExaSearchResponse;
    assert.equal(semBody.results[0]!.url, 'https://docs.postgres.example/indexing');
    assert.equal(semBody.results[0]!.text, undefined, 'omits text when contents.text is false');

    // POST /contents hydrates full text for requested URLs.
    const contentsRes = await fetch(`${server.url}/contents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ urls: ['https://cdn.fastedge.example/cache-control', 'https://missing.example/none'] }),
    });
    assert.equal(contentsRes.status, 200);
    const contentsBody = (await contentsRes.json()) as ExaSearchResponse;
    assert.equal(contentsBody.results.length, 1);
    assert.match(contentsBody.results[0]!.text ?? '', /Stale-while-revalidate/);
    assert.equal(server.queries().length, 3);
  } finally {
    await server.close();
  }
});

test('startSemanticSearchServer supports true semantic recall via custom OpenAI-compatible embedEndpoint without real network', async () => {
  const seenUrls: string[] = [];
  const embedFetch: typeof fetch = async (input, init) => {
    seenUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { input: string[] };
    const data = payload.input.map((text, index) => {
      const low = text.toLowerCase();
      // Map synonyms ("automobile" <-> "car", "physician" <-> "doctor") to the same semantic axis.
      const vehicle = low.includes('automobile') || low.includes('car') || low.includes('sedan') ? 1 : 0;
      const medical = low.includes('physician') || low.includes('doctor') || low.includes('clinic') ? 1 : 0;
      return { index, embedding: [vehicle, medical, 0.01] };
    });
    return new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const server = await startSemanticSearchServer({
    docs: [
      { url: 'https://auto.example/ev', title: 'Electric Sedan Review', text: 'Long-range electric car efficiency test.' },
      { url: 'https://health.example/visit', title: 'Primary Care Clinic', text: 'Scheduling an annual doctor appointment.' },
    ],
    embedEndpoint: { baseUrl: 'http://embed.local/v1', model: 'qwen3-embed', apiKey: 'local-tok' },
    embedFetch,
  });
  try {
    const hit = await server.search({ query: 'electric automobile efficiency', numResults: 1, type: 'neural' });
    assert.equal(hit.results[0]?.url, 'https://auto.example/ev');
    const med = await server.search({ query: 'annual physician checkup', numResults: 1, type: 'neural' });
    assert.equal(med.results[0]?.url, 'https://health.example/visit');
    assert.ok(seenUrls.every((u) => u === 'http://embed.local/v1/embeddings'));
  } finally {
    await server.close();
  }
});

test('startSemanticSearchServer applies domain filtering, date bounds, chunk deduplication, and HTTP error checks', async () => {
  const filler: WebSearchDoc[] = Array.from({ length: 28 }, (_, i) => ({
    url: `https://noise.example/post-${i}`,
    title: `Noise ${i}`,
    publishedDate: '2026-04-01',
    text: `General distributed systems notes ${i}.`,
  }));
  const longDoc: WebSearchDoc = {
    url: 'https://sub.target.example/deep-guide',
    title: 'Deep Target Guide',
    publishedDate: '2026-06-15T08:00:00Z',
    text: `${'Intro filler text. '.repeat(120)}QuackMagicNeedle token lives deep inside section two.`,
  };
  const server = await startSemanticSearchServer({ docs: [...SAMPLE_CORPUS, ...filler, longDoc] });
  try {
    // Subdomain includeDomains finds doc even when >25 corpus docs exist and does not match notpostgres.example.
    const domHit = await server.search({ query: 'QuackMagicNeedle', includeDomains: ['target.example'], numResults: 3 });
    assert.deepEqual(domHit.results.map((r) => r.url), ['https://sub.target.example/deep-guide']);
    assert.match(domHit.results[0]!.text ?? '', /QuackMagicNeedle/, 'returns matched passage from deep chunk');

    const suffixCheck = await server.search({ query: 'sourdough', includeDomains: ['postgres.example'], numResults: 5 });
    assert.ok(suffixCheck.results.every((r) => !r.url.includes('notpostgres.example')), 'domain filter rejects partial suffix');

    const excluded = await server.search({ query: 'PostgreSQL', excludeDomains: ['postgres.example'], numResults: 5 });
    assert.ok(excluded.results.every((r) => new URL(r.url).hostname !== 'docs.postgres.example'));

    // Date bounds filter ISO & YYYY-MM-DD dates and exclude undated docs.
    const ranged = await server.search({
      query: 'guide',
      startPublishedDate: '2026-01-01T00:00:00Z',
      endPublishedDate: '2026-05-31',
      numResults: 10,
      excludeDomains: ['noise.example'],
    });
    assert.deepEqual(ranged.results.map((r) => r.url).sort(), [
      'https://docs.postgres.example/indexing',
      'https://security.example/oauth-guide',
    ]);

    // Special characters and empty queries never throw.
    const special = await server.search({ query: 'C++ AND (OR) NOT "PostgreSQL" foo:bar*', numResults: 2 });
    assert.ok(special.results.length >= 1);
    assert.deepEqual((await server.search({ query: '   ' })).results, []);

    // HTTP error codes.
    assert.equal((await fetch(`${server.url}/search`, { method: 'GET' })).status, 405);
    assert.equal((await fetch(`${server.url}/unknown`, { method: 'POST', body: '{}' })).status, 404);
    assert.equal((await fetch(`${server.url}/search`, { method: 'POST', body: '{bad json' })).status, 400);
    assert.equal((await fetch(`${server.url}/search`, { method: 'POST', body: JSON.stringify({ numResults: 2 }) })).status, 400);
  } finally {
    await server.close();
  }
});

test('multi-host includeDomains expands past multi-chunk POOL_SIZE exhaustion even when doc count <= 25, and mismatched embeddings throw', async () => {
  // 20 filler docs x 3 chunks = 60 chunks saturating searchArchive's POOL_SIZE=40 before the 2 target hosts.
  const multiChunkFillers: WebSearchDoc[] = Array.from({ length: 20 }, (_, i) => ({
    url: `https://filler.example/doc-${i}`,
    title: `Quantum Routing Benchmark ${i}`,
    text: `${'quantum routing latency benchmark throughput '.repeat(45)}section ${i} ${'quantum routing latency benchmark '.repeat(45)}`,
  }));
  const targets: WebSearchDoc[] = [
    { url: 'https://a.example/note', title: 'Alpha Note', text: 'Overview of routing notes for cluster A.' },
    { url: 'https://b.example/note', title: 'Beta Note', text: 'Overview of routing notes for cluster B.' },
  ];
  const server = await startSemanticSearchServer({ docs: [...multiChunkFillers, ...targets] });
  try {
    assert.equal(server.docCount, 22);
    const out = await server.search({
      query: 'quantum routing latency benchmark',
      includeDomains: ['a.example', 'b.example'],
      numResults: 5,
    });
    assert.deepEqual(out.results.map((r) => r.url).sort(), ['https://a.example/note', 'https://b.example/note']);
  } finally {
    await server.close();
  }

  // Embedder returning fewer vectors than chunks fails fast instead of silently padding.
  await assert.rejects(
    () => startSemanticSearchServer({
      docs: targets,
      embedder: async () => [Float32Array.from([1, 0])],
    }),
    /returned 1 vectors for 2 chunks/,
  );
});

test('extractWebSearchDocsFromCassette parses UTF-8 & base64 Exa entries, enriches from plain GETs, and skips non-Exa cassettes', () => {
  const b64Payload = Buffer.from(JSON.stringify({
    results: [{ title: 'B64 Hit', url: 'https://b64.example/page', text: 'short snippet', publishedDate: '2026-04-10' }],
  })).toString('base64');
  const cassette: VcrCassette = {
    version: 1,
    entries: [
      {
        method: 'POST',
        url: 'https://api.exa.ai/search?q=postgres',
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ results: [{ title: 'PG', url: 'https://pg.example/1', text: 'short' }] }),
      },
      {
        method: 'POST',
        url: 'https://api.exa.ai/search',
        status: 200,
        contentType: 'application/json',
        encoding: 'base64',
        body: b64Payload,
      },
      {
        method: 'GET',
        url: 'https://pg.example/1',
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: 'Much longer full page text for PostgreSQL indexing benchmark.',
      },
      {
        method: 'GET',
        url: 'https://sleeper.example/players',
        status: 200,
        contentType: 'application/json',
        body: '{"players":[]}',
      },
    ],
  };
  const docs = extractWebSearchDocsFromCassette(cassette);
  assert.equal(docs.length, 2);
  const pg = docs.find((d) => d.url === 'https://pg.example/1');
  assert.match(pg?.text ?? '', /Much longer full page text/);
  assert.equal(docs.find((d) => d.url === 'https://b64.example/page')?.publishedDate, '2026-04-10');

  // Non-Exa GET-only cassette yields an empty corpus.
  const nonExa = extractWebSearchDocsFromCassette({
    version: 1,
    entries: [{ method: 'GET', url: 'https://api.sleeper.app/v1/state/nfl', status: 200, contentType: 'application/json', body: '{}' }],
  });
  assert.deepEqual(nonExa, []);

  // parseWebSearchCorpus & mergeWebSearchDocs handle both array and wrapped object forms.
  assert.equal(parseWebSearchCorpus(JSON.stringify({ docs: SAMPLE_CORPUS })).length, 4);
  const merged = mergeWebSearchDocs(
    [{ url: 'https://a.example/1', title: 'Old', text: 'old text' }],
    [{ url: 'https://a.example/1', title: 'New', text: 'new text', author: 'Alice' }],
  );
  assert.deepEqual(merged, [{ url: 'https://a.example/1', title: 'New', text: 'new text', publishedDate: undefined, author: 'Alice' }]);
});

test('runAgentTrial wires semantic web_search double from fixture corpus, corpusBlob, and Exa VCR cassettes offline', async () => {
  const blobs = openBlobStore();
  const store = openEvalStore(':memory:');
  try {
    const corpusBlob = blobs.put(JSON.stringify({ docs: SAMPLE_CORPUS }));
    const blobCase: EvalCase = {
      hash: 'h-ws-1', id: 'ws-1', datasetId: 'ds-ws', track: 'agent', title: 'Web search blob case', tags: [], labels: {},
      provenance: { capturedAt: '2026-12-01T00:00:00Z' }, draft: false, createdAt: '2026-12-01T00:00:00Z',
      body: { agentKind: 'researcher', inputs: ['Compare indexing'], fixture: { docs: {}, webSearch: { corpusBlob } } },
    };

    // Confirm blob GC retains webSearch.corpusBlob.
    const ds = store.createDataset({ name: 'ws-ds', track: 'agent' });
    store.addDraftCase({ datasetId: ds.id, id: 'ws-1', track: 'agent', title: 'WS 1', body: blobCase.body, provenance: blobCase.provenance });
    assert.ok(store.referencedBlobs().has(corpusBlob), 'referencedBlobs retains webSearch.corpusBlob');

    await runAgentTrial(
      blobCase, { track: 'agent', agent: 'researcher' }, { networkMode: 'strict-offline' }, { track: 'agent' },
      {
        adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(),
        rateOf: () => undefined, agentsDir: tmpdir(),
        executeTrial: async (ctx) => {
          assert.ok(ctx.env.QUACK_EXA_URL && !ctx.env.QUACK_EXA_URL.includes('/__svc/exa'), 'points QUACK_EXA_URL at semantic search server');
          assert.equal(ctx.env.QUACK_EXA_API_KEY, 'eval-vcr');
          const sRes = await fetch(`${ctx.env.QUACK_EXA_URL}/search`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: 'postgres', numResults: 2 }),
          });
          assert.equal(sRes.status, 200);
          const body = (await sRes.json()) as ExaSearchResponse;
          assert.equal(body.results[0]?.url, 'https://docs.postgres.example/indexing');

          // Corpus URLs are also seeded into the offline VCR fetch proxy so web_fetch succeeds offline.
          const fRes = await fetch(`${ctx.env.QUACK_EVAL_FETCH_PROXY}?url=${encodeURIComponent('https://docs.postgres.example/indexing')}`);
          assert.equal(fRes.status, 200);
          assert.match(await fRes.text(), /B-tree, GIN, and GiST/);
          return { sessionKey: ctx.sessionKey, delivered: [], verdict: null, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true, metrics: STUB_METRICS };
        },
      },
      { runId: 'run-ws-blob', repeatIndex: 0 },
    );

    // Cassette with recorded Exa responses automatically enables semantic recall for rephrased queries.
    const exaCassetteBlob = blobs.put(JSON.stringify({
      version: 1,
      entries: [{
        method: 'POST',
        url: 'https://api.exa.ai/search?q=original+exact+query',
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ results: [SAMPLE_CORPUS[1], SAMPLE_CORPUS[2]] }),
      }],
    }));
    const cassetteCase: EvalCase = {
      hash: 'h-ws-2', id: 'ws-2', datasetId: 'ds-ws', track: 'agent', title: 'VCR-seeded semantic search', tags: [], labels: {},
      provenance: { capturedAt: '2026-12-01T00:00:00Z' }, draft: false, createdAt: '2026-12-01T00:00:00Z',
      body: { agentKind: 'researcher', inputs: ['Auth'], fixture: { docs: {}, httpCassetteBlob: exaCassetteBlob } },
    };
    await runAgentTrial(
      cassetteCase, { track: 'agent', agent: 'researcher' }, { networkMode: 'strict-offline' }, { track: 'agent' },
      {
        adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(),
        rateOf: () => undefined, agentsDir: tmpdir(),
        executeTrial: async (ctx) => {
          assert.ok(ctx.env.QUACK_EXA_URL && !ctx.env.QUACK_EXA_URL.includes('/__svc/exa'));
          // Rephrased query that would 599 in raw VCR succeeds via semantic search.
          const sRes = await fetch(`${ctx.env.QUACK_EXA_URL}/search`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: 'refresh credential PKCE auth', numResults: 1 }),
          });
          assert.equal(sRes.status, 200);
          const body = (await sRes.json()) as ExaSearchResponse;
          assert.equal(body.results[0]?.url, 'https://security.example/oauth-guide');
          // Cassette-derived search hits are also seeded into the VCR fetch proxy for offline web_fetch.
          const fRes = await fetch(`${ctx.env.QUACK_EVAL_FETCH_PROXY}?url=${encodeURIComponent('https://security.example/oauth-guide')}`);
          assert.equal(fRes.status, 200);
          assert.match(await fRes.text(), /PKCE authorization codes/);
          return { sessionKey: ctx.sessionKey, delivered: [], verdict: null, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true, metrics: STUB_METRICS };
        },
      },
      { runId: 'run-ws-vcr', repeatIndex: 0 },
    );

    // Live and record modes preserve existing VCR/live behavior even when fixture.webSearch is present.
    for (const networkMode of ['live', 'record'] as const) {
      await runAgentTrial(
        blobCase, { track: 'agent', agent: 'researcher' }, { networkMode }, { track: 'agent' },
        {
          adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(),
          rateOf: () => undefined, agentsDir: tmpdir(), hostEnv: { QUACK_EXA_API_KEY: 'real-key' },
          executeTrial: async (ctx) => {
            if (networkMode === 'live') assert.equal(ctx.env.QUACK_EXA_URL, undefined);
            else assert.ok(ctx.env.QUACK_EXA_URL?.includes('/__svc/exa'));
            assert.equal(ctx.env.QUACK_EXA_API_KEY, 'real-key');
            return { sessionKey: ctx.sessionKey, delivered: [], verdict: null, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true, metrics: STUB_METRICS };
          },
        },
        { runId: `run-ws-${networkMode}`, repeatIndex: 0 },
      );
    }

    // Configured embedProvider + embedModel routes through resolveEmbedEndpoint + createEmbedder.
    let embedCalls = 0;
    const inlineCase: EvalCase = {
      hash: 'h-ws-3', id: 'ws-3', datasetId: 'ds-ws', track: 'agent', title: 'Local embed provider', tags: [], labels: {},
      provenance: { capturedAt: '2026-12-01T00:00:00Z' }, draft: false, createdAt: '2026-12-01T00:00:00Z',
      body: { agentKind: 'researcher', inputs: ['Search'], fixture: { docs: {}, webSearch: { docs: SAMPLE_CORPUS.slice(0, 2) } } },
    };
    await runAgentTrial(
      inlineCase, { track: 'agent', agent: 'researcher' }, { networkMode: 'strict-offline' }, { track: 'agent' },
      {
        adapters: [], blobs, models: createModels(), rateOf: () => undefined, agentsDir: tmpdir(),
        deployment: { providers: { local: { baseUrl: 'http://embed.local/v1' } } } as never,
        embedProvider: 'local',
        embedModel: 'qwen3-embed',
        embedFetch: async (_url, init) => {
          embedCalls++;
          const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { input: string[] };
          return new Response(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        },
        executeTrial: async (ctx) => {
          const res = await fetch(`${ctx.env.QUACK_EXA_URL}/search`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: 'PostgreSQL', numResults: 1 }),
          });
          assert.equal(res.status, 200);
          const body = (await res.json()) as ExaSearchResponse;
          assert.equal(body.results[0]?.url, 'https://docs.postgres.example/indexing');
          return { sessionKey: ctx.sessionKey, delivered: [], verdict: null, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true, metrics: STUB_METRICS };
        },
      },
      { runId: 'run-ws-embed', repeatIndex: 0 },
    );
    assert.ok(embedCalls >= 2, 'embedProvider indexed docs and embedded query via injectable embedFetch');

    // Empty explicit corpus starts semantic server and returns empty results instead of 599.
    const emptyServer = await startSemanticSearchServer({ docs: [] });
    try {
      assert.deepEqual((await emptyServer.search({ query: 'anything' })).results, []);
      const emptyContents = await fetch(`${emptyServer.url}/contents`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ urls: ['https://a.example'] }),
      });
      assert.deepEqual(((await emptyContents.json()) as ExaSearchResponse).results, []);
    } finally {
      await emptyServer.close();
    }

    // validateCaseBody accepts valid webSearch fixtures and rejects malformed ones.
    validateCaseBody('agent', blobCase.body);
    assert.throws(() => validateCaseBody('agent', { agentKind: 'researcher', inputs: [], fixture: { docs: {}, webSearch: 'bad' } }));
    assert.throws(() => validateCaseBody('agent', { agentKind: 'researcher', inputs: [], fixture: { docs: {}, webSearch: { docs: [{ url: 'https://a.example' }] } } }));
    assert.throws(() => validateCaseBody('agent', { agentKind: 'researcher', inputs: [], fixture: { docs: {}, webSearch: { corpusBlob: '   ' } } }));

    // If semantic search startup fails, already-started VCR and adapter doubles are closed cleanly with no leaks.
    let doubleClosed = false;
    const failingDoubleAdapter: EvalAdapter = {
      kind: 'test.double',
      services: {
        'test.pin': async () => ({ env: { TEST_DOUBLE: '1' }, captured: [], close: async () => { doubleClosed = true; } }),
      },
    };
    const failingCase: EvalCase = {
      hash: 'h-ws-fail', id: 'ws-fail', datasetId: 'ds-ws', track: 'agent', title: 'Embedder startup failure', tags: [], labels: {},
      provenance: { capturedAt: '2026-12-01T00:00:00Z' }, draft: false, createdAt: '2026-12-01T00:00:00Z',
      body: { agentKind: 'researcher', inputs: ['Search'], fixture: { docs: { 'test.pin': { ok: true } }, webSearch: { docs: SAMPLE_CORPUS.slice(0, 1) } } },
    };
    await assert.rejects(
      () => runAgentTrial(
        failingCase, { track: 'agent', agent: 'researcher' }, { networkMode: 'strict-offline' }, { track: 'agent' },
        {
          adapters: [failingDoubleAdapter], blobs, deployment: { providers: {} } as never, models: createModels(),
          rateOf: () => undefined, agentsDir: tmpdir(),
          webSearchEmbedder: async () => { throw new Error('embedder boom'); },
          executeTrial: async () => { throw new Error('should not execute trial'); },
        },
        { runId: 'run-ws-fail', repeatIndex: 0 },
      ),
      /embedder boom/,
    );
    assert.equal(doubleClosed, true, 'started adapter doubles are closed when semantic search startup fails');
  } finally {
    store.close();
  }
});
