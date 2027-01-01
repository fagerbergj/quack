import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  badRequest, createMcpHandler, isPlainObject, isSessionKey, methodNotAllowed, PageError, pageCursor, safeDecode,
  sendError, sendProblem, serviceHttp, unprocessable, type DomainEvent, type ExtensionManifest, type LoopEvent,
} from '@quack/sdk';
import { AUTOMATION_FIELDS, nextAfter, parseScalarParams, validate, type ActionParams, type Automation, type EventTrigger, type RunNowResult } from './automation.ts';
import type { AiTriageResult, McpToolResult } from './sessions-lifecycle.ts';
import { PENDING_TTL_MS, type AutomationRow, type AutomationsStore, type PauseState, type PendingTrigger, type RunsCursor } from './store.ts';
import { automationsMcpTools } from './tools.ts';

export { sweepAutoArchive } from './sessions-lifecycle.ts';

const DAY_MS = 86_400_000;
const RUNS_DEFAULT_LIMIT = 50;
const RUNS_MAX_LIMIT = 200;

type StoredPendingPayload = {
  kind?: string;
  dedupeKey?: string;
  action?: string;
  event?: { type?: string };
  submission?: { key?: string; title?: string; agent?: string; workflow?: string };
};

function pendingSummary(item: PendingTrigger, payload: StoredPendingPayload, rowDef?: Automation): { kind: 'action' | 'session'; title: string; detail: string } {
  if (payload.kind === 'action') {
    const action = payload.action ?? '';
    const title = rowDef?.title && !rowDef.title.includes('{{') ? rowDef.title : (payload.action ?? item.triggerId);
    return {
      kind: 'action',
      title,
      detail: payload.event?.type ? `${action} (${payload.event.type})` : action,
    };
  }
  const sub = payload.submission;
  return {
    kind: 'session',
    title: sub?.title ?? rowDef?.title ?? item.triggerId,
    detail: sub?.agent ?? sub?.workflow ?? item.sessionKey,
  };
}

const http = serviceHttp();
const { send } = http;
const cursor = pageCursor('automations');
const runsCursor = pageCursor('automation-runs');
const linksCursor = pageCursor('automation-links');
const roundsCursor = pageCursor('automation-rounds');

function mergePatch(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

function mergeEventTrigger(base: EventTrigger, patch: Record<string, unknown>): EventTrigger {
  const next = mergePatch(base, patch);
  if (isPlainObject(patch.when)) {
    const when = mergePatch(isPlainObject(base.when) ? (base.when as Record<string, unknown>) : {}, patch.when);
    if (Object.keys(when).length) next.when = when;
    else delete next.when;
  }
  return next as EventTrigger;
}

function applyMaxRounds(merged: Record<string, unknown>, value: unknown) {
  if (!isPlainObject(merged.on)) throw unprocessable('maxRounds is only valid on event triggers');
  const on = { ...(merged.on as Record<string, unknown>) };
  const when = mergePatch(isPlainObject(on.when) ? (on.when as Record<string, unknown>) : {}, { maxRounds: value });
  if (Object.keys(when).length) on.when = when;
  else delete on.when;
  merged.on = on;
}

function applyAutomationPatch(existing: Automation, raw: Record<string, unknown>, knownSkills?: ReadonlySet<string>): Automation {
  const unknown = Object.keys(raw).filter((k) => !AUTOMATION_FIELDS.has(k) && k !== 'maxRounds');
  if (unknown.length) throw unprocessable(`unknown field: ${unknown.join(', ')}`);
  const merged = mergePatch(existing, raw);
  delete merged.maxRounds;
  if (isPlainObject(raw.on) && isPlainObject(existing.on)) merged.on = mergeEventTrigger(existing.on, raw.on);
  if ('maxRounds' in raw) applyMaxRounds(merged, raw.maxRounds);
  try {
    return validate({ ...(merged as Omit<Automation, 'id'>), id: existing.id }, knownSkills ? { knownSkills } : undefined);
  } catch (err) {
    throw unprocessable((err as Error).message);
  }
}

function parseRunsLimit(raw: string | null): number {
  if (raw === null) return RUNS_DEFAULT_LIMIT;
  const n = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (n < 1 || n > RUNS_MAX_LIMIT) throw badRequest(`limit must be an integer from 1 to ${RUNS_MAX_LIMIT}`);
  return n;
}

function decodeStringTuple(codec: ReturnType<typeof pageCursor>, raw: string | null, len: number, label = 'invalid cursor'): string[] | undefined {
  if (raw === null) return undefined;
  if (!raw) throw badRequest(label);
  let decoded: string | undefined;
  try { decoded = codec.decode(raw); } catch (err) { throw err instanceof PageError ? badRequest(err.message) : err; }
  if (!decoded) throw badRequest(label);
  try {
    const parsed = JSON.parse(decoded) as unknown;
    if (Array.isArray(parsed) && parsed.length === len && parsed.every((x) => typeof x === 'string')) return parsed as string[];
  } catch { /* falls through */ }
  throw badRequest(label);
}

const cmpTuple = (a: readonly string[], b: readonly string[]) => {
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    return (i === 0 ? a[i]! > b[i]! : a[i]! < b[i]!) ? -1 : 1;
  }
  return 0;
};

function paginateTuples<T>(items: T[], url: URL, codec: ReturnType<typeof pageCursor>, keyOf: (item: T) => string[]) {
  const p = url.searchParams;
  if (!p.has('limit') && !p.has('cursor')) return { items };
  const limit = parseRunsLimit(p.get('limit'));
  const sorted = [...items].sort((a, b) => cmpTuple(keyOf(a), keyOf(b)));
  const after = decodeStringTuple(codec, p.get('cursor'), keyOf(sorted[0] ?? ({} as T)).length || (codec === linksCursor ? 2 : 3));
  const remaining = after ? sorted.filter((item) => cmpTuple(keyOf(item), after) > 0) : sorted;
  const page = remaining.slice(0, limit);
  const tail = page.at(-1);
  return { items: page, ...(remaining.length > limit && tail && { nextCursor: codec.encode(JSON.stringify(keyOf(tail))) }) };
}

function pageArgs(params: URLSearchParams): { limit: number; after: string } {
  try {
    return { limit: cursor.pageSize(params.get('pageSize')), after: cursor.decode(params.get('pageToken')) ?? '' };
  } catch (err) {
    throw err instanceof PageError ? badRequest(err.message) : err;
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
  const sessions: Array<{ key: string; agent: string; lastActivity: string; pinned?: boolean }> = [];
  for (let token = ''; ;) {
    const query = new URLSearchParams({ pageSize: '1000', q: '-state:running AND pendingAsks:0', ...(token && { pageToken: token }) });
    const page = (await (await doFetch(`${distributorUrl}/sessions?${query}`)).json()) as { sessions: typeof sessions; nextPageToken?: string };
    sessions.push(...page.sessions);
    if (!page.nextPageToken) break;
    token = page.nextPageToken;
  }
  const days = new Map(await Promise.all([...new Set(sessions.map((s) => s.agent))].map(async (name) => {
    const r = await doFetch(`${distributorUrl}/agents/${encodeURIComponent(name)}`);
    const d = r.ok ? ((await r.json()) as { definition?: { retention?: { idleDays?: unknown } } }).definition?.retention?.idleDays : undefined;
    return [name, typeof d === 'number' ? d : undefined] as const;
  })));
  // home:main and pinned threads outlive any idle stretch.
  const due = sessions.filter((s) => s.key !== 'home:main' && s.pinned !== true && days.get(s.agent) !== undefined && +now() - Date.parse(s.lastActivity) > days.get(s.agent)! * DAY_MS).map((s) => s.key);
  const deleted: string[] = [];
  const refused: Array<{ key: string; status: number }> = [];
  const headers = distributorToken ? { authorization: `Bearer ${distributorToken}` } : undefined;
  for (const key of due) {
    const r = await doFetch(`${distributorUrl}/sessions/${encodeURIComponent(key)}`, { method: 'DELETE', ...(headers && { headers }) });
    if (r.ok) deleted.push(key);
    else refused.push({ key, status: r.status });
  }
  return { due, deleted, refused };
}

function parseRunNowParams(body: Record<string, unknown>): ActionParams | undefined {
  try {
    return parseScalarParams(body.params);
  } catch (err) {
    throw badRequest((err as Error).message);
  }
}

export function createAutomationsRouter(deps: {
  store: AutomationsStore;
  manifests?: readonly ExtensionManifest[];
  knownSkills?: ReadonlySet<string>;
  now: () => Date;
  dispatchEvent: (session: string, event: LoopEvent) => Promise<unknown>;
  pause: (reason?: string) => PauseState;
  resume: () => PauseState;
  runNow: (id: string, overrideParams?: ActionParams) => Promise<RunNowResult>;
  listSessions: (args: Record<string, unknown>) => Promise<McpToolResult>;
  organizeSessions: (args: Record<string, unknown>) => Promise<McpToolResult>;
  getAiTriage: () => boolean;
  setAiTriage: (enabled: boolean) => boolean;
  suggestSessionLabels: (sessionKey: string) => Promise<AiTriageResult>;
}) {
  const { store, manifests, knownSkills, now, dispatchEvent, pause, resume, runNow, listSessions, organizeSessions, getAiTriage, setAiTriage, suggestSessionLabels } = deps;

  const view = (r: AutomationRow) => {
    const s = JSON.parse(r.def) as Automation;
    return {
      ...s,
      lastRun: s.on ? store.lastFiredAt(r.id) : store.lastFiredOccurrence(r.id),
      nextRun: s.enabled === false ? null : (nextAfter(s, now())?.toISOString() ?? null),
      missedRuns: store.runsOf(r.id, 'missed'),
      ...(s.on && { rounds: store.listRounds(r.id) }),
    };
  };

  function list(url: URL) {
    const { limit, after } = pageArgs(url.searchParams);
    const found = store.rowsAfter(after, limit + 1);
    const page = found.slice(0, limit);
    return {
      automations: page.map(view),
      ...store.getPauseState(),
      pendingCount: store.countPending(),
      ...(found.length > limit && { nextPageToken: cursor.encode(page.at(-1)!.id) }),
    };
  }

  function listRuns(url: URL) {
    const p = url.searchParams;
    const limit = parseRunsLimit(p.get('limit') ?? p.get('pageSize'));
    const tuple = decodeStringTuple(runsCursor, p.get('pageToken') ?? p.get('cursor'), 3, 'invalid runs cursor');
    const after: RunsCursor | undefined = tuple ? { at: tuple[0]!, automationId: tuple[1]!, occurrence: tuple[2]! } : undefined;
    const found = store.listRuns({ automationId: p.get('automationId')?.trim() || undefined, status: p.get('status')?.trim() || undefined, limit: limit + 1, after });
    const runs = found.slice(0, limit);
    const tail = runs.at(-1);
    return { runs, ...(found.length > limit && tail && { nextPageToken: runsCursor.encode(JSON.stringify([tail.at, tail.automationId, tail.occurrence])) }) };
  }

  function register(id: string, raw: unknown): { status: number; body: unknown } {
    if (!isPlainObject(raw)) throw badRequest('body must be a JSON object');
    const unknown = Object.keys(raw).filter((k) => !AUTOMATION_FIELDS.has(k));
    if (unknown.length) throw badRequest(`unknown field: ${unknown.join(', ')}`);
    let s: Automation;
    try { s = validate({ ...(raw as Omit<Automation, 'id'>), id }, knownSkills ? { knownSkills } : undefined); } catch (err) { throw badRequest((err as Error).message); }
    const existed = store.rowOf(id) !== undefined;
    store.upsert(id, 'api', s, now().toISOString());
    return { status: existed ? 200 : 201, body: view(store.rowOf(id)!) };
  }

  const mcpHandler = createMcpHandler({
    name: 'quack-automations', version: '1.0.0',
    tools: automationsMcpTools({
      list: () => store.rows().map(view), register, remove: (id) => store.remove(id),
      getPauseState: () => store.getPauseState(), pause, resume, runNow, listSessions, organizeSessions,
    }),
  });

  async function handleLinkRoute(method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (url.pathname === '/links') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      const { items: links, nextCursor } = paginateTuples(store.listLinks(), url, linksCursor, (l) => [l.updated, l.linkKey]);
      return send(res, 200, { links, ...(nextCursor && { nextCursor }) }), true;
    }
    const match = /^\/links\/([^/]+)$/.exec(url.pathname);
    if (!match) return false;
    const linkKey = safeDecode(match[1]!);
    if (!linkKey) throw badRequest('invalid linkKey');
    if (method === 'PUT') {
      const b = await http.jsonObject(req);
      if (typeof b.sessionKey !== 'string' || !b.sessionKey) throw badRequest('sessionKey is required');
      store.setLink(linkKey, b.sessionKey, now().toISOString(), b.meta as Record<string, unknown> | undefined);
      return send(res, 200, store.getLink(linkKey)), true;
    }
    if (method !== 'DELETE') return methodNotAllowed(res, 'PUT, DELETE'), true;
    if (!store.deleteLink(linkKey)) return sendProblem(res, 404, 'no such link'), true;
    return res.writeHead(204).end(), true;
  }

  function handleRoundRoute(method: string, url: URL, res: ServerResponse): boolean {
    if (url.pathname === '/rounds') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      const { items: rounds, nextCursor } = paginateTuples(store.listRounds(), url, roundsCursor, (r) => [r.updated, r.triggerId, r.roundKey]);
      return send(res, 200, { rounds, ...(nextCursor && { nextCursor }) }), true;
    }
    const m = /^\/rounds\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!m) return false;
    if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE'), true;
    const [tid, rkey] = [safeDecode(m[1]!), safeDecode(m[2]!)];
    if (!tid || !rkey) throw badRequest('invalid round identifier');
    if (!store.resetRound(tid, rkey)) return sendProblem(res, 404, 'no such round counter'), true;
    return res.writeHead(204).end(), true;
  }

  function describePending(item: PendingTrigger) {
    const row = store.rowOf(item.triggerId);
    const rowDef = row ? (JSON.parse(row.def) as Automation) : undefined;
    const parsedAt = Date.parse(item.at);
    const expiresAt = Number.isNaN(parsedAt) ? null : new Date(parsedAt + PENDING_TTL_MS).toISOString();
    return {
      id: item.id, triggerId: item.triggerId, sessionKey: item.sessionKey,
      ...pendingSummary(item, item.payload as StoredPendingPayload, rowDef),
      at: item.at, expiresAt,
    };
  }

  function handlePendingRoute(method: string, url: URL, res: ServerResponse): boolean {
    if (url.pathname === '/pending') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      return send(res, 200, { pending: store.pendingForSession().map(describePending) }), true;
    }
    const m = /^\/pending\/([^/]+)$/.exec(url.pathname);
    if (!m) return false;
    if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE'), true;
    const id = safeDecode(m[1]!);
    if (!id) throw badRequest('invalid pending trigger id');
    const item = store.getPending(id);
    if (!item || !store.deletePending(id)) return sendProblem(res, 404, 'no such pending trigger'), true;
    const payload = item.payload as StoredPendingPayload;
    if (typeof payload.dedupeKey === 'string' && payload.dedupeKey) {
      const meta = payload.kind === 'action' ? {} : { sessionKey: payload.submission?.key, title: payload.submission?.title };
      store.updateRunStatus(item.triggerId, payload.dedupeKey, 'dropped', now().toISOString(), { ...meta, detail: 'dropped by user' });
    }
    return res.writeHead(204).end(), true;
  }

  async function handlePause(method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    const body = await http.jsonObject(req, { optional: true });
    if (body.reason != null && typeof body.reason !== 'string') throw badRequest('reason must be a string');
    return send(res, 200, pause(typeof body.reason === 'string' ? body.reason : undefined)), true;
  }

  async function handleEventPost(method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    const b = (await http.jsonObject(req)) as Partial<DomainEvent>;
    if (typeof b.id !== 'string' || !b.id || typeof b.type !== 'string' || !b.type) throw badRequest('event id and type are required');
    const result = await dispatchEvent(b.session ?? '', { seq: 0, id: b.id, at: b.at ?? +now(), type: b.type, ...(b.trust && { trust: b.trust }), data: b.data ?? {} });
    return send(res, 200, result), true;
  }

  async function handleTriageRoute(method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (url.pathname === '/triage') {
      if (method === 'GET') return send(res, 200, { aiTriage: getAiTriage() }), true;
      if (method !== 'PUT') return methodNotAllowed(res, 'GET, PUT'), true;
      const b = await http.jsonObject(req);
      if (typeof b.aiTriage !== 'boolean') throw badRequest('aiTriage must be a boolean');
      return send(res, 200, { aiTriage: setAiTriage(b.aiTriage) }), true;
    }
    if (url.pathname === '/triage/suggest') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
      const b = await http.jsonObject(req);
      const key = typeof b.sessionKey === 'string' ? b.sessionKey.trim() : '';
      if (!key || !isSessionKey(key)) throw badRequest('sessionKey must be a valid session key');
      return send(res, 200, await suggestSessionLabels(key)), true;
    }
    return false;
  }

  async function handleAuxRoute(method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const simple: Record<string, [string, () => unknown]> = {
      '/state': ['GET', () => store.getPauseState()],
      '/resume': ['POST', () => resume()],
      '/catalog': ['GET', () => buildCatalog(manifests)],
      '/runs': ['GET', () => listRuns(url)],
    };
    const hit = simple[url.pathname];
    if (hit) return method === hit[0] ? (send(res, 200, hit[1]()), true) : (methodNotAllowed(res, hit[0]), true);
    if (url.pathname === '/pause') return handlePause(method, req, res);
    if (url.pathname === '/events') return handleEventPost(method, req, res);
    if (await handleTriageRoute(method, url, req, res)) return true;
    return (await handleLinkRoute(method, url, req, res)) || handleRoundRoute(method, url, res) || handlePendingRoute(method, url, res);
  }

  async function handleItemRoute(method: string, id: string, req: IncomingMessage, res: ServerResponse) {
    if (method === 'GET') {
      const row = store.rowOf(id);
      return row ? send(res, 200, view(row)) : sendProblem(res, 404, 'no such automation');
    }
    if (method === 'PUT') {
      const { status, body: out } = register(id, await http.jsonObject(req));
      return send(res, status, out);
    }
    if (method === 'PATCH') {
      const raw = await http.jsonObject(req);
      const row = store.rowOf(id);
      if (!row) return sendProblem(res, 404, 'no such automation');
      store.upsert(id, 'api', applyAutomationPatch(JSON.parse(row.def) as Automation, raw, knownSkills), row.created);
      return send(res, 200, view(store.rowOf(id)!));
    }
    if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE, GET, PATCH, PUT');
    if (!store.remove(id)) return sendProblem(res, 404, 'no such automation');
    res.writeHead(204).end();
  }

  async function handleRunNow(method: string, rawId: string, req: IncomingMessage, res: ServerResponse) {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    const id = safeDecode(rawId);
    if (id === undefined) throw badRequest('automationId is not valid percent-encoding');
    const body = await http.jsonObject(req, { optional: true });
    const out = await runNow(id, parseRunNowParams(body));
    return 'error' in out ? sendProblem(res, out.status, out.error) : send(res, out.status, out.body);
  }

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      const url = new URL(req.url ?? '', 'http://x');
      if (url.pathname === '/mcp') return await mcpHandler(req, res);
      const method = req.method ?? 'GET';
      if (url.pathname === '/') return method === 'GET' ? send(res, 200, list(url)) : methodNotAllowed(res, 'GET');
      if (await handleAuxRoute(method, url, req, res)) return;
      const runMatch = /^\/([^/]+)\/run$/.exec(url.pathname);
      if (runMatch) return await handleRunNow(method, runMatch[1]!, req, res);
      const one = /^\/([^/]+)$/.exec(url.pathname);
      if (!one) return sendProblem(res, 404, 'not found');
      const id = safeDecode(one[1]!);
      if (id === undefined) throw badRequest('automationId is not valid percent-encoding');
      await handleItemRoute(method, id, req, res);
    } catch (err) {
      sendError(res, err);
    }
  };
}
