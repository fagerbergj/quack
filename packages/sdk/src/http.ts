import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { gzip } from 'node:zlib';
import type { App, EvalService, TrustLevel } from './manifest.ts';

/** The header `appsGateway` stamps with the resolved session key, so an app can scope a session's call to the caller's own session. It is never taken from the client: the gateway sets it for session callers and deletes it for credential-free requests. */
export const SESSION_CALL_HEADER = 'x-quack-session';

/** The session key an app call carries, or undefined for a credential-free (page) request. */
export function sessionCallOf(req: { headers?: NodeJS.Dict<string | string[] | undefined> }): string | undefined {
  const given = req.headers?.[SESSION_CALL_HEADER];
  return typeof given === 'string' && given ? given : undefined;
}

/** Constant-time string equality; unequal lengths answer false without comparing. */
export function safeEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const STANDARD_MEMBERS = ['type', 'title', 'status', 'detail', 'error'];

/** An RFC 9457 problem reply; `error` repeats `detail` so readers that predate problem+json keep working. `extra` members follow the standard ones and never replace them. */
export function sendProblem(res: ServerResponse, status: number, detail: string, extra: Record<string, unknown> = {}): void {
  const members = Object.fromEntries(Object.entries(extra).filter(([k]) => !STANDARD_MEMBERS.includes(k)));
  res.writeHead(status, { 'content-type': 'application/problem+json' }).end(JSON.stringify({ type: 'about:blank', title: STATUS_CODES[status] ?? 'Error', status, detail, error: detail, ...members }));
}

/** Answers 405 with an Allow header and an RFC 9457 problem body. */
export function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('allow', allow);
  sendProblem(res, 405, 'method not allowed');
}

/** Decodes a URI component, returning undefined instead of throwing on malformed percent-encoding. */
export function safeDecode(s: string): string | undefined {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}

/** Status-bearing HTTP error written uniformly by `sendError` as an RFC 9457 problem response. */
export class HttpError extends Error {
  readonly status: number;
  readonly extra?: Record<string, unknown>;
  readonly headers?: Record<string, string>;
  constructor(status: number, detail: string, extra?: Record<string, unknown>, headers?: Record<string, string>) {
    super(detail);
    this.status = status;
    this.extra = extra;
    this.headers = headers;
  }
}

export const badRequest = (detail: string, code?: string) => new HttpError(400, detail, code ? { code } : undefined);
export const notFound = (detail: string, code?: string) => new HttpError(404, detail, code ? { code } : undefined);
export const conflict = (detail: string, code?: string) => new HttpError(409, detail, code ? { code } : undefined);
export const gone = (detail: string, code?: string) => new HttpError(410, detail, code ? { code } : undefined);
export const unprocessable = (detail: string, code?: string) => new HttpError(422, detail, code ? { code } : undefined);

/** Opens a proxy-safe Server-Sent Events stream, registers it in `streams`, and sends periodic keepalives until closed. */
export function openSseStream(res: ServerResponse, streams: Set<ServerResponse>, keepaliveMs = 15_000): () => void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write(': ok\n\n');
  streams.add(res);
  const timer = setInterval(() => { if (!res.writableEnded) res.write(': keepalive\n\n'); }, keepaliveMs);
  timer.unref?.();
  const done = () => { clearInterval(timer); streams.delete(res); };
  res.on('close', done);
  return done;
}

/** Writes an RFC 9457 problem for an HttpError, body-too-large (413), JSON SyntaxError (400), or fallback 500. */
export function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof HttpError) {
    if (err.headers) for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v);
    return sendProblem(res, err.status, err.message, err.extra);
  }
  if (tooLarge(err)) return sendProblem(res, 413, 'body too large');
  if (err instanceof SyntaxError) return sendProblem(res, 400, err.message);
  sendProblem(res, 500, err instanceof Error ? err.message : String(err));
}

/** Whether a body read failed on the app's own size limit, which the app answers 413. */
export const tooLarge = (err: unknown) => err instanceof Error && err.message === 'body too large';

/** A server around an in-process app, for tests and dev stacks (the distributor mounts apps itself); `stop` closes it and the app. */
export function serveApp(app: App) {
  const server = createServer((req, res) => void app.handle(req, res));
  return Object.assign(server, { stop: () => (server.close(), app.stop?.()) });
}

/** The scaffolding every extension HTTP service repeats: JSON replies, a bounded body read and a bearer check. */
export function serviceHttp(opts: { token?: string; maxBody?: number } = {}) {
  const maxBody = opts.maxBody ?? 1 << 20;
  // A list of sealed documents runs to megabytes, and a phone pays for every byte; JSON gzips about 4x.
  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    const headers = { 'content-type': 'application/json', vary: 'accept-encoding' };
    if (text.length < 1024 || !/\bgzip\b/.test(String(res.req?.headers['accept-encoding']))) return void res.writeHead(status, headers).end(text);
    gzip(text, (err, zipped) => (err ? res.writeHead(status, headers).end(text) : res.writeHead(status, { ...headers, 'content-encoding': 'gzip' }).end(zipped)));
  };
  const problem = sendProblem;
  async function readBody(req: IncomingMessage): Promise<Buffer> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > maxBody) break;
      chunks.push(chunk);
    }
    if (size <= maxBody) return Buffer.concat(chunks);
    // Drop the rest rather than destroy the request: a destroyed one strands its unread body on the kept-alive socket.
    req.resume();
    throw new Error('body too large');
  }
  const json = async (req: IncomingMessage): Promise<unknown> => JSON.parse((await readBody(req)).toString('utf8'));
  async function jsonObject(
    req: IncomingMessage,
    o: { optional?: boolean; allowedKeys?: ReadonlySet<string>; invalidStatus?: number; invalidCode?: string } = {},
  ): Promise<Record<string, unknown>> {
    const status = o.invalidStatus ?? 400;
    const extra = o.invalidCode ? { code: o.invalidCode } : undefined;
    const raw = (await readBody(req)).toString('utf8').trim();
    if (!raw) {
      if (o.optional) return {};
      throw new HttpError(status, 'request body is required', extra);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new HttpError(status, 'request body must be valid JSON', extra);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(status, 'request body must be a JSON object', extra);
    }
    const obj = parsed as Record<string, unknown>;
    if (o.allowedKeys) {
      const unknown = Object.keys(obj).filter((k) => !o.allowedKeys!.has(k));
      if (unknown.length) throw unprocessable(`unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`, o.invalidCode ?? 'unknown_field');
    }
    return obj;
  }
  const authorized = (req: IncomingMessage, token = opts.token ?? '') => safeEqual(req.headers.authorization ?? '', `Bearer ${token}`);
  return { send, problem, readBody, json, jsonObject, authorized };
}

/** A `fetch` that hands the request to an HTTP handler in this process: no socket, no credential. Only what the sdk's apps and the distributor use of the response API is supported. */
export function inProcessFetch(dispatch: (req: IncomingMessage, res: ServerResponse) => unknown): typeof fetch {
  return async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    const req = Object.assign(Readable.from(body ? [body] : []), { method: request.method, url: url.pathname + url.search, headers: Object.fromEntries(request.headers) });
    return new Promise<Response>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const pending: Record<string, string> = {};
      let head: { status: number; headers: Record<string, string> } | undefined;
      const res = Object.assign(new Writable({
        write: (chunk, _enc, done) => (chunks.push(Buffer.from(chunk)), done()),
        final: (done) => {
          const status = head?.status ?? 200;
          resolve(new Response([204, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers: head?.headers }));
          done();
        },
      }), {
        setHeader(name: string, value: string) { pending[name.toLowerCase()] = value; },
        writeHead(status: number, headers: Record<string, string> = {}) {
          head = { status, headers: { ...pending, ...headers } };
          return this;
        },
      });
      Object.defineProperty(res, 'headersSent', { get: () => head !== undefined });
      res.once('error', reject);
      // Aborting must end the call as it would over a socket: stop() paths abort held requests and await them.
      if (request.signal.aborted) return reject(request.signal.reason);
      request.signal.addEventListener('abort', () => void res.destroy(request.signal.reason), { once: true });
      try {
        void Promise.resolve(dispatch(req as unknown as IncomingMessage, res as unknown as ServerResponse)).catch(reject);
      } catch (err) {
        reject(err);
      }
    });
  };
}

let primed: { url: string; token: string } | undefined;

/** Core only: the session runtime hands over, once at boot, the listener URL and launch token it read; undefined clears them. Extensions never call it. */
export function primeSessionEndpoint(e: { url: string; token: string } | undefined): void {
  primed = e;
}

/** Where a session reaches an app, with the launch credential it presents: the distributor that started the session, as the runtime primed it. `env` is a test and development seam, read as-is in place of the primed pair. */
export function appEndpoint(name: string, env?: Record<string, string | undefined>): { url: string; token: string } {
  const { url: base, token } = env ? { url: env.QUACK_INDEX_URL, token: env.QUACK_INDEX_TOKEN } : primed ?? {};
  if (!base || !token) throw new Error(env ? `QUACK_INDEX_URL and QUACK_INDEX_TOKEN are required to reach the ${name} app` : `the ${name} app is reached through the session listener, and this session was launched without QUACK_SESSION_LISTENER_URL and QUACK_LAUNCH_TOKEN_FILE`);
  return { url: `${base.replace(/\/$/, '')}/apps/${name}`, token };
}

export type SessionSubmission = {
  key: string;
  agent?: string;
  workflow?: string;
  trust?: TrustLevel;
  input: string;
  requestId: string;
  title?: string;
  meta?: object;
  whenBusy?: 'followUp' | 'steer';
  wait?: boolean;
  skills?: string[];
  coalesceKey?: string;
};

/** The distributor's invocation request for a session: the encoded-key URL and the JSON body. */
export function invocationRequest(distributorUrl: string, { key, agent, workflow, trust, ...body }: SessionSubmission): { url: string; body: string } {
  if (!workflow && !agent) throw new Error('invocationRequest requires agent or workflow');
  const base = workflow ? `workflow=${encodeURIComponent(workflow)}` : `agent=${encodeURIComponent(agent!)}`;
  const query = trust ? `${base}&trust=${encodeURIComponent(trust)}` : base;
  return { url: `${distributorUrl}/sessions/${encodeURIComponent(key)}/invocations?${query}`, body: JSON.stringify(body) };
}

export function submitToSession(distributorUrl: string, submission: SessionSubmission, doFetch: typeof fetch = fetch): Promise<Response> {
  const { url, body } = invocationRequest(distributorUrl, submission);
  return doFetch(url, { method: 'POST', body });
}

/** Starts a Bearer-authenticated loopback HTTP server + 0600 launch token file for offline eval service doubles. */
export async function evalHttpService(
  name: string,
  handle: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  captured: unknown[] = [],
): Promise<EvalService> {
  const token = randomBytes(16).toString('hex');
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      sendProblem(res, 401, 'unauthorized');
      return;
    }
    void Promise.resolve(handle(req, res)).catch((err) => {
      if (!res.headersSent) sendProblem(res, 500, err instanceof Error ? err.message : String(err));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = await mkdtemp(join(tmpdir(), `quack-eval-${name}-`));
  const tokenFile = join(dir, 'listener-token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  const close = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  };
  return { env: { QUACK_SESSION_LISTENER_URL: url, QUACK_LAUNCH_TOKEN_FILE: tokenFile }, captured, close };
}
