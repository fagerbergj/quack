import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createEmbedder, openMemoryDb, searchArchive, toEmbeddingBlob, type ChunkInput, type Embedder, type EmbedEndpoint, type MemoryDb, type SearchHit, type SearchMode } from '@quack/memory';
import { HttpError, isPlainObject, serviceHttp, tooLarge } from '@quack/sdk';
import type { WebSearchDoc } from './types.ts';
import type { VcrCassette, VcrEntry } from './vcr.ts';

const DEFAULT_LOCAL_DIMS = 384;
const DEFAULT_NUM_RESULTS = 8;
const MAX_NUM_RESULTS = 25;
const DEFAULT_TEXT_CHARS = 400;
const MAX_CHUNK_CHARS = 1500;
const CHUNK_OVERLAP_CHARS = 150;
const http = serviceHttp({ maxBody: 1_048_576 });

export type ExaTextOptions = boolean | { maxCharacters?: number };
export type ExaSearchRequest = {
  query: string; numResults?: number; type?: 'auto' | 'neural' | 'keyword' | 'hybrid';
  includeDomains?: string[]; excludeDomains?: string[]; startPublishedDate?: string; endPublishedDate?: string;
  contents?: { text?: ExaTextOptions }; text?: ExaTextOptions;
};
export type ExaSearchResult = { id: string; url: string; title: string; publishedDate?: string; author?: string; text?: string; score?: number };
export type ExaSearchResponse = { results: ExaSearchResult[] };
export type ExaContentsRequest = { urls?: string[]; ids?: string[]; text?: ExaTextOptions };
export type SemanticSearchQueryLog = { endpoint: '/search' | '/contents'; query?: string; urls?: string[]; returnedUrls: string[] };
export type SemanticSearchOptions = { docs: readonly WebSearchDoc[]; embedder?: Embedder; embedEndpoint?: EmbedEndpoint; embedFetch?: typeof fetch };
export type SemanticSearchServer = { url: string; docCount: number; queries: () => SemanticSearchQueryLog[]; search: (req: ExaSearchRequest) => Promise<ExaSearchResponse>; close: () => Promise<void> };

function fnv1a(text: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

function addFeature(vec: Float32Array, feature: string, weight: number): void {
  const bucket = fnv1a(feature, 0x811c9dc5) % vec.length;
  vec[bucket] = vec[bucket]! + ((fnv1a(feature, 0x9e3779b9) & 1) === 0 ? 1 : -1) * weight;
}

function embedLocally(text: string, dims: number): Float32Array {
  const vec = new Float32Array(dims);
  const words = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return vec;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    addFeature(vec, `w:${w}`, 2.0);
    if (w.length >= 5) addFeature(vec, `p:${w.slice(0, 4)}`, 0.75);
    if (i + 1 < words.length) addFeature(vec, `b:${w}_${words[i + 1]!}`, 1.25);
    const padded = `_${w}_`;
    for (let n = 3; n <= 4; n++) for (let j = 0; j + n <= padded.length; j++) addFeature(vec, `g${n}:${padded.slice(j, j + n)}`, 0.5);
  }
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) normSq += vec[i]! * vec[i]!;
  if (normSq > 0) { const inv = 1 / Math.sqrt(normSq); for (let i = 0; i < vec.length; i++) vec[i] = vec[i]! * inv; }
  return vec;
}

/** Deterministic zero-network local embedder using signed feature hashing over word and character n-grams. */
export function createLocalEmbedder(dims = DEFAULT_LOCAL_DIMS): Embedder {
  const safeDims = Math.max(32, Math.floor(dims));
  return async (texts: readonly string[]): Promise<Float32Array[]> => texts.map((t) => embedLocally(t, safeDims));
}

const normalizeDomain = (raw: string) => (raw.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0] ?? '').replace(/^www\./, '');
const urlHost = (raw: string) => { try { return new URL(raw).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const hostMatches = (host: string, domain: string) => Boolean(host && domain) && (host === domain || host.endsWith(`.${domain}`));

function matchesDomains(url: string, include?: readonly string[], exclude?: readonly string[]): boolean {
  const host = urlHost(url);
  if (include?.length && !include.some((d) => hostMatches(host, normalizeDomain(d)))) return false;
  return !exclude?.length || !exclude.some((d) => hostMatches(host, normalizeDomain(d)));
}

function normalizeIsoDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return m && Number.isFinite(Date.parse(`${m[1]!}T00:00:00Z`)) ? m[1]! : undefined;
}

function chunkDocText(text: string, maxChars = MAX_CHUNK_CHARS): string[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= maxChars) return [trimmed || ''];
  const chunks: string[] = [];
  for (let start = 0; start < trimmed.length; start += Math.max(1, maxChars - CHUNK_OVERLAP_CHARS)) {
    const end = Math.min(trimmed.length, start + maxChars);
    chunks.push(trimmed.slice(start, end));
    if (end >= trimmed.length) break;
  }
  return chunks;
}

function resolveTextOptions(textOpt: ExaTextOptions | undefined, defaultMaxChars: number | undefined): { include: boolean; maxChars?: number } {
  if (textOpt === false) return { include: false };
  if (textOpt === true) return { include: true };
  if (isPlainObject(textOpt)) {
    const m = textOpt.maxCharacters;
    return { include: true, maxChars: typeof m === 'number' && Number.isFinite(m) && m > 0 ? Math.floor(m) : defaultMaxChars };
  }
  return { include: true, maxChars: defaultMaxChars };
}

function excerptText(text: string, maxChars: number | undefined, query?: string): string {
  const clean = text.trim();
  if (maxChars === undefined || clean.length <= maxChars) return clean;
  if (query) {
    const low = clean.toLowerCase();
    let best = -1;
    for (const term of query.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter((t) => t.length >= 2)) {
      const idx = low.indexOf(term);
      if (idx >= 0 && (best === -1 || idx < best)) best = idx;
    }
    if (best >= 0 && best + 40 > maxChars) {
      const start = Math.max(0, Math.min(clean.length - maxChars, best - Math.floor(maxChars / 4)));
      return clean.slice(start, start + maxChars);
    }
  }
  return clean.slice(0, maxChars);
}

const searchModeOf = (type: ExaSearchRequest['type']): SearchMode => (type === 'keyword' ? 'fts' : type === 'neural' ? 'vector' : 'rrf');
const decodeVcrBody = (e: VcrEntry) => (e.encoding === 'base64' ? Buffer.from(e.body, 'base64').toString('utf8') : e.body);
const optString = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function asDoc(raw: unknown, fetched: Map<string, string>): WebSearchDoc | undefined {
  if (!isPlainObject(raw)) return undefined;
  const url = optString(raw.url);
  if (!url) return undefined;
  const snippet = typeof raw.text === 'string' ? raw.text : '';
  const fetchedText = fetched.get(url) ?? '';
  const [title, publishedDate, author] = [optString(raw.title), optString(raw.publishedDate), optString(raw.author)];
  return { url, ...(title && { title }), text: fetchedText.length > snippet.length ? fetchedText : snippet, ...(publishedDate && { publishedDate }), ...(author && { author }) };
}

function collectPlainGetBodies(entries: readonly VcrEntry[]): Map<string, string> {
  const fetched = new Map<string, string>();
  for (const e of entries) {
    if (e.method.toUpperCase() === 'GET' && e.status >= 200 && e.status < 300 && /^text\/plain\b/i.test(e.contentType)) {
      const text = decodeVcrBody(e).trim();
      if (text && text.length > (fetched.get(e.url)?.length ?? 0)) fetched.set(e.url, text);
    }
  }
  return fetched;
}

/** Extracts a deduplicated web search corpus from recorded Exa `/search` entries in a VCR cassette. */
export function extractWebSearchDocsFromCassette(cassette: VcrCassette): WebSearchDoc[] {
  const fetched = collectPlainGetBodies(cassette.entries);
  const extracted: WebSearchDoc[] = [];
  for (const e of cassette.entries) {
    if (e.method.toUpperCase() !== 'POST' || e.status < 200 || e.status >= 300 || !/^https:\/\/api\.exa\.ai\/search\b|^\/__svc\/exa\/search\b/.test(e.url)) continue;
    try {
      const parsed = JSON.parse(decodeVcrBody(e)) as { results?: unknown[] };
      for (const item of parsed.results ?? []) { const doc = asDoc(item, fetched); if (doc) extracted.push(doc); }
    } catch {}
  }
  return mergeWebSearchDocs(extracted);
}

/** Parses a JSON web-search corpus blob (either `WebSearchDoc[]` or `{ docs: WebSearchDoc[] }`). */
export function parseWebSearchCorpus(raw: string): WebSearchDoc[] {
  const parsed = JSON.parse(raw) as unknown;
  const list = Array.isArray(parsed) ? parsed : (parsed as { docs?: unknown } | null)?.docs;
  if (!Array.isArray(list)) return [];
  const empty = new Map<string, string>();
  return list.flatMap((item) => { const doc = asDoc(item, empty); return doc ? [doc] : []; });
}

/** Deduplicates web search documents by URL; later lists override earlier metadata and non-empty text. */
export function mergeWebSearchDocs(...lists: ReadonlyArray<readonly WebSearchDoc[]>): WebSearchDoc[] {
  const byUrl = new Map<string, WebSearchDoc>();
  for (const list of lists) {
    for (const doc of list) {
      const url = doc.url.trim();
      if (!url) continue;
      const prev = byUrl.get(url);
      byUrl.set(url, prev
        ? { url, title: doc.title ?? prev.title, text: doc.text || prev.text, publishedDate: doc.publishedDate ?? prev.publishedDate, author: doc.author ?? prev.author }
        : { ...doc, url });
    }
  }
  return [...byUrl.values()];
}

async function indexDocs(db: MemoryDb, embedder: Embedder, docs: readonly WebSearchDoc[]): Promise<Map<string, WebSearchDoc>> {
  const docsByUrl = new Map<string, WebSearchDoc>();
  const pending = docs.map((doc) => {
    docsByUrl.set(doc.url, doc);
    const chunks = chunkDocText(doc.text);
    const title = doc.title ?? doc.url;
    return { doc, chunks, embedInputs: chunks.map((t) => `${title}\n${t}`.trim()) };
  });
  const allInputs = pending.flatMap((p) => p.embedInputs);
  const allVecs = allInputs.length ? await embedder(allInputs) : [];
  if (allVecs.length !== allInputs.length) throw new Error(`web search embedder returned ${allVecs.length} vectors for ${allInputs.length} chunks`);
  let cursor = 0;
  for (const { doc, chunks } of pending) {
    const [date, host, title] = [normalizeIsoDate(doc.publishedDate) ?? '', urlHost(doc.url) || null, doc.title ?? doc.url];
    const rows: ChunkInput[] = chunks.map((text, idx) => ({
      id: `${doc.url}#c${idx}`, sessionKey: doc.url, chunkIdx: idx, sourceKind: 'artifact', artifactKind: host,
      title, heading: doc.author ?? '', date, text, urls: [doc.url], embedding: toEmbeddingBlob(allVecs[cursor++]!),
    }));
    db.replaceSessionChunks({ sessionKey: doc.url, agent: 'web-search', title, updatedAt: 0, contentHash: '', indexedAt: 0 }, rows);
  }
  return docsByUrl;
}

async function queryFilteredHits(
  db: MemoryDb, embedder: Embedder, docsByUrl: Map<string, WebSearchDoc>,
  params: { query: string; mode: SearchMode; after?: string; before?: string; limit: number; include?: readonly string[]; exclude?: readonly string[] },
): Promise<SearchHit[]> {
  const { query, mode, after, before, limit, include, exclude } = params;
  if (!include?.length && !exclude?.length) return searchArchive(db, embedder, { query, mode, after, before, limit, maxPerSession: 1 });
  const matchingHosts = new Set([...docsByUrl.keys()].filter((u) => matchesDomains(u, include, exclude)).map(urlHost));
  if (!matchingHosts.size) return [];
  if (matchingHosts.size === 1) {
    const [host] = matchingHosts;
    if (host) return searchArchive(db, embedder, { query, mode, artifactKind: host, after, before, limit, maxPerSession: 1 });
  }
  const broad = await searchArchive(db, embedder, { query, mode, after, before, limit: MAX_NUM_RESULTS, maxPerSession: 1 });
  const hits = broad.filter((h) => matchesDomains(h.sessionKey, include, exclude));
  if (hits.length >= limit) return hits.slice(0, limit);
  const byUrl = new Map(hits.map((h) => [h.sessionKey, h]));
  for (const host of matchingHosts) {
    if (!host) continue;
    for (const h of await searchArchive(db, embedder, { query, mode, after, before, limit, artifactKind: host, maxPerSession: 1 })) {
      if (!byUrl.has(h.sessionKey)) byUrl.set(h.sessionKey, h);
    }
  }
  return [...byUrl.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

const formatExaResult = (doc: WebSearchDoc, text: string | undefined, score?: number): ExaSearchResult => ({
  id: doc.url, url: doc.url, title: doc.title ?? doc.url,
  ...(doc.publishedDate && { publishedDate: doc.publishedDate }), ...(doc.author && { author: doc.author }),
  ...(text !== undefined && { text }), ...(score !== undefined && { score }),
});

async function runSearch(db: MemoryDb, embedder: Embedder, docsByUrl: Map<string, WebSearchDoc>, req: ExaSearchRequest): Promise<ExaSearchResponse> {
  const query = typeof req.query === 'string' ? req.query.trim() : '';
  if (!query || !docsByUrl.size) return { results: [] };
  const limit = Math.min(MAX_NUM_RESULTS, Math.max(1, Math.floor(req.numResults ?? DEFAULT_NUM_RESULTS)));
  const hits = await queryFilteredHits(db, embedder, docsByUrl, {
    query, mode: searchModeOf(req.type), after: normalizeIsoDate(req.startPublishedDate), before: normalizeIsoDate(req.endPublishedDate),
    limit, include: req.includeDomains, exclude: req.excludeDomains,
  });
  const textOpts = resolveTextOptions(req.contents?.text ?? req.text, DEFAULT_TEXT_CHARS);
  const chunksById = textOpts.include ? new Map(db.getChunksByIds(hits.map((h) => h.id)).map((c) => [c.id, c.text])) : new Map<string, string>();
  return {
    results: hits.flatMap((h) => {
      const doc = docsByUrl.get(h.sessionKey);
      return doc ? [formatExaResult(doc, textOpts.include ? excerptText(chunksById.get(h.id) ?? doc.text, textOpts.maxChars, query) : undefined, h.score)] : [];
    }),
  };
}

function runContents(docsByUrl: Map<string, WebSearchDoc>, req: ExaContentsRequest): ExaSearchResponse {
  const textOpts = resolveTextOptions(req.text, undefined);
  const seen = new Set<string>();
  const results: ExaSearchResult[] = [];
  for (const url of [...(req.urls ?? []), ...(req.ids ?? [])]) {
    if (typeof url !== 'string' || seen.has(url)) continue;
    seen.add(url);
    const doc = docsByUrl.get(url);
    if (doc) results.push(formatExaResult(doc, textOpts.include ? excerptText(doc.text, textOpts.maxChars) : undefined));
  }
  return { results };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length }).end(body);
}

/** Starts an offline Exa-compatible HTTP search double backed by `@quack/memory`'s hybrid FTS5 + vector RRF index. */
export async function startSemanticSearchServer(opts: SemanticSearchOptions): Promise<SemanticSearchServer> {
  const embedder = opts.embedder ?? (opts.embedEndpoint ? createEmbedder(opts.embedEndpoint, { fetch: opts.embedFetch }) : createLocalEmbedder());
  const db = openMemoryDb(':memory:');
  let docsByUrl: Map<string, WebSearchDoc>;
  try { docsByUrl = await indexDocs(db, embedder, mergeWebSearchDocs(opts.docs)); } catch (err) { db.close(); throw err; }
  const queryLogs: SemanticSearchQueryLog[] = [];
  const search = async (req: ExaSearchRequest): Promise<ExaSearchResponse> => {
    const out = await runSearch(db, embedder, docsByUrl, req);
    queryLogs.push({ endpoint: '/search', query: req.query, returnedUrls: out.results.map((r) => r.url) });
    return out;
  };
  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? '/', 'http://exa.local').pathname;
    if ((req.method ?? 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    if (path !== '/search' && path !== '/contents') return sendJson(res, 404, { error: 'not found' });
    try {
      const body = await http.jsonObject(req, { optional: true });
      if (path === '/search') {
        if (typeof body.query !== 'string') return sendJson(res, 400, { error: 'query must be a string' });
        return sendJson(res, 200, await search(body as ExaSearchRequest));
      }
      const out = runContents(docsByUrl, body as ExaContentsRequest);
      queryLogs.push({ endpoint: '/contents', urls: [...((body.urls as string[] | undefined) ?? []), ...((body.ids as string[] | undefined) ?? [])], returnedUrls: out.results.map((r) => r.url) });
      return sendJson(res, 200, out);
    } catch (err) {
      return sendJson(res, err instanceof HttpError ? err.status : tooLarge(err) ? 413 : 500, { error: (err as Error).message });
    }
  };
  const server = createServer((req, res) => { void handleRequest(req, res); }).listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  let closed = false;
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, docCount: docsByUrl.size,
    queries: () => [...queryLogs], search,
    close: async () => { if (closed) return; closed = true; server.closeAllConnections?.(); await new Promise<void>((r) => server.close(() => r())); db.close(); },
  };
}
