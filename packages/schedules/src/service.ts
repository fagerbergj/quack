import type { IncomingMessage, ServerResponse } from 'node:http';
import { createMcpHandler, methodNotAllowed, minTrust, PageError, pageCursor, safeDecode, sendProblem, serviceHttp, submitToSession, tooLarge, type App, type AppContext, type DomainEvent, type ExtensionManifest, type LoopEvent, type SessionSubmission } from '@quack/sdk';
import { defaultLinkKey, eventVars, matchesEvent, renderStrictTemplate, renderTemplate } from './events.ts';
import { between, expiry, nextAfter, SCHEDULE_FIELDS, validate, type ActionParams, type Schedule } from './schedule.ts';
import { openSchedulesStore, type PendingTrigger, type ScheduleRow } from './store.ts';
import { schedulesMcpTools } from './tools.ts';

export type ServiceConfig = {
  distributorUrl: string;
  /** SQLite file on the service's volume; ':memory:' for tests. */
  dbPath: string;
  /** The distributor's QUACK_ADMIN_TOKEN, which a retention sweep needs to delete. */
  distributorToken?: string;
  /** Runs the retention sweep daily; off by default, so deleting is opt-in. */
  retentionSweep?: boolean;
  /** Deployment-declared schedules and event triggers synced with source='config' on boot without clobbering user/API overrides. */
  jobs?: Record<string, Omit<Schedule, 'id'>>;
  /** Subscribes to the distributor event stream for event-driven triggers and run.ended queue draining. */
  subscribe?: AppContext['subscribe'];
  /** Invokes a deterministic trigger action declared by a mounted extension app. */
  invokeAction?: AppContext['invokeAction'];
  /** Mounted extension manifests used to build the `/catalog` of events and actions. */
  manifests?: readonly ExtensionManifest[];
  now?: () => Date;
  fetch?: typeof fetch;
  tickMs?: number;
};

export type EventDispatchResult = { matched: number; fired: number; queued: number; capped: number; dropped: number };

const DAY_MS = 86_400_000;
const PENDING_TTL_MS = 6 * 3_600_000;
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

type PendingPayload = { submission: SessionSubmission; dedupeKey: string; roundKey?: string };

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

function resolveActionParams(params: ActionParams | undefined, vars: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params ?? {})) {
    if (typeof v !== 'string') {
      out[k] = v;
      continue;
    }
    const rendered = renderStrictTemplate(v, vars);
    if (rendered === undefined) return undefined;
    out[k] = rendered;
  }
  return out;
}

export function createSchedulesService(config: ServiceConfig): App & { tick(): Promise<void>; dispatchEvent(session: string, event: LoopEvent): Promise<EventDispatchResult>; stop(): Promise<void> } {
  const now = config.now ?? (() => new Date());
  const doFetch = config.fetch ?? fetch;
  const store = openSchedulesStore(config.dbPath);

  if (config.jobs) store.seedConfigJobs(config.jobs, now().toISOString());

  async function submitTime(s: Schedule, occurrence: Date): Promise<boolean> {
    if (s.action) {
      if (!config.invokeAction) return false;
      const res = await config.invokeAction(s.action, { ...s.params }, { trust: s.trust ?? 'private' }).catch(() => ({ ok: false, status: 500 }));
      return res.ok;
    }
    const requestId = `schedule:${s.id}:${occurrence.toISOString()}`;
    const target = s.workflow ? { workflow: s.workflow } : { agent: s.agent! };
    return (await submitToSession(config.distributorUrl, { key: s.sessionKey!, ...target, ...(s.trust && { trust: s.trust }), input: s.input!, requestId, ...(s.title && { title: s.title }) }, doFetch)).ok;
  }

  async function runDue(row: ScheduleRow, at: Date) {
    const s = JSON.parse(row.def) as Schedule;
    if (s.on || s.enabled === false) return;
    const last = store.lastOccurrence(row.id);
    const after = last ? new Date(last) : s.times ? new Date(0) : new Date(row.created);
    const [newest, ...older] = between(s, after, at);
    if (newest) {
      const useful = +at < expiry(s, newest);
      if (useful && !(await submitTime(s, newest))) return;
      store.recordRun(row.id, newest.toISOString(), useful ? 'fired' : 'missed', at.toISOString());
      for (const o of older) store.recordRun(row.id, o.toISOString(), 'missed', at.toISOString());
    }
    dropIfFinished(row, s);
  }

  function dropIfFinished(row: ScheduleRow, s: Schedule) {
    if (!s.times?.length) return;
    const final = new Date(Math.max(...s.times.map((t) => Date.parse(t)))).toISOString();
    const last = store.lastOccurrence(row.id);
    if (last !== null && last >= final) store.remove(row.id);
  }

  async function fetchSessionState(key: string): Promise<{ exists: boolean; running: boolean }> {
    const res = await doFetch(`${config.distributorUrl}/sessions/${encodeURIComponent(key)}`).catch(() => null);
    if (!res?.ok) return { exists: false, running: false };
    const body = await res.json().catch(() => null) as { state?: string } | null;
    return { exists: true, running: body?.state === 'running' };
  }

  // Only a busy/mid-run 409 is retryable; agent-mismatch and trust-violation 409s are permanent and never queued.
  async function isRetryableConflict(res: Response): Promise<boolean> {
    if (res.status !== 409) return false;
    const text = await res.text().catch(() => '');
    return !text || /\b(busy|mid-run)\b/i.test(text);
  }

  async function deliverPending(item: PendingTrigger): Promise<boolean> {
    const { submission, dedupeKey, roundKey } = item.payload as unknown as PendingPayload;
    const queuedAt = Date.parse(item.at);
    if (!Number.isNaN(queuedAt) && +now() - queuedAt >= PENDING_TTL_MS) {
      store.deletePending(item.id);
      store.updateRunStatus(item.triggerId, dedupeKey, 'expired', now().toISOString());
      return false;
    }
    const res = await submitToSession(config.distributorUrl, submission, doFetch).catch(() => null);
    if (!res) return false;
    if (res.ok) {
      const atIso = now().toISOString();
      store.deletePending(item.id);
      store.updateRunStatus(item.triggerId, dedupeKey, 'fired', atIso);
      if (roundKey) store.incrementRound(item.triggerId, roundKey, atIso);
      return true;
    }
    if (res.status < 500 && !(await isRetryableConflict(res))) store.deletePending(item.id);
    return false;
  }

  // Drained on every run.ended and retried on each periodic tick() if a session was still busy.
  async function drainPending(sessionKey?: string) {
    for (const item of store.pendingForSession(sessionKey)) {
      await deliverPending(item);
    }
  }

  async function submitOrQueueTrigger(s: Schedule, submission: SessionSubmission, dedupeKey: string, roundKey: string | undefined, out: EventDispatchResult) {
    const atIso = now().toISOString();
    const res = await submitToSession(config.distributorUrl, submission, doFetch).catch(() => null);
    if (res?.ok) {
      store.recordRun(s.id, dedupeKey, 'fired', atIso);
      if (roundKey) store.incrementRound(s.id, roundKey, atIso);
      out.fired++;
      return;
    }
    const busy = !res || res.status >= 500 || (await isRetryableConflict(res));
    if (busy && (s.whenBusy ?? 'queue') === 'queue') {
      store.enqueuePending(`${s.id}:${dedupeKey}`, s.id, submission.key, { submission, dedupeKey, ...(roundKey && { roundKey }) }, atIso);
      store.recordRun(s.id, dedupeKey, 'queued', atIso);
      out.queued++;
    } else if (busy && s.whenBusy === 'drop') {
      store.recordRun(s.id, dedupeKey, 'dropped', atIso);
      out.dropped++;
    }
  }

  function buildEventSubmission(s: Schedule, targetKey: string, scopedVars: Record<string, unknown>, dedupeKey: string, event: LoopEvent): SessionSubmission {
    const effectiveTrust = minTrust(event.trust, s.trust);
    const vars = effectiveTrust ? { ...scopedVars, trust: effectiveTrust } : scopedVars;
    const title = s.title ? renderTemplate(s.title, vars) : undefined;
    const target = s.workflow ? { workflow: s.workflow } : { agent: renderTemplate(s.agent!, vars).trim() || s.agent! };
    return {
      key: targetKey, ...target, trust: effectiveTrust,
      input: renderTemplate(s.input!, vars), requestId: `trigger:${s.id}:${dedupeKey}`,
      ...(title && { title }), ...(s.whenBusy === 'steer' && { whenBusy: 'steer' }),
    };
  }

  function resolveEventVars(session: string, event: LoopEvent): Record<string, unknown> {
    const dataObj = event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? (event.data as Record<string, unknown>) : {};
    const linkKey = defaultLinkKey(event.type, dataObj);
    return eventVars(event, session, linkKey ? store.getLink(linkKey)?.sessionKey : undefined);
  }

  async function checkSessionGate(s: Schedule, targetKey: string, dedupeKey: string, out: EventDispatchResult): Promise<boolean> {
    if (!s.on?.when?.sessionExists && s.whenBusy !== 'drop') return true;
    const state = await fetchSessionState(targetKey);
    if (s.on?.when?.sessionExists && !state.exists) return false;
    if (s.whenBusy === 'drop' && state.running) {
      store.recordRun(s.id, dedupeKey, 'dropped', now().toISOString());
      out.dropped++;
      return false;
    }
    return true;
  }

  function recordActionResult(s: Schedule, dedupeKey: string, roundKey: string | undefined, res: { ok: boolean; status?: number }, out: EventDispatchResult) {
    const atIso = now().toISOString();
    if (res.ok) {
      store.recordRun(s.id, dedupeKey, 'fired', atIso);
      if (roundKey) store.incrementRound(s.id, roundKey, atIso);
      out.fired++;
    } else if ((res.status ?? 500) < 500) {
      store.recordRun(s.id, dedupeKey, 'dropped', atIso);
      out.dropped++;
    }
  }

  async function fireActionTrigger(s: Schedule, vars: Record<string, unknown>, event: LoopEvent, out: EventDispatchResult) {
    if (!config.invokeAction) return;
    const resolved = resolveActionParams(s.params, vars);
    const dedupeKey = resolved ? (s.dedupeKey ? renderStrictTemplate(s.dedupeKey, vars) : event.id) : undefined;
    if (!resolved || !dedupeKey || store.hasRun(s.id, dedupeKey)) return;
    const maxRounds = s.on?.when?.maxRounds;
    const roundKey = maxRounds ? renderStrictTemplate(s.on?.when?.roundKey ?? s.action!, vars) : undefined;
    if (maxRounds && !roundKey) return;
    if (maxRounds && roundKey && store.getRound(s.id, roundKey) >= maxRounds) {
      store.recordRun(s.id, dedupeKey, 'capped', now().toISOString());
      out.capped++;
      return;
    }
    const res = await config.invokeAction(s.action!, resolved, { trust: minTrust(event.trust, s.trust), event }).catch(() => ({ ok: false, status: 500, detail: 'action threw' }));
    recordActionResult(s, dedupeKey, roundKey, res, out);
  }

  async function fireEventTrigger(s: Schedule, session: string, event: LoopEvent, out: EventDispatchResult) {
    const vars = resolveEventVars(session, event);
    if (s.action) return fireActionTrigger(s, vars, event, out);
    const targetKey = renderStrictTemplate(s.sessionKey!, vars)?.trim();
    if (!targetKey) return;
    const scopedVars = { ...vars, sessionKey: targetKey };
    const dedupeKey = s.dedupeKey ? renderStrictTemplate(s.dedupeKey, scopedVars) : event.id;
    if (!dedupeKey || store.hasRun(s.id, dedupeKey)) return;
    if (!(await checkSessionGate(s, targetKey, dedupeKey, out))) return;

    const maxRounds = s.on?.when?.maxRounds;
    const roundKey = maxRounds ? renderStrictTemplate(s.on?.when?.roundKey ?? '{{sessionKey}}', scopedVars) : undefined;
    if (maxRounds && !roundKey) return;
    if (maxRounds && roundKey && store.getRound(s.id, roundKey) >= maxRounds) {
      store.recordRun(s.id, dedupeKey, 'capped', now().toISOString());
      out.capped++;
      return;
    }

    await submitOrQueueTrigger(s, buildEventSubmission(s, targetKey, scopedVars, dedupeKey, event), dedupeKey, roundKey, out);
  }

  const PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i;

  function autoLinkDeliveredPr(session: string, event: LoopEvent) {
    if (!session || event.type !== 'artifact.delivered' || !event.data || typeof event.data !== 'object') return;
    const d = event.data as { kind?: unknown; link?: unknown };
    if (d.kind !== 'github.pr' && d.kind !== 'github.pr_body') return;
    const m = typeof d.link === 'string' ? PR_URL_RE.exec(d.link) : null;
    if (!m) return;
    store.setLink(`pr:${m[1]}#${m[2]}`, session, now().toISOString(), { prUrl: d.link, kind: d.kind });
  }

  const inflight = new Set<Promise<unknown>>();
  function track<T>(p: Promise<T>): Promise<T> {
    inflight.add(p);
    const done = () => { inflight.delete(p); };
    p.then(done, done);
    return p;
  }

  let stopped = false;

  function dispatchEvent(session: string, event: LoopEvent): Promise<EventDispatchResult> {
    if (stopped) return Promise.resolve({ matched: 0, fired: 0, queued: 0, capped: 0, dropped: 0 });
    return track(dispatchEventInner(session, event));
  }

  async function dispatchEventInner(session: string, event: LoopEvent): Promise<EventDispatchResult> {
    autoLinkDeliveredPr(session, event);
    if (event.type === 'run.ended' && session) await drainPending(session);
    const out: EventDispatchResult = { matched: 0, fired: 0, queued: 0, capped: 0, dropped: 0 };
    for (const row of store.rows()) {
      const s = JSON.parse(row.def) as Schedule;
      if (!s.on || s.enabled === false || !matchesEvent(s.on, event, session)) continue;
      out.matched++;
      try {
        await fireEventTrigger(s, session, event, out);
      } catch (err) {
        console.error(`schedules: trigger ${s.id} failed on ${event.type}: ${(err as Error).message}`);
      }
    }
    return out;
  }

  const unsubscribe = config.subscribe?.((session, event) => {
    void dispatchEvent(session, event).catch((err) => console.error(`schedules: event ${event.type}: ${err}`));
  });

  async function retentionOf(agents: string[]): Promise<Map<string, number | undefined>> {
    const found = await Promise.all(agents.map(async (name) => {
      const r = await doFetch(`${config.distributorUrl}/agents/${encodeURIComponent(name)}`);
      const view = r.ok ? ((await r.json()) as { definition?: { retention?: { idleDays?: unknown } } }) : undefined;
      const days = view?.definition?.retention?.idleDays;
      return [name, typeof days === 'number' ? days : undefined] as const;
    }));
    return new Map(found);
  }

  async function sweepRetention() {
    const sessions: Array<{ key: string; agent: string; lastActivity: string }> = [];
    for (let token = ''; ;) {
      const query = new URLSearchParams({ pageSize: '1000', q: '-state:running AND pendingAsks:0', ...(token && { pageToken: token }) });
      const page = (await (await doFetch(`${config.distributorUrl}/sessions?${query}`)).json()) as { sessions: typeof sessions; nextPageToken?: string };
      sessions.push(...page.sessions);
      if (!page.nextPageToken) break;
      token = page.nextPageToken;
    }
    const days = await retentionOf([...new Set(sessions.map((s) => s.agent))]);
    const idleDays = (s: (typeof sessions)[number]) => days.get(s.agent);
    // home:main is the standing Home conversation and must outlive any idle stretch.
    const due = sessions.filter((s) => s.key !== 'home:main' && idleDays(s) !== undefined && +now() - Date.parse(s.lastActivity) > idleDays(s)! * DAY_MS).map((s) => s.key);
    const deleted: string[] = [];
    const refused: Array<{ key: string; status: number }> = [];
    for (const key of due) {
      const headers = config.distributorToken ? { authorization: `Bearer ${config.distributorToken}` } : undefined;
      const r = await doFetch(`${config.distributorUrl}/sessions/${encodeURIComponent(key)}`, { method: 'DELETE', ...(headers && { headers }) });
      if (r.ok) deleted.push(key);
      else refused.push({ key, status: r.status });
    }
    return { due, deleted, refused };
  }

  let lastSweep = 0;
  async function tick() {
    if (config.retentionSweep && +now() - lastSweep >= DAY_MS) {
      const at = +now();
      await sweepRetention().then(() => (lastSweep = at), (err) => console.error(`schedules: retention: ${err}`));
    }
    const at = now();
    for (const row of store.rows()) {
      try {
        await runDue(row, at);
      } catch (err) {
        console.error(`schedules: ${row.id}: ${(err as Error).message}`);
      }
    }
    await drainPending();
  }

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
      return send(res, 200, buildCatalog(config.manifests)), true;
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

  async function handle(req: IncomingMessage, res: ServerResponse) {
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
  }

  let timer: NodeJS.Timeout | undefined;
  const loop = (): Promise<void> =>
    track(tick())
      .catch((err) => console.error(`schedules: tick failed: ${err}`))
      .finally(() => {
        if (!stopped) {
          timer = setTimeout(() => { void loop(); }, config.tickMs ?? 10_000);
          timer.unref();
        }
      });
  return {
    handle,
    tick,
    dispatchEvent,
    start: loop,
    stop() {
      stopped = true;
      clearTimeout(timer);
      unsubscribe?.();
      if (inflight.size === 0) {
        store.close();
        return Promise.resolve();
      }
      return (async () => {
        while (inflight.size > 0) await Promise.allSettled(inflight);
        store.close();
      })();
    },
  };
}
