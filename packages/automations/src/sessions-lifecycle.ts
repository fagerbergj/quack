import { isPlainObject, isSessionKey, type LoopEvent, type TriggerActionResult } from '@quack/sdk';

const HOUR_MS = 3_600_000;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const ORGANIZE_MAX_UPDATES = 50;
const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 100;
const GROUP_MAX = 60;
const TICKET_REF_MAX = 160;
const TICKET_URL_MAX = 500;
const DELIVERABLE_KIND_MAX = 80;
const DELIVERABLES_MAX = 20;

const STANDING_PREFIXES = [
  'home:', 'briefing:', 'inbox:', 'news:', 'homelab:updates',
  'test-audit:', 'doc-audit:', 'code-hygiene:', 'maint:',
] as const;

const EPHEMERAL_PREFIXES = ['github:', 'dependabot-alert:', 'sleeper:', 'homelab:alerts:'] as const;

const ORGANIZE_FIELDS = new Set(['key', 'archive', 'unarchive', 'group', 'pinned', 'snoozedUntil', 'ticket', 'expectedDeliverables']);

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
  expectedDeliverables?: Array<{ kind: string; deliveredAt?: string }>;
  pendingAsks?: number;
  lastActivity: string;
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

function isEphemeralSession(key: string): boolean {
  return EPHEMERAL_PREFIXES.some((p) => key.startsWith(p));
}

function allDeliverablesCompletedAt(s: SessionWireSummary): number | undefined {
  const list = s.expectedDeliverables;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  let maxMs = -Infinity;
  for (const d of list) {
    if (typeof d.deliveredAt !== 'string') return undefined;
    const ms = Date.parse(d.deliveredAt);
    if (Number.isNaN(ms)) return undefined;
    if (ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

function hasIncompleteDeliverables(s: SessionWireSummary): boolean {
  return Array.isArray(s.expectedDeliverables) && s.expectedDeliverables.some((d) => typeof d.deliveredAt !== 'string' || Number.isNaN(Date.parse(d.deliveredAt)));
}

function shouldAutoArchive(s: SessionWireSummary, nowMs: number, ephemeralIdleMs: number, deliverableGraceMs: number): boolean {
  if (s.state === 'running' || s.state === 'archived' || s.pinned === true || (s.pendingAsks ?? 0) > 0) return false;
  if (isStandingSession(s.key) || s.group) return false;
  const lastActivityMs = Date.parse(s.lastActivity);
  const completedAt = allDeliverablesCompletedAt(s);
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

async function syncPrReviewLifecycle(opts: SessionClientOpts, event: LoopEvent): Promise<void> {
  const info = issueRefOf(event.data);
  if (!info) return;
  const key = `github:${info.fullRepo}#${info.number}`;
  const found = await fetchSession(opts, key).catch(() => null);
  const s = found?.session;
  if (!s) return;
  if (event.type === 'github.pr.reopened') {
    if (s.state === 'archived') await patchSession(opts, key, { state: 'stopped' }).catch(() => {});
    return;
  }
  if (s.state === 'running' || s.state === 'archived' || s.pinned === true || (s.pendingAsks ?? 0) > 0) return;
  if (s.group || s.ticket || hasIncompleteDeliverables(s)) return;
  await patchSession(opts, key, { state: 'archived' }).catch(() => {});
}

/** Syncs issue-linked sessions on `github.issue.closed`/`reopened` and 1:1 PR review sessions (`github:<repo>#<num>`) on `github.pr.closed`/`reopened`. */
export async function syncIssueTicketLifecycle(opts: SessionClientOpts, event: LoopEvent): Promise<void> {
  if (event.type === 'github.pr.closed' || event.type === 'github.pr.reopened') {
    await syncPrReviewLifecycle(opts, event);
    return;
  }
  if (event.type !== 'github.issue.closed' && event.type !== 'github.issue.reopened') return;
  const info = issueRefOf(event.data);
  if (!info) return;
  const reopening = event.type === 'github.issue.reopened';
  const candidates = await collectIssueCandidates(opts, info.fullRepo, info.number, info.ticketRef, reopening);
  for (const s of candidates) {
    if (reopening) {
      if (s.state !== 'archived') continue;
      await patchSession(opts, s.key, { state: 'stopped' }).catch(() => {});
    } else {
      if (s.state === 'running' || s.state === 'archived' || s.pinned === true || (s.pendingAsks ?? 0) > 0) continue;
      await patchSession(opts, s.key, { state: 'archived' }).catch(() => {});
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

function validateDeliverablesInput(v: unknown, prefix: string): string | undefined {
  if (v === null) return undefined;
  if (!Array.isArray(v) || v.length > DELIVERABLES_MAX) return `${prefix}.expectedDeliverables must be an array of at most ${DELIVERABLES_MAX} items or null`;
  for (const item of v) {
    if (typeof item === 'string') {
      if (!item.trim() || item.trim().length > DELIVERABLE_KIND_MAX) return `${prefix}.expectedDeliverables item kind must be 1..${DELIVERABLE_KIND_MAX} chars`;
      continue;
    }
    if (!isPlainObject(item) || typeof item.kind !== 'string' || !item.kind.trim() || item.kind.trim().length > DELIVERABLE_KIND_MAX) {
      return `${prefix}.expectedDeliverables items must be a kind string or { kind, deliveredAt? }`;
    }
    if (item.deliveredAt !== undefined && item.deliveredAt !== null) {
      const isoErr = validateIso(`${prefix}.expectedDeliverables.deliveredAt`, item.deliveredAt);
      if (isoErr) return isoErr;
    }
  }
  return undefined;
}

function validateMetadataFields(item: Record<string, unknown>, prefix: string): string | undefined {
  if (item.group !== undefined && item.group !== null && (typeof item.group !== 'string' || item.group.trim().length > GROUP_MAX)) {
    return `${prefix}.group must be text of at most ${GROUP_MAX} characters or null`;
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

const COPY_META_FIELDS = ['group', 'pinned', 'snoozedUntil', 'ticket', 'expectedDeliverables'] as const;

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

async function archiveBlockReason(opts: SessionClientOpts, key: string, patch: Record<string, unknown>): Promise<string | undefined> {
  if (patch.state !== 'archived') return undefined;
  if (isStandingSession(key)) return 'protected standing session';
  const found = await fetchSession(opts, key).catch(() => null);
  if (!found || (found.status !== 200 && found.status !== 404)) return 'unable to verify session state';
  const s = found.session;
  if (!s) return found.status === 404 ? undefined : 'unable to verify session state';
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
