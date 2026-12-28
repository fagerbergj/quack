import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  badRequest, conflict, HttpError, methodNotAllowed, notFound, replayIdempotent, safeDecode, sendError, sendProblem, serviceHttp,
} from '@quack/sdk';
import { decodeCursor, type NewsDb } from './db.ts';
import type { NewsRunner } from './runner.ts';
import type { BatchFailure, FieldError, Item, ItemDisposition, RunStatus, RunTrigger, SourceKind, SourceStatus, Summary } from './types.ts';
import {
  ITEM_STATES, MUTE_SCOPES, SOURCE_KINDS, validateItemUpdate, validateMuteCreate,
  validateProfileUpdate, validateRunCreate, validateSourceConfig, validateSourceCreate, validateSourceUpdate,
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
  principalOf?: (req: IncomingMessage) => string | undefined;
  fetchAutomationLink?: () => Promise<{ automationId: string; automationLabel: string; nextScheduledRunAt: string | null } | undefined>;
};

const validationErr = (errors: FieldError[], detail = 'validation failed') =>
  new HttpError(422, detail, { code: errors[0]?.code ?? 'validation_error', errors });

function digestPayload(value: unknown): string {
  const sortObj = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortObj);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, sortObj((v as Record<string, unknown>)[k])]));
  };
  return createHash('sha256').update(JSON.stringify(sortObj(value))).digest('hex');
}

function readIdemKey(req: IncomingMessage): string | undefined {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return undefined;
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  if (!val || val.length > 128) throw badRequest('Idempotency-Key must be 1 to 128 characters');
  return val;
}

function parseLimitCursor(url: URL): { limit: number; after?: [string, string] } {
  const rawLimit = url.searchParams.get('limit');
  let limit = 20;
  if (rawLimit !== null) {
    const n = /^\d+$/.test(rawLimit) ? Number(rawLimit) : -1;
    if (n < 1 || n > 100) throw validationErr([{ field: 'limit', message: 'must be an integer from 1 to 100', code: 'out_of_range' }]);
    limit = n;
  }
  const after = decodeCursor(url.searchParams.get('cursor'));
  if (after === null) throw badRequest('invalid cursor');
  return { limit, after };
}

function parseBoolParam(raw: string | null, field: string): boolean | undefined {
  if (raw === null) return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw validationErr([{ field, message: 'must be true or false', code: 'invalid_boolean' }]);
}

function parseEnumParam<T extends string>(raw: string | null, set: ReadonlySet<T>, field: string, message: string): T | undefined {
  if (raw === null || raw === '') return undefined;
  if (!set.has(raw as T)) throw validationErr([{ field, message, code: 'invalid_enum' }]);
  return raw as T;
}

function requireValid<T>(check: { value?: T; errors: FieldError[] }): T {
  if (check.errors.length || check.value === undefined) throw validationErr(check.errors);
  return check.value;
}

/** Builds the Contract v2 `/v1/*` HTTP router for the News Report extension. */
export function createNewsRouter(deps: NewsRouterDeps) {
  const { db, runner, now } = deps;
  const iso = () => new Date(now()).toISOString();

  async function withIdempotency(
    principal: string, scope: string, req: IncomingMessage, res: ServerResponse, body: unknown,
    run: () => Promise<{ status: number; body: unknown; headers?: Record<string, string> }> | { status: number; body: unknown; headers?: Record<string, string> },
  ): Promise<void> {
    const key = readIdemKey(req);
    let hash: string | undefined;
    if (key) {
      hash = digestPayload(body);
      const cached = db.getIdempotency(principal, scope, key);
      if (cached) {
        if (cached.bodyHash !== hash) throw conflict('Idempotency-Key already used with a different payload', 'idempotency_conflict');
        return replayIdempotent(res, cached, http.send);
      }
    }
    const out = await run();
    const headers = out.headers ?? {};
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    if (key && hash) db.setIdempotency(principal, scope, key, { bodyHash: hash, status: out.status, headers, body: out.body }, iso());
    http.send(res, out.status, out.body);
  }

  async function handleSourcesCollection(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse) {
    if (method === 'GET') {
      const page = parseLimitCursor(url);
      const kind = parseEnumParam(url.searchParams.get('kind'), SOURCE_KINDS, 'kind', 'invalid source kind');
      const status = parseEnumParam(url.searchParams.get('status'), SOURCE_STATUSES, 'status', 'invalid source status');
      return http.send(res, 200, db.listSources(principal, { ...page, kind, status, q: url.searchParams.get('q')?.trim() || undefined }));
    }
    if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
    const body = await http.jsonObject(req);
    await withIdempotency(principal, 'POST:/v1/sources', req, res, body, () => ({ status: 201, body: db.createSource(principal, requireValid(validateSourceCreate(body)), iso()) }));
  }

  async function handleSourceAction(principal: string, id: string, action: string, method: string, req: IncomingMessage, res: ServerResponse) {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    const source = db.getSource(principal, id);
    if (!source) throw notFound('source not found');
    if (action === 'pause') return http.send(res, 200, db.setSourceStatus(principal, id, 'paused', iso())!);
    if (action === 'resume') return http.send(res, 200, db.setSourceStatus(principal, id, 'active', iso())!);
    if (action === 'test') return http.send(res, 200, await runner.probeConfig(source.id, principal, source.kind, source.config));
    await withIdempotency(principal, `POST:/v1/sources/${id}/poll`, req, res, {}, async () => ({ status: 200, body: await runner.pollOneSource(principal, source) }));
  }

  async function handleSourceItem(principal: string, id: string, method: string, req: IncomingMessage, res: ServerResponse) {
    if (method === 'DELETE') {
      if (db.deleteSource(principal, id, iso()) === 'not_found') throw notFound('source not found');
      return void res.writeHead(204).end();
    }
    const existing = db.getSource(principal, id);
    if (!existing) throw notFound('source not found');
    if (method === 'GET') return http.send(res, 200, existing);
    if (method !== 'PATCH') return methodNotAllowed(res, 'DELETE, GET, PATCH');
    const patch = requireValid(validateSourceUpdate(existing.kind, await http.jsonObject(req)));
    http.send(res, 200, db.updateSource(principal, id, patch, iso())!);
  }

  async function handleRuns(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse) {
    if (method === 'GET') {
      const page = parseLimitCursor(url);
      const status = parseEnumParam(url.searchParams.get('status'), RUN_STATUSES, 'status', 'invalid run status');
      const triggeredBy = parseEnumParam(url.searchParams.get('triggeredBy'), RUN_TRIGGERS, 'triggeredBy', 'invalid triggeredBy');
      return http.send(res, 200, db.listRuns(principal, { ...page, status, triggeredBy }));
    }
    if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
    const body = await http.jsonObject(req, { optional: true });
    await withIdempotency(principal, 'POST:/v1/runs', req, res, body, () => {
      const value = requireValid(validateRunCreate(body));
      const unknown = (value.sourceIds ?? []).filter((sid) => !db.getSource(principal, sid));
      if (unknown.length) throw validationErr(unknown.map((sid) => ({ field: 'sourceIds', message: `unknown sourceId "${sid}"`, code: 'unknown_source' })));
      const run = runner.startRun(principal, { triggeredBy: 'manual', sourceIds: value.sourceIds, forceAllSources: value.forceAllSources, note: value.note });
      return { status: 202, body: run, headers: { location: `/v1/runs/${encodeURIComponent(run.id)}` } };
    });
  }

  function handleItemsList(principal: string, url: URL, res: ServerResponse, forcedDisposition?: ItemDisposition) {
    const p = url.searchParams;
    const page = parseLimitCursor(url);
    const disposition = forcedDisposition ?? parseEnumParam(p.get('disposition'), ITEM_DISPOSITIONS, 'disposition', 'must be curated or filtered') ?? 'curated';
    const state = parseEnumParam(p.get('state'), ITEM_STATES, 'state', 'invalid state');
    const saved = parseBoolParam(p.get('saved'), 'saved');
    http.send(res, 200, db.listItems(principal, {
      ...page, disposition, state, saved,
      categoryId: p.get('categoryId')?.trim() || undefined, sourceId: p.get('sourceId')?.trim() || undefined,
      reportId: p.get('reportId')?.trim() || undefined, runId: p.get('runId')?.trim() || undefined, q: p.get('q')?.trim() || undefined,
    }));
  }

  async function handleBatchUpdate(principal: string, method: string, req: IncomingMessage, res: ServerResponse) {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    const body = await http.jsonObject(req);
    const ids = body.itemIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || !ids.every((x) => typeof x === 'string' && x.trim())) {
      throw validationErr([{ field: 'itemIds', message: 'must be an array of 1 to 100 item IDs', code: 'invalid_item_ids' }]);
    }
    const patch = requireValid(validateItemUpdate(body));
    const updated: Item[] = [];
    const failed: BatchFailure[] = [];
    const nowIso = iso();
    for (const rawId of ids as string[]) {
      const item = db.updateItem(principal, rawId.trim(), patch, nowIso);
      if (item) updated.push(item);
      else failed.push({ itemId: rawId, code: 'not_found', message: 'item not found' });
    }
    http.send(res, 200, { updated, failed });
  }

  async function handleItemOne(principal: string, id: string, action: string | undefined, method: string, req: IncomingMessage, res: ServerResponse) {
    if (action === 'restore') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const r = db.restoreItem(principal, id, iso());
      if (r.status === 'not_found') throw notFound('item not found');
      if (r.status === 'conflict') throw conflict('item is already curated', 'already_curated');
      return http.send(res, 200, r.item);
    }
    if (method === 'GET') {
      const item = db.getItem(principal, id);
      if (!item) throw notFound('item not found');
      return http.send(res, 200, item);
    }
    if (method !== 'PATCH') return methodNotAllowed(res, 'GET, PATCH');
    const updated = db.updateItem(principal, id, requireValid(validateItemUpdate(await http.jsonObject(req))), iso());
    if (!updated) throw notFound('item not found');
    http.send(res, 200, updated);
  }

  async function handleMutes(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse) {
    if (method === 'GET') {
      const page = parseLimitCursor(url);
      const scope = parseEnumParam(url.searchParams.get('scope'), MUTE_SCOPES, 'scope', 'invalid mute scope');
      return http.send(res, 200, db.listMutes(principal, { ...page, scope }));
    }
    if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
    const body = await http.jsonObject(req);
    await withIdempotency(principal, 'POST:/v1/mutes', req, res, body, () => {
      const value = requireValid(validateMuteCreate(body));
      if (value.scope === 'source' && !db.getSource(principal, value.sourceId!)) {
        throw validationErr([{ field: 'sourceId', message: 'sourceId does not reference an existing source', code: 'unknown_source' }]);
      }
      return { status: 201, body: db.createMute(principal, value, iso()) };
    });
  }

  const sendReadOne = (method: string, rawId: string, res: ServerResponse, label: string, load: (id: string) => unknown): true => {
    if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
    const id = safeDecode(rawId);
    const found = id ? load(id) : undefined;
    if (!found) throw notFound(`${label} not found`);
    return http.send(res, 200, found), true;
  };

  async function handleSummary(principal: string, method: string, res: ServerResponse): Promise<boolean> {
    if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
    const auto = await deps.fetchAutomationLink?.().catch(() => undefined);
    const summary: Summary = {
      ...db.summaryCounts(principal), generatedAt: iso(),
      automationId: auto?.automationId ?? null, automationLabel: auto?.automationLabel ?? null, nextScheduledRunAt: auto?.nextScheduledRunAt ?? null,
    };
    return http.send(res, 200, summary), true;
  }

  async function handleSourceTest(method: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    const body = await http.jsonObject(req);
    if (typeof body.kind !== 'string' || !SOURCE_KINDS.has(body.kind as SourceKind)) {
      throw validationErr([{ field: 'kind', message: 'must be rss, huggingface, git_releases, or docker_tags', code: 'invalid_enum' }]);
    }
    const check = validateSourceConfig(body.kind as SourceKind, body.config);
    if (check.errors.length) throw validationErr(check.errors);
    return http.send(res, 200, await runner.probeConfig(null, null, body.kind as SourceKind, check.config)), true;
  }

  async function dispatchV1(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const p = url.pathname;
    if (p === '/v1/summary') return handleSummary(principal, method, res);
    if (p === '/v1/sources') return await handleSourcesCollection(principal, method, url, req, res), true;
    if (p === '/v1/sources/test') return handleSourceTest(method, req, res);
    const srcAct = /^\/v1\/sources\/([^/]+)\/(pause|resume|test|poll)$/.exec(p);
    if (srcAct) {
      const id = safeDecode(srcAct[1]!);
      if (!id) throw notFound('source not found');
      return await handleSourceAction(principal, id, srcAct[2]!, method, req, res), true;
    }
    const srcOne = /^\/v1\/sources\/([^/]+)$/.exec(p);
    if (srcOne) {
      const id = safeDecode(srcOne[1]!);
      if (!id) throw notFound('source not found');
      return await handleSourceItem(principal, id, method, req, res), true;
    }
    if (p === '/v1/interest-profile') {
      if (method === 'GET') return http.send(res, 200, db.getInterestProfile(principal, iso())), true;
      if (method !== 'PUT') return methodNotAllowed(res, 'GET, PUT'), true;
      return http.send(res, 200, db.replaceInterestProfile(principal, requireValid(validateProfileUpdate(await http.jsonObject(req))), iso())), true;
    }
    if (p === '/v1/runs') return await handleRuns(principal, method, url, req, res), true;
    const runOne = /^\/v1\/runs\/([^/]+)$/.exec(p);
    return runOne ? sendReadOne(method, runOne[1]!, res, 'run', (id) => db.getRun(principal, id)) : false;
  }

  function handleMuteOne(principal: string, rawId: string, method: string, res: ServerResponse): boolean {
    const id = safeDecode(rawId);
    if (!id) throw notFound('mute not found');
    if (method === 'GET') {
      const m = db.getMute(principal, id);
      if (!m) throw notFound('mute not found');
      return http.send(res, 200, m), true;
    }
    if (method !== 'DELETE') return methodNotAllowed(res, 'DELETE, GET'), true;
    if (db.deleteMute(principal, id, iso()) === 'not_found') throw notFound('mute not found');
    return res.writeHead(204).end(), true;
  }

  async function dispatchContentV1(principal: string, method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const p = url.pathname;
    if (p === '/v1/reports') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      const unreadOnly = parseBoolParam(url.searchParams.get('unreadOnly'), 'unreadOnly');
      return http.send(res, 200, db.listReports(principal, { ...parseLimitCursor(url), runId: url.searchParams.get('runId')?.trim() || undefined, unreadOnly })), true;
    }
    const repOne = /^\/v1\/reports\/([^/]+)$/.exec(p);
    if (repOne) return sendReadOne(method, repOne[1]!, res, 'report', (id) => db.getReport(principal, id));
    if (p === '/v1/items') return method === 'GET' ? (handleItemsList(principal, url, res), true) : (methodNotAllowed(res, 'GET'), true);
    if (p === '/v1/items/batch-update') return await handleBatchUpdate(principal, method, req, res), true;
    if (p === '/v1/filtered-items') return method === 'GET' ? (handleItemsList(principal, url, res, 'filtered'), true) : (methodNotAllowed(res, 'GET'), true);
    const itemOne = /^\/v1\/items\/([^/]+)(?:\/(restore))?$/.exec(p);
    if (itemOne) {
      const id = safeDecode(itemOne[1]!);
      if (!id) throw notFound('item not found');
      return await handleItemOne(principal, id, itemOne[2], method, req, res), true;
    }
    if (p === '/v1/mutes') return await handleMutes(principal, method, url, req, res), true;
    const muteOne = /^\/v1\/mutes\/([^/]+)$/.exec(p);
    return muteOne ? handleMuteOne(principal, muteOne[1]!, method, res) : false;
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // Share the single-tenant 'tailnet' workspace across edge, MCP, and automations unless principalOf overrides it.
      const principal = deps.principalOf ? deps.principalOf(req) : 'tailnet';
      if (!principal) { res.setHeader('www-authenticate', 'Bearer'); return sendProblem(res, 401, 'unauthorized'); }
      const url = new URL(req.url ?? '/', 'http://news');
      const method = req.method ?? 'GET';
      if (await dispatchV1(principal, method, url, req, res)) return;
      if (await dispatchContentV1(principal, method, url, req, res)) return;
      sendProblem(res, 404, 'not found');
    } catch (err) {
      sendError(res, err);
    }
  };
}
