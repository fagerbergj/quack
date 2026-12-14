import type { IncomingMessage, ServerResponse } from 'node:http';
import { createMcpHandler, methodNotAllowed, PageError, pageCursor, safeDecode, sendProblem, serviceHttp, tooLarge, type DomainEvent, type ExtensionManifest, type LoopEvent } from '@quack/sdk';
import { nextAfter, SCHEDULE_FIELDS, validate, type Schedule } from './schedule.ts';
import type { ScheduleRow, SchedulesStore } from './store.ts';
import { schedulesMcpTools } from './tools.ts';

const DAY_MS = 86_400_000;
class BadRequest extends Error {}
class TooLarge extends Error {}

const http = serviceHttp();
const { send } = http;
const cursor = pageCursor('schedules');

function pageArgs(params: URLSearchParams): { limit: number; after: string } {
  try {
    return { limit: cursor.pageSize(params.get('pageSize')), after: cursor.decode(params.get('pageToken')) ?? '' };
  } catch (err) {
    throw err instanceof PageError ? new BadRequest(err.message) : err;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const raw = await http.readBody(req).catch((err) => { throw tooLarge(err) ? new TooLarge() : new BadRequest((err as Error).message); });
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new BadRequest('body is not JSON');
  }
}

const CORE_EVENTS: ReadonlyArray<{ type: string; source: string; description: string; fields: readonly string[] }> = [
  { type: 'session.created', source: 'core', description: 'New session created', fields: ['session', 'agent', 'version'] },
  { type: 'run.started', source: 'core', description: 'Session run started', fields: ['session', 'run'] },
  { type: 'run.ended', source: 'core', description: 'Session run finished', fields: ['session', 'run', 'outcome', 'lastMessage'] },
  { type: 'ask.opened', source: 'core', description: 'Approval or question opened', fields: ['session', 'id', 'type'] },
  { type: 'ask.resolved', source: 'core', description: 'Approval or question resolved', fields: ['session', 'id', 'choice', 'reason'] },
  { type: 'artifact.sealed', source: 'core', description: 'Artifact version sealed', fields: ['session', 'kind', 'version', 'summary'] },
  { type: 'artifact.delivered', source: 'core', description: 'Artifact delivered externally', fields: ['session', 'kind', 'version', 'where', 'link', 'meta'] },
  { type: 'artifact.approved', source: 'core', description: 'Artifact approved by human', fields: ['session', 'kind', 'version', 'approvalId', 'note'] },
  { type: 'artifact.changes_requested', source: 'core', description: 'Changes requested on artifact', fields: ['session', 'kind', 'version', 'approvalId', 'note'] },
];

function buildCatalog(manifests: readonly ExtensionManifest[] | undefined) {
  const events = [...CORE_EVENTS];
  const actions: Array<{ id: string; app: string; name: string; description: string; params: readonly string[] }> = [];
  for (const m of manifests ?? []) {
    for (const ev of m.emits ?? []) events.push({ type: ev.type, source: m.name, description: ev.description, fields: ev.fields ?? [] });
    for (const a of m.triggerActions ?? []) actions.push({ id: `${m.name}.${a.name}`, app: m.name, name: a.name, description: a.description, params: a.params ?? [] });
  }
  return { events, actions };
}

export async function sweepIdleRetention(opts: { distributorUrl: string; distributorToken?: string; doFetch: typeof fetch; now: () => Date }) {
  const { distributorUrl, distributorToken, doFetch, now } = opts;
  const sessions: Array<{ key: string; agent: string; lastActivity: string }> = [];
  for (let token = ''; ;) {
    const query = new URLSearchParams({ pageSize: '1000', q: '-state:running AND pendingAsks:0', ...(token && { pageToken: token }) });
    const page = (await (await doFetch(`${distributorUrl}/sessions?${query}`)).json()) as { sessions: typeof sessions; nextPageToken?: string };
    sessions.push(...page.sessions);
    if (!page.nextPageToken) break;
    token = page.nextPageToken;
  }
  const found = await Promise.all([...new Set(sessions.map((s) => s.agent))].map(async (name) => {
    const r = await doFetch(`${distributorUrl}/agents/${encodeURIComponent(name)}`);
    const view = r.ok ? ((await r.json()) as { definition?: { retention?: { idleDays?: unknown } } }) : undefined;
    const days = view?.definition?.retention?.idleDays;
    return [name, typeof days === 'number' ? days : undefined] as const;
  }));
  const days = new Map(found);
  const idleDays = (s: (typeof sessions)[number]) => days.get(s.agent);
  // home:main is the standing Home conversation and must outlive any idle stretch.
  const due = sessions.filter((s) => s.key !== 'home:main' && idleDays(s) !== undefined && +now() - Date.parse(s.lastActivity) > idleDays(s)! * DAY_MS).map((s) => s.key);
  const deleted: string[] = [];
  const refused: Array<{ key: string; status: number }> = [];
  for (const key of due) {
    const headers = distributorToken ? { authorization: `Bearer ${distributorToken}` } : undefined;
    const r = await doFetch(`${distributorUrl}/sessions/${encodeURIComponent(key)}`, { method: 'DELETE', ...(headers && { headers }) });
    if (r.ok) deleted.push(key);
    else refused.push({ key, status: r.status });
  }
  return { due, deleted, refused };
}

export function createSchedulesRouter(deps: {
  store: SchedulesStore;
  manifests?: readonly ExtensionManifest[];
  now: () => Date;
  dispatchEvent: (session: string, event: LoopEvent) => Promise<unknown>;
}) {
  const { store, manifests, now, dispatchEvent } = deps;

  function view(r: ScheduleRow) {
    const s = JSON.parse(r.def) as Schedule;
    return {
      ...s,
      lastRun: s.on ? store.lastFiredAt(r.id) : store.lastFiredOccurrence(r.id),
      nextRun: s.enabled === false ? null : (nextAfter(s, now())?.toISOString() ?? null),
      missedRuns: store.runsOf(r.id, 'missed'),
      ...(s.on && { rounds: store.listRounds(r.id) }),
    };
  }

  function list(url: URL) {
    const { limit, after } = pageArgs(url.searchParams);
    const found = store.rowsAfter(after, limit + 1);
    const page = found.slice(0, limit);
    return { schedules: page.map(view), ...(found.length > limit && { nextPageToken: cursor.encode(page.at(-1)!.id) }) };
  }

  function register(id: string, raw: unknown): { status: number; body: unknown } {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new BadRequest('body must be a JSON object');
    const unknown = Object.keys(raw).filter((k) => !SCHEDULE_FIELDS.has(k));
    if (unknown.length) throw new BadRequest(`unknown field: ${unknown.join(', ')}`);
    let s: Schedule;
    try {
      s = validate({ ...(raw as Omit<Schedule, 'id'>), id });
    } catch (err) {
      throw new BadRequest((err as Error).message);
    }
    const existed = store.rowOf(id) !== undefined;
    store.upsert(id, 'api', s, now().toISOString());
    return { status: existed ? 200 : 201, body: view(store.rowOf(id)!) };
  }

  const mcpHandler = createMcpHandler({
    name: 'quack-schedules',
    version: '1.0.0',
    tools: schedulesMcpTools({
      list: () => store.rows().map(view),
      register: (id, raw) => register(id, raw),
      remove: (id) => store.remove(id),
    }),
  });

  async function handleLinkRoute(method: string, pathname: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (pathname === '/links') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      return send(res, 200, { links: store.listLinks() }), true;
    }
    const match = /^\/links\/([^/]+)$/.exec(pathname);
    if (!match) return false;
    const linkKey = safeDecode(match[1]!);
    if (!linkKey) throw new BadRequest('invalid linkKey');
    if (method === 'PUT') {
      const b = (await readJsonBody(req)) as { sessionKey?: unknown; meta?: Record<string, unknown> } | null;
      if (typeof b?.sessionKey !== 'string' || !b.sessionKey) throw new BadRequest('sessionKey is required');
      store.setLink(linkKey, b.sessionKey, now().toISOString(), b.meta);
      return send(res, 200, store.getLink(linkKey)), true;
    }
    if (method !== 'DELETE') return methodNotAllowed(res, 'PUT, DELETE'), true;
    if (!store.deleteLink(linkKey)) return sendProblem(res, 404, 'no such link'), true;
    return res.writeHead(204).end(), true;
  }

  function handleRoundRoute(method: string, pathname: string, res: ServerResponse): boolean {
    if (pathname === '/rounds') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      return send(res, 200, { rounds: store.listRounds() }), true;
    }
    const roundMatch = /^\/rounds\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (!roundMatch) return false;
    if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE'), true;
    const [tid, rkey] = [safeDecode(roundMatch[1]!), safeDecode(roundMatch[2]!)];
    if (!tid || !rkey) throw new BadRequest('invalid round identifier');
    if (!store.resetRound(tid, rkey)) return sendProblem(res, 404, 'no such round counter'), true;
    return res.writeHead(204).end(), true;
  }

  async function handleAuxRoute(method: string, pathname: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (pathname === '/catalog') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      return send(res, 200, buildCatalog(manifests)), true;
    }
    if (await handleLinkRoute(method, pathname, req, res)) return true;
    if (handleRoundRoute(method, pathname, res)) return true;
    if (pathname !== '/events') return false;
    if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    const b = (await readJsonBody(req)) as Partial<DomainEvent>;
    if (typeof b?.id !== 'string' || !b.id || typeof b?.type !== 'string' || !b.type) throw new BadRequest('event id and type are required');
    const result = await dispatchEvent(b.session ?? '', { seq: 0, id: b.id, at: b.at ?? +now(), type: b.type, ...(b.trust && { trust: b.trust }), data: b.data ?? {} });
    return send(res, 200, result), true;
  }

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      const url = new URL(req.url ?? '', 'http://x');
      if (url.pathname === '/mcp') return await mcpHandler(req, res);
      const method = req.method ?? 'GET';
      if (url.pathname === '/') return method === 'GET' ? send(res, 200, list(url)) : methodNotAllowed(res, 'GET');
      if (await handleAuxRoute(method, url.pathname, req, res)) return;
      const one = /^\/([^/]+)$/.exec(url.pathname);
      if (!one) return sendProblem(res, 404, 'not found');
      const id = safeDecode(one[1]!);
      if (id === undefined) throw new BadRequest('scheduleId is not valid percent-encoding');
      if (method === 'PUT') {
        const { status, body: out } = register(id, await readJsonBody(req));
        return send(res, status, out);
      }
      if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE, PUT');
      if (!store.remove(id)) return sendProblem(res, 404, 'no such schedule');
      res.writeHead(204).end();
    } catch (err) {
      if (err instanceof TooLarge) return sendProblem(res, 413, 'body too large');
      sendProblem(res, err instanceof BadRequest ? 400 : 500, (err as Error).message);
    }
  };
}
