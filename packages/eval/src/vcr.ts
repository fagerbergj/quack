import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type VcrEntry = {
  method: string;
  url: string;
  bodyHash?: string;
  status: number;
  contentType: string;
  body: string;
  encoding?: 'utf8' | 'base64';
};

export type VcrCassette = { version: 1; entries: VcrEntry[] };

export type VcrMode = 'strict-offline' | 'record' | 'live';

export type VcrServer = {
  url: string;
  /** Proxy endpoint for web_fetch (`GET <fetchProxyUrl>?url=<encoded>`). */
  fetchProxyUrl: string;
  cassette: () => VcrCassette;
  misses: () => Array<{ method: string; url: string }>;
  close: () => Promise<void>;
};

const hashBody = (buf: Buffer) => (buf.length ? createHash('sha256').update(buf).digest('hex') : undefined);

async function readReqBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks);
}

function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.searchParams.sort();
    return u.href;
  } catch {
    return raw;
  }
}

function queryTarget(target: string, rawBody: Buffer): string {
  if (!target.includes('/search') || !rawBody.length) return target;
  try {
    const parsed = JSON.parse(rawBody.toString('utf8')) as { query?: unknown };
    if (typeof parsed.query === 'string') return `${target.split('?')[0]}?q=${encodeURIComponent(parsed.query)}`;
  } catch {
    // Non-JSON POST falls through to standard URL + bodyHash matching.
  }
  return target;
}

function findEntry(entries: VcrEntry[], method: string, targetUrl: string, bHash?: string, rawBody?: Buffer): VcrEntry | undefined {
  const qTarget = rawBody ? queryTarget(targetUrl, rawBody) : targetUrl;
  const norm = normalizeUrl(qTarget);
  return entries.find((e) => e.method.toUpperCase() === method && normalizeUrl(e.url) === norm && (!e.bodyHash || e.bodyHash === bHash))
    ?? entries.find((e) => e.method.toUpperCase() === method && (e.url === qTarget || normalizeUrl(e.url).endsWith(targetUrl)));
}

function sendEntry(res: ServerResponse, entry: VcrEntry): void {
  const body = entry.encoding === 'base64' ? Buffer.from(entry.body, 'base64') : Buffer.from(entry.body, 'utf8');
  res.writeHead(entry.status, { 'content-type': entry.contentType || 'application/octet-stream', 'content-length': body.length }).end(body);
}

/** Starts a loopback HTTP VCR server supporting strict-offline replay, record-on-miss, and live passthrough. */
export async function startVcrServer(opts: {
  mode: VcrMode;
  cassette?: VcrCassette;
  upstreamBase?: Record<string, string>;
  fetchImpl?: typeof fetch;
}): Promise<VcrServer> {
  const entries: VcrEntry[] = [...(opts.cassette?.entries ?? [])];
  const misses: Array<{ method: string; url: string }> = [];
  const doFetch = opts.fetchImpl ?? fetch;

  function resolveTarget(reqUrl: string): string {
    const parsed = new URL(reqUrl, 'http://vcr.local');
    if (parsed.pathname === '/__fetch') {
      const target = parsed.searchParams.get('url');
      if (target) return target;
    }
    const prefix = /^\/__svc\/([^/]+)(\/.*)?$/.exec(parsed.pathname);
    if (prefix) {
      const base = opts.upstreamBase?.[prefix[1]!];
      if (base) return `${base.replace(/\/$/, '')}${prefix[2] ?? ''}${parsed.search}`;
    }
    return `${parsed.pathname}${parsed.search}`;
  }

  const server = createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      const rawBody = await readReqBody(req);
      const bHash = hashBody(rawBody);
      const target = resolveTarget(req.url ?? '/');
      if (opts.mode !== 'live') {
        const hit = findEntry(entries, method, target, bHash, rawBody);
        if (hit) return sendEntry(res, hit);
      }
      if (opts.mode === 'strict-offline') {
        misses.push({ method, url: target });
        const msg = JSON.stringify({ error: 'unrecorded eval request', method, url: target });
        res.writeHead(599, { 'content-type': 'application/json' }).end(msg);
        return;
      }
      if (!/^https?:\/\//.test(target)) {
        res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `no upstream for ${target}` }));
        return;
      }
      try {
        const headers: Record<string, string> = {};
        for (const name of ['content-type', 'accept', 'x-api-key', 'authorization']) {
          const val = req.headers[name];
          if (typeof val === 'string' && val) headers[name] = val;
        }
        const up = await doFetch(target, { method, headers, body: rawBody.length ? new Uint8Array(rawBody) : undefined });
        const buf = Buffer.from(await up.arrayBuffer());
        const contentType = up.headers.get('content-type') ?? 'application/octet-stream';
        const entry: VcrEntry = { method, url: target, ...(bHash && { bodyHash: bHash }), status: up.status, contentType, body: buf.toString('base64'), encoding: 'base64' };
        if (opts.mode === 'record') entries.push(entry);
        sendEntry(res, entry);
      } catch (err) {
        res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (err as Error).message }));
      }
    })();
  }).listen(0, '127.0.0.1');

  await new Promise<void>((r) => server.once('listening', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: base,
    fetchProxyUrl: `${base}/__fetch`,
    cassette: () => ({ version: 1, entries: [...entries] }),
    misses: () => [...misses],
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
