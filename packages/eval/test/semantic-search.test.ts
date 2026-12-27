import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { afterEach, test } from 'node:test';
import { createModels } from '@earendil-works/pi-ai';
import { cosineSimilarity } from '@quack/memory';
import type { EvalAdapter } from '@quack/sdk';
import { createJsonClient, jsonRes } from '@quack/sdk/testing';
import { validateCaseBody } from '../src/app-validation.ts';
import {
  createLocalEmbedder, extractWebSearchDocsFromCassette, mergeWebSearchDocs, openBlobStore,
  parseWebSearchCorpus, runAgentTrial, startSemanticSearchServer, type ExaSearchResponse,
} from '../src/index.ts';
import type { WebSearchDoc } from '../src/types.ts';
import { createEvalHarness, mkAgentCase, mkMetrics, urlStr } from './helpers.ts';

const h = createEvalHarness();
afterEach(() => h.cleanup());

const SAMPLE_CORPUS: WebSearchDoc[] = [
  { url: 'https://docs.postgres.example/indexing', title: 'PostgreSQL Indexing Strategies', publishedDate: '2026-05-12T00:00:00.000Z', author: 'DB Team', text: 'PostgreSQL supports B-tree, GIN, and GiST indexes for relational and full-text query acceleration.' },
  { url: 'https://security.example/oauth-guide', title: 'OAuth2 Authentication Flows', publishedDate: '2026-03-01', author: 'SecOps', text: 'Service clients authenticate using PKCE authorization codes and rotating refresh credentials.' },
  { url: 'https://cdn.fastedge.example/cache-control', title: 'HTTP Edge Caching Guide', publishedDate: '2025-11-18T12:30:00Z', text: 'Stale-while-revalidate directives keep cached responses fast during origin revalidation.' },
  { url: 'https://notes.notpostgres.example/recipes', title: 'Sourdough Baking Schedule', text: 'Autolyse flour and water before folding starter into the dough overnight.' },
];

const STUB_METRICS = mkMetrics({ wallMs: 10, activeMs: 10, tokens: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 } });

async function startServer(opts: Parameters<typeof startSemanticSearchServer>[0]) {
  const s = await startSemanticSearchServer(opts);
  h.track(() => s.close());
  return s;
}

test('createLocalEmbedder is deterministic, normalized, and captures morphological similarity offline', async () => {
  const embed = createLocalEmbedder();
  const [pg1, pg2, auth1, auth2, dough, empty] = await embed(['postgres index', 'PostgreSQL indexing', 'authenticate user', 'authentication flow', 'sourdough bread', '   ---   ']);
  const [pg1Again] = await embed(['postgres index']);
  assert.deepEqual(pg1, pg1Again);
  assert.ok(Math.abs(cosineSimilarity(pg1!, pg1!) - 1) < 1e-5);
  assert.equal(cosineSimilarity(empty!, pg1!), 0);
  assert.ok(cosineSimilarity(pg1!, pg2!) > cosineSimilarity(pg1!, dough!));
  assert.ok(cosineSimilarity(auth1!, auth2!) > cosineSimilarity(auth1!, dough!));
});

test('startSemanticSearchServer supports FTS5 recall, morphological vector recall, modes, and Exa response shape', async () => {
  const server = await startServer({ docs: SAMPLE_CORPUS });
  assert.equal(server.docCount, 4);
  const client = createJsonClient(server.url);

  const fts = await client.post<ExaSearchResponse>('/search', { query: 'PKCE authorization', numResults: 2, type: 'keyword', contents: { text: { maxCharacters: 45 } } }, { 'x-api-key': 'eval-vcr' });
  const r0 = fts.json.results[0]!;
  assert.deepEqual([fts.status, fts.json.results.length, r0.url, r0.title, r0.author, r0.publishedDate], [200, 1, 'https://security.example/oauth-guide', 'OAuth2 Authentication Flows', 'SecOps', '2026-03-01']);
  assert.ok((r0.text?.length ?? 0) <= 45);

  const sem = await client.post<ExaSearchResponse>('/search', { query: 'postgres', numResults: 2, contents: { text: false } });
  assert.deepEqual([sem.status, sem.json.results[0]!.url, sem.json.results[0]!.text], [200, 'https://docs.postgres.example/indexing', undefined]);

  const contents = await client.post<ExaSearchResponse>('/contents', { urls: ['https://cdn.fastedge.example/cache-control', 'https://missing.example/none'] });
  assert.deepEqual([contents.status, contents.json.results.length, server.queries().length], [200, 1, 3]);
  assert.match(contents.json.results[0]!.text ?? '', /Stale-while-revalidate/);
});

test('startSemanticSearchServer supports true semantic recall via custom OpenAI-compatible embedEndpoint without real network', async () => {
  const seenUrls: string[] = [];
  const server = await startServer({
    docs: [
      { url: 'https://auto.example/ev', title: 'Electric Sedan Review', text: 'Long-range electric car efficiency test.' },
      { url: 'https://health.example/visit', title: 'Primary Care Clinic', text: 'Scheduling an annual doctor appointment.' },
    ],
    embedEndpoint: { baseUrl: 'http://embed.local/v1', model: 'qwen3-embed', apiKey: 'local-tok' },
    embedFetch: async (input, init) => {
      seenUrls.push(urlStr(input));
      const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { input: string[] };
      return jsonRes({
        data: payload.input.map((text, index) => {
          const low = text.toLowerCase();
          return { index, embedding: [low.includes('automobile') || low.includes('car') || low.includes('sedan') ? 1 : 0, low.includes('physician') || low.includes('doctor') || low.includes('clinic') ? 1 : 0, 0.01] };
        }),
      });
    },
  });
  assert.equal((await server.search({ query: 'electric automobile efficiency', numResults: 1, type: 'neural' })).results[0]?.url, 'https://auto.example/ev');
  assert.equal((await server.search({ query: 'annual physician checkup', numResults: 1, type: 'neural' })).results[0]?.url, 'https://health.example/visit');
  assert.ok(seenUrls.every((u) => u === 'http://embed.local/v1/embeddings'));
});

test('startSemanticSearchServer applies domain filtering, date bounds, chunk deduplication, and HTTP error checks', async () => {
  const filler: WebSearchDoc[] = Array.from({ length: 28 }, (_, i) => ({ url: `https://noise.example/post-${i}`, title: `Noise ${i}`, publishedDate: '2026-04-01', text: `General distributed systems notes ${i}.` }));
  const longDoc: WebSearchDoc = { url: 'https://sub.target.example/deep-guide', title: 'Deep Target Guide', publishedDate: '2026-06-15T08:00:00Z', text: `${'Intro filler text. '.repeat(120)}QuackMagicNeedle token lives deep inside section two.` };
  const server = await startServer({ docs: [...SAMPLE_CORPUS, ...filler, longDoc] });

  const domHit = await server.search({ query: 'QuackMagicNeedle', includeDomains: ['target.example'], numResults: 3 });
  assert.deepEqual(domHit.results.map((r) => r.url), ['https://sub.target.example/deep-guide']);
  assert.match(domHit.results[0]!.text ?? '', /QuackMagicNeedle/);

  assert.ok((await server.search({ query: 'sourdough', includeDomains: ['postgres.example'], numResults: 5 })).results.every((r) => !r.url.includes('notpostgres.example')));
  assert.ok((await server.search({ query: 'PostgreSQL', excludeDomains: ['postgres.example'], numResults: 5 })).results.every((r) => new URL(r.url).hostname !== 'docs.postgres.example'));

  const ranged = await server.search({ query: 'guide', startPublishedDate: '2026-01-01T00:00:00Z', endPublishedDate: '2026-05-31', numResults: 10, excludeDomains: ['noise.example'] });
  assert.deepEqual(ranged.results.map((r) => r.url).sort(), ['https://docs.postgres.example/indexing', 'https://security.example/oauth-guide']);

  assert.ok((await server.search({ query: 'C++ AND (OR) NOT "PostgreSQL" foo:bar*', numResults: 2 })).results.length >= 1);
  assert.deepEqual((await server.search({ query: '   ' })).results, []);

  const client = createJsonClient(server.url);
  assert.equal((await client.get('/search')).status, 405);
  assert.equal((await client.post('/unknown', {})).status, 404);
  assert.equal((await client.post('/search', '{bad json')).status, 400);
  assert.equal((await client.post('/search', { numResults: 2 })).status, 400);
});

test('multi-host includeDomains expands past multi-chunk POOL_SIZE exhaustion even when doc count <= 25, and mismatched embeddings throw', async () => {
  const multiChunkFillers: WebSearchDoc[] = Array.from({ length: 20 }, (_, i) => ({
    url: `https://filler.example/doc-${i}`, title: `Quantum Routing Benchmark ${i}`,
    text: `${'quantum routing latency benchmark throughput '.repeat(45)}section ${i} ${'quantum routing latency benchmark '.repeat(45)}`,
  }));
  const targets: WebSearchDoc[] = [
    { url: 'https://a.example/note', title: 'Alpha Note', text: 'Overview of routing notes for cluster A.' },
    { url: 'https://b.example/note', title: 'Beta Note', text: 'Overview of routing notes for cluster B.' },
  ];
  const server = await startServer({ docs: [...multiChunkFillers, ...targets] });
  assert.equal(server.docCount, 22);
  const out = await server.search({ query: 'quantum routing latency benchmark', includeDomains: ['a.example', 'b.example'], numResults: 5 });
  assert.deepEqual(out.results.map((r) => r.url).sort(), ['https://a.example/note', 'https://b.example/note']);

  await assert.rejects(() => startSemanticSearchServer({ docs: targets, embedder: async () => [Float32Array.from([1, 0])] }), /returned 1 vectors for 2 chunks/);
});

test('extractWebSearchDocsFromCassette parses UTF-8 & base64 Exa entries, enriches from plain GETs, and skips non-Exa cassettes', () => {
  const b64Payload = Buffer.from(JSON.stringify({ results: [{ title: 'B64 Hit', url: 'https://b64.example/page', text: 'short snippet', publishedDate: '2026-04-10' }] })).toString('base64');
  const docs = extractWebSearchDocsFromCassette({
    version: 1,
    entries: [
      { method: 'POST', url: 'https://api.exa.ai/search?q=postgres', status: 200, contentType: 'application/json', body: JSON.stringify({ results: [{ title: 'PG', url: 'https://pg.example/1', text: 'short' }] }) },
      { method: 'POST', url: 'https://api.exa.ai/search', status: 200, contentType: 'application/json', encoding: 'base64', body: b64Payload },
      { method: 'GET', url: 'https://pg.example/1', status: 200, contentType: 'text/plain; charset=utf-8', body: 'Much longer full page text for PostgreSQL indexing benchmark.' },
      { method: 'GET', url: 'https://sleeper.example/players', status: 200, contentType: 'application/json', body: '{"players":[]}' },
    ],
  });
  assert.equal(docs.length, 2);
  assert.match(docs.find((d) => d.url === 'https://pg.example/1')?.text ?? '', /Much longer full page text/);
  assert.equal(docs.find((d) => d.url === 'https://b64.example/page')?.publishedDate, '2026-04-10');
  assert.deepEqual(extractWebSearchDocsFromCassette({ version: 1, entries: [{ method: 'GET', url: 'https://api.sleeper.app/v1/state/nfl', status: 200, contentType: 'application/json', body: '{}' }] }), []);

  assert.equal(parseWebSearchCorpus(JSON.stringify({ docs: SAMPLE_CORPUS })).length, 4);
  assert.deepEqual(
    mergeWebSearchDocs([{ url: 'https://a.example/1', title: 'Old', text: 'old text' }], [{ url: 'https://a.example/1', title: 'New', text: 'new text', author: 'Alice' }]),
    [{ url: 'https://a.example/1', title: 'New', text: 'new text', publishedDate: undefined, author: 'Alice' }],
  );
});

test('runAgentTrial wires semantic web_search double from fixture corpus, corpusBlob, and Exa VCR cassettes offline', async () => {
  const blobs = openBlobStore();
  const store = h.store();
  const corpusBlob = blobs.put(JSON.stringify({ docs: SAMPLE_CORPUS }));
  const blobCase = mkAgentCase('ws-1', { agentKind: 'researcher', inputs: ['Compare indexing'], fixture: { docs: {}, webSearch: { corpusBlob } } });

  const ds = store.createDataset({ name: 'ws-ds', track: 'agent' });
  store.addDraftCase({ datasetId: ds.id, id: 'ws-1', track: 'agent', title: 'WS 1', body: blobCase.body, provenance: blobCase.provenance });
  assert.ok(store.referencedBlobs().has(corpusBlob));

  const runWsTrial = (evalCase: ReturnType<typeof mkAgentCase>, networkMode: 'strict-offline' | 'live' | 'record', extra: Record<string, unknown>, runId: string, fn: (ctx: { env: Record<string, string>; sessionKey: string }) => Promise<void>) =>
    runAgentTrial(evalCase, { track: 'agent', agent: 'researcher' }, { networkMode }, { track: 'agent' }, {
      adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(), rateOf: () => undefined, agentsDir: tmpdir(),
      ...extra,
      executeTrial: async (ctx) => (await fn(ctx), { sessionKey: ctx.sessionKey, delivered: [], verdict: null, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true, metrics: STUB_METRICS }),
    }, { runId, repeatIndex: 0 });

  await runWsTrial(blobCase, 'strict-offline', {}, 'run-ws-blob', async (ctx) => {
    assert.ok(ctx.env.QUACK_EXA_URL && !ctx.env.QUACK_EXA_URL.includes('/__svc/exa'));
    assert.equal(ctx.env.QUACK_EXA_API_KEY, 'eval-vcr');
    const s = await createJsonClient(ctx.env.QUACK_EXA_URL).post<ExaSearchResponse>('/search', { query: 'postgres', numResults: 2 });
    assert.deepEqual([s.status, s.json.results[0]?.url], [200, 'https://docs.postgres.example/indexing']);
    const f = await fetch(`${ctx.env.QUACK_EVAL_FETCH_PROXY}?url=${encodeURIComponent('https://docs.postgres.example/indexing')}`);
    assert.equal(f.status, 200);
    assert.match(await f.text(), /B-tree, GIN, and GiST/);
  });

  const exaCassetteBlob = blobs.put(JSON.stringify({
    version: 1,
    entries: [{ method: 'POST', url: 'https://api.exa.ai/search?q=original+exact+query', status: 200, contentType: 'application/json', body: JSON.stringify({ results: [SAMPLE_CORPUS[1], SAMPLE_CORPUS[2]] }) }],
  }));
  const cassetteCase = mkAgentCase('ws-2', { agentKind: 'researcher', inputs: ['Auth'], fixture: { docs: {}, httpCassetteBlob: exaCassetteBlob } });
  await runWsTrial(cassetteCase, 'strict-offline', {}, 'run-ws-vcr', async (ctx) => {
    assert.ok(ctx.env.QUACK_EXA_URL && !ctx.env.QUACK_EXA_URL.includes('/__svc/exa'));
    const s = await createJsonClient(ctx.env.QUACK_EXA_URL).post<ExaSearchResponse>('/search', { query: 'refresh credential PKCE auth', numResults: 1 });
    assert.deepEqual([s.status, s.json.results[0]?.url], [200, 'https://security.example/oauth-guide']);
    const f = await fetch(`${ctx.env.QUACK_EVAL_FETCH_PROXY}?url=${encodeURIComponent('https://security.example/oauth-guide')}`);
    assert.equal(f.status, 200);
    assert.match(await f.text(), /PKCE authorization codes/);
  });

  for (const networkMode of ['live', 'record'] as const) {
    await runWsTrial(blobCase, networkMode, { hostEnv: { QUACK_EXA_API_KEY: 'real-key' } }, `run-ws-${networkMode}`, async (ctx) => {
      if (networkMode === 'live') assert.equal(ctx.env.QUACK_EXA_URL, undefined);
      else assert.ok(ctx.env.QUACK_EXA_URL?.includes('/__svc/exa'));
      assert.equal(ctx.env.QUACK_EXA_API_KEY, 'real-key');
    });
  }

  let embedCalls = 0;
  const inlineCase = mkAgentCase('ws-3', { agentKind: 'researcher', inputs: ['Search'], fixture: { docs: {}, webSearch: { docs: SAMPLE_CORPUS.slice(0, 2) } } });
  await runWsTrial(inlineCase, 'strict-offline', {
    deployment: { providers: { local: { baseUrl: 'http://embed.local/v1' } } }, embedProvider: 'local', embedModel: 'qwen3-embed',
    embedFetch: async (_url: unknown, init?: RequestInit) => {
      embedCalls++;
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { input: string[] };
      return jsonRes({ data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0] })) });
    },
  }, 'run-ws-embed', async (ctx) => {
    const s = await createJsonClient(ctx.env.QUACK_EXA_URL).post<ExaSearchResponse>('/search', { query: 'PostgreSQL', numResults: 1 });
    assert.deepEqual([s.status, s.json.results[0]?.url], [200, 'https://docs.postgres.example/indexing']);
  });
  assert.ok(embedCalls >= 2);

  const emptyServer = await startServer({ docs: [] });
  assert.deepEqual((await emptyServer.search({ query: 'anything' })).results, []);
  assert.deepEqual((await createJsonClient(emptyServer.url).post<ExaSearchResponse>('/contents', { urls: ['https://a.example'] })).json.results, []);

  validateCaseBody('agent', blobCase.body);
  for (const bad of [{ webSearch: 'bad' }, { webSearch: { docs: [{ url: 'https://a.example' }] } }, { webSearch: { corpusBlob: '   ' } }]) {
    assert.throws(() => validateCaseBody('agent', { agentKind: 'researcher', inputs: [], fixture: { docs: {}, ...bad } }));
  }

  let doubleClosed = false;
  const failingDoubleAdapter: EvalAdapter = { kind: 'test.double', services: { 'test.pin': async () => ({ env: { TEST_DOUBLE: '1' }, captured: [], close: async () => { doubleClosed = true; } }) } };
  const failingCase = mkAgentCase('ws-fail', { agentKind: 'researcher', inputs: ['Search'], fixture: { docs: { 'test.pin': { ok: true } }, webSearch: { docs: SAMPLE_CORPUS.slice(0, 1) } } });
  await assert.rejects(() => runWsTrial(failingCase, 'strict-offline', {
    adapters: [failingDoubleAdapter],
    webSearchEmbedder: async () => { throw new Error('embedder boom'); },
  }, 'run-ws-fail', async () => { throw new Error('should not execute trial'); }), /embedder boom/);
  assert.equal(doubleClosed, true);
});
