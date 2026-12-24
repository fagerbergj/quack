import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  HttpError,
  IdempotencyCache,
  idempotencyKeyOf,
  ifMatchFails,
  methodNotAllowed,
  replayIdempotent,
  safeDecode,
  sendError,
  sendIdempotencyConflict,
  sendProblem,
  serviceHttp,
  tooLarge,
  weakEtag,
  type ConfigSnapshot,
  type Principal,
  type SecretWrite,
} from '@quack/sdk';
import { rejectMutationCsrf } from './http-utils.ts';
import {
  ConfigError,
  type ConfigStore,
  type ExtensionConfigPatch,
  type GeneralPatch,
  type ProviderTestInput,
  type ProviderUpsertInput,
} from './config-store.ts';

const http = serviceHttp({ maxBody: 256 * 1024 });
const NPM_SEARCH_TIMEOUT_MS = 8_000;
const NPM_SEARCH_MAX_BYTES = 1024 * 1024;
const MAX_SEARCH_QUERY_LEN = 128;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type ConfigPrincipal = Principal | { kind: string; name?: string };

export type ConfigRoutesOptions = {
  store: ConfigStore;
  getLoaded: () => ReadonlySet<string>;
  onGeneralChange?: (general: ConfigSnapshot['general']) => void | Promise<void>;
  onProviderChange?: (id: string) => void | Promise<void>;
  onExtensionChange?: (name: string) => Promise<void>;
  sanitizeError?: (msg: string) => string;
  fetch?: typeof fetch;
  now?: () => number;
};

type NpmSearchPackage = {
  name?: unknown;
  version?: unknown;
  description?: unknown;
  author?: unknown;
  date?: unknown;
  links?: unknown;
};

function isObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function headerValue(v: string | string[] | undefined): string | undefined {
  return typeof v === 'string' ? v : Array.isArray(v) ? v[0] : undefined;
}

function isJsonContentType(req: IncomingMessage): boolean {
  const ct = headerValue(req.headers['content-type'])?.trim().toLowerCase();
  return Boolean(ct && ct.startsWith('application/json'));
}

function rejectCsrf(req: IncomingMessage, res: ServerResponse, method: string): boolean {
  return rejectMutationCsrf(req, res, method, { mutating: MUTATING_METHODS, bodyMethods: BODY_METHODS });
}

function parseJsonStrict(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    throw new ConfigError(400, 'invalid JSON body');
  }
}

async function readJsonObject(req: IncomingMessage, allowEmpty = false): Promise<Record<string, unknown>> {
  const raw = await http.readBody(req);
  if (!raw.length) {
    if (allowEmpty) return {};
    throw new ConfigError(400, 'request body must be a JSON object');
  }
  if (!isJsonContentType(req)) throw new ConfigError(415, 'Content-Type must be application/json');
  const parsed = parseJsonStrict(raw);
  if (!isObject(parsed)) throw new ConfigError(400, 'request body must be a JSON object');
  return parsed;
}

async function readSecretBody(req: IncomingMessage): Promise<SecretWrite> {
  const raw = await http.readBody(req);
  if (!raw.length) throw new ConfigError(400, 'request body is required');
  if (!isJsonContentType(req)) throw new ConfigError(415, 'Content-Type must be application/json');
  return parseJsonStrict(raw) as SecretWrite;
}

function sanitizeLinks(links: unknown): Record<string, string> | undefined {
  if (!isObject(links)) return undefined;
  const safe: Record<string, string> = {};
  for (const [k, v] of Object.entries(links)) {
    if (RESERVED_KEYS.has(k) || typeof v !== 'string') continue;
    try {
      const parsed = new URL(v);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') safe[k] = v;
    } catch {
      // Drop malformed URLs from untrusted npm metadata.
    }
  }
  return Object.keys(safe).length ? safe : undefined;
}

function mapNpmResult(pkg: NpmSearchPackage) {
  const authorObj = isObject(pkg.author) ? pkg.author : undefined;
  const author = typeof pkg.author === 'string'
    ? pkg.author
    : typeof authorObj?.name === 'string'
      ? authorObj.name
      : undefined;
  const links = sanitizeLinks(pkg.links);
  return {
    name: typeof pkg.name === 'string' ? pkg.name : '',
    version: typeof pkg.version === 'string' ? pkg.version : '',
    description: typeof pkg.description === 'string' ? pkg.description : '',
    ...(author !== undefined && { author }),
    ...(typeof pkg.date === 'string' && { date: pkg.date }),
    ...(links && { links }),
  };
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('upstream response too large');
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('upstream response too large');
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('upstream response too large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function handleExtensionSearch(url: URL, method: string, res: ServerResponse, fetchFn: typeof fetch): Promise<boolean> {
  if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
  const query = (url.searchParams.get('q') ?? '').replace(/\p{Cc}/gu, '').trim().slice(0, MAX_SEARCH_QUERY_LEN);
  const target = `https://registry.npmjs.org/-/v1/search?text=keywords:quack-extension+${encodeURIComponent(query)}&size=20`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('npm search timed out')), NPM_SEARCH_TIMEOUT_MS);
  timer.unref();
  try {
    const upstream = await fetchFn(target, { method: 'GET', redirect: 'error', signal: ac.signal });
    if (!upstream.ok) return sendProblem(res, 502, 'npm registry search failed'), true;
    const body = JSON.parse(await readBoundedText(upstream, NPM_SEARCH_MAX_BYTES)) as { objects?: Array<{ package?: NpmSearchPackage }> };
    const results = (Array.isArray(body.objects) ? body.objects : [])
      .map((o) => (isObject(o) && isObject(o.package) ? mapNpmResult(o.package) : undefined))
      .filter((x): x is ReturnType<typeof mapNpmResult> => Boolean(x?.name));
    return http.send(res, 200, { query, results }), true;
  } catch {
    return sendProblem(res, 502, 'npm registry search failed'), true;
  } finally {
    clearTimeout(timer);
  }
}

function assertConfigIfMatch(req: IncomingMessage, opts: ConfigRoutesOptions): void {
  if (req.headers['if-match'] === undefined) return;
  const currentEtag = weakEtag(opts.store.getSnapshot(opts.getLoaded()));
  if (ifMatchFails(req.headers['if-match'], currentEtag)) {
    throw new ConfigError(412, 'configuration has changed since ETag was read', { code: 'precondition_failed' });
  }
}

async function handleProviderRoute(
  url: URL,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  opts: ConfigRoutesOptions,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === '/config/providers/test') {
    if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    const body = await readJsonObject(req);
    const result = await opts.store.testProvider(body as ProviderTestInput);
    return http.send(res, 200, result), true;
  }
  const match = /^\/config\/providers\/([^/]+)$/.exec(pathname);
  if (!match) return false;
  const id = safeDecode(match[1]!);
  if (!id) throw new ConfigError(400, 'invalid provider id');
  if (method === 'PUT') {
    const body = await readJsonObject(req);
    assertConfigIfMatch(req, opts);
    const provider = opts.store.upsertProvider(id, body as ProviderUpsertInput);
    await opts.onProviderChange?.(id);
    return http.send(res, 200, { provider }), true;
  }
  if (method === 'DELETE') {
    const force = url.searchParams.get('force') === 'true';
    if (!opts.store.deleteProvider(id, { force })) return sendProblem(res, 404, `provider ${id} not found`), true;
    await opts.onProviderChange?.(id);
    return http.send(res, 200, { ok: true }), true;
  }
  return methodNotAllowed(res, 'PUT, DELETE'), true;
}

async function notifySecretScopeChange(scope: string, opts: ConfigRoutesOptions): Promise<void> {
  if (scope.startsWith('provider:')) await opts.onProviderChange?.(scope.slice('provider:'.length));
  else if (scope.startsWith('ext:')) await opts.onExtensionChange?.(scope.slice('ext:'.length));
}

function snapshotSecret(store: ConfigStore, scope: string, key: string): () => void {
  if (scope.startsWith('ext:')) {
    const extName = scope.slice('ext:'.length);
    const snap = store.snapshotExtensionConfig(extName);
    return () => store.restoreExtensionConfig(extName, snap);
  }
  const entry = store.listSecrets().find((s) => s.scope === scope && s.key === key);
  if (!entry) return () => { store.deleteSecret(scope, key, { force: true }); };
  if (entry.ref.source === 'stored') {
    const prevValue = store.resolveSecret(scope, key);
    return () => {
      if (prevValue !== undefined) store.setSecret(scope, key, { source: 'stored', value: prevValue });
      else store.deleteSecret(scope, key, { force: true });
    };
  }
  const { source, key: refKey } = entry.ref;
  return () => { store.setSecret(scope, key, { source, key: refKey }); };
}

async function handleSecretRoute(
  url: URL,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  opts: ConfigRoutesOptions,
): Promise<boolean> {
  const match = /^\/config\/secrets\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (!match) return false;
  const scope = safeDecode(match[1]!);
  const key = safeDecode(match[2]!);
  if (!scope || !key) throw new ConfigError(400, 'invalid secret scope or key');
  if (method === 'PUT') {
    const write = await readSecretBody(req);
    const rollback = snapshotSecret(opts.store, scope, key);
    const ref = opts.store.setSecret(scope, key, write);
    try {
      await notifySecretScopeChange(scope, opts);
    } catch (err) {
      rollback();
      throw err;
    }
    return http.send(res, 200, { ok: true, ref }), true;
  }
  if (method === 'DELETE') {
    const force = url.searchParams.get('force') === 'true';
    const rollback = snapshotSecret(opts.store, scope, key);
    if (!opts.store.deleteSecret(scope, key, { force })) return sendProblem(res, 404, `secret ${scope}/${key} not found`), true;
    try {
      await notifySecretScopeChange(scope, opts);
    } catch (err) {
      rollback();
      throw err;
    }
    return http.send(res, 200, { ok: true }), true;
  }
  return methodNotAllowed(res, 'PUT, DELETE'), true;
}

async function handleExtensionRoute(
  pathname: string,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  opts: ConfigRoutesOptions,
): Promise<boolean> {
  const match = /^\/config\/extensions\/([^/]+)$/.exec(pathname);
  if (!match) return false;
  if (method !== 'PATCH') return methodNotAllowed(res, 'PATCH'), true;
  const name = safeDecode(match[1]!);
  if (!name) throw new ConfigError(400, 'invalid extension name');
  const body = await readJsonObject(req);
  assertConfigIfMatch(req, opts);
  const prev = opts.store.snapshotExtensionConfig(name);
  const updated = opts.store.setExtensionConfig(name, body as ExtensionConfigPatch, opts.getLoaded());
  try {
    await opts.onExtensionChange?.(name);
  } catch (err) {
    opts.store.restoreExtensionConfig(name, prev);
    throw err;
  }
  return http.send(res, 200, { extension: updated.view }), true;
}

async function handleRotateKey(
  req: IncomingMessage,
  res: ServerResponse,
  opts: ConfigRoutesOptions,
  idempotency: IdempotencyCache,
): Promise<boolean> {
  const body = await readJsonObject(req, true);
  if (body.newKey !== undefined && typeof body.newKey !== 'string') throw new ConfigError(400, 'newKey must be a string');
  const key = idempotencyKeyOf(req);
  const hit = key ? idempotency.lookup('POST /config/rotate-key', key, body) : undefined;
  if (hit?.status === 'conflict') return sendIdempotencyConflict(res), true;
  if (hit?.status === 'replay') return replayIdempotent(res, hit.response, http.send), true;
  const payload = { masterKey: opts.store.rotateMasterKey(body.newKey) };
  if (key && hit?.status === 'miss') idempotency.store('POST /config/rotate-key', key, hit.bodyHash, { status: 200, body: payload });
  return http.send(res, 200, payload), true;
}

async function handleStaticConfigRoute(
  pathname: string,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  opts: ConfigRoutesOptions,
  idempotency: IdempotencyCache,
): Promise<boolean> {
  if (pathname === '/config') {
    if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
    const snapshot = opts.store.getSnapshot(opts.getLoaded());
    res.setHeader('etag', weakEtag(snapshot));
    return http.send(res, 200, snapshot), true;
  }
  if (pathname === '/config/general') {
    if (method !== 'PATCH') return methodNotAllowed(res, 'PATCH'), true;
    const body = await readJsonObject(req);
    assertConfigIfMatch(req, opts);
    const general = opts.store.setGeneral(body as GeneralPatch);
    await opts.onGeneralChange?.(general);
    return http.send(res, 200, { general }), true;
  }
  if (pathname === '/config/rotate-key') {
    if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    return handleRotateKey(req, res, opts, idempotency);
  }
  if (pathname === '/config/onboarding/complete') {
    if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    opts.store.completeOnboarding();
    return http.send(res, 200, { onboardingNeeded: false }), true;
  }
  if (pathname === '/config/onboarding/reset') {
    if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    opts.store.resetOnboarding();
    return http.send(res, 200, { onboardingNeeded: true }), true;
  }
  if (pathname === '/config/export') {
    if (method !== 'GET') return methodNotAllowed(res, 'GET'), true;
    return http.send(res, 200, opts.store.exportSafeConfig()), true;
  }
  return false;
}

async function dispatchConfigRoute(
  url: URL,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  opts: ConfigRoutesOptions,
  fetchFn: typeof fetch,
  idempotency: IdempotencyCache,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === '/extensions/search') return handleExtensionSearch(url, method, res, fetchFn);
  if (await handleStaticConfigRoute(pathname, method, req, res, opts, idempotency)) return true;
  if (await handleProviderRoute(url, method, req, res, opts)) return true;
  if (await handleExtensionRoute(pathname, method, req, res, opts)) return true;
  if (await handleSecretRoute(url, method, req, res, opts)) return true;
  return sendProblem(res, 404, 'not found'), true;
}

function sendConfigRouteError(res: ServerResponse, err: unknown, method: string, pathname: string, opts: ConfigRoutesOptions): void {
  if (err instanceof HttpError && err.status < 500) return sendError(res, err);
  if (tooLarge(err)) return sendProblem(res, 413, 'body too large');
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`config route error (${method} ${pathname}):`, opts.sanitizeError?.(msg) ?? msg);
  sendProblem(res, 500, 'internal server error');
}

/** Creates authenticated HTTP routes for /config/* and /extensions/search; only person and tailnet principals are allowed. */
export function createConfigRoutes(opts: ConfigRoutesOptions) {
  const fetchFn = opts.fetch ?? fetch;
  const idempotency = new IdempotencyCache({ now: opts.now });
  return async function configRoutes(req: IncomingMessage, res: ServerResponse, who?: ConfigPrincipal): Promise<boolean> {
    const rawUrl = req.url ?? '/';
    if (rawUrl.startsWith('//')) return sendProblem(res, 400, 'invalid request url'), true;
    const url = new URL(rawUrl, 'http://x');
    const { pathname } = url;
    const isConfig = pathname === '/config' || pathname.startsWith('/config/');
    const isOurs = isConfig || pathname === '/extensions/search';
    if (!isOurs) return false;
    if (isConfig) res.setHeader('cache-control', 'no-store');
    if (!who) {
      res.setHeader('www-authenticate', 'Bearer');
      return sendProblem(res, 401, 'unauthorized'), true;
    }
    if (who.kind !== 'person' && who.kind !== 'tailnet') return sendProblem(res, 403, 'forbidden'), true;

    const method = req.method ?? 'GET';
    if (rejectCsrf(req, res, method)) return true;
    try {
      return await dispatchConfigRoute(url, method, req, res, opts, fetchFn, idempotency);
    } catch (err) {
      sendConfigRouteError(res, err, method, pathname, opts);
      return true;
    }
  };
}
