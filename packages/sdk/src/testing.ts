import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inProcessFetch } from './http.ts';
import type { App, AppContext } from './manifest.ts';

/** Tracks temporary directories created during a test suite and removes them all in `cleanup()`. */
export function tempDirs() {
  const dirs: string[] = [];
  return {
    make(prefix = 'quack-test-'): string {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    },
  };
}

/** Starts an ephemeral loopback HTTP server on port 0 with keep-alive-safe `close()`. */
export async function listenServer(handler: RequestListener): Promise<{ server: Server; url: string; port: number; close: () => Promise<void> }> {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { server, url: `http://127.0.0.1:${port}`, port, close };
}

/** Builds a JSON (or RFC 9457 problem+json on status >= 400) Response for mocked fetch handlers. */
export const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json', ...headers },
  });

export type JsonReply<T = unknown> = { status: number; headers: Headers; text: string; json: T };

/** Lightweight HTTP/in-process JSON test client returning `{ status, headers, text, json }`. */
export function createJsonClient(
  baseUrl: string,
  opts: { fetch?: typeof fetch; headers?: Record<string, string> } = {},
) {
  const doFetch = opts.fetch ?? fetch;
  const clean = baseUrl.replace(/\/+$/, '');
  const defaults = opts.headers ?? {};
  async function req<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<JsonReply<T>> {
    const url = path.startsWith('http://') || path.startsWith('https://') ? path : `${clean}${path.startsWith('/') ? path : `/${path}`}`;
    const hdrs: Record<string, string> = { ...defaults, ...headers };
    let payload: string | undefined;
    if (body !== undefined) {
      if (typeof body === 'string') payload = body;
      else {
        hdrs['content-type'] ??= 'application/json';
        payload = JSON.stringify(body);
      }
    }
    const res = await doFetch(url, { method, headers: hdrs, ...(payload !== undefined ? { body: payload } : {}) });
    const text = await res.text();
    let parsed: unknown;
    try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
    return { status: res.status, headers: res.headers, text, json: parsed as T };
  }
  return {
    req,
    get: <T = Record<string, unknown>>(path: string, headers?: Record<string, string>) => req<T>('GET', path, undefined, headers),
    post: <T = Record<string, unknown>>(path: string, body?: unknown, headers?: Record<string, string>) => req<T>('POST', path, body, headers),
    patch: <T = Record<string, unknown>>(path: string, body?: unknown, headers?: Record<string, string>) => req<T>('PATCH', path, body, headers),
    put: <T = Record<string, unknown>>(path: string, body?: unknown, headers?: Record<string, string>) => req<T>('PUT', path, body, headers),
    del: <T = Record<string, unknown>>(path: string, body?: unknown, headers?: Record<string, string>) => req<T>('DELETE', path, body, headers),
  };
}

/** Creates an in-process JSON client directly wired to an `App` instance without opening a socket. */
export const appClient = (app: Pick<App, 'handle'>, headers?: Record<string, string>) =>
  createJsonClient('http://app.test', { fetch: inProcessFetch((req, res) => app.handle(req, res)), headers });

/** Builds a minimal in-memory `AppContext` for extension app unit tests. */
export function makeAppContext(overrides: Partial<AppContext> = {}): AppContext {
  return {
    settings: {},
    dbPath: ':memory:',
    distributorUrl: 'http://distributor.test',
    fetch: async () => jsonRes({}),
    peerFetch: () => async () => jsonRes({ detail: 'not found' }, 404),
    deployment: { providers: {}, extensions: {} },
    env: {},
    subscribe: () => () => {},
    ...overrides,
  };
}

/** Deterministic controllable clock for tests (`now()`, `date()`, `iso()`, `advance(ms)`, `set(ms)`). */
export function createFakeClock(initial: number | string | Date = '2026-06-01T12:00:00.000Z') {
  let ms = typeof initial === 'number' ? initial : new Date(initial).getTime();
  return {
    now: () => ms,
    date: () => new Date(ms),
    iso: () => new Date(ms).toISOString(),
    advance: (deltaMs: number) => (ms += deltaMs),
    set: (next: number | string | Date) => (ms = typeof next === 'number' ? next : new Date(next).getTime()),
  };
}
