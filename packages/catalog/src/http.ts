// The Sessions API's HTTP adapter (approved v9): the catalog's reads and a person's writes, in the approved wire shapes.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { IdempotencyCache, idempotencyKeyOf, ifMatchFails, isPermissionsMode, isSessionKey, safeDecode, SESSION_KEY, sendProblem, serviceHttp, tooLarge, weakEtag, withdrawnText, type PermissionsMode, type Withdrawal } from '@quack/sdk';
import type { Catalog, ListRequest } from './core.ts';
import { CursorError } from './keyset.ts';
import type { ArtifactRow, AskRow, Principal, SessionRow } from './port.ts';
import { QueryError } from './query.ts';
import { watchStream, type SetTimer } from './watch.ts';

/** Who the listener says is calling: a person or the tailnet through the proxy, or a session's own credential. */
export type Caller = Principal | { kind: 'session'; key: string; crossSession: boolean };

/** What a person's write needs beyond the catalog: the session's directory and process, and the session's own gate. */
export type SessionsApiDeps = {
  /** Deletes the session's directory, stopping its process; refused while it works or sleeps until a wake time. */
  deleteSession(key: string): Promise<'deleted' | 'absent' | { refused: string }>;
  /** Hands the answer to the session's gate or question, which waits on it: true, false when the session holds it answered,
   * `withdrawn` when the session withdrew the approval, `held` when it checks an approve before recording it, or the session's reason for refusing a malformed answer. */
  answer(key: string, ask: AskRow, resolution: { by: Principal; choice: string; text?: string; reason?: string }): Promise<boolean | string | { withdrawn: Withdrawal['reason'] } | { held: true }>;
  /** The session's wait for a model slot, shown on its row while it runs; one with `error` is a run waiting to retry its endpoint, shown while stopped too. */
  waiting?(key: string): { since: number; ahead: number; provider: string; error?: string } | undefined;
  /** A single session's read carries its own pick as `model` and the model its next run resolves to as `resolvedModel`. */
  model?(key: string): Promise<{ model?: string; resolvedModel?: string }>;
  /** Records the session's pick for its next run (null clears it); a string is why the model is refused. */
  setModel?(key: string, model: string | null): Promise<string | undefined>;
  /** A single session's permissions mode (`ask` or `auto`) and its resolved effective mode. */
  permissions?(key: string): Promise<{ permissions?: PermissionsMode; resolvedPermissions: PermissionsMode }>;
  /** Records the session's permissions mode (null clears it to follow Settings); a string is why it is refused. */
  setPermissions?(key: string, mode: PermissionsMode | null): Promise<string | undefined>;
  /** The server's build, as GET /version answers it, which the change stream's hello carries. */
  build?(): object;
  setTimer?: SetTimer;
  now?: () => number;
};

// Re-exported from the sdk, the one definition, so existing @quack/catalog imports keep working.
export { isSessionKey, SESSION_KEY };
const ASK_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const TITLE_MAX = 120;
const MODEL_MAX = 200;
const { send, json } = serviceHttp({ maxBody: 64 * 1024 });
const iso = (ms: number) => new Date(ms).toISOString();
const WATCH = '/sessions:watch';
const STREAMED = Symbol('streamed');

class Problem extends Error {
  status: number;
  extra?: Record<string, unknown>;
  constructor(status: number, detail: string, extra?: Record<string, unknown>) {
    super(detail);
    this.status = status;
    this.extra = extra;
  }
}

export const sessionWire = (s: SessionRow) => ({
  key: s.key, agent: s.agent, ...(s.title !== undefined && { title: s.title }), state: s.state, createdAt: iso(s.createdAt), lastActivity: iso(s.lastActivity),
  cost: { currencyCode: s.cost.currencyCode, amountMicros: s.cost.amountMicros.toString() }, tokens: s.tokens, pendingAsks: s.pendingAsks, checkingAsks: s.checkingAsks,
  ...(s.oldestAskAt !== undefined && { oldestAskAt: iso(s.oldestAskAt) }),
  ...(s.lastRun && { lastRun: { outcome: s.lastRun.outcome, endedAt: iso(s.lastRun.endedAt), failedSteps: s.lastRun.failedSteps } }),
});

export const askWire = (a: AskRow) => ({ ...a, createdAt: iso(a.createdAt), ...(a.resolvedAt !== undefined && { resolvedAt: iso(a.resolvedAt) }) });

// Full reads carry content; summary and cross-session lists omit it and report UTF-8 byte length instead.
export const artifactWire = (a: ArtifactRow, content: boolean) => {
  const { content: body, sealedAt, deliveries, ...rest } = a;
  return {
    ...rest,
    ...(content ? { content: body } : { bytes: Buffer.byteLength(body, 'utf8') }),
    sealedAt: iso(sealedAt),
    ...(deliveries && { deliveries: deliveries.map((d) => ({ ...d, at: iso(d.at) })) }),
  };
};

function parseBoolParam(name: string, raw: string): boolean {
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Problem(400, `${name} must be true or false`);
}

function includeContentOf(params: URLSearchParams, fallback: boolean): boolean {
  const inc = params.get('includeContent');
  const sum = params.get('summary');
  const incVal = inc === null ? undefined : parseBoolParam('includeContent', inc);
  const sumVal = sum === null ? undefined : parseBoolParam('summary', sum);
  if (incVal !== undefined && sumVal !== undefined && incVal === sumVal) {
    throw new Problem(400, 'includeContent and summary cannot contradict each other');
  }
  return incVal ?? (sumVal === undefined ? fallback : !sumVal);
}

function shapeOf(rest: string[]): string {
  if (rest.length === 2 && rest[0] === 'asks') return 'asks/:id';
  if (rest.length === 2 && rest[0] === 'artifacts') return 'artifacts/:kind';
  if (rest.length === 3 && rest[0] === 'artifacts') return 'artifacts/:kind/:version';
  return rest.join('/');
}

function listRequest(params: URLSearchParams): ListRequest {
  const size = params.get('pageSize');
  if (size !== null && !/^\d+$/.test(size)) throw new QueryError('pageSize must be an integer from 1 to 1000');
  return { q: params.get('q'), orderBy: params.get('orderBy'), ...(size !== null && { pageSize: Number(size) }), ...(params.get('pageToken') && { pageToken: params.get('pageToken')! }) };
}

const keyOf = (raw: string) => {
  const key = safeDecode(raw);
  if (!key || !isSessionKey(key)) throw new Problem(400, 'invalid session key');
  return key;
};

// A session credential reaches only its own key, and a cross-session list only with the home agent's grant; both are 404, never 403.
function mayRead(caller: Caller, key?: string) {
  if (caller.kind !== 'session') return;
  if (key === undefined ? !caller.crossSession : key !== caller.key) throw new Problem(404, key === undefined ? 'not found' : 'no such session');
}

function writer(caller: Caller): Principal {
  if (caller.kind === 'session') throw new Problem(401, 'a session credential cannot write through the Sessions API');
  return caller;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Problem(415, 'send application/json');
  const parsed = await json(req).catch((err) => { throw new Problem(tooLarge(err) ? 413 : 400, tooLarge(err) ? 'body too large' : 'the body is not JSON'); });
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Problem(400, 'the body must be an object');
  return parsed as Record<string, unknown>;
}

/** A `provider/model` reference as the Sessions API and the settings route take it. */
export const isModelRef = (v: unknown): v is string => typeof v === 'string' && v.length <= MODEL_MAX && /^[^/]+\/.+$/.test(v);

function validateSessionPatch(b: Record<string, unknown>) {
  const { title, state, model, permissions } = b;
  if (model !== undefined && model !== null && !isModelRef(model)) throw new Problem(400, 'model must be "provider/model" or null');
  if (permissions !== undefined && permissions !== null && !isPermissionsMode(permissions)) throw new Problem(400, 'permissions must be "ask", "auto", or null');
  if (title !== undefined && (typeof title !== 'string' || title.length > TITLE_MAX)) throw new Problem(400, `title must be text of at most ${TITLE_MAX} characters`);
  if (state !== undefined && state !== 'archived' && state !== 'stopped') throw new Problem(422, 'state may be written only as archived or stopped');
}

function patchOf(b: Record<string, unknown>): { title?: string | null; state?: 'archived' | 'stopped'; model?: string | null; permissions?: PermissionsMode | null } {
  validateSessionPatch(b);
  const { title, state, model, permissions } = b;
  return {
    ...(title !== undefined && { title: (title as string).trim() || null }),
    ...(state !== undefined && { state: state as 'archived' | 'stopped' }),
    ...(model !== undefined && { model: model as string | null }),
    ...(permissions !== undefined && { permissions: permissions as PermissionsMode | null }),
  };
}

function resolutionOf(b: Record<string, unknown>) {
  const r = b.resolution as Record<string, unknown> | undefined;
  if (typeof r !== 'object' || r === null || typeof r.choice !== 'string') throw new Problem(400, 'the body must be { resolution: { choice, text?, reason? } }');
  if ('by' in r) throw new Problem(400, 'resolution.by is set by the server from the credential, never sent');
  for (const k of ['text', 'reason'] as const) if (r[k] !== undefined && typeof r[k] !== 'string') throw new Problem(400, `resolution.${k} must be text`);
  return { choice: r.choice, ...(typeof r.text === 'string' && { text: r.text }), ...(typeof r.reason === 'string' && { reason: r.reason }) };
}

/** The Sessions API's routes over the catalog; false for a request that is not one of them. */
export function sessionsApi(catalog: Catalog, deps: SessionsApiDeps) {
  const idempotency = new IdempotencyCache({ now: deps.now });
  const wire = (s: SessionRow) => {
    // The distributor stops a run sleeping until its next try, so that wait outlives the process; a slot wait does not.
    const w = deps.waiting?.(s.key);
    const waiting = s.state === 'running' || (s.state === 'stopped' && w?.error) ? w : undefined;
    return waiting ? { ...sessionWire(s), waiting } : sessionWire(s);
  };

  async function patchSession(req: IncomingMessage, res: ServerResponse, key: string, caller: Caller) {
    const by = writer(caller);
    const change = patchOf(await body(req));
    const row = await catalog.getSession(key);
    if (!row) throw new Problem(404, 'no such session');
    if (req.headers['if-match'] !== undefined) {
      const current = await withModel(wire(row));
      if (ifMatchFails(req.headers['if-match'], weakEtag(current))) {
        throw new Problem(412, 'session has changed since ETag was read', { code: 'precondition_failed' });
      }
    }
    // Checked before any write, so a refused archive leaves the title as it was.
    if (change.state === 'archived' && row.state === 'running') throw new Problem(409, 'a running session cannot be archived');
    if (change.model !== undefined) await pick(key, change.model);
    if (change.permissions !== undefined) await pickPermissions(key, change.permissions);
    if (change.title !== undefined) await catalog.rename(key, change.title);
    if (change.state === 'archived') await catalog.archive(key);
    if (change.state === 'stopped') await catalog.unarchive(key);
    console.log(`session ${key} changed by ${by.kind === 'person' ? by.id : 'the tailnet'}`);
    const updated = await withModel(wire((await catalog.getSession(key))!));
    res.setHeader('etag', weakEtag(updated));
    return updated;
  }

  // Refused before any other field is written, so a bad model leaves the title and state as they were.
  async function pick(key: string, model: string | null) {
    if (!deps.setModel) throw new Problem(400, 'this server does not take a session model');
    const why = await deps.setModel(key, model);
    if (why) throw new Problem(400, why);
  }

  async function pickPermissions(key: string, mode: PermissionsMode | null) {
    if (!deps.setPermissions) throw new Problem(400, 'this server does not take session permissions');
    const why = await deps.setPermissions(key, mode);
    if (why) throw new Problem(400, why);
  }

  const withModel = async <T extends { key: string }>(w: T) => {
    const [{ model, resolvedModel }, perm] = await Promise.all([
      deps.model?.(w.key) ?? Promise.resolve<{ model?: string; resolvedModel?: string }>({}),
      deps.permissions?.(w.key) ?? Promise.resolve(undefined),
    ]);
    return {
      ...w,
      ...(model && { model }),
      ...(resolvedModel && { resolvedModel }),
      ...(perm?.permissions && { permissions: perm.permissions }),
      ...(perm && { resolvedPermissions: perm.resolvedPermissions }),
    };
  };

  async function deleteSession(key: string, caller: Caller) {
    writer(caller);
    if (!(await catalog.getSession(key))) throw new Problem(404, 'no such session');
    const out = await deps.deleteSession(key);
    if (typeof out === 'object') throw new Problem(409, `the session ${out.refused}`);
    await catalog.remove(key);
    return { key };
  }

  async function resolveAsk(req: IncomingMessage, res: ServerResponse, key: string, id: string, caller: Caller) {
    const by = writer(caller);
    const resolution = resolutionOf(await body(req));
    const idemKey = idempotencyKeyOf(req);
    const scope = `PATCH /sessions/${key}/asks/${id}:${by.kind === 'person' ? by.id : 'tailnet'}`;
    const hit = idemKey ? idempotency.lookup(scope, idemKey, resolution) : undefined;
    if (hit?.status === 'conflict') throw new Problem(409, 'Idempotency-Key was already used with a different request payload', { code: 'idempotency_conflict' });
    if (hit?.status === 'replay') {
      res.setHeader('idempotency-replayed', 'true');
      return hit.response.body;
    }
    const out = await applyAskResolution(key, id, by, resolution);
    if (idemKey && hit?.status === 'miss') idempotency.store(scope, idemKey, hit.bodyHash, { status: 200, body: out });
    return out;
  }

  async function applyAskResolution(key: string, id: string, by: Principal, resolution: { choice: string; text?: string; reason?: string }) {
    const ask = await catalog.getAsk(key, id);
    if (!ask) throw new Problem(404, 'no such ask');
    const taken = (ask.state === 'pending' || ask.state === 'checking') && (await deps.answer(key, ask, { by, ...resolution }));
    if (typeof taken === 'string') throw new Problem(400, taken);
    // The session's lifecycle stream moves a held approve to checking, then resolves it or makes it pending again.
    if (typeof taken === 'object' && 'held' in taken) return { ...askWire(ask), state: 'checking' };
    if (typeof taken === 'object' || ask.state === 'cancelled') throw new Problem(409, withdrawnText(typeof taken === 'object' ? taken.withdrawn : undefined));
    if (!taken) throw new Problem(409, `the ask is ${ask.state === 'resolved' ? ask.state : 'already answered'}`);
    await catalog.resolve(key, id, { by, ...resolution });
    return askWire((await catalog.getAsk(key, id))!);
  }

  async function one(req: IncomingMessage, res: ServerResponse, key: string, caller: Caller): Promise<unknown> {
    if (req.method === 'PATCH') return patchSession(req, res, key, caller);
    if (req.method === 'DELETE') return deleteSession(key, caller);
    mayRead(caller, key);
    const row = await catalog.getSession(key);
    if (!row) throw new Problem(404, 'no such session');
    const out = await withModel(wire(row));
    res.setHeader('etag', weakEtag(out));
    return out;
  }

  async function readArtifact(key: string, kindRaw: string, versionRaw: string | undefined, caller: Caller) {
    mayRead(caller, key);
    const kind = safeDecode(kindRaw);
    if (!kind) throw new Problem(400, 'invalid artifact kind');
    let version: number | undefined;
    if (versionRaw !== undefined) {
      const raw = safeDecode(versionRaw);
      if (!raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Problem(400, 'invalid artifact version');
      version = Number(raw);
    }
    if (!(await catalog.getSession(key))) throw new Problem(404, 'no such session');
    const row = await catalog.getArtifact(key, kind, version);
    if (!row) throw new Problem(404, 'no such artifact');
    return artifactWire(row, true);
  }

  async function sub(req: IncomingMessage, res: ServerResponse, url: URL, key: string, rest: string[], caller: Caller): Promise<unknown> {
    if (rest[0] === 'asks' && rest.length === 2) {
      const id = safeDecode(rest[1]!);
      if (!id || !ASK_ID.test(id)) throw new Problem(400, 'invalid ask id');
      if (req.method === 'PATCH') return resolveAsk(req, res, key, id, caller);
      mayRead(caller, key);
      const ask = await catalog.getAsk(key, id);
      if (!ask) throw new Problem(404, 'no such ask');
      return askWire(ask);
    }
    if (rest[0] === 'artifacts' && rest.length >= 2) return readArtifact(key, rest[1]!, rest[2], caller);
    mayRead(caller, key);
    if (!(await catalog.getSession(key))) throw new Problem(404, 'no such session');
    const req2 = { ...listRequest(url.searchParams), session: key };
    if (rest[0] === 'asks') return paged('asks', await catalog.listAsks(req2), askWire);
    const includeContent = includeContentOf(url.searchParams, true);
    return paged('artifacts', await catalog.listArtifacts(req2), (a) => artifactWire(a, includeContent));
  }

  async function top(url: URL, caller: Caller): Promise<unknown> {
    mayRead(caller);
    const r = listRequest(url.searchParams);
    if (url.pathname === '/sessions') return paged('sessions', await catalog.listSessions(r), wire);
    if (url.pathname === '/asks') return paged('asks', await catalog.listAsks(r), askWire);
    return paged('artifacts', await catalog.listArtifacts(r), (a) => artifactWire(a, false));
  }

  // The methods each route under /sessions/{key} answers.
  const METHODS: Record<string, string[]> = {
    '': ['GET', 'PATCH', 'DELETE'],
    asks: ['GET'],
    'asks/:id': ['GET', 'PATCH'],
    artifacts: ['GET'],
    'artifacts/:kind': ['GET'],
    'artifacts/:kind/:version': ['GET'],
  };

  // Which route a request is, or undefined for one this adapter does not serve.
  function routeOf(req: IncomingMessage, res: ServerResponse, url: URL): ((caller: Caller) => Promise<unknown>) | undefined {
    if (req.method === 'GET' && ['/sessions', '/asks', '/artifacts'].includes(url.pathname)) return (c) => top(url, c);
    const [root, key, ...rest] = url.pathname.split('/').slice(1);
    const shape = shapeOf(rest);
    if (root !== 'sessions' || key === undefined || !METHODS[shape]?.includes(req.method ?? '')) return undefined;
    return (c) => (shape === '' ? one(req, res, keyOf(key), c) : sub(req, res, url, keyOf(key), rest, c));
  }

  const watch = watchStream((fn) => catalog.subscribe(fn), { hello: () => deps.build?.() ?? {}, setTimer: deps.setTimer });
  // The stream reads as the session list does, so a caller that may list sessions may watch them.
  const watchRoute = (res: ServerResponse) => (caller: Caller) => (mayRead(caller), watch.open(res), STREAMED);

  const handle = async (req: IncomingMessage, res: ServerResponse, caller: Caller): Promise<boolean> => {
    const url = new URL(req.url ?? '', 'http://distributor');
    const route = req.method === 'GET' && url.pathname === WATCH ? watchRoute(res) : routeOf(req, res, url);
    if (!route) return false;
    try {
      const out = await route(caller);
      if (out !== STREAMED) send(res, 200, out);
    } catch (err) {
      if (err instanceof Problem) {
        if (err.status === 401) res.setHeader('www-authenticate', 'Bearer');
        sendProblem(res, err.status, err.message, err.extra);
      }
      else if (err instanceof QueryError || err instanceof CursorError) sendProblem(res, 400, err.message);
      else sendProblem(res, 503, `the catalog is unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    return true;
  };
  /** `stop` ends every change stream, so a draining server can close. */
  return Object.assign(handle, { stop: watch.stop });
}

function paged<T>(field: string, page: { rows: T[]; cursor?: string }, wire: (row: T) => unknown) {
  return { [field]: page.rows.map(wire), ...(page.cursor && { nextPageToken: page.cursor }) };
}
