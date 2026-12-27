import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  badRequest, checkedSettings, createMcpHandler, gone, IdempotencyCache, inProcessFetch, isSessionKey,
  methodNotAllowed, notFound, pageCursor, replayIdempotent, safeDecode, sendError, sendIdempotencyConflict,
  sendProblem, serviceHttp, unprocessable, type App, type AppContext,
} from '@quack/sdk';
import { openMemoryDb, type SessionListCursor, type SourceKind } from './db.ts';
import { createEmbedder, resolveEmbedEndpoint, type Embedder } from './embed.ts';
import { createIndexer, type MemoryIndexer } from './indexer.ts';
import { readChunkWindow, searchArchivePage, type SearchMode } from './search.ts';
import { resolveSettings, settingsProblems, type MemorySettings } from './settings.ts';
import { memoryClient, memoryMcpTools } from './tools.ts';

const http = serviceHttp();
const sessionsCursor = pageCursor('memory-sessions');
const searchCursor = pageCursor('memory-search');
const MODES = new Set<SearchMode>(['rrf', 'fts', 'vector']);
const SOURCE_KINDS = new Set<SourceKind>(['session', 'artifact', 'tool_result']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PER_SESSION = 20;

const isIsoDate = (v: unknown): v is string => {
  if (typeof v !== 'string' || !ISO_DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};

export type MemoryApp = App & { indexer: MemoryIndexer; stop(): Promise<void> };
export type MemoryAppOverrides = { embedder?: Embedder; embedFetch?: typeof fetch; now?: () => number };

type ParsedSearchBody = {
  query: string; mode: SearchMode; sessionKey?: string; sourceKind?: SourceKind; artifactKind?: string;
  after?: string; before?: string; limit?: number; offset?: number; maxPerSession?: number;
};

function decodeSessionCursor(raw: string | null): SessionListCursor | undefined {
  if (raw === null) return undefined;
  try {
    const decoded = raw ? sessionsCursor.decode(raw) : undefined;
    const parsed = decoded ? (JSON.parse(decoded) as unknown) : null;
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'number' && Number.isFinite(parsed[0]) && typeof parsed[1] === 'string' && parsed[1]) {
      return { updatedAt: parsed[0], sessionKey: parsed[1] };
    }
  } catch { /* falls through */ }
  throw badRequest('invalid cursor');
}

function decodeSearchOffset(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  try {
    const decoded = typeof raw === 'string' && raw ? searchCursor.decode(raw) : undefined;
    if (decoded && /^\d+$/.test(decoded) && Number.isSafeInteger(Number(decoded))) return Number(decoded);
  } catch { /* falls through */ }
  throw badRequest('invalid cursor');
}

function parseIntParam(raw: string | null, fallback: number, min: number, label: string): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw badRequest(label);
  return n;
}

const isIntInRange = (v: unknown, min: number, max = Infinity) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

function validateSearchBounds(b: Record<string, unknown>) {
  if (b.after !== undefined && !isIsoDate(b.after)) throw badRequest('after must be a YYYY-MM-DD date');
  if (b.before !== undefined && !isIsoDate(b.before)) throw badRequest('before must be a YYYY-MM-DD date');
  if (b.limit !== undefined && !isIntInRange(b.limit, 1)) throw badRequest('limit must be a positive integer');
  if (b.maxPerSession !== undefined && !isIntInRange(b.maxPerSession, 1, MAX_PER_SESSION)) {
    throw badRequest(`maxPerSession must be an integer between 1 and ${MAX_PER_SESSION}`);
  }
}

function validateSearchSyntax(b: Record<string, unknown>) {
  if (typeof b.query !== 'string' || !b.query.trim()) throw badRequest('query must be a non-empty string');
  if (!MODES.has((b.mode ?? 'rrf') as SearchMode)) throw badRequest('mode must be one of rrf, fts, vector');
  if (b.sessionKey !== undefined && (typeof b.sessionKey !== 'string' || !isSessionKey(b.sessionKey))) throw badRequest('sessionKey must be a valid session key');
  if (b.sourceKind !== undefined && !SOURCE_KINDS.has(b.sourceKind as SourceKind)) throw badRequest('sourceKind must be session, artifact, or tool_result');
  if (b.artifactKind !== undefined && typeof b.artifactKind !== 'string') throw badRequest('artifactKind must be a string');
  validateSearchBounds(b);
}

function parseSearchBody(b: Record<string, unknown>): ParsedSearchBody {
  validateSearchSyntax(b);
  const offset = decodeSearchOffset(b.cursor);
  const value: ParsedSearchBody = {
    query: (b.query as string).trim(), mode: (b.mode ?? 'rrf') as SearchMode,
    sessionKey: b.sessionKey as string | undefined, sourceKind: b.sourceKind as SourceKind | undefined,
    artifactKind: b.artifactKind as string | undefined, after: b.after as string | undefined,
    before: b.before as string | undefined, limit: b.limit as number | undefined,
    offset, maxPerSession: b.maxPerSession as number | undefined,
  };
  if (value.after && value.before && value.after > value.before) throw unprocessable('after must not be later than before');
  if (value.sourceKind === 'session' && value.artifactKind !== undefined) throw unprocessable('artifactKind cannot be combined with sourceKind "session"');
  return value;
}

/** Creates the in-process `/apps/memory/*` app with SQLite search, background `run.ended` indexing, and backfill routes. */
export function createMemoryApp(
  ctx: Pick<AppContext, 'settings' | 'dbPath' | 'distributorUrl' | 'fetch' | 'deployment' | 'env' | 'subscribe'>,
  overrides: MemoryAppOverrides = {},
): MemoryApp {
  const settings = resolveSettings(checkedSettings<MemorySettings | undefined>('memory', ctx.settings, settingsProblems));
  const now = overrides.now ?? Date.now;
  const db = openMemoryDb(ctx.dbPath);
  const endpoint = resolveEmbedEndpoint(ctx.deployment, ctx.env, settings.embedProvider, settings.embedModel);
  const embedder = overrides.embedder ?? createEmbedder(endpoint, { fetch: overrides.embedFetch ?? fetch });
  const indexer = createIndexer({ db, embedder, distributorUrl: ctx.distributorUrl, fetch: ctx.fetch, settings, now });
  const unsubscribe = ctx.subscribe((session, event) => { if (event.type === 'run.ended') indexer.enqueue(session); });
  const idempotency = new IdempotencyCache({ maxEntries: 200, ttlMs: Number.MAX_SAFE_INTEGER, now });

  function handleListSessions(url: URL, res: ServerResponse) {
    const rawKind = url.searchParams.get('sourceKind');
    if (rawKind && !SOURCE_KINDS.has(rawKind as SourceKind)) throw badRequest('sourceKind must be session, artifact, or tool_result');
    const limit = parseIntParam(url.searchParams.get('limit'), 50, 1, 'limit must be a positive integer');
    const after = decodeSessionCursor(url.searchParams.get('cursor'));
    const includeExcluded = ['true', '1'].includes(url.searchParams.get('includeExcluded') ?? '');
    const { sessions, nextCursor } = db.listSessionsPage({
      filter: url.searchParams.get('filter') ?? undefined,
      sourceKind: (rawKind || undefined) as SourceKind | undefined,
      limit, includeExcluded, after,
    });
    const encoded = nextCursor ? sessionsCursor.encode(JSON.stringify([nextCursor.updatedAt, nextCursor.sessionKey])) : undefined;
    http.send(res, 200, { sessions, ...(encoded && { nextCursor: encoded }) });
  }

  function handleReadChunks(key: string, url: URL, res: ServerResponse) {
    const start = parseIntParam(url.searchParams.get('start'), 0, 0, 'start must be a non-negative integer');
    const endRaw = url.searchParams.get('end');
    const end = endRaw === null || endRaw === '' ? undefined : parseIntParam(endRaw, 0, 0, 'end must be a non-negative integer');
    if (db.getSession(key)?.excluded) throw gone(`session ${key} is excluded from memory`);
    const window = readChunkWindow(db, key, start, end);
    if (!window) throw notFound(`session ${key} is not archived`);
    http.send(res, 200, window);
  }

  async function handleSearch(req: IncomingMessage, res: ServerResponse) {
    const parsed = parseSearchBody(await http.jsonObject(req));
    const { hits, nextOffset } = await searchArchivePage(db, embedder, parsed);
    const nextCursor = nextOffset !== undefined ? searchCursor.encode(String(nextOffset)) : undefined;
    http.send(res, 200, { query: parsed.query, mode: parsed.mode, hits, ...(nextCursor && { nextCursor }) });
  }

  async function handleBackfillPost(req: IncomingMessage, res: ServerResponse) {
    const rawHeader = req.headers['idempotency-key'];
    const idemKey = rawHeader === undefined ? undefined : (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim();
    if (rawHeader !== undefined && !idemKey) throw badRequest('Idempotency-Key must be a non-empty string');
    const body = (await http.readBody(req)).toString('utf8');
    if (idemKey) {
      const hit = idempotency.lookup('backfill', idemKey, body);
      if (hit.status === 'conflict') return sendIdempotencyConflict(res);
      if (hit.status === 'replay') return replayIdempotent(res, hit.response, http.send);
      const status = indexer.triggerBackfill();
      idempotency.store('backfill', idemKey, hit.bodyHash, { status: 202, headers: { location: '/backfill' }, body: status });
      res.setHeader('location', '/backfill');
      return http.send(res, 202, status);
    }
    res.setHeader('location', '/backfill');
    http.send(res, 202, indexer.triggerBackfill());
  }

  function handleSessionSubroute(method: string, pathname: string, url: URL, res: ServerResponse): boolean {
    const m = /^\/sessions\/([^/]+)(?:\/(chunks|restore))?$/.exec(pathname);
    if (!m) return false;
    const expected = m[2] === 'chunks' ? 'GET' : m[2] === 'restore' ? 'POST' : 'DELETE';
    if (method !== expected) return methodNotAllowed(res, expected), true;
    const key = safeDecode(m[1]!);
    if (!key || !isSessionKey(key)) throw badRequest('invalid session key');
    if (m[2] === 'chunks') return handleReadChunks(key, url, res), true;
    const excluded = m[2] !== 'restore';
    db.excludeSession(key, excluded, now());
    if (!excluded) indexer.enqueue(key);
    return http.send(res, 200, { ok: true, sessionKey: key, excluded }), true;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://memory.local');
      const { pathname } = url;
      if (pathname === '/stats') return method === 'GET' ? http.send(res, 200, { ...db.stats(), backfill: indexer.backfillStatus() }) : methodNotAllowed(res, 'GET');
      if (pathname === '/sessions') return method === 'GET' ? handleListSessions(url, res) : methodNotAllowed(res, 'GET');
      if (pathname === '/search') return method === 'POST' ? await handleSearch(req, res) : methodNotAllowed(res, 'POST');
      if (pathname === '/backfill') {
        if (method === 'GET') return http.send(res, 200, indexer.backfillStatus());
        return method === 'POST' ? await handleBackfillPost(req, res) : methodNotAllowed(res, 'GET, POST');
      }
      if (!handleSessionSubroute(method, pathname, url, res)) sendProblem(res, 404, 'not found');
    } catch (err) {
      sendError(res, err);
    }
  }

  const mcpHandler = createMcpHandler({
    name: 'quack-memory', version: '1.0.0',
    tools: memoryMcpTools(memoryClient({ endpoint: { url: 'http://memory.local', token: '' }, fetch: inProcessFetch(handle) })),
  });

  return {
    indexer,
    handle: (req, res) => (new URL(req.url ?? '/', 'http://memory.local').pathname === '/mcp' ? mcpHandler(req, res) : handle(req, res)),
    async stop() { unsubscribe(); await indexer.stop(); db.close(); },
  };
}
