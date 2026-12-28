import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  HttpError, IdempotencyCache, idempotencyKeyOf, ifMatchFails, isPlainObject, methodNotAllowed,
  replayIdempotent, safeDecode, sendError, sendIdempotencyConflict, sendProblem, serviceHttp,
  tooLarge, weakEtag, type ConfigSnapshot, type Principal, type SecretWrite,
} from '@quack/sdk';
import { readBoundedText, readJsonBody, rejectMutationCsrf } from './http-utils.ts';
import {
  ConfigError, type ConfigStore, type ExtensionConfigPatch, type GeneralPatch,
  type ProviderTestInput, type ProviderUpsertInput,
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

type NpmSearchPackage = { name?: unknown; version?: unknown; description?: unknown; author?: unknown; date?: unknown; links?: unknown };

const readJsonObject = (req: IncomingMessage, allowEmpty = false) =>
  readJsonBody(req, http.readBody, { allowEmpty, objectOnly: true }) as Promise<Record<string, unknown>>;

const readSecretBody = (req: IncomingMessage) =>
  readJsonBody(req, http.readBody) as Promise<SecretWrite>;

function sanitizeLinks(links: unknown): Record<string, string> | undefined {
  if (!isPlainObject(links)) return undefined;
  const safe: Record<string, string> = {};
  for (const [k, v] of Object.entries(links)) {
    if (RESERVED_KEYS.has(k) || typeof v !== 'string') continue;
    try {
      const parsed = new URL(v);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') safe[k] = v;
    } catch { /* drop malformed URLs */ }
  }
  return Object.keys(safe).length ? safe : undefined;
}

function mapNpmResult(pkg: NpmSearchPackage) {
  const authorObj = isPlainObject(pkg.author) ? pkg.author : undefined;
  const author = typeof pkg.author === 'string' ? pkg.author : typeof authorObj?.name === 'string' ? authorObj.name : undefined;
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
    const body = JSON.parse(await readBoundedText(upstream, NPM_SEARCH_MAX_BYTES, 'upstream response too large')) as { objects?: Array<{ package?: NpmSearchPackage }> };
    const results = (Array.isArray(body.objects) ? body.objects : [])
      .map((o) => (isPlainObject(o) && isPlainObject(o.package) ? mapNpmResult(o.package) : undefined))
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
  if (ifMatchFails(req.headers['if-match'], weakEtag(opts.store.getSnapshot(opts.getLoaded())))) {
    throw new ConfigError(412, 'configuration has changed since ETag was read', { code: 'precondition_failed' });
  }
}

function setConfigEtag(res: ServerResponse, opts: ConfigRoutesOptions): void {
  res.setHeader('etag', weakEtag(opts.store.getSnapshot(opts.getLoaded())));
}

async function withRollback(rollback: () => void, fn: () => Promise<void>): Promise<void> {
  try { await fn(); } catch (err) { rollback(); throw err; }
}

async function handleProviderRoute(url: URL, method: string, req: IncomingMessage, res: ServerResponse, opts: ConfigRoutesOptions): Promise<boolean> {
  if (url.pathname === '/config/providers/test') {
    if (method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    return http.send(res, 200, await opts.store.testProvider((await readJsonObject(req)) as ProviderTestInput)), true;
  }
  const match = /^\/config\/providers\/([^/]+)$/.exec(url.pathname);
  if (!match) return false;
  const id = safeDecode(match[1]!);
  if (!id) throw new ConfigError(400, 'invalid provider id');
  if (method === 'PUT') {
    const body = await readJsonObject(req);
    assertConfigIfMatch(req, opts);
    const provider = opts.store.upsertProvider(id, body as ProviderUpsertInput);
    await opts.onProviderChange?.(id);
    setConfigEtag(res, opts);
    return http.send(res, 200, { provider }), true;
  }
  if (method === 'DELETE') {
    if (!opts.store.deleteProvider(id, { force: url.searchParams.get('force') === 'true' })) return sendProblem(res, 404, `provider ${id} not found`), true;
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
    const prev = store.resolveSecret(scope, key);
    return () => {
      if (prev !== undefined) store.setSecret(scope, key, { source: 'stored', value: prev });
      else store.deleteSecret(scope, key, { force: true });
    };
  }
  const { source, key: refKey } = entry.ref;
  return () => { store.setSecret(scope, key, { source, key: refKey }); };
}

async function handleSecretRoute(url: URL, method: string, req: IncomingMessage, res: ServerResponse, opts: ConfigRoutesOptions): Promise<boolean> {
  const match = /^\/config\/secrets\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (!match) return false;
  const [scope, key] = [safeDecode(match[1]!), safeDecode(match[2]!)];
  if (!scope || !key) throw new ConfigError(400, 'invalid secret scope or key');
  if (method === 'PUT') {
    const write = await readSecretBody(req);
    const rollback = snapshotSecret(opts.store, scope, key);
    const ref = opts.store.setSecret(scope, key, write);
    await withRollback(rollback, () => notifySecretScopeChange(scope, opts));
    return http.send(res, 200, { ok: true, ref }), true;
  }
  if (method === 'DELETE') {
    const rollback = snapshotSecret(opts.store, scope, key);
    if (!opts.store.deleteSecret(scope, key, { force: url.searchParams.get('force') === 'true' })) return sendProblem(res, 404, `secret ${scope}/${key} not found`), true;
    await withRollback(rollback, () => notifySecretScopeChange(scope, opts));
    return http.send(res, 200, { ok: true }), true;
  }
  return methodNotAllowed(res, 'PUT, DELETE'), true;
}

async function handleExtensionRoute(pathname: string, method: string, req: IncomingMessage, res: ServerResponse, opts: ConfigRoutesOptions): Promise<boolean> {
  const match = /^\/config\/extensions\/([^/]+)$/.exec(pathname);
  if (!match) return false;
  if (method !== 'PATCH') return methodNotAllowed(res, 'PATCH'), true;
  const name = safeDecode(match[1]!);
  if (!name) throw new ConfigError(400, 'invalid extension name');
  const body = await readJsonObject(req);
  assertConfigIfMatch(req, opts);
  const prev = opts.store.snapshotExtensionConfig(name);
  const updated = opts.store.setExtensionConfig(name, body as ExtensionConfigPatch, opts.getLoaded());
  await withRollback(() => opts.store.restoreExtensionConfig(name, prev), async () => { await opts.onExtensionChange?.(name); });
  setConfigEtag(res, opts);
  return http.send(res, 200, { extension: updated.view }), true;
}

async function handleRotateKey(req: IncomingMessage, res: ServerResponse, opts: ConfigRoutesOptions, idempotency: IdempotencyCache): Promise<boolean> {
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

async function handleStaticConfigRoute(pathname: string, method: string, req: IncomingMessage, res: ServerResponse, opts: ConfigRoutesOptions, idempotency: IdempotencyCache): Promise<boolean> {
  const need = (allowed: string) => (method === allowed ? true : (methodNotAllowed(res, allowed), false));
  if (pathname === '/config') {
    if (!need('GET')) return true;
    const snapshot = opts.store.getSnapshot(opts.getLoaded());
    res.setHeader('etag', weakEtag(snapshot));
    return http.send(res, 200, snapshot), true;
  }
  if (pathname === '/config/general') {
    if (!need('PATCH')) return true;
    const body = await readJsonObject(req);
    assertConfigIfMatch(req, opts);
    const general = opts.store.setGeneral(body as GeneralPatch);
    await opts.onGeneralChange?.(general);
    setConfigEtag(res, opts);
    return http.send(res, 200, { general }), true;
  }
  if (pathname === '/config/rotate-key') return need('POST') ? handleRotateKey(req, res, opts, idempotency) : true;
  if (pathname === '/config/onboarding/complete') return !need('POST') || (opts.store.completeOnboarding(), http.send(res, 200, { onboardingNeeded: false }), true);
  if (pathname === '/config/onboarding/reset') return !need('POST') || (opts.store.resetOnboarding(), http.send(res, 200, { onboardingNeeded: true }), true);
  if (pathname === '/config/export') return !need('GET') || (http.send(res, 200, opts.store.exportSafeConfig()), true);
  return false;
}

function sendConfigRouteError(res: ServerResponse, err: unknown, method: string, pathname: string, opts: ConfigRoutesOptions): void {
  if (err instanceof HttpError && err.status < 500) return sendError(res, err);
  if (tooLarge(err)) return sendProblem(res, 413, 'body too large');
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`config route error (${method} ${pathname}):`, opts.sanitizeError?.(msg) ?? msg);
  sendProblem(res, 500, 'internal server error');
}

async function dispatchConfigRoute(url: URL, method: string, req: IncomingMessage, res: ServerResponse, opts: ConfigRoutesOptions, fetchFn: typeof fetch, idempotency: IdempotencyCache): Promise<boolean> {
  if (url.pathname === '/extensions/search') return handleExtensionSearch(url, method, res, fetchFn);
  if (await handleStaticConfigRoute(url.pathname, method, req, res, opts, idempotency)) return true;
  if (await handleProviderRoute(url, method, req, res, opts)) return true;
  if (await handleExtensionRoute(url.pathname, method, req, res, opts)) return true;
  if (await handleSecretRoute(url, method, req, res, opts)) return true;
  return sendProblem(res, 404, 'not found'), true;
}

/** Creates authenticated HTTP routes for /config/* and /extensions/search; only person and tailnet principals are allowed. */
export function createConfigRoutes(opts: ConfigRoutesOptions) {
  const fetchFn = opts.fetch ?? fetch;
  const idempotency = new IdempotencyCache({ now: opts.now });
  return async function configRoutes(req: IncomingMessage, res: ServerResponse, who?: ConfigPrincipal): Promise<boolean> {
    const rawUrl = req.url ?? '/';
    if (rawUrl.startsWith('//')) return sendProblem(res, 400, 'invalid request url'), true;
    const url = new URL(rawUrl, 'http://x');
    const isConfig = url.pathname === '/config' || url.pathname.startsWith('/config/');
    if (!isConfig && url.pathname !== '/extensions/search') return false;
    if (isConfig) res.setHeader('cache-control', 'no-store');
    if (!who) { res.setHeader('www-authenticate', 'Bearer'); return sendProblem(res, 401, 'unauthorized'), true; }
    if (who.kind !== 'person' && who.kind !== 'tailnet') return sendProblem(res, 403, 'forbidden'), true;
    const method = req.method ?? 'GET';
    if (rejectMutationCsrf(req, res, method, { mutating: MUTATING_METHODS, bodyMethods: BODY_METHODS })) return true;
    try {
      return await dispatchConfigRoute(url, method, req, res, opts, fetchFn, idempotency);
    } catch (err) {
      sendConfigRouteError(res, err, method, url.pathname, opts);
      return true;
    }
  };
}
