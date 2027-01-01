import type { IncomingMessage, ServerResponse } from 'node:http';
import * as Sentry from '@sentry/node';
import { isPlainObject, methodNotAllowed, safeEqual, sendProblem, serviceHttp } from '@quack/sdk';
import { readBoundedBody, readBoundedText } from './http-utils.ts';

const DEFAULT_MAX_BYTES = 512 * 1024;
const MAX_UPSTREAM_RESPONSE_BYTES = 64 * 1024;
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'x-quack-proxy-secret', 'x-authentik-username']);

export type ParsedDsn = {
  origin: string;
  publicKey: string;
  projectId: string;
  envelopeUrl: string;
};

export type SentryHandle = {
  enabled: boolean;
  captureException(err: unknown, context?: Record<string, unknown>): void;
  flush(timeoutMs?: number): Promise<boolean>;
  close(timeoutMs?: number): Promise<boolean>;
};

type ScrubbableEvent = {
  message?: string;
  request?: { headers?: Record<string, string> };
  exception?: { values?: Array<{ value?: string }> };
};

const NOOP_SENTRY: SentryHandle = {
  enabled: false,
  captureException() {},
  flush: async () => true,
  close: async () => true,
};

/** Parses a Sentry/GlitchTip DSN into its origin, public key, numeric project ID, and envelope endpoint URL. */
export function parseDsn(raw: string): ParsedDsn | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const publicKey = url.username;
  if (!publicKey || /[\r\n\s,;]/.test(publicKey)) return undefined;
  const match = /^\/(\d+)\/?$/.exec(url.pathname);
  if (!match) return undefined;
  const projectId = match[1]!;
  return { origin: url.origin, publicKey, projectId, envelopeUrl: `${url.origin}/api/${projectId}/envelope/` };
}

/** Strips sensitive auth/proxy headers and runs optional secret redaction across event messages and exception values. */
export function scrubSentryEvent<T extends ScrubbableEvent>(event: T, sanitizeError?: (msg: string) => string): T {
  const headers = event.request?.headers;
  if (headers) {
    for (const key of Object.keys(headers)) {
      if (SENSITIVE_HEADERS.has(key.toLowerCase())) delete headers[key];
    }
  }
  if (sanitizeError) {
    if (typeof event.message === 'string') event.message = sanitizeError(event.message);
    for (const ex of event.exception?.values ?? []) {
      if (typeof ex.value === 'string') ex.value = sanitizeError(ex.value);
    }
  }
  return event;
}

/** Initializes @sentry/node when a DSN is configured; returns a zero-handle no-op when unconfigured. */
export function initSentry(opts: { dsn?: string; release?: string | null; environment?: string; sanitizeError?: (msg: string) => string }): SentryHandle {
  const dsn = opts.dsn?.trim();
  if (!dsn) return NOOP_SENTRY;
  Sentry.init({
    dsn,
    release: opts.release ?? undefined,
    environment: opts.environment ?? 'production',
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
    },
    beforeSend: (event) => scrubSentryEvent(event, opts.sanitizeError),
  });
  return {
    enabled: true,
    captureException(err, context) {
      Sentry.captureException(err, context ? { extra: context } : undefined);
    },
    flush: (timeoutMs) => Sentry.flush(timeoutMs),
    close: (timeoutMs) => Sentry.close(timeoutMs),
  };
}

function parseEnvelopeDsn(raw: Buffer): string | undefined {
  if (!raw.length) return undefined;
  const nl = raw.indexOf(0x0a);
  const firstLine = (nl === -1 ? raw : raw.subarray(0, nl)).toString('utf8').replace(/\r$/, '');
  if (!firstLine) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(firstLine) as unknown;
  } catch {
    return undefined;
  }
  return isPlainObject(parsed) && typeof parsed.dsn === 'string' && parsed.dsn.length > 0 ? parsed.dsn : undefined;
}

const sameDsn = (a: ParsedDsn, b: ParsedDsn): boolean =>
  a.origin === b.origin && safeEqual(a.publicKey, b.publicKey) && a.projectId === b.projectId;

async function forwardEnvelope(configured: ParsedDsn, raw: Buffer, fetchFn: typeof fetch, res: ServerResponse): Promise<void> {
  let upRes: Response;
  try {
    upRes = await fetchFn(configured.envelopeUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-sentry-envelope',
        'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${configured.publicKey}`,
      },
      body: new Uint8Array(raw),
      redirect: 'error',
    });
  } catch {
    return sendProblem(res, 502, 'sentry upstream could not be reached');
  }
  let text: string;
  try {
    text = await readBoundedText(upRes, MAX_UPSTREAM_RESPONSE_BYTES);
  } catch {
    return sendProblem(res, 502, 'sentry upstream returned an unreadable response');
  }
  res.writeHead(upRes.status, { 'content-type': upRes.headers.get('content-type') ?? 'application/json' }).end(text);
}

/** Serves `GET /sentry/config` and the SSRF-guarded `POST /sentry/tunnel` same-origin proxy for browser Sentry reporting. */
export function sentryRoutes(opts: { webDsn?: string; release?: string | null; environment?: string; fetch?: typeof fetch; maxBytes?: number }) {
  const configured = opts.webDsn ? parseDsn(opts.webDsn) : undefined;
  const webDsn = configured ? opts.webDsn!.trim() : undefined;
  const environment = opts.environment ?? 'production';
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const { send, readBody } = serviceHttp({ maxBody: maxBytes });

  async function handleTunnel(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
    if (!configured) return sendProblem(res, 404, 'sentry tunnel is not configured');
    const raw = await readBoundedBody(req, readBody, maxBytes, 'envelope');
    if (!Buffer.isBuffer(raw)) return sendProblem(res, raw.status, raw.detail);
    const headerDsn = parseEnvelopeDsn(raw);
    if (!headerDsn) return sendProblem(res, 400, 'invalid sentry envelope header');
    const target = parseDsn(headerDsn);
    if (!target || !sameDsn(target, configured)) return sendProblem(res, 403, 'sentry envelope DSN does not match configured DSN');
    await forwardEnvelope(configured, raw, fetchFn, res);
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const { pathname } = new URL(req.url ?? '', 'http://distributor');
    if (pathname === '/sentry/config') {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET'), true;
      if (!configured || !webDsn) send(res, 200, { enabled: false });
      else send(res, 200, { enabled: true, dsn: webDsn, tunnel: './sentry/tunnel', release: opts.release ?? null, environment });
      return true;
    }
    if (pathname === '/sentry/tunnel') {
      await handleTunnel(req, res);
      return true;
    }
    return false;
  };
}
