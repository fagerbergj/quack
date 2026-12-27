import type { ChunkFilter, MemoryDb, SourceKind, StoredChunk } from './db.ts';
import { dotProduct, normalizeVector, type Embedder } from './embed.ts';

export type SearchMode = 'rrf' | 'fts' | 'vector';
export type SearchParams = ChunkFilter & { query: string; mode?: SearchMode; limit?: number; offset?: number; maxPerSession?: number };
export type SearchHit = {
  id: string; sessionKey: string; chunkIdx: number; sourceKind: SourceKind; artifactKind: string | null;
  title: string; heading: string; date: string; snippet: string; urlsCount: number; urls: string[]; score: number;
};
export type ChunkWindow = {
  sessionKey: string; totalChunks: number; startIdx: number; endIdx: number;
  chunks: Array<Omit<StoredChunk, 'id' | 'sessionKey' | 'embedding'>>;
};

const RRF_K = 60;
const POOL_SIZE = 40;
const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 25;
const DEFAULT_MAX_PER_SESSION = 2;
const MAX_WINDOW_CHUNKS = 5;
const SNIPPET_CHARS = 240;
const MS_PER_DAY = 86_400_000;
const MAX_RECENCY_BONUS = 0.0015;
const RECENCY_HALF_LIFE_DAYS = 90;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'which', 'when', 'where',
  'how', 'why', 'who', 'are', 'was', 'were', 'did', 'does', 'can', 'could', 'should', 'would',
  'about', 'into', 'our', 'your', 'you', 'they', 'their', 'them', 'there', 'here', 'been', 'will',
  'not', 'but', 'all', 'any', 'some', 'more', 'most', 'very', 'just', 'like', 'also', 'than',
]);

/** Splits punctuation and hyphens into safe quoted FTS5 OR terms with common stopwords removed. */
export function buildFtsQuery(raw: string): string {
  const words = raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  return [...new Set(words)].slice(0, 14).map((t) => `"${t}"`).join(' OR ');
}

const makeSnippet = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > SNIPPET_CHARS ? `${flat.slice(0, SNIPPET_CHARS - 1).trimEnd()}…` : flat;
};

const toHit = (c: StoredChunk, score: number): SearchHit => ({
  id: c.id, sessionKey: c.sessionKey, chunkIdx: c.chunkIdx, sourceKind: c.sourceKind, artifactKind: c.artifactKind,
  title: c.title, heading: c.heading, date: c.date, snippet: makeSnippet(c.text), urlsCount: c.urls.length, urls: c.urls, score,
});

function pickDiverse(ranked: ReadonlyArray<{ chunk: StoredChunk; score: number }>, limit: number, maxPerSession: number): SearchHit[] {
  const out: SearchHit[] = [];
  const perSession = new Map<string, number>();
  for (const { chunk, score } of ranked) {
    const count = perSession.get(chunk.sessionKey) ?? 0;
    if (count >= maxPerSession) continue;
    perSession.set(chunk.sessionKey, count + 1);
    out.push(toHit(chunk, score));
    if (out.length >= limit) break;
  }
  return out;
}

function parseDateMs(date: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : undefined;
}

function recencyBonus(date: string, newestMs: number): number {
  const ms = newestMs === -Infinity ? undefined : parseDateMs(date);
  return ms === undefined ? 0 : MAX_RECENCY_BONUS / (1 + Math.max(0, (newestMs - ms) / MS_PER_DAY) / RECENCY_HALF_LIFE_DAYS);
}

function rankVector(db: MemoryDb, qVec: Float32Array, filter: ChunkFilter, pool: number): Array<{ chunk: StoredChunk; score: number }> {
  if (pool <= 0) return [];
  const qNorm = normalizeVector(qVec);
  // Bounded top-K buffer avoids O(N) array allocations and O(N log N) full sorts.
  const top: Array<{ id: string; score: number }> = [];
  let minScore = -Infinity;
  db.forEachEmbedding(filter, (entry) => {
    const score = dotProduct(qNorm, entry.vec);
    if (top.length >= pool && score <= minScore) return;
    let idx = top.length;
    while (idx > 0 && top[idx - 1]!.score < score) idx--;
    top.splice(idx, 0, { id: entry.id, score });
    if (top.length > pool) top.pop();
    if (top.length === pool) minScore = top[pool - 1]!.score;
  });
  if (!top.length) return [];
  const scoreById = new Map(top.map((s) => [s.id, s.score]));
  return db.getChunksMetaByIds(top.map((s) => s.id)).map((chunk) => ({ chunk, score: scoreById.get(chunk.id)! }));
}

function fuseRrf(fts: ReadonlyArray<{ chunk: StoredChunk }>, vec: ReadonlyArray<{ chunk: StoredChunk }>): Array<{ chunk: StoredChunk; score: number }> {
  const scores = new Map<string, { chunk: StoredChunk; score: number }>();
  const add = (chunk: StoredChunk, rank: number) => scores.set(chunk.id, { chunk, score: (scores.get(chunk.id)?.score ?? 0) + 1 / (RRF_K + rank + 1) });
  fts.forEach((item, i) => add(item.chunk, i));
  vec.forEach((item, i) => add(item.chunk, i));
  let newestMs = -Infinity;
  for (const { chunk } of scores.values()) {
    const ms = parseDateMs(chunk.date);
    if (ms !== undefined && ms > newestMs) newestMs = ms;
  }
  return [...scores.values()]
    .map((item) => ({ chunk: item.chunk, score: item.score + recencyBonus(item.chunk.date, newestMs) }))
    .sort((a, b) => b.score - a.score);
}

function sliceDiverse(ranked: ReadonlyArray<{ chunk: StoredChunk; score: number }>, offset: number, limit: number, maxPerSession: number) {
  const collected = pickDiverse(ranked, offset + limit + 1, maxPerSession);
  const hits = collected.slice(offset, offset + limit);
  return { hits, ...(collected.length > offset + limit && { nextOffset: offset + hits.length }) };
}

/** Searches archived chunks with offset pagination, returning `nextOffset` when additional hits exist. */
export async function searchArchivePage(db: MemoryDb, embedder: Embedder, params: SearchParams): Promise<{ hits: SearchHit[]; nextOffset?: number }> {
  const mode: SearchMode = params.mode ?? 'rrf';
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(params.limit ?? DEFAULT_LIMIT)));
  const offset = Math.max(0, Math.floor(params.offset ?? 0));
  const maxPerSession = Math.max(1, Math.floor(params.maxPerSession ?? (params.sessionKey ? offset + limit + 1 : DEFAULT_MAX_PER_SESSION)));
  const pool = Math.min(500, Math.max(POOL_SIZE, (offset + limit + 1) * 2));
  const filter: ChunkFilter = { sessionKey: params.sessionKey, sourceKind: params.sourceKind, artifactKind: params.artifactKind, after: params.after, before: params.before };
  if (mode === 'fts') {
    const fq = buildFtsQuery(params.query);
    return fq ? sliceDiverse(db.searchFts(fq, filter, pool).map((r) => ({ chunk: r.chunk, score: r.bm25 })), offset, limit, maxPerSession) : { hits: [] };
  }
  const [qVec] = await embedder([params.query]);
  if (!qVec) return { hits: [] };
  const vec = rankVector(db, qVec, filter, pool);
  if (mode === 'vector') return sliceDiverse(vec, offset, limit, maxPerSession);
  const fq = buildFtsQuery(params.query);
  return sliceDiverse(fuseRrf(fq ? db.searchFts(fq, filter, pool) : [], vec), offset, limit, maxPerSession);
}

/** Searches archived chunks via Hybrid RRF (default), FTS5, or vector cosine similarity with per-session diversity capping. */
export const searchArchive = async (db: MemoryDb, embedder: Embedder, params: SearchParams): Promise<SearchHit[]> =>
  (await searchArchivePage(db, embedder, params)).hits;

/** Reads a verbatim L2 window of chunks (capped at 5 chunks per call) with hydrated URLs. */
export function readChunkWindow(db: MemoryDb, sessionKey: string, startIdx = 0, endIdx?: number): ChunkWindow | undefined {
  const probe = db.readChunks(sessionKey, 0, -1);
  if (probe.total === 0) return undefined;
  const clampedStart = Math.min(Math.max(0, Math.floor(startIdx)), probe.total - 1);
  const requestedEnd = endIdx === undefined ? clampedStart + 2 : Math.floor(endIdx);
  const end = Math.min(probe.total - 1, Math.max(clampedStart, requestedEnd), clampedStart + MAX_WINDOW_CHUNKS - 1);
  const { total, chunks } = db.readChunks(sessionKey, clampedStart, end);
  return {
    sessionKey, totalChunks: total, startIdx: clampedStart, endIdx: end,
    chunks: chunks.map(({ chunkIdx, sourceKind, artifactKind, title, heading, date, text, context, urls }) => ({
      chunkIdx, sourceKind, artifactKind, title, heading, date, text, context, urls,
    })),
  };
}
