// The Sessions API's HTTP adapter (approved v9): the catalog's reads and a person's writes, in the approved wire shapes.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  badRequest, conflict, DELIVERABLE_KIND_MAX, DELIVERABLE_REF_MAX, DELIVERABLE_URL_MAX, DELIVERABLES_MAX,
  DISMISSED_LABELS_MAX, HttpError, IdempotencyCache, idempotencyKeyOf, ifMatchFails, isDeliverableStatus,
  isHttpUrl, isLabelSource, isPermissionsMode, isPlainObject, isSessionKey, LABEL_REASON_MAX, LABEL_RULE_MAX,
  LABEL_SUGGESTIONS_MAX, LABELS_MAX, normalizeLabelPath, notFound, safeDecode, sendError, sendProblem,
  serviceHttp, SESSION_KEY, tooLarge, unprocessable, weakEtag, withdrawnText, type PermissionsMode, type Withdrawal,
} from '@quack/sdk';
import type { Catalog, ListRequest } from './core.ts';
import { CursorError } from './keyset.ts';
import type {
  ArtifactRow, AskRow, Principal, SessionDeliverable, SessionLabel, SessionLabelSuggestion,
  SessionMetadataPatch, SessionRow, SessionTicket,
} from './port.ts';
import { QueryError } from './query.ts';
import { watchStream, type SetTimer } from './watch.ts';

/** Who the listener says is calling: a person or the tailnet through the proxy, or a session's own credential. */
export type Caller = Principal | { kind: 'session'; key: string; crossSession: boolean };

export type SessionsApiDeps = {
  deleteSession(key: string): Promise<'deleted' | 'absent' | { refused: string }>;
  answer(key: string, ask: AskRow, resolution: { by: Principal; choice: string; text?: string; reason?: string }): Promise<boolean | string | { withdrawn: Withdrawal['reason'] } | { held: true }>;
  waiting?(key: string): { since: number; ahead: number; provider: string; error?: string } | undefined;
  model?(key: string): Promise<{ model?: string; resolvedModel?: string }>;
  setModel?(key: string, model: string | null): Promise<string | undefined>;
  permissions?(key: string): Promise<{ permissions?: PermissionsMode; resolvedPermissions: PermissionsMode }>;
  setPermissions?(key: string, mode: PermissionsMode | null): Promise<string | undefined>;
  build?(): object;
  setTimer?: SetTimer;
  now?: () => number;
};

export { isSessionKey, SESSION_KEY };
const ASK_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const TITLE_MAX = 120;
const MODEL_MAX = 200;
const GROUP_MAX = 60;
const TICKET_REF_MAX = 160;
const TICKET_URL_MAX = 500;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const { send, json } = serviceHttp({ maxBody: 64 * 1024 });
const iso = (ms: number) => new Date(ms).toISOString();
const WATCH = '/sessions:watch';
const STREAMED = Symbol('streamed');

export const sessionWire = (s: SessionRow) => ({
  key: s.key, agent: s.agent, ...(s.title !== undefined && { title: s.title }), state: s.state, createdAt: iso(s.createdAt), lastActivity: iso(s.lastActivity),
  cost: { currencyCode: s.cost.currencyCode, amountMicros: s.cost.amountMicros.toString() }, tokens: s.tokens, pendingAsks: s.pendingAsks, checkingAsks: s.checkingAsks,
  ...(s.oldestAskAt !== undefined && { oldestAskAt: iso(s.oldestAskAt) }),
  ...(s.lastRun && { lastRun: { outcome: s.lastRun.outcome, endedAt: iso(s.lastRun.endedAt), failedSteps: s.lastRun.failedSteps } }),
  ...(s.group !== undefined && { group: s.group }),
  pinned: s.pinned,
  ...(s.snoozedUntil !== undefined && { snoozedUntil: iso(s.snoozedUntil) }),
  ...(s.ticket !== undefined && { ticket: s.ticket }),
  ...(s.expectedDeliverables !== undefined && {
    expectedDeliverables: s.expectedDeliverables.map((d) => ({
      kind: d.kind,
      ...(d.ref !== undefined && { ref: d.ref }),
      ...(d.url !== undefined && { url: d.url }),
      ...(d.status !== undefined && { status: d.status }),
      ...(d.deliveredAt !== undefined && { deliveredAt: iso(d.deliveredAt) }),
    })),
  }),
  ...(s.labels !== undefined && { labels: s.labels }),
  ...(s.labelSuggestions !== undefined && { labelSuggestions: s.labelSuggestions }),
  ...(s.dismissedLabels !== undefined && { dismissedLabels: s.dismissedLabels }),
});

export const askWire = (a: AskRow) => ({ ...a, createdAt: iso(a.createdAt), ...(a.resolvedAt !== undefined && { resolvedAt: iso(a.resolvedAt) }) });

export const artifactWire = (a: ArtifactRow, content: boolean) => {
  const { content: body, sealedAt, deliveries, ...rest } = a;
  return {
    ...rest, ...(content ? { content: body } : { bytes: Buffer.byteLength(body, 'utf8') }), sealedAt: iso(sealedAt),
    ...(deliveries && { deliveries: deliveries.map((d) => ({ ...d, at: iso(d.at) })) }),
  };
};

function parseBoolParam(name: string, raw: string): boolean {
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw badRequest(`${name} must be true or false`);
}

function includeContentOf(params: URLSearchParams, fallback: boolean): boolean {
  const inc = params.get('includeContent');
  const sum = params.get('summary');
  const incVal = inc === null ? undefined : parseBoolParam('includeContent', inc);
  const sumVal = sum === null ? undefined : parseBoolParam('summary', sum);
  if (incVal !== undefined && sumVal !== undefined && incVal === sumVal) throw badRequest('includeContent and summary cannot contradict each other');
  return incVal ?? (sumVal === undefined ? fallback : !sumVal);
}

const shapeOf = (rest: string[]) =>
  rest.length === 2 && rest[0] === 'asks' ? 'asks/:id'
    : rest.length === 2 && rest[0] === 'artifacts' ? 'artifacts/:kind'
      : rest.length === 3 && rest[0] === 'artifacts' ? 'artifacts/:kind/:version'
        : rest.join('/');

function listRequest(params: URLSearchParams): ListRequest {
  const size = params.get('pageSize');
  if (size !== null && !/^\d+$/.test(size)) throw new QueryError('pageSize must be an integer from 1 to 1000');
  return { q: params.get('q'), orderBy: params.get('orderBy'), ...(size !== null && { pageSize: Number(size) }), ...(params.get('pageToken') && { pageToken: params.get('pageToken')! }) };
}

function keyOf(raw: string): string {
  const key = safeDecode(raw);
  if (!key || !isSessionKey(key)) throw badRequest('invalid session key');
  return key;
}

function mayRead(caller: Caller, key?: string) {
  if (caller.kind !== 'session') return;
  if (key === undefined ? !caller.crossSession : key !== caller.key) throw notFound(key === undefined ? 'not found' : 'no such session');
}

function writer(caller: Caller): Principal {
  if (caller.kind === 'session') throw new HttpError(401, 'a session credential cannot write through the Sessions API', undefined, { 'www-authenticate': 'Bearer' });
  return caller;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'send application/json');
  const parsed = await json(req).catch((err) => { throw new HttpError(tooLarge(err) ? 413 : 400, tooLarge(err) ? 'body too large' : 'the body is not JSON'); });
  if (!isPlainObject(parsed)) throw badRequest('the body must be an object');
  return parsed;
}

/** A `provider/model` reference as the Sessions API and the settings route take it. */
export const isModelRef = (v: unknown): v is string => typeof v === 'string' && v.length <= MODEL_MAX && /^[^/]+\/.+$/.test(v);

function parseIsoTimestamp(field: string, v: unknown): number {
  if (typeof v !== 'string' || !ISO_TS.test(v)) throw badRequest(`${field} must be a valid ISO-8601 timestamp`);
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw badRequest(`${field} must be a valid ISO-8601 timestamp`);
  return ms;
}

function parseGroup(v: unknown): string | null {
  if (v === null) return null;
  if (typeof v !== 'string') throw badRequest(`group must be text of at most ${GROUP_MAX} characters or null`);
  const trimmed = v.trim();
  if (trimmed.length > GROUP_MAX) throw badRequest(`group must be text of at most ${GROUP_MAX} characters`);
  return trimmed || null;
}

function parseTicket(v: unknown): SessionTicket | null {
  if (v === null) return null;
  if (!isPlainObject(v) || typeof v.ref !== 'string') throw badRequest('ticket must be { ref, url? } or null');
  const ref = v.ref.trim();
  if (!ref || ref.length > TICKET_REF_MAX) throw badRequest(`ticket.ref must be non-empty text of at most ${TICKET_REF_MAX} characters`);
  if (v.url !== undefined) {
    if (typeof v.url !== 'string' || v.url.trim().length > TICKET_URL_MAX) throw badRequest(`ticket.url must be text of at most ${TICKET_URL_MAX} characters`);
    const url = v.url.trim();
    return url ? { ref, url } : { ref };
  }
  return { ref };
}

function parseDeliverableRef(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.trim().length > DELIVERABLE_REF_MAX) {
    throw badRequest(`expectedDeliverables.ref must be text of at most ${DELIVERABLE_REF_MAX} characters`);
  }
  return v.trim() || undefined;
}

function parseDeliverableUrl(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw badRequest(`expectedDeliverables.url must be an http(s) URL of at most ${DELIVERABLE_URL_MAX} characters`);
  const trimmed = v.trim();
  if (trimmed && !isHttpUrl(trimmed, DELIVERABLE_URL_MAX)) throw badRequest(`expectedDeliverables.url must be an http(s) URL of at most ${DELIVERABLE_URL_MAX} characters`);
  return trimmed || undefined;
}

function parseDeliverableStatus(v: unknown): SessionDeliverable['status'] {
  if (v === undefined || v === null) return undefined;
  if (!isDeliverableStatus(v)) throw badRequest('expectedDeliverables.status must be open, merged, closed, or delivered');
  return v;
}

function parseOptionalDeliverableFields(item: Record<string, unknown>): Omit<SessionDeliverable, 'kind'> {
  const ref = parseDeliverableRef(item.ref);
  const url = parseDeliverableUrl(item.url);
  const status = parseDeliverableStatus(item.status);
  const deliveredAt = item.deliveredAt === undefined || item.deliveredAt === null ? undefined : parseIsoTimestamp('expectedDeliverables.deliveredAt', item.deliveredAt);
  return { ...(ref && { ref }), ...(url && { url }), ...(status && { status }), ...(deliveredAt !== undefined && { deliveredAt }) };
}

function parseDeliverableItem(item: unknown): SessionDeliverable {
  if (typeof item === 'string') {
    const kind = item.trim();
    if (!kind || kind.length > DELIVERABLE_KIND_MAX) throw badRequest(`deliverable kind must be non-empty text of at most ${DELIVERABLE_KIND_MAX} characters`);
    return { kind };
  }
  if (!isPlainObject(item) || typeof item.kind !== 'string') throw badRequest('each expectedDeliverables item must be a kind string or { kind, ref?, url?, status?, deliveredAt? }');
  const kind = item.kind.trim();
  if (!kind || kind.length > DELIVERABLE_KIND_MAX) throw badRequest(`deliverable kind must be non-empty text of at most ${DELIVERABLE_KIND_MAX} characters`);
  return { kind, ...parseOptionalDeliverableFields(item) };
}

function parseExpectedDeliverables(v: unknown): SessionDeliverable[] | null {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length > DELIVERABLES_MAX) throw badRequest(`expectedDeliverables must be an array of at most ${DELIVERABLES_MAX} items or null`);
  return v.map(parseDeliverableItem);
}

function parseLabelObject(item: Record<string, unknown>): SessionLabel {
  const path = normalizeLabelPath(item.path);
  if (!path) throw badRequest('each label path must be normalized [a-z0-9._/-] text of at most 80 characters');
  const source = item.source === undefined ? 'user' : item.source;
  if (!isLabelSource(source)) throw badRequest('label source must be rule, model, or user');
  if (item.rule !== undefined && (typeof item.rule !== 'string' || item.rule.trim().length > LABEL_RULE_MAX)) {
    throw badRequest(`label rule must be text of at most ${LABEL_RULE_MAX} characters`);
  }
  if (item.locked !== undefined && typeof item.locked !== 'boolean') throw badRequest('label locked must be a boolean');
  const rule = typeof item.rule === 'string' ? item.rule.trim() || undefined : undefined;
  return { path, source, ...(rule && { rule }), ...(item.locked !== undefined && { locked: item.locked }) };
}

function parseLabelItem(item: unknown): SessionLabel {
  if (typeof item === 'string') {
    const path = normalizeLabelPath(item);
    if (!path) throw badRequest('each label path must be normalized [a-z0-9._/-] text of at most 80 characters');
    return { path, source: 'user', locked: true };
  }
  if (!isPlainObject(item)) throw badRequest('each labels item must be a path string or { path, source?, rule?, locked? }');
  return parseLabelObject(item);
}

function parseLabels(v: unknown): SessionLabel[] | null {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length > LABELS_MAX) throw badRequest(`labels must be an array of at most ${LABELS_MAX} items or null`);
  const byPath = new Map<string, SessionLabel>();
  for (const raw of v) {
    const label = parseLabelItem(raw);
    byPath.set(label.path, label);
  }
  return [...byPath.values()];
}

function parseLabelSuggestions(v: unknown): SessionLabelSuggestion[] | null {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length > LABEL_SUGGESTIONS_MAX) throw badRequest(`labelSuggestions must be an array of at most ${LABEL_SUGGESTIONS_MAX} items or null`);
  const byPath = new Map<string, SessionLabelSuggestion>();
  for (const item of v) {
    if (!isPlainObject(item)) throw badRequest('each labelSuggestions item must be { path, reason }');
    const path = normalizeLabelPath(item.path);
    if (!path) throw badRequest('labelSuggestions.path must be a valid label path');
    const reason = typeof item.reason === 'string' ? item.reason.trim() : '';
    if (!reason || reason.length > LABEL_REASON_MAX) throw badRequest(`labelSuggestions.reason must be non-empty text of at most ${LABEL_REASON_MAX} characters`);
    byPath.set(path, { path, reason });
  }
  return [...byPath.values()];
}

function parseDismissedLabels(v: unknown): string[] | null {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length > DISMISSED_LABELS_MAX) throw badRequest(`dismissedLabels must be an array of at most ${DISMISSED_LABELS_MAX} items or null`);
  const paths = new Set<string>();
  for (const item of v) {
    const path = normalizeLabelPath(item);
    if (!path) throw badRequest('each dismissedLabels item must be a valid label path');
    paths.add(path);
  }
  return [...paths];
}

type SessionPatch = Omit<SessionMetadataPatch, 'key'> & {
  title?: string | null;
  state?: 'archived' | 'stopped';
  model?: string | null;
  permissions?: PermissionsMode | null;
};

function validateSessionPatch(b: Record<string, unknown>) {
  const { title, state, model, permissions, pinned } = b;
  if (model !== undefined && model !== null && !isModelRef(model)) throw badRequest('model must be "provider/model" or null');
  if (permissions !== undefined && permissions !== null && !isPermissionsMode(permissions)) throw badRequest('permissions must be "ask", "auto", or null');
  if (title !== undefined && (typeof title !== 'string' || title.length > TITLE_MAX)) throw badRequest(`title must be text of at most ${TITLE_MAX} characters`);
  if (state !== undefined && state !== 'archived' && state !== 'stopped') throw unprocessable('state may be written only as archived or stopped');
  if (pinned !== undefined && typeof pinned !== 'boolean') throw badRequest('pinned must be a boolean');
}

function patchOf(b: Record<string, unknown>): SessionPatch {
  validateSessionPatch(b);
  const { title, state, model, permissions, group, pinned, snoozedUntil, ticket, expectedDeliverables, labels, labelSuggestions, dismissedLabels } = b;
  return {
    ...(title !== undefined && { title: (title as string).trim() || null }),
    ...(state !== undefined && { state: state as 'archived' | 'stopped' }),
    ...(model !== undefined && { model: model as string | null }),
    ...(permissions !== undefined && { permissions: permissions as PermissionsMode | null }),
    ...(group !== undefined && { group: parseGroup(group) }),
    ...(pinned !== undefined && { pinned: pinned as boolean }),
    ...(snoozedUntil !== undefined && { snoozedUntil: snoozedUntil === null ? null : parseIsoTimestamp('snoozedUntil', snoozedUntil) }),
    ...(ticket !== undefined && { ticket: parseTicket(ticket) }),
    ...(expectedDeliverables !== undefined && { expectedDeliverables: parseExpectedDeliverables(expectedDeliverables) }),
    ...(labels !== undefined && { labels: parseLabels(labels) }),
    ...(labelSuggestions !== undefined && { labelSuggestions: parseLabelSuggestions(labelSuggestions) }),
    ...(dismissedLabels !== undefined && { dismissedLabels: parseDismissedLabels(dismissedLabels) }),
  };
}

const METADATA_KEYS = ['group', 'pinned', 'snoozedUntil', 'ticket', 'expectedDeliverables', 'labels', 'labelSuggestions', 'dismissedLabels'] as const;

function metadataOf(c: SessionPatch): Omit<SessionMetadataPatch, 'key'> | undefined {
  const entries = METADATA_KEYS.filter((k) => c[k] !== undefined).map((k) => [k, c[k]] as const);
  return entries.length ? (Object.fromEntries(entries) as Omit<SessionMetadataPatch, 'key'>) : undefined;
}

function resolutionOf(b: Record<string, unknown>) {
  const r = b.resolution;
  if (!isPlainObject(r) || typeof r.choice !== 'string') throw badRequest('the body must be { resolution: { choice, text?, reason? } }');
  if ('by' in r) throw badRequest('resolution.by is set by the server from the credential, never sent');
  for (const k of ['text', 'reason'] as const) if (r[k] !== undefined && typeof r[k] !== 'string') throw badRequest(`resolution.${k} must be text`);
  return { choice: r.choice, ...(typeof r.text === 'string' && { text: r.text }), ...(typeof r.reason === 'string' && { reason: r.reason }) };
}

const METHODS: Record<string, string[]> = {
  '': ['GET', 'PATCH', 'DELETE'], asks: ['GET'], 'asks/:id': ['GET', 'PATCH'],
  artifacts: ['GET'], 'artifacts/:kind': ['GET'], 'artifacts/:kind/:version': ['GET'],
};
const paged = <T>(field: string, page: { rows: T[]; cursor?: string }, wire: (row: T) => unknown) =>
  ({ [field]: page.rows.map(wire), ...(page.cursor && { nextPageToken: page.cursor }) });

/** The Sessions API's routes over the catalog; false for a request that is not one of them. */
export function sessionsApi(catalog: Catalog, deps: SessionsApiDeps) {
  const idempotency = new IdempotencyCache({ now: deps.now });
  const wire = (s: SessionRow) => {
    const w = deps.waiting?.(s.key);
    const waiting = s.state === 'running' || (s.state === 'stopped' && w?.error) ? w : undefined;
    return waiting ? { ...sessionWire(s), waiting } : sessionWire(s);
  };

  async function applyPick(call: (() => Promise<string | undefined>) | undefined, missingMsg: string) {
    if (!call) throw badRequest(missingMsg);
    const why = await call();
    if (why) throw badRequest(why);
  }

  const withModel = async <T extends { key: string }>(w: T) => {
    const [{ model, resolvedModel }, perm] = await Promise.all([
      deps.model?.(w.key) ?? Promise.resolve<{ model?: string; resolvedModel?: string }>({}),
      deps.permissions?.(w.key) ?? Promise.resolve(undefined),
    ]);
    return { ...w, ...(model && { model }), ...(resolvedModel && { resolvedModel }), ...(perm?.permissions && { permissions: perm.permissions }), ...(perm && { resolvedPermissions: perm.resolvedPermissions }) };
  };

  async function patchSession(req: IncomingMessage, res: ServerResponse, key: string, caller: Caller) {
    const by = writer(caller);
    const change = patchOf(await body(req));
    const row = await catalog.getSession(key);
    if (!row) throw notFound('no such session');
    if (req.headers['if-match'] !== undefined && ifMatchFails(req.headers['if-match'], weakEtag(await withModel(wire(row))))) {
      throw new HttpError(412, 'session has changed since ETag was read', { code: 'precondition_failed' });
    }
    if (change.state === 'archived' && row.state === 'running') throw conflict('a running session cannot be archived');
    if (change.model !== undefined) await applyPick(deps.setModel ? () => deps.setModel!(key, change.model!) : undefined, 'this server does not take a session model');
    if (change.permissions !== undefined) await applyPick(deps.setPermissions ? () => deps.setPermissions!(key, change.permissions!) : undefined, 'this server does not take session permissions');
    if (change.title !== undefined) await catalog.rename(key, change.title);
    const meta = metadataOf(change);
    if (meta) await catalog.updateMetadata(key, meta);
    if (change.state === 'archived') await catalog.archive(key);
    if (change.state === 'stopped') await catalog.unarchive(key);
    console.log(`session ${key} changed by ${by.kind === 'person' ? by.id : 'the tailnet'}`);
    const updated = await withModel(wire((await catalog.getSession(key))!));
    res.setHeader('etag', weakEtag(updated));
    return updated;
  }

  async function deleteSession(key: string, caller: Caller) {
    writer(caller);
    if (!(await catalog.getSession(key))) throw notFound('no such session');
    const out = await deps.deleteSession(key);
    if (typeof out === 'object') throw conflict(`the session ${out.refused}`);
    await catalog.remove(key);
    return { key };
  }

  async function resolveAsk(req: IncomingMessage, res: ServerResponse, key: string, id: string, caller: Caller) {
    const by = writer(caller);
    const resolution = resolutionOf(await body(req));
    const idemKey = idempotencyKeyOf(req);
    const scope = `PATCH /sessions/${key}/asks/${id}:${by.kind === 'person' ? by.id : 'tailnet'}`;
    const hit = idemKey ? idempotency.lookup(scope, idemKey, resolution) : undefined;
    if (hit?.status === 'conflict') throw conflict('Idempotency-Key was already used with a different request payload', 'idempotency_conflict');
    if (hit?.status === 'replay') { res.setHeader('idempotency-replayed', 'true'); return hit.response.body; }
    const out = await applyAskResolution(key, id, by, resolution);
    if (idemKey && hit?.status === 'miss') idempotency.store(scope, idemKey, hit.bodyHash, { status: 200, body: out });
    return out;
  }

  async function applyAskResolution(key: string, id: string, by: Principal, resolution: { choice: string; text?: string; reason?: string }) {
    const ask = await catalog.getAsk(key, id);
    if (!ask) throw notFound('no such ask');
    const taken = (ask.state === 'pending' || ask.state === 'checking') && (await deps.answer(key, ask, { by, ...resolution }));
    if (typeof taken === 'string') throw badRequest(taken);
    if (typeof taken === 'object' && 'held' in taken) return { ...askWire(ask), state: 'checking' };
    if (typeof taken === 'object' || ask.state === 'cancelled') throw conflict(withdrawnText(typeof taken === 'object' ? taken.withdrawn : undefined));
    if (!taken) throw conflict(`the ask is ${ask.state === 'resolved' ? ask.state : 'already answered'}`);
    await catalog.resolve(key, id, { by, ...resolution });
    return askWire((await catalog.getAsk(key, id))!);
  }

  async function one(req: IncomingMessage, res: ServerResponse, key: string, caller: Caller): Promise<unknown> {
    if (req.method === 'PATCH') return patchSession(req, res, key, caller);
    if (req.method === 'DELETE') return deleteSession(key, caller);
    mayRead(caller, key);
    const row = await catalog.getSession(key);
    if (!row) throw notFound('no such session');
    const out = await withModel(wire(row));
    res.setHeader('etag', weakEtag(out));
    return out;
  }

  async function readArtifact(key: string, kindRaw: string, versionRaw: string | undefined, caller: Caller) {
    mayRead(caller, key);
    const kind = safeDecode(kindRaw);
    if (!kind) throw badRequest('invalid artifact kind');
    let version: number | undefined;
    if (versionRaw !== undefined) {
      const raw = safeDecode(versionRaw);
      if (!raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw badRequest('invalid artifact version');
      version = Number(raw);
    }
    if (!(await catalog.getSession(key))) throw notFound('no such session');
    const row = await catalog.getArtifact(key, kind, version);
    if (!row) throw notFound('no such artifact');
    return artifactWire(row, true);
  }

  async function sub(req: IncomingMessage, res: ServerResponse, url: URL, key: string, rest: string[], caller: Caller): Promise<unknown> {
    if (rest[0] === 'asks' && rest.length === 2) {
      const id = safeDecode(rest[1]!);
      if (!id || !ASK_ID.test(id)) throw badRequest('invalid ask id');
      if (req.method === 'PATCH') return resolveAsk(req, res, key, id, caller);
      mayRead(caller, key);
      const ask = await catalog.getAsk(key, id);
      if (!ask) throw notFound('no such ask');
      return askWire(ask);
    }
    if (rest[0] === 'artifacts' && rest.length >= 2) return readArtifact(key, rest[1]!, rest[2], caller);
    mayRead(caller, key);
    if (!(await catalog.getSession(key))) throw notFound('no such session');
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

  function routeOf(req: IncomingMessage, res: ServerResponse, url: URL): ((caller: Caller) => Promise<unknown>) | undefined {
    if (req.method === 'GET' && ['/sessions', '/asks', '/artifacts'].includes(url.pathname)) return (c) => top(url, c);
    const [root, key, ...rest] = url.pathname.split('/').slice(1);
    const shape = shapeOf(rest);
    if (root !== 'sessions' || key === undefined || !METHODS[shape]?.includes(req.method ?? '')) return undefined;
    return (c) => (shape === '' ? one(req, res, keyOf(key), c) : sub(req, res, url, keyOf(key), rest, c));
  }

  const watch = watchStream((fn) => catalog.subscribe(fn), { hello: () => deps.build?.() ?? {}, setTimer: deps.setTimer });
  const watchRoute = (res: ServerResponse) => (caller: Caller) => (mayRead(caller), watch.open(res), STREAMED);

  const handle = async (req: IncomingMessage, res: ServerResponse, caller: Caller): Promise<boolean> => {
    const url = new URL(req.url ?? '', 'http://distributor');
    const route = req.method === 'GET' && url.pathname === WATCH ? watchRoute(res) : routeOf(req, res, url);
    if (!route) return false;
    try {
      const out = await route(caller);
      if (out !== STREAMED) send(res, 200, out);
    } catch (err) {
      if (err instanceof HttpError) sendError(res, err);
      else if (err instanceof QueryError || err instanceof CursorError) sendProblem(res, 400, err.message);
      else sendProblem(res, 503, `the catalog is unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    return true;
  };
  return Object.assign(handle, { stop: watch.stop });
}
