import { createHmac, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { badRequest, HttpError, isPlainObject, safeEqual, serviceHttp, type DomainEvent } from '@quack/sdk';
import { asScalarStr, extractEventDetail, resolveProjectRepo, rewritePermalink, type SentryClient } from './client.ts';
import { formatStacktrace } from './service.ts';
import type { SentryEventDetail, SentryIssue } from './types.ts';

export type SentryWebhookDeps = {
  secret?: string;
  client?: SentryClient;
  publicUrl?: string;
  projectRepos?: Readonly<Record<string, string>>;
  emit?: (event: DomainEvent) => void;
  now?: () => number;
  cooldownMs?: number;
  maxSeen?: number;
};

type ParsedWebhookAlert = {
  ignore?: boolean;
  issueId?: string;
  shortId?: string;
  project?: string;
  projectName?: string;
  title?: string;
  culprit?: string;
  level?: string;
  status?: string;
  count?: number;
  environment?: string;
  release?: string;
  permalink?: string;
  stacktrace?: string;
};

const DEFAULT_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_MAX_SEEN = 1000;
const ISSUE_ID_FROM_URL_RE = /\/issues\/(\d+)(?:[/?#]|$)/;
const IGNORED_SENTRY_ACTIONS = new Set(['resolved', 'ignored', 'archived', 'deleted']);
const http = serviceHttp();

function str(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const val of values) {
    const text = str(val);
    if (text) return text;
  }
  return undefined;
}

function num(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, Math.trunc(raw));
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return undefined;
}

function issueIdFromPermalink(permalink?: string): string | undefined {
  return permalink ? ISSUE_ID_FROM_URL_RE.exec(permalink)?.[1] : undefined;
}

function presentedToken(req: IncomingMessage, url: URL): string {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  const header = req.headers['x-webhook-secret'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const queryToken = url.searchParams.get('token') ?? url.searchParams.get('secret');
  return queryToken?.trim() ?? '';
}

function isAuthorized(req: IncomingMessage, url: URL, rawBody: Buffer, secret: string): boolean {
  const token = presentedToken(req, url);
  if (token && safeEqual(token, secret)) return true;
  const sig = req.headers['sentry-hook-signature'];
  if (typeof sig === 'string' && sig.trim()) {
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    return safeEqual(sig.trim().toLowerCase(), expected);
  }
  return false;
}

function extractAttachmentFields(rawFields: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  if (!Array.isArray(rawFields)) return fields;
  for (const f of rawFields) {
    if (!isPlainObject(f)) continue;
    const key = str(f.title).toLowerCase();
    const value = str(f.value);
    if (key && value) fields[key] = value;
  }
  return fields;
}

function parseGlitchTipWebhook(body: Record<string, unknown>): ParsedWebhookAlert | undefined {
  if (!Array.isArray(body.attachments) || !body.attachments.length) return undefined;
  const first = body.attachments.find(isPlainObject);
  if (!first) return undefined;
  const fields = extractAttachmentFields(first.fields);
  const permalink = str(first.title_link) || undefined;
  const project = fields.project || undefined;
  return {
    issueId: issueIdFromPermalink(permalink),
    project,
    projectName: project,
    title: str(first.title) || str(body.text) || undefined,
    culprit: str(first.text) || undefined,
    level: (fields.level || 'error').toLowerCase(),
    status: 'unresolved',
    environment: fields.environment || undefined,
    release: fields.release || undefined,
    permalink,
  };
}

function extractIntegrationProject(issue: Record<string, unknown> | undefined): { project?: string; projectName?: string } {
  const projectObj = issue && isPlainObject(issue.project) ? issue.project : undefined;
  const project = str(projectObj?.slug) || str(issue?.project) || undefined;
  return { project, projectName: str(projectObj?.name) || project };
}

function extractEventContext(event: Record<string, unknown> | undefined): {
  environment?: string;
  release?: string;
  stacktrace?: string;
} {
  if (!event) return {};
  const detail = extractEventDetail(event);
  return {
    environment: detail.environment,
    release: detail.release,
    stacktrace: formatStacktrace(detail.frames) || undefined,
  };
}

function parseSentryIntegrationWebhook(body: Record<string, unknown>): ParsedWebhookAlert | undefined {
  if (!isPlainObject(body.data)) return undefined;
  const issue = isPlainObject(body.data.issue) ? body.data.issue : undefined;
  const event = isPlainObject(body.data.event) ? body.data.event : undefined;
  if (!issue && !event) return undefined;
  const action = str(body.action).toLowerCase();
  if (action && IGNORED_SENTRY_ACTIONS.has(action)) return { ignore: true };

  const permalink = firstNonEmpty(issue?.permalink, event?.web_url);
  const issueId = asScalarStr(issue?.id) || asScalarStr(event?.issue_id) || issueIdFromPermalink(permalink);
  const { project, projectName } = extractIntegrationProject(issue);
  const ctx = extractEventContext(event);

  return {
    issueId,
    shortId: firstNonEmpty(issue?.shortId),
    project,
    projectName,
    title: firstNonEmpty(issue?.title, event?.title, event?.message),
    culprit: firstNonEmpty(issue?.culprit, event?.culprit),
    level: (firstNonEmpty(issue?.level, event?.level) ?? 'error').toLowerCase(),
    status: (firstNonEmpty(issue?.status) ?? 'unresolved').toLowerCase(),
    count: num(issue?.count),
    ...ctx,
    permalink,
  };
}

function parseLegacySentryWebhook(body: Record<string, unknown>): ParsedWebhookAlert | undefined {
  const event = isPlainObject(body.event) ? body.event : undefined;
  if (body.id === undefined && body.project === undefined && body.message === undefined && !event) return undefined;

  const permalink = firstNonEmpty(body.url, event?.web_url);
  const project = firstNonEmpty(body.project_slug, body.project);
  const ctx = extractEventContext(event);

  return {
    issueId: asScalarStr(body.id) || issueIdFromPermalink(permalink),
    project,
    projectName: firstNonEmpty(body.project_name, project),
    title: firstNonEmpty(body.message, event?.title, event?.message),
    culprit: firstNonEmpty(body.culprit, event?.culprit),
    level: (firstNonEmpty(body.level, event?.level) ?? 'error').toLowerCase(),
    status: 'unresolved',
    ...ctx,
    permalink,
  };
}

/** Parses GlitchTip generic webhooks, Sentry Integration webhooks, and legacy Sentry alert webhooks. */
export function parseSentryWebhookPayload(body: Record<string, unknown>): ParsedWebhookAlert {
  const parsed = parseGlitchTipWebhook(body) ?? parseSentryIntegrationWebhook(body) ?? parseLegacySentryWebhook(body);
  if (!parsed) throw badRequest('unrecognized Sentry/GlitchTip webhook payload');
  if (!parsed.ignore && !parsed.title && !parsed.issueId) {
    throw badRequest('webhook payload missing both title and issueId');
  }
  return parsed;
}

function parseJsonObjectBuffer(rawBody: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw badRequest('request body must be valid JSON');
  }
  if (!isPlainObject(parsed)) throw badRequest('request body must be a JSON object');
  return parsed;
}

function mergeEnrichedIssue(alert: ParsedWebhookAlert, issue: SentryIssue | undefined): ParsedWebhookAlert {
  if (!issue) return alert;
  return {
    ...alert,
    issueId: issue.id,
    shortId: issue.shortId,
    project: issue.project.slug,
    projectName: issue.project.name,
    title: issue.title,
    culprit: issue.culprit || alert.culprit,
    level: issue.level,
    status: issue.status,
    count: issue.count,
    permalink: issue.permalink,
  };
}

function mergeEnrichedEvent(alert: ParsedWebhookAlert, event: SentryEventDetail | undefined): ParsedWebhookAlert {
  if (!event) return alert;
  const trace = formatStacktrace(event.frames) || undefined;
  return {
    ...alert,
    environment: event.environment ?? alert.environment,
    release: event.release ?? alert.release,
    stacktrace: trace ?? alert.stacktrace,
  };
}

function formatAlertSummary(fields: { projectName?: string; level: string; shortId?: string; title: string; culprit?: string }): string {
  const prefix = [fields.projectName, fields.shortId].filter(Boolean).join(' ');
  const head = prefix ? `[${fields.level.toUpperCase()}] ${prefix}: ${fields.title}` : `[${fields.level.toUpperCase()}] ${fields.title}`;
  return fields.culprit ? `${head} (${fields.culprit})` : head;
}

function pickPresentStrings(entries: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(entries)) {
    if (val) out[key] = val;
  }
  return out;
}

function buildAlertDomainEvent(
  enriched: ParsedWebhookAlert,
  opts: { projectRepos: Readonly<Record<string, string>>; permalink?: string; ts: number },
): DomainEvent {
  const level = enriched.level || 'error';
  const status = enriched.status || 'unresolved';
  const title = enriched.title || (enriched.issueId ? `Issue #${enriched.issueId}` : 'Sentry alert');
  const project = enriched.project || '';
  const projectName = enriched.projectName || project;
  const repo = resolveProjectRepo(opts.projectRepos, project, projectName);
  const summary = formatAlertSummary({ projectName, level, shortId: enriched.shortId, title, culprit: enriched.culprit });
  const extras = pickPresentStrings({
    repo,
    environment: enriched.environment,
    release: enriched.release,
    permalink: opts.permalink,
    stacktrace: enriched.stacktrace,
  });

  return {
    id: `sentry.issue.alert:${enriched.issueId || randomUUID()}:${opts.ts}`,
    type: 'sentry.issue.alert',
    at: opts.ts,
    data: {
      issueId: enriched.issueId ?? '',
      shortId: enriched.shortId ?? (enriched.issueId ? `#${enriched.issueId}` : ''),
      project,
      projectName,
      title,
      culprit: enriched.culprit ?? '',
      level,
      status,
      count: enriched.count ?? 1,
      summary,
      ...extras,
    },
  };
}

/** Handles GlitchTip and Sentry alert webhook deliveries with auth, deduplication, and best-effort enrichment. */
export function createSentryWebhook(deps: SentryWebhookDeps) {
  const secret = deps.secret?.trim() || undefined;
  const now = deps.now ?? Date.now;
  const cooldownMs = Math.max(0, deps.cooldownMs ?? DEFAULT_COOLDOWN_MS);
  const maxSeen = Math.max(1, Math.trunc(deps.maxSeen ?? DEFAULT_MAX_SEEN));
  const projectRepos = deps.projectRepos ?? {};
  const seenAt = new Map<string, number>();

  function pruneAndCap(ts: number): void {
    for (const [k, at] of seenAt) {
      if (ts - at >= cooldownMs) seenAt.delete(k);
    }
    while (seenAt.size >= maxSeen) {
      const oldest = seenAt.keys().next().value;
      if (oldest === undefined) break;
      seenAt.delete(oldest);
    }
  }

  function isDuplicate(key: string, ts: number): boolean {
    if (cooldownMs === 0) return false;
    const prev = seenAt.get(key);
    if (prev !== undefined && ts - prev < cooldownMs) return true;
    if (prev !== undefined) seenAt.delete(key);
    if (seenAt.size >= maxSeen) pruneAndCap(ts);
    seenAt.set(key, ts);
    return false;
  }

  async function enrich(alert: ParsedWebhookAlert): Promise<ParsedWebhookAlert> {
    if (!deps.client || !alert.issueId) return alert;
    const [issue, latestEvent] = await Promise.all([
      deps.client.getIssue(alert.issueId).catch(() => undefined),
      deps.client.getLatestEvent(alert.issueId).catch(() => undefined),
    ]);
    return mergeEnrichedEvent(mergeEnrichedIssue(alert, issue), latestEvent);
  }

  function normalizePermalink(rawPermalink: string | undefined): string | undefined {
    if (!rawPermalink) return undefined;
    if (deps.client) return rewritePermalink(rawPermalink, deps.client.baseUrl, deps.publicUrl ?? deps.client.publicUrl);
    return rawPermalink;
  }

  async function handle(req: IncomingMessage, url: URL, res: ServerResponse): Promise<void> {
    if (!secret) {
      throw new HttpError(503, 'Set SENTRY_WEBHOOK_SECRET to receive Sentry/GlitchTip webhook alerts.', { code: 'sentry_webhook_unconfigured' });
    }
    const rawBody = await http.readBody(req);
    if (!isAuthorized(req, url, rawBody, secret)) {
      throw new HttpError(401, 'invalid webhook secret', { code: 'unauthorized' });
    }

    const baseAlert = parseSentryWebhookPayload(parseJsonObjectBuffer(rawBody));
    if (baseAlert.ignore) {
      http.send(res, 200, { ok: true, action: 'ignored' });
      return;
    }

    const ts = now();
    const dedupeKey = baseAlert.issueId ? `issue:${baseAlert.issueId}` : `fallback:${baseAlert.project ?? ''}:${baseAlert.title ?? ''}`;
    if (isDuplicate(dedupeKey, ts)) {
      http.send(res, 200, { ok: true, action: 'deduplicated', ...(baseAlert.issueId && { issueId: baseAlert.issueId }) });
      return;
    }

    const enriched = await enrich(baseAlert);
    const event = buildAlertDomainEvent(enriched, { projectRepos, permalink: normalizePermalink(enriched.permalink), ts });
    deps.emit?.(event);
    http.send(res, 200, { ok: true, action: 'emitted', ...(enriched.issueId && { issueId: enriched.issueId }) });
  }

  return { handle, clear: () => seenAt.clear() };
}
