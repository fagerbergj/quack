import { HttpError, isPlainObject } from '@quack/sdk';
import type {
  ListIssuesOptions,
  SentryBreadcrumb,
  SentryEventDetail,
  SentryIssue,
  SentryIssueMetadata,
  SentryIssueProject,
  SentryIssueStatus,
  SentryProject,
  SentryStackFrame,
  SentryTag,
} from './types.ts';

export type SentryClientOptions = {
  baseUrl: string;
  apiToken: string;
  publicUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export type SentryClient = {
  readonly baseUrl: string;
  readonly publicUrl: string;
  listProjects: (org: string) => Promise<SentryProject[]>;
  listIssues: (org: string, opts?: ListIssuesOptions) => Promise<SentryIssue[]>;
  getIssue: (issueId: string) => Promise<SentryIssue>;
  getLatestEvent: (issueId: string) => Promise<SentryEventDetail | undefined>;
  updateIssue: (issueId: string, patch: { status?: SentryIssueStatus }) => Promise<SentryIssue>;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BREADCRUMBS = 20;
const MAX_FRAMES = 40;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

function trimSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function asStr(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function firstStr(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = asStr(obj[key]);
    if (val) return val;
  }
  return '';
}

/** Converts a scalar JSON value (`string | number | boolean`) to a trimmed string, ignoring objects. */
export function asScalarStr(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'boolean') return String(raw);
  return '';
}

function asNum(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function asOptInt(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return undefined;
}

/** Parses newline- or comma-separated `project-slug=owner/repo` mappings into a lowercase-keyed record. */
export function parseProjectRepos(raw?: string): Record<string, string> {
  if (!raw?.trim()) return {};
  const map: Record<string, string> = {};
  for (const part of raw.split(/[\n,]+/)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const slug = part.slice(0, eq).trim().toLowerCase();
    const repo = part.slice(eq + 1).trim();
    if (slug && repo) map[slug] = repo;
  }
  return map;
}

/** Resolves a mapped `owner/repo` by matching project slug or name case-insensitively. */
export function resolveProjectRepo(
  projectRepos: Readonly<Record<string, string>>,
  projectSlug?: string,
  projectName?: string,
): string | undefined {
  const bySlug = projectSlug?.trim().toLowerCase();
  if (bySlug && Object.hasOwn(projectRepos, bySlug)) return projectRepos[bySlug];
  const byName = projectName?.trim().toLowerCase();
  if (byName && Object.hasOwn(projectRepos, byName)) return projectRepos[byName];
  return undefined;
}

/** Rewrites an internal Sentry/GlitchTip permalink origin to `publicUrl` so links open in a browser. */
export function rewritePermalink(rawUrl: string | undefined, baseUrl: string, publicUrl?: string): string {
  const trimmed = rawUrl?.trim() ?? '';
  if (!trimmed) return '';
  const targetBase = trimSlash(publicUrl || baseUrl);
  if (!targetBase) return trimmed;
  try {
    const baseParsed = new URL(trimSlash(baseUrl));
    const parsed = new URL(trimmed, baseParsed);
    if (parsed.origin === baseParsed.origin) {
      return `${targetBase}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return parsed.href;
  } catch {
    return trimmed;
  }
}

function normalizeProject(raw: unknown): SentryProject | undefined {
  if (!isPlainObject(raw)) return undefined;
  const slug = asStr(raw.slug);
  const name = asStr(raw.name) || slug;
  const id = asScalarStr(raw.id) || slug;
  if (!slug && !name) return undefined;
  const platform = asStr(raw.platform) || undefined;
  return { id, slug: slug || name, name, ...(platform && { platform }) };
}

function normalizeIssueProject(raw: unknown): SentryIssueProject {
  if (isPlainObject(raw)) {
    const slug = firstStr(raw, ['slug', 'name']) || 'unknown';
    const name = asStr(raw.name) || slug;
    const id = asScalarStr(raw.id) || slug;
    return { id, slug, name };
  }
  const fallback = asStr(raw) || 'unknown';
  return { id: fallback, slug: fallback, name: fallback };
}

function normalizeMetadata(raw: unknown): SentryIssueMetadata | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: SentryIssueMetadata = {};
  for (const field of ['type', 'value', 'filename', 'function'] as const) {
    const val = asStr(raw[field]);
    if (val) out[field] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeIssue(raw: unknown, baseUrl: string, publicUrl: string): SentryIssue | undefined {
  if (!isPlainObject(raw)) return undefined;
  const id = asScalarStr(raw.id);
  if (!id) return undefined;
  const metadata = normalizeMetadata(raw.metadata);
  const rawPermalink = asStr(raw.permalink) || `${trimSlash(baseUrl)}/issues/${encodeURIComponent(id)}/`;
  const type = asStr(raw.type) || undefined;
  return {
    id,
    shortId: asStr(raw.shortId) || `#${id}`,
    title: asStr(raw.title) || metadata?.value || `Issue #${id}`,
    culprit: asStr(raw.culprit),
    level: (asStr(raw.level) || 'error').toLowerCase(),
    status: (asStr(raw.status) || 'unresolved').toLowerCase(),
    count: Math.max(0, Math.trunc(asNum(raw.count))),
    userCount: Math.max(0, Math.trunc(asNum(raw.userCount))),
    firstSeen: asStr(raw.firstSeen),
    lastSeen: asStr(raw.lastSeen),
    permalink: rewritePermalink(rawPermalink, baseUrl, publicUrl),
    project: normalizeIssueProject(raw.project),
    ...(type && { type }),
    ...(metadata && { metadata }),
  };
}

function contextLineFromArray(context: unknown, lineNo: number | undefined): string | undefined {
  if (!Array.isArray(context) || lineNo === undefined) return undefined;
  for (const row of context) {
    if (Array.isArray(row) && row.length >= 2 && Number(row[0]) === lineNo && typeof row[1] === 'string') {
      return row[1].trimEnd();
    }
  }
  return undefined;
}

function extractFrameContextLine(raw: Record<string, unknown>, lineNo: number | undefined): string | undefined {
  if (typeof raw.contextLine === 'string') return raw.contextLine.trimEnd() || undefined;
  if (typeof raw.context_line === 'string') return raw.context_line.trimEnd() || undefined;
  return contextLineFromArray(raw.context, lineNo) || undefined;
}

function normalizeFrame(raw: unknown): SentryStackFrame | undefined {
  if (!isPlainObject(raw)) return undefined;
  const filename = firstStr(raw, ['filename', 'absPath', 'abs_path', 'module']) || '<unknown>';
  const fn = asStr(raw.function) || '<anonymous>';
  const lineNo = asOptInt(raw.lineNo ?? raw.lineno);
  const colNo = asOptInt(raw.colNo ?? raw.colno);
  const contextLine = extractFrameContextLine(raw, lineNo);
  return {
    filename,
    function: fn,
    ...(lineNo !== undefined && { lineNo }),
    ...(colNo !== undefined && { colNo }),
    inApp: Boolean(raw.inApp ?? raw.in_app),
    ...(contextLine && { contextLine }),
  };
}

function findEntryData(raw: Record<string, unknown>, entryType: string): Record<string, unknown> | undefined {
  if (!Array.isArray(raw.entries)) return undefined;
  for (const entry of raw.entries) {
    if (isPlainObject(entry) && entry.type === entryType && isPlainObject(entry.data)) {
      return entry.data;
    }
  }
  return undefined;
}

function pickPrimaryException(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const fromEntries = findEntryData(raw, 'exception');
  const fromTop = isPlainObject(raw.exception) ? raw.exception : undefined;
  const values = Array.isArray(fromEntries?.values)
    ? fromEntries.values
    : Array.isArray(fromTop?.values)
      ? fromTop.values
      : [];
  const objs = values.filter(isPlainObject);
  if (!objs.length) return undefined;
  for (let i = objs.length - 1; i >= 0; i--) {
    const candidate = objs[i]!;
    if (isPlainObject(candidate.stacktrace) && Array.isArray(candidate.stacktrace.frames) && candidate.stacktrace.frames.length) {
      return candidate;
    }
  }
  return objs[objs.length - 1];
}

function extractFrames(raw: Record<string, unknown>, primaryEx: Record<string, unknown> | undefined): SentryStackFrame[] {
  const fromEx = primaryEx && isPlainObject(primaryEx.stacktrace) && Array.isArray(primaryEx.stacktrace.frames)
    ? primaryEx.stacktrace.frames
    : undefined;
  const fromTop = isPlainObject(raw.stacktrace) && Array.isArray(raw.stacktrace.frames)
    ? raw.stacktrace.frames
    : undefined;
  const rawFrames = fromEx ?? fromTop ?? [];
  const normalized = rawFrames.map(normalizeFrame).filter((f): f is SentryStackFrame => Boolean(f));
  return normalized.length > MAX_FRAMES ? normalized.slice(-MAX_FRAMES) : normalized;
}

function extractTags(raw: Record<string, unknown>): SentryTag[] {
  const out: SentryTag[] = [];
  const seen = new Set<string>();
  const push = (k: unknown, v: unknown) => {
    const key = asStr(k);
    const value = asScalarStr(v);
    if (!key || !value || seen.has(key)) return;
    seen.add(key);
    out.push({ key, value });
  };
  if (Array.isArray(raw.tags)) {
    for (const item of raw.tags) {
      if (isPlainObject(item)) push(item.key, item.value);
      else if (Array.isArray(item) && item.length >= 2) push(item[0], item[1]);
    }
  } else if (isPlainObject(raw.tags)) {
    for (const [k, v] of Object.entries(raw.tags)) push(k, v);
  }
  return out;
}

function normalizeBreadcrumb(item: unknown): SentryBreadcrumb | undefined {
  if (!isPlainObject(item)) return undefined;
  const dataObj = isPlainObject(item.data) ? item.data : undefined;
  const message = asStr(item.message) || (dataObj ? firstStr(dataObj, ['url', 'message']) : '');
  const category = asStr(item.category);
  const type = asStr(item.type);
  if (!message && !category && !type) return undefined;
  const timestamp = asStr(item.timestamp);
  const level = asStr(item.level);
  return {
    ...(timestamp && { timestamp }),
    ...(type && { type }),
    ...(category && { category }),
    ...(level && { level }),
    ...(message && { message }),
  };
}

function extractBreadcrumbs(raw: Record<string, unknown>): SentryBreadcrumb[] {
  const fromEntries = findEntryData(raw, 'breadcrumbs');
  const fromTop = isPlainObject(raw.breadcrumbs) ? raw.breadcrumbs : undefined;
  const values = Array.isArray(fromEntries?.values)
    ? fromEntries.values
    : Array.isArray(fromTop?.values)
      ? fromTop.values
      : [];
  const normalized = values.map(normalizeBreadcrumb).filter((b): b is SentryBreadcrumb => Boolean(b));
  return normalized.length > MAX_BREADCRUMBS ? normalized.slice(-MAX_BREADCRUMBS) : normalized;
}

function extractRelease(raw: Record<string, unknown>): string | undefined {
  if (typeof raw.release === 'string' && raw.release.trim()) return raw.release.trim();
  if (isPlainObject(raw.release)) return firstStr(raw.release, ['version', 'shortVersion']) || undefined;
  return undefined;
}

function extractEventMeta(raw: Record<string, unknown>, tags: readonly SentryTag[]) {
  const tagMap = new Map(tags.map((t) => [t.key, t.value]));
  const requestEntry = findEntryData(raw, 'request') ?? (isPlainObject(raw.request) ? raw.request : undefined);
  return {
    release: extractRelease(raw) ?? tagMap.get('release'),
    environment: asStr(raw.environment) || tagMap.get('environment') || undefined,
    url: (requestEntry ? asStr(requestEntry.url) : '') || tagMap.get('url') || undefined,
    dateCreated: firstStr(raw, ['dateCreated', 'dateReceived', 'timestamp']) || undefined,
    message: firstStr(raw, ['message', 'title']) || undefined,
  };
}

/** Extracts normalized stack frames, exception details, tags, breadcrumbs, and context from a Sentry/GlitchTip event payload. */
export function extractEventDetail(raw: Record<string, unknown>): SentryEventDetail {
  const primaryEx = pickPrimaryException(raw);
  const frames = extractFrames(raw, primaryEx);
  const tags = extractTags(raw);
  const breadcrumbs = extractBreadcrumbs(raw);
  const meta = extractEventMeta(raw, tags);
  const exceptionType = primaryEx ? asStr(primaryEx.type) || undefined : undefined;
  const exceptionValue = primaryEx ? asStr(primaryEx.value) || undefined : undefined;

  return {
    eventId: firstStr(raw, ['eventID', 'event_id', 'id']),
    ...(meta.dateCreated && { dateCreated: meta.dateCreated }),
    ...(meta.message && { message: meta.message }),
    ...(exceptionType && { exceptionType }),
    ...(exceptionValue && { exceptionValue }),
    frames,
    tags,
    breadcrumbs,
    ...(meta.release && { release: meta.release }),
    ...(meta.environment && { environment: meta.environment }),
    ...(meta.url && { url: meta.url }),
  };
}

function buildIssuesQuery(opts: ListIssuesOptions): string {
  const status = opts.status ?? 'unresolved';
  const rawQuery = opts.query?.trim() ?? '';
  if (status === 'all') return rawQuery;
  if (/\bis:(unresolved|resolved|ignored)\b/i.test(rawQuery)) return rawQuery;
  return rawQuery ? `is:${status} ${rawQuery}` : `is:${status}`;
}

function upstreamErrorDetail(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    if (isPlainObject(parsed)) {
      const msg = firstStr(parsed, ['detail', 'error']);
      if (msg) return `Sentry API HTTP ${status}: ${msg}`;
    }
  } catch {
    // Non-JSON upstream error body; fall back to status line below.
  }
  return `Sentry API HTTP ${status}`;
}

/** Creates a typed HTTP client for GlitchTip and upstream Sentry `/api/0/` endpoints. */
export function createSentryClient(opts: SentryClientOptions): SentryClient {
  const baseUrl = trimSlash(opts.baseUrl);
  const publicUrl = trimSlash(opts.publicUrl || baseUrl);
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function requestJson(path: string, init: RequestInit = {}): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await doFetch(`${baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${opts.apiToken}`,
          accept: 'application/json',
          ...(init.body !== undefined && { 'content-type': 'application/json' }),
          ...(init.headers as Record<string, string> | undefined),
        },
      });
      const text = await res.text();
      if (!res.ok) {
        const detail = upstreamErrorDetail(res.status, text);
        const mappedStatus = res.status === 404 ? 404 : 502;
        throw new HttpError(mappedStatus, detail, { code: 'sentry_upstream_error', upstreamStatus: res.status });
      }
      return text.trim() ? (JSON.parse(text) as unknown) : null;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new HttpError(502, `Failed to reach Sentry API: ${msg}`, { code: 'sentry_unreachable' });
    } finally {
      clearTimeout(timer);
    }
  }

  async function listProjects(org: string): Promise<SentryProject[]> {
    const raw = await requestJson(`/api/0/organizations/${encodeURIComponent(org)}/projects/`);
    if (!Array.isArray(raw)) return [];
    return raw
      .map(normalizeProject)
      .filter((p): p is SentryProject => Boolean(p))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async function listIssues(org: string, listOpts: ListIssuesOptions = {}): Promise<SentryIssue[]> {
    const project = listOpts.project?.trim();
    const query = buildIssuesQuery(listOpts);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(listOpts.limit ?? DEFAULT_LIMIT)));
    const params = new URLSearchParams({ limit: String(limit) });
    if (query) params.set('query', query);
    const path = project
      ? `/api/0/projects/${encodeURIComponent(org)}/${encodeURIComponent(project)}/issues/?${params}`
      : `/api/0/organizations/${encodeURIComponent(org)}/issues/?${params}`;
    const raw = await requestJson(path);
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => normalizeIssue(item, baseUrl, publicUrl))
      .filter((issue): issue is SentryIssue => Boolean(issue));
  }

  async function getIssue(issueId: string): Promise<SentryIssue> {
    const raw = await requestJson(`/api/0/issues/${encodeURIComponent(issueId)}/`);
    const issue = normalizeIssue(raw, baseUrl, publicUrl);
    if (!issue) throw new HttpError(502, `Sentry returned an invalid issue payload for ${issueId}`, { code: 'sentry_invalid_response' });
    return issue;
  }

  async function getLatestEvent(issueId: string): Promise<SentryEventDetail | undefined> {
    const encoded = encodeURIComponent(issueId);
    try {
      const raw = await requestJson(`/api/0/issues/${encoded}/events/latest/`);
      return isPlainObject(raw) ? extractEventDetail(raw) : undefined;
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 404) throw err;
    }
    try {
      const list = await requestJson(`/api/0/issues/${encoded}/events/`);
      const first = Array.isArray(list) ? list[0] : undefined;
      return isPlainObject(first) ? extractEventDetail(first) : undefined;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return undefined;
      throw err;
    }
  }

  async function updateIssue(issueId: string, patch: { status?: SentryIssueStatus }): Promise<SentryIssue> {
    const raw = await requestJson(`/api/0/issues/${encodeURIComponent(issueId)}/`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    const issue = normalizeIssue(raw, baseUrl, publicUrl);
    if (!issue) throw new HttpError(502, `Sentry returned an invalid issue payload for ${issueId}`, { code: 'sentry_invalid_response' });
    return issue;
  }

  return {
    baseUrl,
    publicUrl,
    listProjects,
    listIssues,
    getIssue,
    getLatestEvent,
    updateIssue,
  };
}
