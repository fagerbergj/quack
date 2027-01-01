import { isIP } from 'node:net';
import { badRequest, isPlainObject, isPublicAddress } from '@quack/sdk';

export const DEFAULT_ALLOWED_HOSTS = 'games, games:3000';

const ALLOWED_DRIVERS = new Set<string>(['browser', 'android']);
const ALLOWED_SETTINGS_KEYS = new Set(['driver', 'url', 'allowedHosts', 'allowPublicUrls', 'defaultGrid']);
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
]);

function httpUrlProblem(raw: unknown, field: string): string | undefined {
  if (typeof raw !== 'string') return `${field} must be a string`;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? undefined : `${field} must use http:// or https://`;
  } catch {
    return `${field} must be a valid http(s) URL`;
  }
}

function checkOptionalBoolean(raw: Record<string, unknown>, key: string, problems: string[]): void {
  if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
    problems.push(`${key} must be a boolean`);
  }
}

/** Validates optional `extensions['computer-use'].settings` values. */
export function computerUseSettingsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!isPlainObject(raw)) return ['computer-use settings must be an object'];
  const problems = Object.keys(raw)
    .filter((k) => !ALLOWED_SETTINGS_KEYS.has(k))
    .map((k) => `unknown computer-use setting "${k}"`);
  if (raw.driver !== undefined && (typeof raw.driver !== 'string' || !ALLOWED_DRIVERS.has(raw.driver))) {
    problems.push('driver must be "browser" or "android"');
  }
  if (raw.url !== undefined && raw.url !== '') {
    const err = httpUrlProblem(raw.url, 'url');
    if (err) problems.push(err);
  }
  if (raw.allowedHosts !== undefined && typeof raw.allowedHosts !== 'string') {
    problems.push('allowedHosts must be a string');
  }
  checkOptionalBoolean(raw, 'allowPublicUrls', problems);
  checkOptionalBoolean(raw, 'defaultGrid', problems);
  return problems;
}

/** Parses a comma- or newline-delimited list of allowed hostnames or `host:port` entries. */
export function parseAllowedHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const cleaned = part.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function stripBrackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function effectivePort(parsed: URL): string {
  if (parsed.port) return parsed.port;
  return parsed.protocol === 'https:' ? '443' : '80';
}

function matchesAllowedEntry(parsed: URL, bareHost: string, entry: string): boolean {
  const normalized = entry.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === bareHost || normalized === parsed.host.toLowerCase()) return true;
  if (normalized === `${bareHost}:${effectivePort(parsed)}`) return true;
  return false;
}

function isPrivateOrLocalHostname(bareHost: string): boolean {
  if (!bareHost) return true;
  if (isIP(bareHost)) return !isPublicAddress(bareHost);
  if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) return true;
  if (bareHost.endsWith('.local') || bareHost.endsWith('.internal')) return true;
  return !bareHost.includes('.');
}

/** Validates a target URL against scheme, cloud-metadata blocklist, explicit allowlist, and optional public-URL policy. */
export function assertAllowedTargetUrl(
  rawUrl: string,
  opts: { allowedHosts: readonly string[]; allowPublicUrls: boolean },
): string {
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
  const bareHost = stripBrackets(parsed.hostname);
  if (BLOCKED_METADATA_HOSTS.has(bareHost)) {
    throw badRequest(`url host "${bareHost}" is blocked (cloud metadata endpoint)`);
  }
  if (opts.allowedHosts.some((entry) => matchesAllowedEntry(parsed, bareHost, entry))) {
    return parsed.toString();
  }
  if (!opts.allowPublicUrls) {
    throw badRequest(`url host "${parsed.host}" is not in allowedHosts`);
  }
  if (isPrivateOrLocalHostname(bareHost)) {
    throw badRequest(`url host "${bareHost}" is not a public host (add it to allowedHosts to permit access)`);
  }
  return parsed.toString();
}
