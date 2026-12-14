import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { isPublicAddress, publicLookup } from '@quack/sdk';

export type UnsubscribeInfo = {
  oneClick: boolean;
  httpsUrl?: string;
  mailto?: string;
};

export type UnsubscribePostResult = {
  ok: boolean;
  status: number;
  detail?: string;
};

export type UnsubscribePoster = (url: URL, body: string) => Promise<UnsubscribePostResult>;

const ONE_CLICK_BODY = 'List-Unsubscribe=One-Click';
const DEFAULT_TIMEOUT_MS = 10_000;
const LOCAL_SUFFIX = /\.(?:localhost|local|internal)$/i;

/** Parses RFC 2369 `List-Unsubscribe` and RFC 8058 `List-Unsubscribe-Post` headers into safe HTTPS/mailto targets. */
export function parseUnsubscribeHeaders(listUnsubscribe: string, listUnsubscribePost = ''): UnsubscribeInfo | undefined {
  let httpsUrl: string | undefined;
  let mailto: string | undefined;
  for (const m of listUnsubscribe.matchAll(/<([^>]+)>/g)) {
    const raw = m[1]!.trim();
    if (!httpsUrl && /^https:\/\//i.test(raw)) {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) httpsUrl = parsed.href;
      } catch { /* ignore malformed URI */ }
    } else if (!mailto && /^mailto:/i.test(raw)) {
      mailto = raw;
    }
  }
  if (!httpsUrl && !mailto) return undefined;
  const oneClick = Boolean(httpsUrl && /\blist-unsubscribe\s*=\s*one-click\b/i.test(listUnsubscribePost));
  return { oneClick, ...(httpsUrl && { httpsUrl }), ...(mailto && { mailto }) };
}

/** Validates an RFC 8058 one-click unsubscribe target URL before connecting. */
export function validateUnsubscribeUrl(raw: string, isPublic: (ip: string) => boolean = isPublicAddress): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('invalid unsubscribe URL');
  }
  if (url.protocol !== 'https:') throw new Error(`unsubscribe URL must use https:, not ${url.protocol}`);
  if (url.username || url.password) throw new Error('unsubscribe URL must not embed credentials');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || LOCAL_SUFFIX.test(host)) throw new Error(`refusing non-public unsubscribe host ${host || '(empty)'}`);
  if (isIP(host) && !isPublic(host)) throw new Error(`refusing non-public unsubscribe address ${host}`);
  return url;
}

function sendHttpsPost(url: URL, body: string, isPublic: (ip: string) => boolean, timeoutMs: number): Promise<UnsubscribePostResult> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body, 'utf8');
    // RFC 8058 endpoints are non-interactive with no redirect; https.request never auto-follows redirects.
    const req = httpsRequest(url, {
      method: 'POST',
      lookup: publicLookup(isPublic) as never,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(payload.byteLength),
        'user-agent': 'quack-google/1',
      },
    }, (res) => {
      res.resume();
      const status = res.statusCode ?? 0;
      const ok = status >= 200 && status < 300;
      const detail = status >= 300 && status < 400
        ? `endpoint redirected (HTTP ${status}); RFC 8058 one-click endpoints must not redirect`
        : ok ? undefined : `endpoint returned HTTP ${status}`;
      resolve({ ok, status, ...(detail && { detail }) });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Executes an RFC 8058 one-click HTTPS POST against a server-validated public URL. */
export async function postOneClickUnsubscribe(
  rawUrl: string,
  opts: { post?: UnsubscribePoster; isPublic?: (ip: string) => boolean; timeoutMs?: number } = {},
): Promise<UnsubscribePostResult> {
  const isPublic = opts.isPublic ?? isPublicAddress;
  const url = validateUnsubscribeUrl(rawUrl, isPublic);
  const poster = opts.post ?? ((u, b) => sendHttpsPost(u, b, isPublic, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  return poster(url, ONE_CLICK_BODY);
}
