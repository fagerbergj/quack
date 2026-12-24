import type { IncomingMessage, ServerResponse } from 'node:http';
import { createMcpHandler, methodNotAllowed, PageError, pageCursor, safeDecode, sendProblem, serviceHttp, tooLarge, type DomainEvent, type ExtensionManifest, type LoopEvent } from '@quack/sdk';
import { nextAfter, AUTOMATION_FIELDS, validate, type Automation, type EventTrigger } from './automation.ts';
import type { AutomationRow, AutomationsStore, PauseState, RunsCursor } from './store.ts';
import { automationsMcpTools } from './tools.ts';

const DAY_MS = 86_400_000;
const RUNS_DEFAULT_LIMIT = 50;
const RUNS_MAX_LIMIT = 200;
class BadRequest extends Error {}
class Unprocessable extends Error {}
class TooLarge extends Error {}

const http = serviceHttp();
const { send } = http;
const cursor = pageCursor('automations');
const runsCursor = pageCursor('automation-runs');
const linksCursor = pageCursor('automation-links');
const roundsCursor = pageCursor('automation-rounds');

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function mergeShallow(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

function mergeEventTrigger(base: EventTrigger, patch: Record<string, unknown>): EventTrigger {
  const next: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete next[k];
    else if (k === 'when' && isPlainObject(v)) {
      const when = mergeShallow(isPlainObject(base.when) ? (base.when as Record<string, unknown>) : {}, v);
      if (Object.keys(when).length) next.when = when;
      else delete next.when;
    } else next[k] = v;
  }
  return next as EventTrigger;
}

function applyMaxRounds(merged: Record<string, unknown>, value: unknown) {
  if (!isPlainObject(merged.on)) throw new Unprocessable('maxRounds is only valid on event triggers');
  const on = { ...(merged.on as Record<string, unknown>) };
  const when = isPlainObject(on.when) ? { ...(on.when as Record<string, unknown>) } : {};
  if (value === null) delete when.maxRounds;
  else when.maxRounds = value;
  if (Object.keys(when).length) on.when = when;
  else delete on.when;
  merged.on = on;
}

function applyAutomationPatch(existing: Automation, raw: Record<string, unknown>): Automation {
  const unknown = Object.keys(raw).filter((k) => !AUTOMATION_FIELDS.has(k) && k !== 'maxRounds');
  if (unknown.length) throw new Unprocessable(`unknown field: ${unknown.join(', ')}`);
  const merged: Record<string, unknown> = { ...existing };
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'maxRounds') continue;
    if (v === null) delete merged[k];
    else if (k === 'on' && isPlainObject(v) && isPlainObject(existing.on)) merged.on = mergeEventTrigger(existing.on, v);
    else merged[k] = v;
  }
  if ('maxRounds' in raw) applyMaxRounds(merged, raw.maxRounds);
  try {
    return validate({ ...(merged as Omit<Automation, 'id'>), id: existing.id });
  } catch (err) {
    throw new Unprocessable((err as Error).message);
  }
}

function parseRunsLimit(raw: string | null): number {
  if (raw === null) return RUNS_DEFAULT_LIMIT;
  const n = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (n < 1 || n > RUNS_MAX_LIMIT) throw new BadRequest(`limit must be an integer from 1 to ${RUNS_MAX_LIMIT}`);
  return n;
}

function parseRunsCursor(raw: string | null): RunsCursor | undefined {
  const parsed = decodeStringTuple(runsCursor, raw, 3, 'invalid runs cursor');
  return parsed ? { at: parsed[0]!, automationId: parsed[1]!, occurrence: parsed[2]! } : undefined;
}

function decodeStringTuple(codec: ReturnType<typeof pageCursor>, raw: string | null, len: number, label = 'invalid cursor'): string[] | undefined {
  if (raw === null) return undefined;
  if (!raw) throw new BadRequest(label);
  let decoded: string | undefined;
  try {
    decoded = codec.decode(raw);
  } catch (err) {
    throw err instanceof PageError ? new BadRequest(err.message) : err;
  }
  if (!decoded) throw new BadRequest(label);
  try {
    const parsed = JSON.parse(decoded) as unknown;
    if (Array.isArray(parsed) && parsed.length === len && parsed.every((x) => typeof x === 'string')) return parsed as string[];
  } catch { /* falls through */ }
  throw new BadRequest(label);
}

const cmpAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const cmpDesc = (a: string, b: string) => cmpAsc(b, a);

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

async function readOptionalJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await http.readBody(req).catch((err) => { throw tooLarge(err) ? new TooLarge() : new BadRequest((err as Error).message); });
  if (!raw.toString('utf8').trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new BadRequest('body is not JSON');
  }
  if (!isPlainObject(parsed)) throw new BadRequest('body must be a JSON object');
  return parsed;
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

export function createAutomationsRouter(deps: {
  store: AutomationsStore;
  manifests?: readonly ExtensionManifest[];
  now: () => Date;
  dispatchEvent: (session: string, event: LoopEvent) => Promise<unknown>;
  pause: (reason?: string) => PauseState;
  resume: () => PauseState;
}) {
  const { store, manifests, now, dispatchEvent, pause, resume } = deps;

  function view(r: AutomationRow) {
    const s = JSON.parse(r.def) as Automation;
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
    return { automations: page.map(view), ...store.getPauseState(), ...(found.length > limit && { nextPageToken: cursor.encode(page.at(-1)!.id) }) };
  }

  function listRuns(url: URL) {
    const p = url.searchParams;
    const limit = parseRunsLimit(p.get('limit') ?? p.get('pageSize'));
    const after = parseRunsCursor(p.get('pageToken') ?? p.get('cursor'));
    const automationId = p.get('automationId')?.trim() || undefined;
    const status = p.get('status')?.trim() || undefined;
    const found = store.listRuns({ automationId, status, limit: limit + 1, after });
    const runs = found.slice(0, limit);
    const tail = runs.at(-1);
    const nextPageToken = found.length > limit && tail ? runsCursor.encode(JSON.stringify([tail.at, tail.automationId, tail.occurrence])) : undefined;
    return { runs, ...(nextPageToken && { nextPageToken }) };
  }

  function patch(id: string, raw: unknown): ReturnType<typeof view> | undefined {
    const row = store.rowOf(id);
    if (!row) return undefined;
    if (!isPlainObject(raw)) throw new BadRequest('body must be a JSON object');
    const updated = applyAutomationPatch(JSON.parse(row.def) as Automation, raw);
    store.upsert(id, 'api', updated, row.created);
    return view(store.rowOf(id)!);
  }

  function register(id: string, raw: unknown): { status: number; body: unknown } {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new BadRequest('body must be a JSON object');
    const unknown = Object.keys(raw).filter((k) => !AUTOMATION_FIELDS.has(k));
    if (unknown.length) throw new BadRequest(`unknown field: ${unknown.join(', ')}`);
    let s: Automation;
    try {
      s = validate({ ...(raw as Omit<Automation, 'id'>), id });
    } catch (err) {
      throw new BadRequest((err as Error).message);
    }
    const existed = store.rowOf(id) !== undefined;
    store.upsert(id, 'api', s, now().toISOString());
    return { status: existed ? 200 : 201, body: view(store.rowOf(id)!) };
  }

  const mcpHandler = createMcpHandler({
    name: 'quack-automations',
    version: '1.0.0',
    tools: automationsMcpTools({
      list: () => store.rows().map(view),
      register: (id, raw) => register(id, raw),
      remove: (id) => store.remove(id),
      getPauseState: () => store.getPauseState(),
      pause,
      resume,
    }),
  });

  function listLinksPage(url: URL) {
    const p = url.searchParams;
    if (!p.has('limit') && !p.has('cursor')) return { links: store.listLinks() };
    const limit = parseRunsLimit(p.get('limit'));
    const after = decodeStringTuple(linksCursor, p.get('cursor'), 2);
    const sorted = store.listLinks().sort((a, b) => cmpDesc(a.updated, b.updated) || cmpAsc(a.linkKey, b.linkKey));
    const remaining = after ? sorted.filter((l) => l.updated < after[0]! || (l.updated === after[0]! && l.linkKey > after[1]!)) : sorted;
    const links = remaining.slice(0, limit);
    const tail = links.at(-1);
    const nextCursor = remaining.length > limit && tail ? linksCursor.encode(JSON.stringify([tail.updated, tail.linkKey])) : undefined;
    return { links, ...(nextCursor && { nextCursor }) };
  }

  function listRoundsPage(url: URL) {
    const p = url.searchParams;
    if (!p.has('limit') && !p.has('cursor')) return { rounds: store.listRounds() };
    const limit = parseRunsLimit(p.get('limit'));
    const after = decodeStringTuple(roundsCursor, p.get('cursor'), 3);
    const sorted = store.listRounds().sort((a, b) => cmpDesc(a.updated, b.updated) || cmpAsc(a.triggerId, b.triggerId) || cmpAsc(a.roundKey, b.roundKey));
    const remaining = after
      ? sorted.filter((r) => r.updated < after[0]! || (r.updated === after[0]! && (r.triggerId > after[1]! || (r.triggerId === after[1]! && r.roundKey > after[2]!))))
      : sorted;
    const rounds = remaining.slice(0, limit);
    const tail = rounds.at(-1);
    const nextCursor = remaining.length > limit && tail ? roundsCursor.encode(JSON.stringify([tail.updated, tail.triggerId, tail.roundKey])) : undefined;
    return { rounds, ...(nextCursor && { nextCursor }) };
  }

  async function handleLinkRoute(method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (url.pathname === '/links') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      return send(res, 200, listLinksPage(url)), true;
    }
    const match = /^\/links\/([^/]+)$/.exec(url.pathname);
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

  function handleRoundRoute(method: string, url: URL, res: ServerResponse): boolean {
    if (url.pathname === '/rounds') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      return send(res, 200, listRoundsPage(url)), true;
    }
    const roundMatch = /^\/rounds\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!roundMatch) return false;
    if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE'), true;
    const [tid, rkey] = [safeDecode(roundMatch[1]!), safeDecode(roundMatch[2]!)];
    if (!tid || !rkey) throw new BadRequest('invalid round identifier');
    if (!store.resetRound(tid, rkey)) return sendProblem(res, 404, 'no such round counter'), true;
    return res.writeHead(204).end(), true;
  }

  async function handleEventRoute(method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    const b = (await readJsonBody(req)) as Partial<DomainEvent>;
    if (typeof b?.id !== 'string' || !b.id || typeof b?.type !== 'string' || !b.type) throw new BadRequest('event id and type are required');
    const result = await dispatchEvent(b.session ?? '', { seq: 0, id: b.id, at: b.at ?? +now(), type: b.type, ...(b.trust && { trust: b.trust }), data: b.data ?? {} });
    return send(res, 200, result), true;
  }

  async function handlePauseRoute(method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (url.pathname === '/state') {
      return method === 'GET' ? (send(res, 200, store.getPauseState()), true) : (methodNotAllowed(res, 'GET'), true);
    }
    if (url.pathname === '/pause') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
      const body = await readOptionalJsonObject(req);
      if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') throw new BadRequest('reason must be a string');
      return send(res, 200, pause(typeof body.reason === 'string' ? body.reason : undefined)), true;
    }
    if (url.pathname === '/resume') {
      return method === 'POST' ? (send(res, 200, resume()), true) : (methodNotAllowed(res, 'POST'), true);
    }
    return false;
  }

  async function handleAuxRoute(method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const { pathname } = url;
    if (await handlePauseRoute(method, url, req, res)) return true;
    if (pathname === '/catalog') return method === 'GET' ? (send(res, 200, buildCatalog(manifests)), true) : (methodNotAllowed(res, 'GET'), true);
    if (pathname === '/runs') return method === 'GET' ? (send(res, 200, listRuns(url)), true) : (methodNotAllowed(res, 'GET'), true);
    if (await handleLinkRoute(method, url, req, res)) return true;
    if (handleRoundRoute(method, url, res)) return true;
    return pathname === '/events' ? handleEventRoute(method, req, res) : false;
  }

  async function handleItemRoute(method: string, id: string, req: IncomingMessage, res: ServerResponse) {
    if (method === 'GET') {
      const row = store.rowOf(id);
      return row ? send(res, 200, view(row)) : sendProblem(res, 404, 'no such automation');
    }
    if (method === 'PUT') {
      const { status, body: out } = register(id, await readJsonBody(req));
      return send(res, status, out);
    }
    if (method === 'PATCH') {
      const updated = patch(id, await readJsonBody(req));
      return updated ? send(res, 200, updated) : sendProblem(res, 404, 'no such automation');
    }
    if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE, GET, PATCH, PUT');
    if (!store.remove(id)) return sendProblem(res, 404, 'no such automation');
    res.writeHead(204).end();
  }

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      const url = new URL(req.url ?? '', 'http://x');
      if (url.pathname === '/mcp') return await mcpHandler(req, res);
      const method = req.method ?? 'GET';
      if (url.pathname === '/') return method === 'GET' ? send(res, 200, list(url)) : methodNotAllowed(res, 'GET');
      if (await handleAuxRoute(method, url, req, res)) return;
      const one = /^\/([^/]+)$/.exec(url.pathname);
      if (!one) return sendProblem(res, 404, 'not found');
      const id = safeDecode(one[1]!);
      if (id === undefined) throw new BadRequest('automationId is not valid percent-encoding');
      await handleItemRoute(method, id, req, res);
    } catch (err) {
      if (err instanceof TooLarge) return sendProblem(res, 413, 'body too large');
      if (err instanceof Unprocessable) return sendProblem(res, 422, err.message);
      sendProblem(res, err instanceof BadRequest ? 400 : 500, (err as Error).message);
    }
  };
}
