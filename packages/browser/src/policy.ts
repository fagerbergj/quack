import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { badRequest, isPlainObject, isPublicAddress } from '@quack/sdk';

export type BrowserDriverKind = 'crawl4ai';

export type BrowserSettings = {
  driver?: BrowserDriverKind;
  url?: string;
  allowInternalUrls?: boolean;
};

export type BrowserLookup = (hostname: string) => Promise<LookupAddress[]>;

export type BrowserUrlCheckOptions = {
  allowInternalUrls?: boolean;
  lookup?: BrowserLookup;
  /** Optional pre-flight HEAD fetcher to validate redirect chains before handing the URL to a remote browser backend. */
  probeFetch?: typeof fetch;
};

const ALLOWED_DRIVERS = new Set<string>(['crawl4ai']);
const ALLOWED_SETTINGS_KEYS = new Set(['driver', 'url', 'allowInternalUrls']);
const MAX_REDIRECT_HOPS = 5;
const PROBE_TIMEOUT_MS = 5_000;

function httpUrlProblem(raw: unknown, field: string): string | undefined {
  if (typeof raw !== 'string') return `${field} must be a string`;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? undefined : `${field} must use http:// or https://`;
  } catch {
    return `${field} must be a valid http(s) URL`;
  }
}

/** Validates optional `extensions.browser.settings` values. */
export function browserSettingsProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return ['browser settings must be an object'];
  const problems = Object.keys(raw).filter((k) => !ALLOWED_SETTINGS_KEYS.has(k)).map((k) => `unknown browser setting "${k}"`);
  if (raw.driver !== undefined && (typeof raw.driver !== 'string' || !ALLOWED_DRIVERS.has(raw.driver))) {
    problems.push('driver must be "crawl4ai"');
  }
  if (raw.url !== undefined && raw.url !== '') {
    const urlErr = httpUrlProblem(raw.url, 'url');
    if (urlErr) problems.push(urlErr);
  }
  if (raw.allowInternalUrls !== undefined && typeof raw.allowInternalUrls !== 'boolean') {
    problems.push('allowInternalUrls must be a boolean');
  }
  return problems;
}

const defaultLookup: BrowserLookup = (hostname) => dnsLookup(hostname, { all: true });

function parseTargetUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw badRequest('url must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw badRequest('url must use http:// or https://');
  if (parsed.username || parsed.password) throw badRequest('url must not contain embedded credentials');
  return parsed;
}

async function verifyPublicHost(host: string, lookup: BrowserLookup): Promise<void> {
  const lower = host.toLowerCase();
  if (!host || lower === 'localhost' || lower.endsWith('.local')) throw badRequest('url targets a non-public host');
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw badRequest('url targets a non-public address');
    return;
  }
  let addrs: LookupAddress[];
  try {
    addrs = await lookup(host);
  } catch {
    throw badRequest(`could not resolve host "${host}"`);
  }
  if (!addrs.length || addrs.some((a) => !isPublicAddress(a.address))) throw badRequest('url resolves to a non-public address');
}

/** Validates a single URL against the public-host policy (used for both pre-flight hops and post-flight final URLs). */
export async function assertAllowedBrowserUrl(
  rawUrl: string,
  opts: { allowInternalUrls?: boolean; lookup?: BrowserLookup } = {},
): Promise<string> {
  const parsed = parseTargetUrl(rawUrl);
  if (!opts.allowInternalUrls) {
    await verifyPublicHost(parsed.hostname.replace(/^\[|\]$/g, ''), opts.lookup ?? defaultLookup);
  }
  return parsed.toString();
}

/** Pre-flights HTTP redirects with `redirect: 'manual'` and validates every hop against `assertAllowedBrowserUrl`. */
export async function resolveAllowedBrowserUrl(rawUrl: string, opts: BrowserUrlCheckOptions = {}): Promise<string> {
  let current = await assertAllowedBrowserUrl(rawUrl, opts);
  if (opts.allowInternalUrls || !opts.probeFetch) return current;
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
    let res: Response;
    try {
      res = await opts.probeFetch(current, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    } catch {
      return current;
    }
    const loc = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !loc) return current;
    current = await assertAllowedBrowserUrl(new URL(loc, current).toString(), opts);
  }
  throw badRequest(`url exceeded ${MAX_REDIRECT_HOPS} redirects`);
}
