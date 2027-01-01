import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { badRequest, isPlainObject, isPublicAddress } from '@quack/sdk';

export type ComputerUrlLookup = (hostname: string) => Promise<LookupAddress[]>;

export type ComputerUrlPolicy = {
  allowedHosts: readonly string[];
  allowPublicUrls: boolean;
  lookup?: ComputerUrlLookup;
};

export const DEFAULT_ALLOWED_HOSTS = 'games, games:3000';

const ALLOWED_DRIVERS = new Set<string>(['browser', 'android']);
const ALLOWED_SETTINGS_KEYS = new Set(['driver', 'url', 'androidUrl', 'allowedHosts', 'allowPublicUrls', 'defaultGrid']);
const ANDROID_PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;
const ANDROID_ACTIVITY_RE = /^[a-zA-Z0-9_.$]+$/;
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
]);

const defaultDnsLookup: ComputerUrlLookup = (hostname) => dnsLookup(hostname, { all: true });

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
  if (raw.androidUrl !== undefined && raw.androidUrl !== '') {
    const err = httpUrlProblem(raw.androidUrl, 'androidUrl');
    if (err) problems.push(err);
  }
  if (raw.allowedHosts !== undefined && typeof raw.allowedHosts !== 'string') {
    problems.push('allowedHosts must be a string');
  }
  checkOptionalBoolean(raw, 'allowPublicUrls', problems);
  checkOptionalBoolean(raw, 'defaultGrid', problems);
  return problems;
}

function normalizeHostEntry(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const portMatch = /^([^:]+):(\d+)$/.exec(trimmed);
  if (portMatch) return `${portMatch[1]!.replace(/\.+$/, '')}:${portMatch[2]!}`;
  return trimmed.replace(/\.+$/, '');
}

/** Parses a comma- or newline-delimited list of allowed hostnames or `host:port` entries. */
export function parseAllowedHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const cleaned = normalizeHostEntry(part);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
}

function effectivePort(parsed: URL): string {
  if (parsed.port) return parsed.port;
  return parsed.protocol === 'https:' ? '443' : '80';
}

function matchesAllowedEntry(parsed: URL, bareHost: string, entry: string): boolean {
  const normalized = normalizeHostEntry(entry);
  if (!normalized) return false;
  if (normalized === bareHost) return true;
  if (parsed.port && normalized === `${bareHost}:${parsed.port}`) return true;
  return normalized === `${bareHost}:${effectivePort(parsed)}`;
}

function isPrivateOrLocalHostname(bareHost: string): boolean {
  if (!bareHost) return true;
  if (isIP(bareHost)) return !isPublicAddress(bareHost);
  if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) return true;
  if (bareHost.endsWith('.local') || bareHost.endsWith('.internal')) return true;
  return !bareHost.includes('.');
}

async function assertResolvesPublic(bareHost: string, lookup: ComputerUrlLookup): Promise<void> {
  if (isPrivateOrLocalHostname(bareHost)) {
    throw badRequest(`url host "${bareHost}" is not a public host (add it to allowedHosts to permit access)`);
  }
  if (isIP(bareHost)) return;
  let records: LookupAddress[];
  try {
    records = await lookup(bareHost);
  } catch {
    throw badRequest(`could not resolve url host "${bareHost}"`);
  }
  if (!records.length || records.some((r) => !isPublicAddress(r.address))) {
    throw badRequest(`url host "${bareHost}" resolves to a non-public address`);
  }
}

/** Validates a target URL against scheme, cloud-metadata blocklist, explicit allowlist, and DNS-verified public-URL policy. */
export async function assertAllowedTargetUrl(
  rawUrl: string,
  opts: ComputerUrlPolicy,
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
  const bareHost = normalizeHostname(parsed.hostname);
  if (BLOCKED_METADATA_HOSTS.has(bareHost)) {
    throw badRequest(`url host "${bareHost}" is blocked (cloud metadata endpoint)`);
  }
  if (opts.allowedHosts.some((entry) => matchesAllowedEntry(parsed, bareHost, entry))) {
    return parsed.toString();
  }
  if (!opts.allowPublicUrls) {
    throw badRequest(`url host "${parsed.host}" is not in allowedHosts`);
  }
  await assertResolvesPublic(bareHost, opts.lookup ?? defaultDnsLookup);
  return parsed.toString();
}

/** Validates an Android package name and optional activity, returning canonical `android://<pkg>[/<activity>]`. */
export function normalizeAndroidPackageTarget(pkg: string, activity?: string): string {
  const cleanPkg = pkg.trim();
  if (!ANDROID_PACKAGE_RE.test(cleanPkg)) {
    throw badRequest(`invalid Android package "${cleanPkg}"`);
  }
  const cleanAct = activity?.trim() ?? '';
  if (cleanAct && !ANDROID_ACTIVITY_RE.test(cleanAct)) {
    throw badRequest(`invalid Android activity "${cleanAct}"`);
  }
  return cleanAct ? `android://${cleanPkg}/${cleanAct}` : `android://${cleanPkg}`;
}

/** Validates an Android target (`android://<pkg>[/<activity>]` or allowed `http(s)://` URL). */
export async function assertAllowedAndroidTarget(rawTarget: string, opts: ComputerUrlPolicy): Promise<string> {
  const trimmed = rawTarget.trim();
  if (trimmed.toLowerCase().startsWith('android://')) {
    const rest = trimmed.slice('android://'.length).replace(/\/+$/, '');
    const slash = rest.indexOf('/');
    const pkg = slash >= 0 ? rest.slice(0, slash) : rest;
    const act = slash >= 0 ? rest.slice(slash + 1) : '';
    return normalizeAndroidPackageTarget(pkg, act || undefined);
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return assertAllowedTargetUrl(trimmed, opts);
  }
  throw badRequest('Android target must use android://<package>[/<activity>] or http(s)://');
}
