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

const ALLOWED_DRIVERS = new Set<string>(['crawl4ai']);
const ALLOWED_SETTINGS_KEYS = new Set(['driver', 'url', 'allowInternalUrls']);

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

/** Validates a target URL and enforces SSRF protection unless `allowInternalUrls` is explicitly enabled. */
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
