import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { connect } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import { isModelRef, SESSION_KEY, type Caller } from '@quack/catalog';
import { HttpError, isPlainObject, safeDecode, safeEqual, sendProblem, tooLarge, type Principal, type TrustLevel } from '@quack/sdk';
import { PRINCIPAL_HEADER } from '@quack/session';
import { AgentError } from './process-driver.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.map': 'application/json',
};

// Report-only: violations show in the browser console and nothing is blocked. frame-ancestors is left out because browsers ignore it
// (with a console warning) in a report-only policy. Add it when this becomes Content-Security-Policy.
const SHELL_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";

/** The header the reverse proxy adds with the deployment's proxy secret, so a local process cannot pass off an identity header as the proxy's. */
export const PROXY_PROOF = 'x-quack-proxy-secret';

// A caller's own credential, identity or principal never reaches a session; the distributor sets them.
const NOT_FORWARDED = new Set(['authorization', 'x-authentik-username', PROXY_PROOF, PRINCIPAL_HEADER]);

/** Whether an Accept-Encoding header allows a coding: named without q=0. */
function accepts(header: string | undefined, coding: string): boolean {
  return (header ?? '').split(',').some((part) => {
    const [name, ...params] = part.split(';').map((s) => s.trim());
    return name.toLowerCase() === coding && !params.some((p) => /^q=0(\.0*)?$/.test(p));
  });
}

type CachedAsset = { mtimeMs: number; data: Buffer; etag: string; encoding?: string };
const STATIC_CACHE_MAX = 256;
const staticCache = new Map<string, CachedAsset>();

// Reads a static file variant once per mtime (or forever for content-hashed assets/), avoiding per-request disk reads and SHA-1 hashing.
async function cachedVariant(file: string, acceptEncoding: string | undefined, hashed: boolean): Promise<CachedAsset> {
  const candidates: Array<[string | undefined, string]> = [];
  if (accepts(acceptEncoding, 'br')) candidates.push(['br', `${file}.br`]);
  if (accepts(acceptEncoding, 'gzip')) candidates.push(['gzip', `${file}.gz`]);
  candidates.push([undefined, file]);
  for (const [encoding, path] of candidates) {
    const hit = staticCache.get(path);
    if (hit && hashed) return hit;
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) continue;
    if (hit && hit.mtimeMs === info.mtimeMs) return hit;
    const data = await readFile(path);
    const entry: CachedAsset = { mtimeMs: info.mtimeMs, data, etag: `"${createHash('sha1').update(data).digest('base64url')}"`, encoding };
    if (staticCache.size >= STATIC_CACHE_MAX) staticCache.clear();
    staticCache.set(path, entry);
    return entry;
  }
  throw new Error('ENOENT');
}

// Serves a file under root for a GET path; false when the path escapes root or names no file.
async function serveStatic(root: string, pathname: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const rel = safeDecode(pathname);
  if (rel === undefined || rel.includes('\0')) return false;
  const file = resolve(root, '.' + (rel.endsWith('/') ? rel + 'index.html' : rel));
  if (!file.startsWith(resolve(root) + sep)) return false;
  try {
    // Only assets/ is content-hashed; everything else (index.html, manifest, icons) must revalidate.
    const hashed = file.startsWith(resolve(root, 'assets') + sep);
    const { data, encoding, etag } = await cachedVariant(file, req.headers['accept-encoding'], hashed);
    const type = TYPES[extname(file)] ?? 'application/octet-stream';
    const security = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', ...(extname(file) === '.html' && { 'content-security-policy-report-only': SHELL_CSP }) };
    const headers = { ...security, etag, vary: 'Accept-Encoding', 'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache', ...(encoding && { 'content-encoding': encoding }) };
    if (req.headers['if-none-match'] === etag) res.writeHead(304, headers).end();
    else res.writeHead(200, { ...headers, 'content-length': data.length, 'content-type': type }).end(data);
    return true;
  } catch {
    return false;
  }
}

// Static files answer GETs that are not API routes, and only when a web dir is configured.
export async function serveWeb(root: string | undefined, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (!root || req.method !== 'GET') return false;
  const { pathname } = new URL(req.url ?? '', 'http://distributor');
  return !/^\/(sessions|agents|workflows|version|models|settings|config|extensions|transcribe|sentry)(\/|$)/.test(pathname) && serveStatic(root, pathname, req, res);
}

function parseTrustParam(raw: string | null): TrustLevel | undefined {
  if (!raw) return undefined;
  if (raw === 'public' || raw === 'private') return raw;
  throw new AgentError(400, `invalid trust "${raw}"; must be public or private`);
}

function parseModelParam(raw: string | null): string | undefined {
  if (!raw) return undefined;
  if (isModelRef(raw)) return raw;
  throw new AgentError(400, 'model must be "provider/model"');
}

// Routes /sessions/<url-encoded key>/<path> to the one process that owns that session (DSP-1..4). Holds no domain logic.
export function sessionPath(url: string | undefined, opts: { parseTrust?: boolean; parseModel?: boolean } = {}): { key: string; path: string; search: string; agent?: string; trust?: TrustLevel; model?: string } | undefined {
  const { pathname, searchParams } = new URL(url ?? '', 'http://distributor');
  const match = /^\/sessions\/([^/]+)(\/.*)$/.exec(pathname);
  if (!match) return undefined;
  const key = safeDecode(match[1]);
  if (!key || !SESSION_KEY.test(key)) return undefined;
  const workflow = searchParams.get('workflow') || undefined;
  const agent = workflow ?? (searchParams.get('agent') || undefined);
  const trust = opts.parseTrust ? parseTrustParam(searchParams.get('trust')) : undefined;
  const model = opts.parseModel ? parseModelParam(searchParams.get('model')) : undefined;
  searchParams.delete('agent');
  searchParams.delete('workflow');
  searchParams.delete('trust');
  searchParams.delete('model');
  const search = searchParams.size ? `?${searchParams}` : '';
  return { key, path: match[2], search, agent, trust, model };
}

// Splices a WebSocket upgrade onto the owning session's /ws; the session process speaks the protocol.
export async function proxyUpgrade(target: string, auth: Record<string, string>, req: IncomingMessage, path: string, client: Duplex, head: Buffer) {
  const { hostname, port } = new URL(target);
  const upstream = connect(Number(port), hostname);
  await new Promise((resolve, reject) => upstream.once('connect', resolve).once('error', reject));
  const pairs = req.rawHeaders.flatMap((v, i) => (i % 2 ? [] : [[v, req.rawHeaders[i + 1]!]])).filter(([name]) => !NOT_FORWARDED.has(name.toLowerCase()));
  const headers = [...pairs, ...Object.entries(auth)].map(([name, v]) => `${name}: ${v}\r\n`).join('');
  upstream.write(`GET ${path} HTTP/1.1\r\n${headers}\r\n`);
  if (head.length) upstream.write(head);
  upstream.pipe(client).pipe(upstream);
  const end = () => { upstream.destroy(); client.destroy(); };
  upstream.on('error', end).on('close', end);
  client.on('error', end).on('close', end);
}

// node:http, not fetch: undici gives up on headers after 300 s, and a wait:true invocation sends none until its run settles.
// A client that hangs up aborts the upstream request.
export function forward(url: string, method: string, body: Uint8Array | undefined, res: ServerResponse, auth: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const up = request(url, { method, headers: { 'content-type': 'application/json', ...auth } }, (r) => {
      res.writeHead(r.statusCode ?? 502, { 'content-type': r.headers['content-type'] ?? 'application/json' });
      r.pipe(res).on('finish', resolve);
      r.on('error', (err) => (res.destroyed || res.writableFinished ? resolve() : reject(err)));
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    up.on('error', (err) => (res.headersSent || res.destroyed ? resolve() : reject(err)));
    up.end(body);
  });
}

/** The caller on the public listener: the person the proxy names, when the request carries the proxy's proof, else the tailnet; undefined for an identity nobody vouched for. */
export function principalOf(req: IncomingMessage, secret: string | undefined): Principal | undefined {
  const name = req.headers['x-authentik-username'];
  if (name === undefined) return { kind: 'tailnet' };
  const proof = req.headers[PROXY_PROOF];
  return secret && typeof proof === 'string' && safeEqual(proof, secret) && typeof name === 'string' && name ? { kind: 'person', name } : undefined;
}

export function errorStatus(err: unknown): number {
  if (err instanceof AgentError) return err.status;
  return err instanceof Error && err.message === 'body too large' ? 413 : 502;
}

// The Sessions API's caller: the catalog's Principal names a person by id, the session's by name.
export const callerOf = (who: Principal): Caller => (who.kind === 'person' ? { kind: 'person', id: who.name } : who);
export const build = () => ({ commit: process.env.QUACK_COMMIT || null, builtAt: process.env.QUACK_BUILT_AT || null });

// A map whose changed entries are announced; a value set again unchanged announces nothing.
export function announced<V>(announce: (key: string) => void): Map<string, V> {
  const map = new Map<string, V>();
  return Object.assign(map, {
    set: (key: string, value: V) => {
      const same = JSON.stringify(map.get(key)) === JSON.stringify(value);
      Map.prototype.set.call(map, key, value);
      if (!same) announce(key);
      return map;
    },
    delete: (key: string) => Map.prototype.delete.call(map, key) && (announce(key), true),
  });
}

export function firstHeader(v: string | string[] | undefined): string | undefined {
  return typeof v === 'string' ? v : Array.isArray(v) ? v[0] : undefined;
}

/** Reads a request body up to maxBytes, rejecting oversized Content-Length before buffering. */
export async function readBoundedBody(
  req: IncomingMessage,
  readBody: (r: IncomingMessage) => Promise<Buffer>,
  maxBytes: number,
  label = 'request body',
): Promise<Buffer | { status: number; detail: string }> {
  const declared = Number(firstHeader(req.headers['content-length']) ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    return { status: 413, detail: `${label} exceeds size limit` };
  }
  try {
    return await readBody(req);
  } catch (err) {
    return tooLarge(err) ? { status: 413, detail: `${label} exceeds size limit` } : { status: 400, detail: `could not read ${label}` };
  }
}

/** Reads a Fetch Response body as UTF-8 while enforcing a strict byte limit. */
export async function readBoundedText(res: Response, maxBytes: number, errMsg = 'response body exceeds size limit'): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(errMsg);
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(errMsg);
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if ((total += value.byteLength) > maxBytes) {
        await reader.cancel();
        throw new Error(errMsg);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/** Reads a JSON request body enforcing application/json Content-Type when non-empty. */
export async function readJsonBody(
  req: IncomingMessage,
  readBody: (r: IncomingMessage) => Promise<Buffer>,
  opts: { allowEmpty?: boolean; objectOnly?: boolean } = {},
): Promise<unknown> {
  const raw = await readBody(req);
  if (!raw.length) {
    if (opts.allowEmpty) return {};
    throw new HttpError(400, opts.objectOnly ? 'request body must be a JSON object' : 'request body is required');
  }
  const ct = firstHeader(req.headers['content-type'])?.trim().toLowerCase();
  if (!ct?.startsWith('application/json')) throw new HttpError(415, 'Content-Type must be application/json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
  if (opts.objectOnly && !isPlainObject(parsed)) throw new HttpError(400, 'request body must be a JSON object');
  return parsed;
}

/** Rejects cross-site or non-JSON mutating requests; returns true if a 403/415 response was sent. */
export function rejectMutationCsrf(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  opts: { mutating: ReadonlySet<string>; bodyMethods: ReadonlySet<string> },
): boolean {
  if (!opts.mutating.has(method)) return false;
  if (firstHeader(req.headers['sec-fetch-site'])?.trim().toLowerCase() === 'cross-site') {
    return sendProblem(res, 403, 'cross-site mutation refused'), true;
  }
  const ct = firstHeader(req.headers['content-type'])?.trim().toLowerCase();
  if (ct !== undefined && !ct.startsWith('application/json')) {
    return sendProblem(res, 415, 'Content-Type must be application/json'), true;
  }
  const hasBody = Boolean(req.headers['transfer-encoding']) || Number(firstHeader(req.headers['content-length']) ?? 0) > 0;
  if (opts.bodyMethods.has(method) && hasBody && !ct?.startsWith('application/json')) {
    return sendProblem(res, 415, 'Content-Type must be application/json'), true;
  }
  return false;
}
