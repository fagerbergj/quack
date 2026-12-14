import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { isPublicAddress, publicLookup } from '@quack/sdk';

export { isPublicAddress };

export type GetOptions = { maxBytes: number; timeoutMs: number; /** Only tests replace the address policy; configuration never reaches it. */ isPublic?: (ip: string) => boolean; /** Eval-only VCR proxy URL; bypasses direct egress when explicitly provided. */ proxy?: string; maxRedirects?: number };
export type Fetched = { url: string; status: number; contentType: string; body: Buffer };

function read(res: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) return res.destroy(new Error(`response is larger than ${maxBytes} bytes`));
      chunks.push(c);
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
  });
}

function once(url: URL, o: GetOptions): Promise<{ res: IncomingMessage; body: Buffer }> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return Promise.reject(new Error(`only http and https URLs are fetched, not ${url.protocol}`));
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const isPublic = o.isPublic ?? isPublicAddress;
  if (isIP(host) && !isPublic(host)) return Promise.reject(new Error(`${host} is not a public address`));
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(url, { lookup: publicLookup(isPublic) as never, signal: AbortSignal.timeout(o.timeoutMs), headers: { 'user-agent': 'quack-research/1', accept: 'text/html,application/pdf,text/*;q=0.8' } }, (res) => {
      if (Number(res.headers['content-length']) > o.maxBytes) return res.destroy(new Error(`response is larger than ${o.maxBytes} bytes`));
      read(res, o.maxBytes).then((body) => resolve({ res, body }), reject);
    });
    req.on('error', reject);
    req.end();
  });
}

async function readStream(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(`response is larger than ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** GET with redirects followed by hand, so every hop is checked; refuses non-public hosts and oversized bodies. */
export async function safeGet(start: string, o: GetOptions): Promise<Fetched> {
  if (o.proxy) {
    const res = await fetch(`${o.proxy}?url=${encodeURIComponent(start)}`, { signal: AbortSignal.timeout(o.timeoutMs) });
    if (Number(res.headers.get('content-length')) > o.maxBytes) throw new Error(`response is larger than ${o.maxBytes} bytes`);
    const body = await readStream(res.body, o.maxBytes);
    return { url: start, status: res.status, contentType: res.headers.get('content-type') ?? '', body };
  }
  let url = new URL(start);
  for (let hop = 0; hop <= (o.maxRedirects ?? 5); hop++) {
    const { res, body } = await once(url, o);
    const status = res.statusCode ?? 0;
    const location = res.headers.location;
    if (status >= 300 && status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    return { url: url.href, status, contentType: String(res.headers['content-type'] ?? ''), body };
  }
  throw new Error('too many redirects');
}
