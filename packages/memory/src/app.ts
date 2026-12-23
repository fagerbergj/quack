import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkedSettings, createMcpHandler, inProcessFetch, isSessionKey, methodNotAllowed, safeDecode, sendProblem, serviceHttp, tooLarge, type App, type AppContext } from '@quack/sdk';
import { openMemoryDb, type SourceKind } from './db.ts';
import { createEmbedder, resolveEmbedEndpoint, type Embedder } from './embed.ts';
import { createIndexer, type MemoryIndexer } from './indexer.ts';
import { readChunkWindow, searchArchive, type SearchMode } from './search.ts';
import { resolveSettings, settingsProblems, type MemorySettings } from './settings.ts';
import { memoryClient, memoryMcpTools } from './tools.ts';

const http = serviceHttp();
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

export type MemoryAppOverrides = {
  embedder?: Embedder;
  embedFetch?: typeof fetch;
  now?: () => number;
};

type ParsedSearchBody = {
  query: string;
  mode: SearchMode;
  sessionKey?: string;
  sourceKind?: SourceKind;
  artifactKind?: string;
  after?: string;
  before?: string;
  limit?: number;
  maxPerSession?: number;
};

function parseIntParam(raw: string | null, fallback: number): number | undefined {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) ? n : undefined;
}

function parseSourceKind(raw: string | null): SourceKind | undefined | null {
  if (!raw) return undefined;
  return SOURCE_KINDS.has(raw as SourceKind) ? (raw as SourceKind) : null;
}

function isIntInRange(v: unknown, min: number, max = Infinity): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function searchFilterSyntaxProblem(b: Record<string, unknown>): string | undefined {
  if (b.sessionKey !== undefined && (typeof b.sessionKey !== 'string' || !isSessionKey(b.sessionKey))) return 'sessionKey must be a valid session key';
  if (b.sourceKind !== undefined && !SOURCE_KINDS.has(b.sourceKind as SourceKind)) return 'sourceKind must be session, artifact, or tool_result';
  if (b.artifactKind !== undefined && typeof b.artifactKind !== 'string') return 'artifactKind must be a string';
  if (b.after !== undefined && !isIsoDate(b.after)) return 'after must be a YYYY-MM-DD date';
  if (b.before !== undefined && !isIsoDate(b.before)) return 'before must be a YYYY-MM-DD date';
  return undefined;
}

function searchBoundsSyntaxProblem(b: Record<string, unknown>): string | undefined {
  if (b.limit !== undefined && !isIntInRange(b.limit, 1)) return 'limit must be a positive integer';
  if (b.maxPerSession !== undefined && !isIntInRange(b.maxPerSession, 1, MAX_PER_SESSION)) {
    return `maxPerSession must be an integer between 1 and ${MAX_PER_SESSION}`;
  }
  return undefined;
}

function searchSemanticProblem(v: ParsedSearchBody): string | undefined {
  if (v.after && v.before && v.after > v.before) return 'after must not be later than before';
  if (v.sourceKind === 'session' && v.artifactKind !== undefined) return 'artifactKind cannot be combined with sourceKind "session"';
  return undefined;
}

function parseSearchBody(raw: unknown): { ok: true; value: ParsedSearchBody } | { ok: false; status: number; detail: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, status: 400, detail: 'body must be a JSON object' };
  const b = raw as Record<string, unknown>;
  if (typeof b.query !== 'string' || !b.query.trim()) return { ok: false, status: 400, detail: 'query must be a non-empty string' };
  const mode = (b.mode ?? 'rrf') as SearchMode;
  if (!MODES.has(mode)) return { ok: false, status: 400, detail: 'mode must be one of rrf, fts, vector' };
  const syntaxErr = searchFilterSyntaxProblem(b) ?? searchBoundsSyntaxProblem(b);
  if (syntaxErr) return { ok: false, status: 400, detail: syntaxErr };
  const value: ParsedSearchBody = {
    query: b.query.trim(),
    mode,
    sessionKey: b.sessionKey as string | undefined,
    sourceKind: b.sourceKind as SourceKind | undefined,
    artifactKind: b.artifactKind as string | undefined,
    after: b.after as string | undefined,
    before: b.before as string | undefined,
    limit: b.limit as number | undefined,
    maxPerSession: b.maxPerSession as number | undefined,
  };
  const semanticErr = searchSemanticProblem(value);
  if (semanticErr) return { ok: false, status: 422, detail: semanticErr };
  return { ok: true, value };
}

async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    return { ok: true, value: await http.json(req) };
  } catch (err) {
    if (tooLarge(err)) sendProblem(res, 413, 'request body too large');
    else sendProblem(res, 400, 'invalid JSON body');
    return { ok: false };
  }
}

/** Creates the in-process `/apps/memory/*` app with SQLite search, background `run.ended` indexing, and backfill routes. */
export function createMemoryApp(
  ctx: Pick<AppContext, 'settings' | 'dbPath' | 'distributorUrl' | 'fetch' | 'deployment' | 'env' | 'subscribe'>,
  overrides: MemoryAppOverrides = {},
): MemoryApp {
  const parsed = checkedSettings<MemorySettings | undefined>('memory', ctx.settings, settingsProblems);
  const settings = resolveSettings(parsed);
  const now = overrides.now ?? Date.now;
  const db = openMemoryDb(ctx.dbPath);
  const endpoint = resolveEmbedEndpoint(ctx.deployment, ctx.env, settings.embedProvider, settings.embedModel);
  const embedder = overrides.embedder ?? createEmbedder(endpoint, { fetch: overrides.embedFetch ?? fetch });
  const indexer = createIndexer({ db, embedder, distributorUrl: ctx.distributorUrl, fetch: ctx.fetch, settings, now });

  const unsubscribe = ctx.subscribe((session, event) => {
    if (event.type === 'run.ended') indexer.enqueue(session);
  });

  function handleListSessions(url: URL, res: ServerResponse) {
    const sourceKind = parseSourceKind(url.searchParams.get('sourceKind'));
    if (sourceKind === null) return sendProblem(res, 400, 'sourceKind must be session, artifact, or tool_result');
    const limit = parseIntParam(url.searchParams.get('limit'), 50);
    if (limit === undefined || limit < 1) return sendProblem(res, 400, 'limit must be a positive integer');
    const includeExcluded = ['true', '1'].includes(url.searchParams.get('includeExcluded') ?? '');
    const filter = url.searchParams.get('filter') ?? undefined;
    http.send(res, 200, { sessions: db.listSessions({ filter, sourceKind, limit, includeExcluded }) });
  }

  function handleReadChunks(key: string, url: URL, res: ServerResponse) {
    const start = parseIntParam(url.searchParams.get('start'), 0);
    const endRaw = url.searchParams.get('end');
    const end = endRaw === null || endRaw === '' ? undefined : parseIntParam(endRaw, 0);
    if (start === undefined || start < 0) return sendProblem(res, 400, 'start must be a non-negative integer');
    if (endRaw !== null && endRaw !== '' && (end === undefined || end < 0)) return sendProblem(res, 400, 'end must be a non-negative integer');
    if (db.getSession(key)?.excluded) return sendProblem(res, 410, `session ${key} is excluded from memory`);
    const window = readChunkWindow(db, key, start, end);
    if (!window) return sendProblem(res, 404, `session ${key} is not archived`);
    http.send(res, 200, window);
  }

  async function handleSearch(req: IncomingMessage, res: ServerResponse) {
    const parsedBody = await readJsonBody(req, res);
    if (!parsedBody.ok) return;
    const valid = parseSearchBody(parsedBody.value);
    if (!valid.ok) return sendProblem(res, valid.status, valid.detail);
    const hits = await searchArchive(db, embedder, valid.value);
    http.send(res, 200, { query: valid.value.query, mode: valid.value.mode, hits });
  }

  function handleSessionSubroute(method: string, pathname: string, url: URL, res: ServerResponse): boolean {
    const chunksMatch = /^\/sessions\/([^/]+)\/chunks$/.exec(pathname);
    if (chunksMatch) {
      if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      const key = safeDecode(chunksMatch[1]!);
      if (!key || !isSessionKey(key)) return sendProblem(res, 400, 'invalid session key'), true;
      handleReadChunks(key, url, res);
      return true;
    }
    const restoreMatch = /^\/sessions\/([^/]+)\/restore$/.exec(pathname);
    if (restoreMatch) {
      if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
      const key = safeDecode(restoreMatch[1]!);
      if (!key || !isSessionKey(key)) return sendProblem(res, 400, 'invalid session key'), true;
      db.excludeSession(key, false, now());
      indexer.enqueue(key);
      http.send(res, 200, { ok: true, sessionKey: key, excluded: false });
      return true;
    }
    const delMatch = /^\/sessions\/([^/]+)$/.exec(pathname);
    if (delMatch) {
      if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE'), true;
      const key = safeDecode(delMatch[1]!);
      if (!key || !isSessionKey(key)) return sendProblem(res, 400, 'invalid session key'), true;
      db.excludeSession(key, true, now());
      http.send(res, 200, { ok: true, sessionKey: key, excluded: true });
      return true;
    }
    return false;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://memory.local');
    const { pathname } = url;

    if (pathname === '/stats') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      return http.send(res, 200, { ...db.stats(), backfill: indexer.backfillStatus() });
    }
    if (pathname === '/sessions') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      return handleListSessions(url, res);
    }
    if (pathname === '/search') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      return await handleSearch(req, res);
    }
    if (pathname === '/backfill') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      return http.send(res, 202, indexer.triggerBackfill());
    }
    if (handleSessionSubroute(method, pathname, url, res)) return;
    sendProblem(res, 404, 'not found');
  }

  const mcpHandler = createMcpHandler({
    name: 'quack-memory',
    version: '1.0.0',
    tools: memoryMcpTools(memoryClient({ endpoint: { url: 'http://memory.local', token: '' }, fetch: inProcessFetch(handle) })),
  });

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (new URL(req.url ?? '/', 'http://memory.local').pathname === '/mcp') return mcpHandler(req, res);
    return handle(req, res);
  }

  return {
    indexer,
    handle: dispatch,
    async stop() {
      unsubscribe();
      await indexer.stop();
      db.close();
    },
  };
}
