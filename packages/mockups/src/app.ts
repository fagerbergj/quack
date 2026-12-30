import type { IncomingMessage, ServerResponse } from 'node:http';
import { escapeTerm, HttpError, safeDecode, sendError, sendProblem, serviceHttp, sessionCallOf, tooLarge, type App, type AppContext } from '@quack/sdk';
import { MOCKUP_APPROVED_KIND, MOCKUP_CHANGES_KIND } from './approval.ts';
import { parseRenderRequest, renderPreviewScreenshots } from './screenshot.ts';
import { MOCKUP_KIND, parseMockupMeta } from './spec.ts';

export type MockupVersionStatus = 'draft' | 'proposed' | 'approved' | 'changes_requested';

export type MockupVersion = {
  version: number;
  status: MockupVersionStatus;
};

export type MockupRecord = {
  key: string;
  title: string;
  draft?: number;
  proposed?: number;
  approved?: number;
  changesRequested?: number;
  pendingApproval: boolean;
};

type CatalogArtifact = { kind: string; version: number; content?: string };
type CatalogAsk = { state: string; resolution?: { choice: string }; toolCall?: { tool: string; args: unknown } };

export const MOCKUP_PAGE_ROUTE = /^\/mockups(?:\/[^/]+)?$/;
const ONE_ROUTE = /^\/mockups\/([^/]+)$/;
const { jsonObject, send } = serviceHttp({ maxBody: 512 * 1024 });

export type MockupAppDeps = {
  renderFetch?: typeof fetch;
};

const parseJson = (content: string | undefined): Record<string, unknown> => {
  try { return (JSON.parse(content ?? '') ?? {}) as Record<string, unknown>; } catch { return {}; }
};

const newestOf = (items: CatalogArtifact[], kind: string) =>
  items.filter((a) => a.kind === kind).sort((a, b) => a.version - b.version).at(-1);

const targetVersion = (a: CatalogArtifact | undefined): number | undefined => {
  const n = parseJson(a?.content).version;
  return typeof n === 'number' ? n : undefined;
};

const askedVersion = (a: CatalogAsk): number | undefined => {
  const n = Number((a.toolCall?.args as { version?: unknown } | null)?.version);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Computes per-version approval standing from sealed mockup artifacts and propose_mockup asks. */
export function mockupVersionsOf(artifacts: CatalogArtifact[], allAsks: CatalogAsk[]): MockupVersion[] {
  const asks = allAsks.filter((a) => a.toolCall?.tool === 'propose_mockup');
  const htmls = artifacts.filter((a) => a.kind === MOCKUP_KIND).sort((a, b) => a.version - b.version);
  const approved = new Set<number>([
    ...artifacts.filter((a) => a.kind === MOCKUP_APPROVED_KIND).map(targetVersion),
    ...asks.filter((a) => a.state === 'resolved' && a.resolution?.choice === 'approve').map(askedVersion),
  ].filter((n): n is number => n !== undefined));
  const changes = new Set<number>([
    ...artifacts.filter((a) => a.kind === MOCKUP_CHANGES_KIND).map(targetVersion),
    ...asks.filter((a) => a.state === 'resolved' && a.resolution?.choice === 'reject').map(askedVersion),
  ].filter((n): n is number => n !== undefined));
  const proposed = new Set<number>(asks.map(askedVersion).filter((n): n is number => n !== undefined));

  return htmls.map((a) => ({
    version: a.version,
    status: approved.has(a.version) ? 'approved' : changes.has(a.version) ? 'changes_requested' : proposed.has(a.version) ? 'proposed' : 'draft',
  }));
}

/** Summarizes one Mockup Studio session for the #/mockups index page. */
export function mockupRecordOf(key: string, fallbackTitle: string | undefined, artifacts: CatalogArtifact[], allAsks: CatalogAsk[]): MockupRecord {
  const latest = newestOf(artifacts, MOCKUP_KIND);
  const meta = latest?.content ? parseMockupMeta(latest.content) : undefined;
  const asks = allAsks.filter((a) => a.toolCall?.tool === 'propose_mockup');
  const proposed = Math.max(0, ...asks.map((a) => askedVersion(a) ?? 0));
  const approved = targetVersion(newestOf(artifacts, MOCKUP_APPROVED_KIND));
  const changesRequested = targetVersion(newestOf(artifacts, MOCKUP_CHANGES_KIND));
  return {
    key,
    title: meta?.title || fallbackTitle || 'New mockup',
    ...(latest && { draft: latest.version }),
    ...(proposed > 0 && { proposed }),
    ...(approved !== undefined && { approved }),
    ...(changesRequested !== undefined && { changesRequested }),
    pendingApproval: asks.some((a) => a.state === 'pending'),
  };
}

const MAX_CATALOG_PAGES = 10;
const MAX_EXTRA_SESSIONS = 100;

const safeDecodeKey = (raw: string): string => safeDecode(raw) ?? '';

/** Catalog and visual-preview app serving Mockup Studio session summaries, per-version standing, and `POST /render`. */
export function mockupsApp(ctx: AppContext, deps: MockupAppDeps = {}): App {
  async function fetchPages<T>(endpoint: string, query: Record<string, string>, listKey: string, pageSize = '1000'): Promise<T[]> {
    const collected: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
      const target = new URL(`${ctx.distributorUrl}${endpoint}`);
      for (const [k, v] of Object.entries(query)) target.searchParams.set(k, v);
      target.searchParams.set('pageSize', pageSize);
      if (cursor) target.searchParams.set('pageToken', cursor);
      const reply = await ctx.fetch(target.toString());
      if (!reply.ok) throw new Error(`${endpoint} returned HTTP ${reply.status}`);
      const payload = (await reply.json()) as Record<string, T[]> & { nextPageToken?: string };
      collected.push(...(payload[listKey] ?? []));
      cursor = payload.nextPageToken;
      if (!cursor) break;
    }
    return collected;
  }

  async function readSessionData(key: string) {
    const prefix = `/sessions/${encodeURIComponent(key)}`;
    const [artifacts, asks] = await Promise.all([
      fetchPages<CatalogArtifact>(`${prefix}/artifacts`, { q: 'kind:mockup.*' }, 'artifacts'),
      fetchPages<CatalogAsk>(`${prefix}/asks`, { q: 'tool:propose_mockup' }, 'asks'),
    ]);
    return { artifacts, asks };
  }

  // The caller's own mockup for a session call, or undefined when the caller has no sealed mockup; never a catalog walk.
  async function ownOf(caller: string): Promise<MockupRecord | undefined> {
    const data = await readSessionData(caller);
    if (!data.artifacts.length) return undefined;
    const row = await ctx.fetch(`${ctx.distributorUrl}/sessions/${encodeURIComponent(caller)}`);
    const title = row.ok ? ((await row.json()) as { title?: string }).title : undefined;
    return mockupRecordOf(caller, title, data.artifacts, data.asks);
  }

  async function listMockupSessions(): Promise<Array<{ key: string; title?: string }>> {
    const q = `key:${escapeTerm('mockups:')}* AND -state:archived`;
    const [prefixed, artifacts] = await Promise.all([
      fetchPages<{ key: string; title?: string }>('/sessions', { q, orderBy: 'createdAt' }, 'sessions', '200'),
      fetchPages<{ session?: string }>('/artifacts', { q: `kind:${escapeTerm(MOCKUP_KIND)}` }, 'artifacts', '200'),
    ]);
    const seen = new Set(prefixed.map((s) => s.key));
    const extraKeys = [...new Set(artifacts.map((a) => a.session).filter((k): k is string => typeof k === 'string' && k.length > 0 && !seen.has(k)))].slice(0, MAX_EXTRA_SESSIONS);
    const extras = (await Promise.all(extraKeys.map(async (key): Promise<{ key: string; title?: string } | undefined> => {
      const r = await ctx.fetch(`${ctx.distributorUrl}/sessions/${encodeURIComponent(key)}`);
      if (!r.ok) return undefined;
      const sess = (await r.json()) as { key?: string; title?: string; state?: string };
      return sess.state === 'archived' ? undefined : { key: sess.key ?? key, ...(sess.title !== undefined && { title: sess.title }) };
    }))).filter((s): s is { key: string; title?: string } => s !== undefined);
    return [...prefixed, ...extras];
  }

  async function handleRender(req: IncomingMessage, res: ServerResponse, caller: string | undefined): Promise<void> {
    if (caller === undefined) return sendProblem(res, 401, 'session credential required');
    const rawUrl = (ctx.settings as { visualRendererUrl?: string } | undefined)?.visualRendererUrl ?? ctx.env.CRAWL4AI_URL;
    const rendererUrl = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!rendererUrl) return sendProblem(res, 503, 'visual renderer is not configured (set mockups.visualRendererUrl)');
    const body = await jsonObject(req);
    const parsed = parseRenderRequest(body);
    const captures = await renderPreviewScreenshots(parsed, {
      rendererUrl,
      token: ctx.env.CRAWL4AI_API_TOKEN,
      fetch: deps.renderFetch,
    });
    return send(res, 200, { captures });
  }

  async function handleGetMockup(path: string, res: ServerResponse, caller: string | undefined): Promise<void> {
    const match = ONE_ROUTE.exec(path);
    const key = match ? safeDecodeKey(match[1]!) : '';
    if (!key || (caller !== undefined && key !== caller)) return sendProblem(res, 404, 'no such mockup');
    const sessRes = await ctx.fetch(`${ctx.distributorUrl}/sessions/${encodeURIComponent(key)}`);
    if (sessRes.status === 404) return sendProblem(res, 404, 'no such mockup');
    if (!sessRes.ok) return sendProblem(res, 502, `/sessions answered ${sessRes.status}`);
    const sess = (await sessRes.json()) as { title?: string };
    const data = await readSessionData(key);
    if (!key.startsWith('mockups:') && data.artifacts.length === 0) return sendProblem(res, 404, 'no such mockup');
    return send(res, 200, {
      mockup: mockupRecordOf(key, sess.title, data.artifacts, data.asks),
      versions: mockupVersionsOf(data.artifacts, data.asks),
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '', 'http://x').pathname;
    const caller = sessionCallOf(req);
    if (path === '/render') {
      if (req.method !== 'POST') return sendProblem(res, 405, `${req.method} is not allowed`);
      return handleRender(req, res, caller);
    }
    if (req.method !== 'GET') return sendProblem(res, 405, `${req.method} is not allowed`);
    if (path !== '/mockups') return handleGetMockup(path, res, caller);
    // A session's call reads only the caller's own mockup; a credential-free page read keeps the catalog listing.
    if (caller !== undefined) {
      const own = await ownOf(caller);
      return send(res, 200, { mockups: own ? [own] : [] });
    }
    const sessions = await listMockupSessions();
    const mockups = await Promise.all(sessions.map(async (s) => {
      const data = await readSessionData(s.key);
      return mockupRecordOf(s.key, s.title, data.artifacts, data.asks);
    }));
    return send(res, 200, { mockups });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await route(req, res);
    } catch (err) {
      if (err instanceof HttpError || err instanceof SyntaxError || tooLarge(err)) return sendError(res, err);
      sendProblem(res, 503, `the catalog is unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { handle };
}
