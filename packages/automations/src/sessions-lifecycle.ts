import {
  DELIVERABLE_KIND_MAX, DELIVERABLE_REF_MAX, DELIVERABLE_URL_MAX, DELIVERABLES_MAX, isDeliverableStatus,
  isHttpUrl, isLabelSource, isPlainObject, isSessionKey, LABEL_RULE_MAX, LABELS_MAX, normalizeLabelPath,
  type LoopEvent, type TriggerActionResult,
} from '@quack/sdk';
import {
  deriveDeterministicTriage, filterLabelSuggestions, isDeliverableResolved, isRoutineLabelPath,
  mergeDeliverables, mergeLabels, type TriageDeliverable, type TriageLabel, type TriageLabelSuggestion,
} from './triage.ts';

const HOUR_MS = 3_600_000;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const ORGANIZE_MAX_UPDATES = 50;
const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 100;
const GROUP_MAX = 60;
const TICKET_REF_MAX = 160;
const TICKET_URL_MAX = 500;

const STANDING_PREFIXES = [
  'home:', 'briefing:', 'inbox:', 'news:', 'watch:', 'homelab:updates',
  'test-audit:', 'doc-audit:', 'code-hygiene:', 'dep-adopt:', 'maint:',
] as const;

const EPHEMERAL_PREFIXES = ['github:', 'dependabot-alert:', 'sleeper:', 'homelab:alerts:', 'sentry:', 'playtest:'] as const;

const ORGANIZE_FIELDS = new Set(['key', 'archive', 'unarchive', 'group', 'labels', 'pinned', 'snoozedUntil', 'ticket', 'expectedDeliverables']);

export type SessionClientOpts = {
  distributorUrl: string;
  distributorToken?: string;
  doFetch: typeof fetch;
};

export type SessionWireSummary = {
  key: string;
  title?: string;
  state: string;
  group?: string;
  pinned?: boolean;
  snoozedUntil?: string;
  ticket?: { ref: string; url?: string };
  expectedDeliverables?: TriageDeliverable[];
  labels?: TriageLabel[];
  labelSuggestions?: TriageLabelSuggestion[];
  dismissedLabels?: string[];
  pendingAsks?: number;
  createdAt?: string;
  lastActivity: string;
};

export type AiTriageResult = {
  applied: boolean;
  skipped?: boolean;
  reason?: string;
  suggestions?: TriageLabelSuggestion[];
};

export type AutoArchiveSweepResult = {
  due: string[];
  archived: string[];
  refused: Array<{ key: string; status: number }>;
};

export type McpToolResult = { text: string; isError?: boolean };

function requestHeaders(token: string | undefined, withJson: boolean): Record<string, string> | undefined {
  const headers: Record<string, string> = {
    ...(withJson && { 'content-type': 'application/json' }),
    ...(token && { authorization: `Bearer ${token}` }),
  };
  return Object.keys(headers).length ? headers : undefined;
}

async function fetchSession(opts: SessionClientOpts, key: string): Promise<{ status: number; session?: SessionWireSummary }> {
  const headers = requestHeaders(opts.distributorToken, false);
  const res = await opts.doFetch(`${opts.distributorUrl}/sessions/${encodeURIComponent(key)}`, headers ? { headers } : undefined);
  if (!res.ok) return { status: res.status };
  const body = (await res.json().catch(() => null)) as SessionWireSummary | null;
  return body && typeof body.key === 'string' ? { status: res.status, session: body } : { status: res.status };
}

async function patchSession(opts: SessionClientOpts, key: string, patch: Record<string, unknown>): Promise<{ ok: boolean; status: number; detail?: string }> {
  const headers = requestHeaders(opts.distributorToken, true);
  const res = await opts.doFetch(`${opts.distributorUrl}/sessions/${encodeURIComponent(key)}`, {
    method: 'PATCH',
    ...(headers && { headers }),
    body: JSON.stringify(patch),
  });
  if (res.ok) return { ok: true, status: res.status };
  const body = (await res.json().catch(() => null)) as { detail?: string; error?: string } | null;
  return { ok: false, status: res.status, detail: body?.detail ?? body?.error ?? `HTTP ${res.status}` };
}

async function listAllSessions(opts: SessionClientOpts, q: string): Promise<SessionWireSummary[]> {
  const headers = requestHeaders(opts.distributorToken, false);
  const sessions: SessionWireSummary[] = [];
  for (let token = ''; ;) {
    const query = new URLSearchParams({ pageSize: '1000', q, ...(token && { pageToken: token }) });
    const res = await opts.doFetch(`${opts.distributorUrl}/sessions?${query}`, headers ? { headers } : undefined);
    if (!res.ok) throw new Error(`list sessions failed: HTTP ${res.status}`);
    const page = (await res.json()) as { sessions?: SessionWireSummary[]; nextPageToken?: string };
    if (Array.isArray(page.sessions)) sessions.push(...page.sessions);
    if (!page.nextPageToken) break;
    token = page.nextPageToken;
  }
  return sessions;
}

function isStandingSession(key: string): boolean {
  return STANDING_PREFIXES.some((p) => (p.endsWith(':') ? key.startsWith(p) : key === p || key.startsWith(`${p}:`)));
}

function isRoutineSession(s: Pick<SessionWireSummary, 'key' | 'labels'>): boolean {
  return isStandingSession(s.key) || (s.labels ?? []).some((l) => isRoutineLabelPath(l.path));
}

function isEphemeralSession(key: string): boolean {
  return EPHEMERAL_PREFIXES.some((p) => key.startsWith(p));
}

function allDeliverablesCompletedAt(s: SessionWireSummary, fallbackMs: number): number | undefined {
  const list = s.expectedDeliverables;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  let maxMs = -Infinity;
  for (const d of list) {
    if (!isDeliverableResolved(d)) return undefined;
    const ms = typeof d.deliveredAt === 'string' ? Date.parse(d.deliveredAt) : NaN;
    const resolvedAt = Number.isNaN(ms) ? fallbackMs : ms;
    if (resolvedAt > maxMs) maxMs = resolvedAt;
  }
  return maxMs === -Infinity ? undefined : maxMs;
}

function hasIncompleteDeliverables(s: SessionWireSummary): boolean {
  return Array.isArray(s.expectedDeliverables) && s.expectedDeliverables.some((d) => !isDeliverableResolved(d));
}

function shouldAutoArchive(s: SessionWireSummary, nowMs: number, ephemeralIdleMs: number, deliverableGraceMs: number): boolean {
  if (s.state === 'running' || s.state === 'archived' || s.pinned === true || (s.pendingAsks ?? 0) > 0) return false;
  if (isRoutineSession(s) || s.group) return false;
  const lastActivityMs = Date.parse(s.lastActivity);
  const completedAt = allDeliverablesCompletedAt(s, Number.isNaN(lastActivityMs) ? 0 : lastActivityMs);
  if (completedAt !== undefined) {
    const refMs = Math.max(Number.isNaN(lastActivityMs) ? 0 : lastActivityMs, completedAt);
    return nowMs - refMs >= deliverableGraceMs;
  }
  if (s.ticket || hasIncompleteDeliverables(s) || !isEphemeralSession(s.key)) return false;
  return !Number.isNaN(lastActivityMs) && nowMs - lastActivityMs >= ephemeralIdleMs;
}

/** Hourly sweep archiving sessions whose expected deliverables completed past the grace window, or idle ephemeral 1:1 threads. */
export async function sweepAutoArchive(opts: SessionClientOpts & {
  now: () => Date;
  ephemeralIdleHours?: number;
  deliverableGraceHours?: number;
}): Promise<AutoArchiveSweepResult> {
  const ephemeralIdleMs = (opts.ephemeralIdleHours ?? 48) * HOUR_MS;
  const deliverableGraceMs = (opts.deliverableGraceHours ?? 1) * HOUR_MS;
  const sessions = await listAllSessions(opts, '-state:running AND -state:archived AND pendingAsks:0 AND pinned:false');
  const nowMs = +opts.now();
  const due = sessions.filter((s) => shouldAutoArchive(s, nowMs, ephemeralIdleMs, deliverableGraceMs)).map((s) => s.key);
  const archived: string[] = [];
  const refused: Array<{ key: string; status: number }> = [];
  for (const key of due) {
    const res = await patchSession(opts, key, { state: 'archived' });
    if (res.ok) archived.push(key);
    else refused.push({ key, status: res.status });
  }
  return { due, archived, refused };
}

/** Deterministic `automations.archive_session` action: archives one non-running, non-pinned, 0-pending-ask session. */
export async function archiveSessionAction(opts: SessionClientOpts, params: Record<string, unknown>): Promise<TriggerActionResult> {
  const sessionKey = typeof params.sessionKey === 'string' ? params.sessionKey.trim() : '';
  if (!sessionKey || !isSessionKey(sessionKey)) return { ok: false, status: 400, detail: 'invalid sessionKey' };
  const found = await fetchSession(opts, sessionKey).catch(() => null);
  if (!found) return { ok: false, status: 502, detail: 'distributor unreachable' };
  if (found.status === 404 || !found.session) return { ok: false, status: found.status >= 400 ? found.status : 404, detail: `session ${sessionKey} not found` };
  const s = found.session;
  if (s.state === 'archived') return { ok: true, status: 200, detail: `session ${sessionKey} already archived` };
  if (s.state === 'running') return { ok: false, status: 409, detail: `session ${sessionKey} is running` };
  if (s.pinned === true) return { ok: false, status: 409, detail: `session ${sessionKey} is pinned` };
  if ((s.pendingAsks ?? 0) > 0) return { ok: false, status: 409, detail: `session ${sessionKey} has pending asks` };
  const res = await patchSession(opts, sessionKey, { state: 'archived' }).catch(() => ({ ok: false, status: 502, detail: 'distributor unreachable' }));
  return res.ok ? { ok: true, status: 200, detail: `archived ${sessionKey}` } : { ok: false, status: res.status, detail: res.detail };
}

const nonEmpty = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function fullRepoOf(data: Record<string, unknown>): string {
  const full = nonEmpty(data.fullRepo);
  if (full) return full;
  const owner = nonEmpty(data.owner);
  const repo = nonEmpty(data.repo);
  return owner && repo ? `${owner}/${repo}` : '';
}

function positiveIntOf(v: unknown): number | undefined {
  const num = typeof v === 'number' ? v : (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN);
  return Number.isInteger(num) && num >= 1 ? num : undefined;
}

function issueRefOf(data: unknown): { fullRepo: string; number: number; ticketRef: string; url?: string } | undefined {
  if (!isPlainObject(data)) return undefined;
  const fullRepo = fullRepoOf(data);
  const num = positiveIntOf(data.number);
  if (!fullRepo || num === undefined) return undefined;
  const url = nonEmpty(data.url) || undefined;
  return { fullRepo, number: num, ticketRef: `github.issue:${fullRepo}#${num}`, ...(url && { url }) };
}

async function collectIssueCandidates(opts: SessionClientOpts, fullRepo: string, num: number, ticketRef: string, wantArchived: boolean): Promise<SessionWireSummary[]> {
  const q = wantArchived ? `ticket.ref:"${ticketRef}" AND state:archived` : `ticket.ref:"${ticketRef}" AND NOT state:archived`;
  const found = await listAllSessions(opts, q).catch(() => []);
  const byKey = new Map(found.map((s) => [s.key, s]));
  const legacyKey = `impl:${fullRepo}#${num}`;
  if (!byKey.has(legacyKey)) {
    const legacy = await fetchSession(opts, legacyKey).catch(() => null);
    if (legacy?.session && (wantArchived ? legacy.session.state === 'archived' : legacy.session.state !== 'archived')) {
      byKey.set(legacyKey, legacy.session);
    }
  }
  return [...byKey.values()];
}

const canAutoArchiveDeliverables = (s: SessionWireSummary) =>
  s.state !== 'running' && s.state !== 'archived' && s.pinned !== true && !s.group && (s.pendingAsks ?? 0) === 0 && !isRoutineSession(s);

const matchesDeliverable = (d: TriageDeliverable, kind: string, ref: string) =>
  d.kind === kind && (d.ref === ref || d.ref === `${kind}:${ref}`);

/** Applies deterministic key/event triage to a session while preserving user/locked/dismissed labels. */
export async function applyDeterministicTriage(opts: SessionClientOpts, sessionKey: string, event?: LoopEvent): Promise<void> {
  if (!sessionKey) return;
  const initial = deriveDeterministicTriage({ sessionKey, ...(event && { event }) });
  if (!initial.labels.length && !initial.deliverables.length) return;
  const found = await fetchSession(opts, sessionKey).catch(() => null);
  const s = found?.session;
  if (!s) return;
  const derived = deriveDeterministicTriage({
    sessionKey,
    ...(event && { event }),
    createdAt: s.createdAt ?? s.lastActivity,
  });
  const labels = mergeLabels(s.labels, derived.labels, s.dismissedLabels);
  const deliverables = mergeDeliverables(s.expectedDeliverables, derived.deliverables);
  const patch: Record<string, unknown> = {
    ...(labels.changed && { labels: labels.labels }),
    ...(deliverables.changed && { expectedDeliverables: deliverables.deliverables }),
  };
  if (Object.keys(patch).length) await patchSession(opts, sessionKey, patch).catch(() => {});
}

/** Runs opt-in AI label suggestions ONLY when enabled; writes only labelSuggestions, never labels or archive state. */
export async function runAiTriageSuggestions(
  opts: SessionClientOpts,
  sessionKey: string,
  triage: { aiTriageEnabled: boolean; suggestLabels?: (session: SessionWireSummary) => Promise<TriageLabelSuggestion[]> },
): Promise<AiTriageResult> {
  if (!triage.aiTriageEnabled) return { applied: false, skipped: true, reason: 'aiTriage is disabled' };
  if (!triage.suggestLabels) return { applied: false, skipped: true, reason: 'no AI triage suggester configured' };
  const found = await fetchSession(opts, sessionKey).catch(() => null);
  if (!found?.session) return { applied: false, skipped: true, reason: 'session not found' };
  const raw = await triage.suggestLabels(found.session);
  const suggestions = filterLabelSuggestions(raw, found.session.labels, found.session.dismissedLabels);
  const res = await patchSession(opts, sessionKey, { labelSuggestions: suggestions.length ? suggestions : null });
  return res.ok ? { applied: true, suggestions } : { applied: false, reason: res.detail ?? `HTTP ${res.status}` };
}

async function syncDeliverableClose(opts: SessionClientOpts, kind: string, ref: string, status: 'merged' | 'closed', atIso: string): Promise<Set<string>> {
  const sessions = await listAllSessions(opts, '-state:archived').catch(() => []);
  const handled = new Set<string>();
  for (const s of sessions) {
    if (!s.expectedDeliverables?.some((d) => matchesDeliverable(d, kind, ref))) continue;
    handled.add(s.key);
    const updated = s.expectedDeliverables.map((d) => (matchesDeliverable(d, kind, ref) ? { ...d, status, deliveredAt: atIso } : d));
    const shouldArchive = updated.length > 0 && updated.every(isDeliverableResolved) && canAutoArchiveDeliverables(s);
    await patchSession(opts, s.key, { expectedDeliverables: updated, ...(shouldArchive && { state: 'archived' }) }).catch(() => {});
  }
  return handled;
}

async function syncDeliverableReopen(opts: SessionClientOpts, kind: string, ref: string): Promise<Set<string>> {
  const sessions = await listAllSessions(opts, '').catch(() => []);
  const handled = new Set<string>();
  for (const s of sessions) {
    if (!s.expectedDeliverables?.some((d) => matchesDeliverable(d, kind, ref))) continue;
    handled.add(s.key);
    const updated = s.expectedDeliverables.map((d) => {
      if (!matchesDeliverable(d, kind, ref)) return d;
      const { deliveredAt: _drop, ...rest } = d;
      return { ...rest, status: 'open' as const };
    });
    await patchSession(opts, s.key, { expectedDeliverables: updated, ...(s.state === 'archived' && { state: 'stopped' }) }).catch(() => {});
  }
  return handled;
}

async function syncPrReopened(opts: SessionClientOpts, ref: string, reviewKey: string, event: LoopEvent, linkedSession?: string): Promise<void> {
  const handled = await syncDeliverableReopen(opts, 'github.pr', ref);
  for (const key of new Set([linkedSession, reviewKey].filter((k): k is string => Boolean(k)))) {
    await applyDeterministicTriage(opts, key, event);
  }
  if (handled.has(reviewKey)) return;
  const found = await fetchSession(opts, reviewKey).catch(() => null);
  if (found?.session?.state === 'archived') await patchSession(opts, reviewKey, { state: 'stopped' }).catch(() => {});
}

async function syncPrClosed(opts: SessionClientOpts, ref: string, reviewKey: string, event: LoopEvent): Promise<void> {
  const merged = isPlainObject(event.data) && event.data.merged === true;
  const atIso = new Date(event.at || Date.now()).toISOString();
  const handled = await syncDeliverableClose(opts, 'github.pr', ref, merged ? 'merged' : 'closed', atIso);
  if (handled.has(reviewKey)) return;
  const found = await fetchSession(opts, reviewKey).catch(() => null);
  const s = found?.session;
  if (!s || !canAutoArchiveDeliverables(s) || s.ticket || hasIncompleteDeliverables(s)) return;
  await patchSession(opts, reviewKey, { state: 'archived' }).catch(() => {});
}

async function syncPrReviewLifecycle(opts: SessionClientOpts, event: LoopEvent, linkedSession?: string): Promise<void> {
  const info = issueRefOf(event.data);
  if (!info) return;
  const ref = `${info.fullRepo}#${info.number}`;
  const reviewKey = `github:${ref}`;
  if (event.type === 'github.pr.opened' || event.type === 'github.pr.synchronize') {
    for (const key of new Set([linkedSession, reviewKey].filter((k): k is string => Boolean(k)))) {
      await applyDeterministicTriage(opts, key, event);
    }
    return;
  }
  if (event.type === 'github.pr.reopened') return syncPrReopened(opts, ref, reviewKey, event, linkedSession);
  return syncPrClosed(opts, ref, reviewKey, event);
}

async function syncIssueEvents(opts: SessionClientOpts, event: LoopEvent): Promise<void> {
  const info = issueRefOf(event.data);
  if (!info) return;
  const ref = `${info.fullRepo}#${info.number}`;
  if (event.type === 'github.issue.opened') {
    const targets = await collectIssueCandidates(opts, info.fullRepo, info.number, info.ticketRef, false);
    for (const s of targets) await applyDeterministicTriage(opts, s.key, event);
    return;
  }
  const reopening = event.type === 'github.issue.reopened';
  const handled = reopening
    ? await syncDeliverableReopen(opts, 'github.issue', ref)
    : await syncDeliverableClose(opts, 'github.issue', ref, 'closed', new Date(event.at || Date.now()).toISOString());
  const candidates = await collectIssueCandidates(opts, info.fullRepo, info.number, info.ticketRef, reopening);
  for (const s of candidates) {
    if (reopening) {
      await applyDeterministicTriage(opts, s.key, event);
      if (!handled.has(s.key) && s.state === 'archived') await patchSession(opts, s.key, { state: 'stopped' }).catch(() => {});
    } else if (!handled.has(s.key) && canAutoArchiveDeliverables(s) && !hasIncompleteDeliverables(s)) {
      await patchSession(opts, s.key, { state: 'archived' }).catch(() => {});
    }
  }
}

/** Syncs deliverables, deterministic labels, issue-linked sessions, and 1:1 PR review sessions on GitHub events. */
export async function syncIssueTicketLifecycle(opts: SessionClientOpts, event: LoopEvent, linkedSession?: string): Promise<void> {
  if (event.type === 'github.pr.opened' || event.type === 'github.pr.synchronize' || event.type === 'github.pr.closed' || event.type === 'github.pr.reopened') {
    await syncPrReviewLifecycle(opts, event, linkedSession);
    return;
  }
  if (event.type === 'github.issue.opened' || event.type === 'github.issue.closed' || event.type === 'github.issue.reopened') {
    await syncIssueEvents(opts, event);
    return;
  }
  if (event.type.startsWith('github.dependabot_alert.') || event.type === 'dependabot-alert') {
    const info = issueRefOf(event.data);
    if (!info) return;
    const alertKey = `dependabot-alert:${info.fullRepo}#${info.number}`;
    for (const key of new Set([linkedSession, alertKey].filter((k): k is string => Boolean(k)))) {
      await applyDeterministicTriage(opts, key, event);
    }
  }
}

/** Best-effort attaches `ticket: { ref, url? }` to a session triggered by a `github.issue.*` event if not already set. */
export async function attachIssueTicket(opts: SessionClientOpts, sessionKey: string, event: LoopEvent): Promise<void> {
  if (!event.type.startsWith('github.issue.') || event.type === 'github.issue.closed') return;
  const info = issueRefOf(event.data);
  if (!info) return;
  const existing = await fetchSession(opts, sessionKey).catch(() => null);
  if (!existing?.session || existing.session.ticket) return;
  await patchSession(opts, sessionKey, { ticket: { ref: info.ticketRef, ...(info.url && { url: info.url }) } }).catch(() => {});
}

function compactSession(s: SessionWireSummary): Record<string, unknown> {
  return {
    key: s.key,
    ...(s.title !== undefined && { title: s.title }),
    state: s.state,
    ...(s.group !== undefined && { group: s.group }),
    pinned: Boolean(s.pinned),
    ...(s.snoozedUntil !== undefined && { snoozedUntil: s.snoozedUntil }),
    ...(s.ticket !== undefined && { ticket: s.ticket }),
    ...(s.expectedDeliverables !== undefined && { expectedDeliverables: s.expectedDeliverables }),
    ...(s.labels !== undefined && { labels: s.labels }),
    ...(s.labelSuggestions !== undefined && { labelSuggestions: s.labelSuggestions }),
    pendingAsks: s.pendingAsks ?? 0,
    lastActivity: s.lastActivity,
  };
}

function parseListSessionsArgs(args: Record<string, unknown>): { q?: string; limit: number } | string {
  if (args.q !== undefined && typeof args.q !== 'string') return 'q must be a string.';
  const limit = args.limit === undefined ? LIST_DEFAULT_LIMIT : Number(args.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT) {
    return `limit must be an integer between 1 and ${LIST_MAX_LIMIT}.`;
  }
  const q = nonEmpty(args.q) || undefined;
  return { ...(q && { q }), limit };
}

/** Implements `sessions_list` MCP tool over the distributor Sessions API. */
export async function listSessionsForMcp(opts: SessionClientOpts, args: Record<string, unknown>): Promise<McpToolResult> {
  const parsed = parseListSessionsArgs(args);
  if (typeof parsed === 'string') return { text: parsed, isError: true };
  const query = new URLSearchParams({ pageSize: String(parsed.limit), ...(parsed.q && { q: parsed.q }) });
  const headers = requestHeaders(opts.distributorToken, false);
  const res = await opts.doFetch(`${opts.distributorUrl}/sessions?${query}`, headers ? { headers } : undefined).catch(() => null);
  if (!res) return { text: 'Failed to reach distributor.', isError: true };
  const body = (await res.json().catch(() => null)) as { sessions?: SessionWireSummary[]; nextPageToken?: string; detail?: string; error?: string } | null;
  if (!res.ok) return { text: body?.detail ?? body?.error ?? `HTTP ${res.status}`, isError: true };
  const sessions = (body?.sessions ?? []).map(compactSession);
  return { text: JSON.stringify({ sessions, ...(body?.nextPageToken && { hasMore: true }) }, null, 2) };
}

function validateIso(field: string, v: unknown): string | undefined {
  if (typeof v !== 'string' || !ISO_TS.test(v) || Number.isNaN(Date.parse(v))) return `${field} must be a valid ISO-8601 timestamp`;
  return undefined;
}

function validateTicketInput(v: unknown, prefix: string): string | undefined {
  if (v === null) return undefined;
  if (!isPlainObject(v) || typeof v.ref !== 'string' || !v.ref.trim() || v.ref.trim().length > TICKET_REF_MAX) {
    return `${prefix}.ticket must be { ref (<= ${TICKET_REF_MAX} chars), url? } or null`;
  }
  if (v.url !== undefined && (typeof v.url !== 'string' || v.url.trim().length > TICKET_URL_MAX)) {
    return `${prefix}.ticket.url must be text of at most ${TICKET_URL_MAX} characters`;
  }
  return undefined;
}

function validateDeliverableUrl(url: unknown, prefix: string): string | undefined {
  if (url === undefined || url === null) return undefined;
  if (typeof url !== 'string' || (url.trim() && !isHttpUrl(url, DELIVERABLE_URL_MAX))) {
    return `${prefix}.expectedDeliverables.url must be an http(s) URL of at most ${DELIVERABLE_URL_MAX} characters`;
  }
  return undefined;
}

function validateDeliverableObject(item: Record<string, unknown>, prefix: string): string | undefined {
  const kind = typeof item.kind === 'string' ? item.kind.trim() : '';
  if (!kind || kind.length > DELIVERABLE_KIND_MAX) {
    return `${prefix}.expectedDeliverables items must be a kind string or { kind, ref?, url?, status?, deliveredAt? }`;
  }
  if (item.ref !== undefined && item.ref !== null && (typeof item.ref !== 'string' || item.ref.trim().length > DELIVERABLE_REF_MAX)) {
    return `${prefix}.expectedDeliverables.ref must be text of at most ${DELIVERABLE_REF_MAX} characters`;
  }
  const urlErr = validateDeliverableUrl(item.url, prefix);
  if (urlErr) return urlErr;
  if (item.status !== undefined && item.status !== null && !isDeliverableStatus(item.status)) {
    return `${prefix}.expectedDeliverables.status must be open, merged, closed, or delivered`;
  }
  if (item.deliveredAt !== undefined && item.deliveredAt !== null) return validateIso(`${prefix}.expectedDeliverables.deliveredAt`, item.deliveredAt);
  return undefined;
}

function validateDeliverablesInput(v: unknown, prefix: string): string | undefined {
  if (v === null) return undefined;
  if (!Array.isArray(v) || v.length > DELIVERABLES_MAX) return `${prefix}.expectedDeliverables must be an array of at most ${DELIVERABLES_MAX} items or null`;
  for (const item of v) {
    if (typeof item === 'string') {
      if (!item.trim() || item.trim().length > DELIVERABLE_KIND_MAX) return `${prefix}.expectedDeliverables item kind must be 1..${DELIVERABLE_KIND_MAX} chars`;
      continue;
    }
    if (!isPlainObject(item)) return `${prefix}.expectedDeliverables items must be a kind string or { kind, ref?, url?, status?, deliveredAt? }`;
    const err = validateDeliverableObject(item, prefix);
    if (err) return err;
  }
  return undefined;
}

function validateLabelItem(item: unknown, prefix: string): string | undefined {
  if (typeof item === 'string') return normalizeLabelPath(item) ? undefined : `${prefix}.labels items must be valid label paths`;
  if (!isPlainObject(item) || !normalizeLabelPath(item.path)) return `${prefix}.labels items must be a path string or { path, source?, rule?, locked? }`;
  if (item.source !== undefined && !isLabelSource(item.source)) return `${prefix}.labels.source must be rule, model, or user`;
  if (item.rule !== undefined && (typeof item.rule !== 'string' || item.rule.trim().length > LABEL_RULE_MAX)) return `${prefix}.labels.rule is invalid`;
  if (item.locked !== undefined && typeof item.locked !== 'boolean') return `${prefix}.labels.locked must be a boolean`;
  return undefined;
}

function validateLabelsInput(v: unknown, prefix: string): string | undefined {
  if (v === null) return undefined;
  if (!Array.isArray(v) || v.length > LABELS_MAX) return `${prefix}.labels must be an array of at most ${LABELS_MAX} items or null`;
  for (const item of v) {
    const err = validateLabelItem(item, prefix);
    if (err) return err;
  }
  return undefined;
}

function validateMetadataFields(item: Record<string, unknown>, prefix: string): string | undefined {
  if (item.group !== undefined && item.group !== null && (typeof item.group !== 'string' || item.group.trim().length > GROUP_MAX)) {
    return `${prefix}.group must be text of at most ${GROUP_MAX} characters or null`;
  }
  if (item.labels !== undefined) {
    const err = validateLabelsInput(item.labels, prefix);
    if (err) return err;
  }
  if (item.pinned !== undefined && typeof item.pinned !== 'boolean') return `${prefix}.pinned must be a boolean`;
  if (item.snoozedUntil !== undefined && item.snoozedUntil !== null) {
    const err = validateIso(`${prefix}.snoozedUntil`, item.snoozedUntil);
    if (err) return err;
  }
  if (item.ticket !== undefined) {
    const err = validateTicketInput(item.ticket, prefix);
    if (err) return err;
  }
  if (item.expectedDeliverables !== undefined) return validateDeliverablesInput(item.expectedDeliverables, prefix);
  return undefined;
}

const COPY_META_FIELDS = ['group', 'labels', 'pinned', 'snoozedUntil', 'ticket', 'expectedDeliverables'] as const;

function validateArchiveFlags(raw: Record<string, unknown>, prefix: string): string | undefined {
  if (raw.archive !== undefined && typeof raw.archive !== 'boolean') return `${prefix}.archive must be a boolean`;
  if (raw.unarchive !== undefined && typeof raw.unarchive !== 'boolean') return `${prefix}.unarchive must be a boolean`;
  if (raw.archive === true && raw.unarchive === true) return `${prefix}: archive and unarchive cannot both be true`;
  return undefined;
}

function buildOrganizePatch(raw: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (raw.archive === true) patch.state = 'archived';
  else if (raw.unarchive === true) patch.state = 'stopped';
  for (const field of COPY_META_FIELDS) {
    if (raw[field] !== undefined) patch[field] = raw[field];
  }
  return patch;
}

function parseOrganizeItem(raw: unknown, idx: number): { key: string; patch: Record<string, unknown> } | string {
  const prefix = `updates[${idx}]`;
  if (!isPlainObject(raw)) return `${prefix} must be an object`;
  const unknown = Object.keys(raw).filter((k) => !ORGANIZE_FIELDS.has(k));
  if (unknown.length) return `${prefix}: unknown field ${unknown.join(', ')}`;
  const key = nonEmpty(raw.key);
  if (!key || !isSessionKey(key)) return `${prefix}.key must be a valid session key`;
  const err = validateArchiveFlags(raw, prefix) ?? validateMetadataFields(raw, prefix);
  if (err) return err;
  return { key, patch: buildOrganizePatch(raw) };
}

function hasRoutineLabels(labels: unknown): boolean {
  if (!Array.isArray(labels)) return false;
  return labels.some((l) => {
    const raw = typeof l === 'string' ? l : (isPlainObject(l) ? l.path : undefined);
    const path = normalizeLabelPath(raw);
    return path !== undefined && isRoutineLabelPath(path);
  });
}

async function archiveBlockReason(opts: SessionClientOpts, key: string, patch: Record<string, unknown>): Promise<string | undefined> {
  if (patch.state !== 'archived') return undefined;
  if (isStandingSession(key)) return 'protected standing session';
  const found = await fetchSession(opts, key).catch(() => null);
  if (!found || (found.status !== 200 && found.status !== 404)) return 'unable to verify session state';
  const s = found.session;
  if (!s) return found.status === 404 ? undefined : 'unable to verify session state';
  if (hasRoutineLabels(patch.labels !== undefined ? patch.labels : s.labels)) return 'protected routine session';
  if (s.pinned === true && patch.pinned !== false) return 'pinned session';
  if (s.state === 'running') return 'running session';
  if ((s.pendingAsks ?? 0) > 0) return 'has pending asks';
  return undefined;
}

/** Implements `sessions_organize` MCP tool: validates all items up front and applies per-session PATCHes. */
export async function organizeSessionsForMcp(opts: SessionClientOpts, args: Record<string, unknown>): Promise<McpToolResult> {
  if (!Array.isArray(args.updates) || args.updates.length === 0 || args.updates.length > ORGANIZE_MAX_UPDATES) {
    return { text: `updates must be a non-empty array of at most ${ORGANIZE_MAX_UPDATES} items.`, isError: true };
  }
  const parsed: Array<{ key: string; patch: Record<string, unknown> }> = [];
  for (let i = 0; i < args.updates.length; i++) {
    const out = parseOrganizeItem(args.updates[i], i);
    if (typeof out === 'string') return { text: out, isError: true };
    parsed.push(out);
  }
  let applied = 0;
  let skipped = 0;
  let errors = 0;
  const lines: string[] = [];
  for (const { key, patch } of parsed) {
    if (!Object.keys(patch).length) {
      skipped++;
      lines.push(`- ${key}: skipped (no changes)`);
      continue;
    }
    const blocked = await archiveBlockReason(opts, key, patch);
    if (blocked) {
      skipped++;
      lines.push(`- ${key}: skipped (${blocked})`);
      continue;
    }
    const res = await patchSession(opts, key, patch).catch(() => ({ ok: false, status: 502, detail: 'distributor unreachable' }));
    if (res.ok) {
      applied++;
      lines.push(`- ${key}: applied (${Object.keys(patch).join(', ')})`);
    } else {
      errors++;
      lines.push(`- ${key}: error (${res.status}: ${res.detail ?? 'failed'})`);
    }
  }
  const header = `Organized ${parsed.length} session(s): ${applied} applied, ${skipped} skipped, ${errors} error(s).`;
  return { text: [header, ...lines].join('\n'), ...(errors > 0 && applied === 0 && { isError: true }) };
}
