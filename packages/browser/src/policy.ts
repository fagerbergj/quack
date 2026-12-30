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

/** Validates optional `extensions.browser.settings` values. */
export function browserSettingsProblems(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return ['browser settings must be an object'];
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_SETTINGS_KEYS.has(key)) problems.push(`unknown browser setting "${key}"`);
  }
  if (raw.driver !== undefined && (typeof raw.driver !== 'string' || !ALLOWED_DRIVERS.has(raw.driver))) {
    problems.push('driver must be "crawl4ai"');
  }
  if (raw.url !== undefined && raw.url !== '') {
    if (typeof raw.url !== 'string') problems.push('url must be a string');
    else {
      try {
        const u = new URL(raw.url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') problems.push('url must use http:// or https://');
      } catch {
        problems.push('url must be a valid http(s) URL');
      }
    }
  }
  if (raw.allowInternalUrls !== undefined && typeof raw.allowInternalUrls !== 'boolean') {
    problems.push('allowInternalUrls must be a boolean');
  }
  return problems;
}

const defaultLookup: BrowserLookup = (hostname) => dnsLookup(hostname, { all: true });

/** Validates a target URL and enforces SSRF protection unless `allowInternalUrls` is explicitly enabled. */
export async function assertAllowedBrowserUrl(
  rawUrl: string,
  opts: { allowInternalUrls?: boolean; lookup?: BrowserLookup } = {},
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw badRequest('url must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('url must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw badRequest('url must not contain embedded credentials');
  }
  if (opts.allowInternalUrls) return parsed.toString();

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || host.toLowerCase() === 'localhost' || host.toLowerCase().endsWith('.local')) {
    throw badRequest('url targets a non-public host');
  }
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw badRequest('url targets a non-public address');
    return parsed.toString();
  }
  let addrs: LookupAddress[];
  try {
    addrs = await (opts.lookup ?? defaultLookup)(host);
  } catch {
    throw badRequest(`could not resolve host "${host}"`);
  }
  if (!addrs.length || addrs.some((a) => !isPublicAddress(a.address))) {
    throw badRequest('url resolves to a non-public address');
  }
  return parsed.toString();
}
