import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { methodNotAllowed, safeDecode, safeEqual, sendProblem, serviceHttp, tooLarge } from '@quack/sdk';
import { decodeCursor, type NewsDb } from './db.ts';
import type { NewsRunner } from './runner.ts';
import type {
  BatchFailure,
  FieldError,
  Item,
  ItemDisposition,
  RunStatus,
  RunTrigger,
  SourceKind,
  SourceStatus,
  Summary,
} from './types.ts';
import {
  isRecord,
  ITEM_STATES,
  MUTE_SCOPES,
  SOURCE_KINDS,
  validateItemUpdate,
  validateMuteCreate,
  validateProfileUpdate,
  validateRunCreate,
  validateSourceConfig,
  validateSourceCreate,
  validateSourceUpdate,
} from './validate.ts';

const http = serviceHttp();
const SOURCE_STATUSES = new Set<SourceStatus>(['active', 'paused']);
const RUN_STATUSES = new Set<RunStatus>(['queued', 'running', 'completed', 'partially_completed', 'failed']);
const RUN_TRIGGERS = new Set<RunTrigger>(['manual', 'automations']);
const ITEM_DISPOSITIONS = new Set<ItemDisposition>(['curated', 'filtered']);

export type NewsRouterDeps = {
  db: NewsDb;
  runner: NewsRunner;
  now: () => number;
  proxySecret?: string;
  principalOf?: (req: IncomingMessage) => string | undefined;
  fetchAutomationLink?: () => Promise<{ automationId: string; automationLabel: string; nextScheduledRunAt: string | null } | undefined>;
};

function defaultPrincipalOf(req: IncomingMessage, proxySecret?: string): string | undefined {
  const user = req.headers['x-authentik-username'];
  if (user === undefined) return 'tailnet';
  const proof = req.headers['x-quack-proxy-secret'];
  if (!proxySecret || typeof proof !== 'string' || !safeEqual(proof, proxySecret) || typeof user !== 'string' || !user.trim()) {
    return undefined;
  }
  return `person:${user.trim()}`;
}

function sendValidation(res: ServerResponse, errors: FieldError[], detail = 'validation failed'): void {
  sendProblem(res, 422, detail, { code: errors[0]?.code ?? 'validation_error', errors });
}

function digestPayload(value: unknown): string {
  const sortObj = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortObj);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, sortObj((v as Record<string, unknown>)[k])]));
  };
  return createHash('sha256').update(JSON.stringify(sortObj(value))).digest('hex');
}

async function readJsonObj(req: IncomingMessage, res: ServerResponse, optional = false): Promise<Record<string, unknown> | undefined> {
  const buf = await http.readBody(req).catch((err) => {
    sendProblem(res, tooLarge(err) ? 413 : 400, tooLarge(err) ? 'body too large' : 'failed to read body');
    return undefined;
  });
  if (!buf) return undefined;
  if (!buf.length && optional) return {};
  try {
    const parsed: unknown = JSON.parse(buf.toString('utf8'));
    if (isRecord(parsed)) return parsed;
    sendProblem(res, 400, 'request body must be a JSON object');
  } catch {
    sendProblem(res, 400, 'invalid JSON body');
  }
  return undefined;
}

function readIdemKey(req: IncomingMessage, res: ServerResponse): { ok: true; key?: string } | { ok: false } {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return { ok: true };
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  if (!val || val.length > 128) {
    sendProblem(res, 400, 'Idempotency-Key must be 1 to 128 characters');
    return { ok: false };
  }
  return { ok: true, key: val };
}

function parseLimitCursor(url: URL, res: ServerResponse): { limit: number; after?: [string, string] } | undefined {
  const rawLimit = url.searchParams.get('limit');
  let limit = 20;
  if (rawLimit !== null) {
    const n = /^\d+$/.test(rawLimit) ? Number(rawLimit) : -1;
    if (n < 1 || n > 100) {
      sendValidation(res, [{ field: 'limit', message: 'must be an integer from 1 to 100', code: 'out_of_range' }]);
      return undefined;
    }
    limit = n;
  }
  const after = decodeCursor(url.searchParams.get('cursor'));
  if (after === null) {
    sendProblem(res, 400, 'invalid cursor');
    return undefined;
  }
  return { limit, after };
}

function parseBoolParam(raw: string | null): boolean | null | undefined {
  if (raw === null) return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

function parseEnumParam<T extends string>(raw: string | null, set: ReadonlySet<T>): T | null | undefined {
  if (raw === null || raw === '') return undefined;
  return set.has(raw as T) ? (raw as T) : null;
}

/** Builds the Contract v2 `/v1/*` HTTP router for the News Report extension. */
export function createNewsRouter(deps: NewsRouterDeps) {
  const { db, runner, now } = deps;
  const iso = () => new Date(now()).toISOString();

  function replayOrHash(principal: string, scope: string, key: string | undefined, body: unknown, res: ServerResponse): { ok: true; hash?: string } | { ok: false } {
    if (!key) return { ok: true };
    const hash = digestPayload(body);
    const cached = db.getIdempotency(principal, scope, key);
    if (!cached) return { ok: true, hash };
    if (cached.bodyHash !== hash) {
      sendProblem(res, 409, 'Idempotency-Key already used with a different payload', { code: 'idempotency_conflict' });
      return { ok: false };
    }
    for (const [k, v] of Object.entries(cached.headers)) res.setHeader(k, v);
    res.setHeader('idempotency-replayed', 'true');
    http.send(res, cached.status, cached.body);
    return { ok: false };
  }

  function sendAndRemember(
    principal: string,
    scope: string,
    key: string | undefined,
    hash: string | undefined,
    status: number,
    body: unknown,
    res: ServerResponse,
    headers: Record<string, string> = {},
  ): void {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    if (key && hash) db.setIdempotency(principal, scope, key, { bodyHash: hash, status, headers, body }, iso());
    http.send(res, status, body);
  }

  async function handleSummary(principal: string, res: ServerResponse) {
    const counts = db.summaryCounts(principal);
    const auto = await deps.fetchAutomationLink?.().catch(() => undefined);
    const summary: Summary = {
      ...counts,
      generatedAt: iso(),
      automationId: auto?.automationId ?? null,
      automationLabel: auto?.automationLabel ?? null,
      nextScheduledRunAt: auto?.nextScheduledRunAt ?? null,
    };
    http.send(res, 200, summary);
  }

  async function handleSourcesCollection(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse) {
    if (method === 'GET') {
      const page = parseLimitCursor(url, res);
      if (!page) return;
      const kind = parseEnumParam(url.searchParams.get('kind'), SOURCE_KINDS);
      const status = parseEnumParam(url.searchParams.get('status'), SOURCE_STATUSES);
      if (kind === null) return sendValidation(res, [{ field: 'kind', message: 'invalid source kind', code: 'invalid_enum' }]);
      if (status === null) return sendValidation(res, [{ field: 'status', message: 'invalid source status', code: 'invalid_enum' }]);
      const q = url.searchParams.get('q')?.trim() || undefined;
      return http.send(res, 200, db.listSources(principal, { ...page, kind, status, q }));
    }
    if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
    const idem = readIdemKey(req, res);
    if (!idem.ok) return;
    const body = await readJsonObj(req, res);
    if (!body) return;
    const slot = replayOrHash(principal, 'POST:/v1/sources', idem.key, body, res);
    if (!slot.ok) return;
    const check = validateSourceCreate(body);
    if (check.errors.length || !check.value) return sendValidation(res, check.errors);
    const created = db.createSource(principal, check.value, iso());
    sendAndRemember(principal, 'POST:/v1/sources', idem.key, slot.hash, 201, created, res);
  }

  async function handleTestDraft(method: string, req: IncomingMessage, res: ServerResponse) {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    const body = await readJsonObj(req, res);
    if (!body) return;
    const kind = body.kind;
    if (typeof kind !== 'string' || !SOURCE_KINDS.has(kind as SourceKind)) {
      return sendValidation(res, [{ field: 'kind', message: 'must be rss, huggingface, git_releases, or docker_tags', code: 'invalid_enum' }]);
    }
    const check = validateSourceConfig(kind as SourceKind, body.config);
    if (check.errors.length) return sendValidation(res, check.errors);
    const result = await runner.probeConfig(null, null, kind as SourceKind, check.config);
    http.send(res, 200, result);
  }

  async function handleSourceAction(principal: string, id: string, action: string, method: string, req: IncomingMessage, res: ServerResponse) {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    const source = db.getSource(principal, id);
    if (!source) return sendProblem(res, 404, 'source not found');
    if (action === 'pause') return http.send(res, 200, db.setSourceStatus(principal, id, 'paused', iso())!);
    if (action === 'resume') return http.send(res, 200, db.setSourceStatus(principal, id, 'active', iso())!);
    if (action === 'test') return http.send(res, 200, await runner.probeConfig(source.id, principal, source.kind, source.config));
    const idem = readIdemKey(req, res);
    if (!idem.ok) return;
    const scope = `POST:/v1/sources/${id}/poll`;
    const slot = replayOrHash(principal, scope, idem.key, {}, res);
    if (!slot.ok) return;
    const result = await runner.pollOneSource(principal, source);
    sendAndRemember(principal, scope, idem.key, slot.hash, 200, result, res);
  }

  async function handleSourceItem(principal: string, id: string, method: string, req: IncomingMessage, res: ServerResponse) {
    if (method === 'DELETE') {
      const outcome = db.deleteSource(principal, id, iso());
      if (outcome === 'not_found') return sendProblem(res, 404, 'source not found');
      return res.writeHead(204).end();
    }
    const existing = db.getSource(principal, id);
    if (!existing) return sendProblem(res, 404, 'source not found');
    if (method === 'GET') return http.send(res, 200, existing);
    if (method !== 'PATCH') return methodNotAllowed(res, 'DELETE, GET, PATCH');
    const body = await readJsonObj(req, res);
    if (!body) return;
    const check = validateSourceUpdate(existing.kind, body);
    if (check.errors.length || !check.value) return sendValidation(res, check.errors);
    http.send(res, 200, db.updateSource(principal, id, check.value, iso())!);
  }

  async function handleProfile(principal: string, method: string, req: IncomingMessage, res: ServerResponse) {
    if (method === 'GET') return http.send(res, 200, db.getInterestProfile(principal, iso()));
    if (method !== 'PUT') return methodNotAllowed(res, 'GET, PUT');
    const body = await readJsonObj(req, res);
    if (!body) return;
    const check = validateProfileUpdate(body);
    if (check.errors.length || !check.value) return sendValidation(res, check.errors);
    http.send(res, 200, db.replaceInterestProfile(principal, check.value, iso()));
  }

  async function handleRuns(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse) {
    if (method === 'GET') {
      const page = parseLimitCursor(url, res);
      if (!page) return;
      const status = parseEnumParam(url.searchParams.get('status'), RUN_STATUSES);
      const triggeredBy = parseEnumParam(url.searchParams.get('triggeredBy'), RUN_TRIGGERS);
      if (status === null) return sendValidation(res, [{ field: 'status', message: 'invalid run status', code: 'invalid_enum' }]);
      if (triggeredBy === null) return sendValidation(res, [{ field: 'triggeredBy', message: 'invalid triggeredBy', code: 'invalid_enum' }]);
      return http.send(res, 200, db.listRuns(principal, { ...page, status, triggeredBy }));
    }
    if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
    const idem = readIdemKey(req, res);
    if (!idem.ok) return;
    const body = await readJsonObj(req, res, true);
    if (!body) return;
    const slot = replayOrHash(principal, 'POST:/v1/runs', idem.key, body, res);
    if (!slot.ok) return;
    const check = validateRunCreate(body);
    if (check.errors.length || !check.value) return sendValidation(res, check.errors);
    if (check.value.sourceIds) {
      const unknown = check.value.sourceIds.filter((sid) => !db.getSource(principal, sid));
      if (unknown.length) {
        return sendValidation(res, unknown.map((sid) => ({ field: 'sourceIds', message: `unknown sourceId "${sid}"`, code: 'unknown_source' })));
      }
    }
    const run = runner.startRun(principal, {
      triggeredBy: 'manual',
      sourceIds: check.value.sourceIds,
      forceAllSources: check.value.forceAllSources,
    });
    sendAndRemember(principal, 'POST:/v1/runs', idem.key, slot.hash, 202, run, res, { location: `/v1/runs/${encodeURIComponent(run.id)}` });
  }

  function handleReports(principal: string, method: string, url: URL, res: ServerResponse) {
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    const page = parseLimitCursor(url, res);
    if (!page) return;
    const unreadOnly = parseBoolParam(url.searchParams.get('unreadOnly'));
    if (unreadOnly === null) return sendValidation(res, [{ field: 'unreadOnly', message: 'must be true or false', code: 'invalid_boolean' }]);
    const runId = url.searchParams.get('runId')?.trim() || undefined;
    http.send(res, 200, db.listReports(principal, { ...page, runId, unreadOnly }));
  }

  function handleItemsList(principal: string, url: URL, res: ServerResponse, forcedDisposition?: ItemDisposition) {
    const page = parseLimitCursor(url, res);
    if (!page) return;
    const disposition = forcedDisposition ?? parseEnumParam(url.searchParams.get('disposition'), ITEM_DISPOSITIONS) ?? 'curated';
    if (disposition === null) return sendValidation(res, [{ field: 'disposition', message: 'must be curated or filtered', code: 'invalid_enum' }]);
    const state = parseEnumParam(url.searchParams.get('state'), ITEM_STATES);
    if (state === null) return sendValidation(res, [{ field: 'state', message: 'invalid state', code: 'invalid_enum' }]);
    const saved = parseBoolParam(url.searchParams.get('saved'));
    if (saved === null) return sendValidation(res, [{ field: 'saved', message: 'must be true or false', code: 'invalid_boolean' }]);
    const p = url.searchParams;
    http.send(res, 200, db.listItems(principal, {
      ...page,
      disposition,
      state,
      saved,
      categoryId: p.get('categoryId')?.trim() || undefined,
      sourceId: p.get('sourceId')?.trim() || undefined,
      reportId: p.get('reportId')?.trim() || undefined,
      runId: p.get('runId')?.trim() || undefined,
      q: p.get('q')?.trim() || undefined,
    }));
  }

  async function handleBatchUpdate(principal: string, method: string, req: IncomingMessage, res: ServerResponse) {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    const body = await readJsonObj(req, res);
    if (!body) return;
    const ids = body.itemIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || !ids.every((x) => typeof x === 'string' && x.trim())) {
      return sendValidation(res, [{ field: 'itemIds', message: 'must be an array of 1 to 100 item IDs', code: 'invalid_item_ids' }]);
    }
    const patchCheck = validateItemUpdate(body);
    if (patchCheck.errors.length || !patchCheck.value) return sendValidation(res, patchCheck.errors);
    const updated: Item[] = [];
    const failed: BatchFailure[] = [];
    const nowIso = iso();
    for (const rawId of ids as string[]) {
      const item = db.updateItem(principal, rawId.trim(), patchCheck.value, nowIso);
      if (item) updated.push(item);
      else failed.push({ itemId: rawId, code: 'not_found', message: 'item not found' });
    }
    http.send(res, 200, { updated, failed });
  }

  async function handleItemOne(principal: string, id: string, action: string | undefined, method: string, req: IncomingMessage, res: ServerResponse) {
    if (action === 'restore') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const r = db.restoreItem(principal, id, iso());
      if (r.status !== 'ok') {
        return r.status === 'not_found'
          ? sendProblem(res, 404, 'item not found')
          : sendProblem(res, 409, 'item is already curated', { code: 'already_curated' });
      }
      return http.send(res, 200, r.item);
    }
    if (method === 'GET') {
      const item = db.getItem(principal, id);
      return item ? http.send(res, 200, item) : sendProblem(res, 404, 'item not found');
    }
    if (method !== 'PATCH') return methodNotAllowed(res, 'GET, PATCH');
    const body = await readJsonObj(req, res);
    if (!body) return;
    const check = validateItemUpdate(body);
    if (check.errors.length || !check.value) return sendValidation(res, check.errors);
    const updated = db.updateItem(principal, id, check.value, iso());
    return updated ? http.send(res, 200, updated) : sendProblem(res, 404, 'item not found');
  }

  async function handleMutes(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse) {
    if (method === 'GET') {
      const page = parseLimitCursor(url, res);
      if (!page) return;
      const scope = parseEnumParam(url.searchParams.get('scope'), MUTE_SCOPES);
      if (scope === null) return sendValidation(res, [{ field: 'scope', message: 'invalid mute scope', code: 'invalid_enum' }]);
      return http.send(res, 200, db.listMutes(principal, { ...page, scope }));
    }
    if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
    const idem = readIdemKey(req, res);
    if (!idem.ok) return;
    const body = await readJsonObj(req, res);
    if (!body) return;
    const slot = replayOrHash(principal, 'POST:/v1/mutes', idem.key, body, res);
    if (!slot.ok) return;
    const check = validateMuteCreate(body);
    if (check.errors.length || !check.value) return sendValidation(res, check.errors);
    if (check.value.scope === 'source' && !db.getSource(principal, check.value.sourceId!)) {
      return sendValidation(res, [{ field: 'sourceId', message: 'sourceId does not reference an existing source', code: 'unknown_source' }]);
    }
    const created = db.createMute(principal, check.value, iso());
    sendAndRemember(principal, 'POST:/v1/mutes', idem.key, slot.hash, 201, created, res);
  }

  function handleMuteOne(principal: string, id: string, method: string, res: ServerResponse) {
    if (method === 'GET') {
      const m = db.getMute(principal, id);
      return m ? http.send(res, 200, m) : sendProblem(res, 404, 'mute not found');
    }
    if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE, GET');
    const outcome = db.deleteMute(principal, id, iso());
    if (outcome === 'not_found') return sendProblem(res, 404, 'mute not found');
    res.writeHead(204).end();
  }

  function sendReadOne(method: string, rawId: string, res: ServerResponse, label: string, load: (id: string) => unknown): true {
    if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
    const id = safeDecode(rawId);
    const found = id ? load(id) : undefined;
    if (found) http.send(res, 200, found);
    else sendProblem(res, 404, `${label} not found`);
    return true;
  }

  async function dispatchV1(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const p = url.pathname;
    if (p === '/v1/summary') return method === 'GET' ? (await handleSummary(principal, res), true) : (methodNotAllowed(res, 'GET'), true);
    if (p === '/v1/sources') return await handleSourcesCollection(principal, method, url, req, res), true;
    if (p === '/v1/sources/test') return await handleTestDraft(method, req, res), true;
    const srcAct = /^\/v1\/sources\/([^/]+)\/(pause|resume|test|poll)$/.exec(p);
    if (srcAct) {
      const id = safeDecode(srcAct[1]!);
      return id ? (await handleSourceAction(principal, id, srcAct[2]!, method, req, res), true) : (sendProblem(res, 404, 'source not found'), true);
    }
    const srcOne = /^\/v1\/sources\/([^/]+)$/.exec(p);
    if (srcOne) {
      const id = safeDecode(srcOne[1]!);
      return id ? (await handleSourceItem(principal, id, method, req, res), true) : (sendProblem(res, 404, 'source not found'), true);
    }
    if (p === '/v1/interest-profile') return await handleProfile(principal, method, req, res), true;
    if (p === '/v1/runs') return await handleRuns(principal, method, url, req, res), true;
    const runOne = /^\/v1\/runs\/([^/]+)$/.exec(p);
    if (runOne) return sendReadOne(method, runOne[1]!, res, 'run', (id) => db.getRun(principal, id));
    return false;
  }

  async function dispatchItemsOrMutes(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const p = url.pathname;
    const itemOne = /^\/v1\/items\/([^/]+)(?:\/(restore))?$/.exec(p);
    if (itemOne) {
      const id = safeDecode(itemOne[1]!);
      return id ? (await handleItemOne(principal, id, itemOne[2], method, req, res), true) : (sendProblem(res, 404, 'item not found'), true);
    }
    if (p === '/v1/mutes') return await handleMutes(principal, method, url, req, res), true;
    const muteOne = /^\/v1\/mutes\/([^/]+)$/.exec(p);
    if (muteOne) {
      const id = safeDecode(muteOne[1]!);
      return id ? (handleMuteOne(principal, id, method, res), true) : (sendProblem(res, 404, 'mute not found'), true);
    }
    return false;
  }

  async function dispatchContentV1(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const p = url.pathname;
    if (p === '/v1/reports') return handleReports(principal, method, url, res), true;
    const repOne = /^\/v1\/reports\/([^/]+)$/.exec(p);
    if (repOne) return sendReadOne(method, repOne[1]!, res, 'report', (id) => db.getReport(principal, id));
    if (p === '/v1/items') return method === 'GET' ? (handleItemsList(principal, url, res), true) : (methodNotAllowed(res, 'GET'), true);
    if (p === '/v1/items/batch-update') return await handleBatchUpdate(principal, method, req, res), true;
    if (p === '/v1/filtered-items') return method === 'GET' ? (handleItemsList(principal, url, res, 'filtered'), true) : (methodNotAllowed(res, 'GET'), true);
    return dispatchItemsOrMutes(principal, method, url, req, res);
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const principal = deps.principalOf ? deps.principalOf(req) : defaultPrincipalOf(req, deps.proxySecret);
    if (!principal) {
      res.setHeader('www-authenticate', 'Bearer');
      return sendProblem(res, 401, 'unauthorized');
    }
    const url = new URL(req.url ?? '/', 'http://news');
    const method = req.method ?? 'GET';
    if (await dispatchV1(principal, method, url, req, res)) return;
    if (await dispatchContentV1(principal, method, url, req, res)) return;
    sendProblem(res, 404, 'not found');
  };
}
