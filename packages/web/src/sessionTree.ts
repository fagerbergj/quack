import type { SessionDeliverable } from './api.ts';
import { EXTENSIONS } from './extensions/index.ts';
import type { Row } from './sessions.ts';

export type SortMode = 'activity' | 'needs' | 'title';

export type SubLayer = {
  id: string;
  segment: string;
  name: string;
  rows: Row[];
  hasNeeds: boolean;
};

export type ScopeFolder = {
  id: string;
  name: string;
  isUntagged: boolean;
  isRepo: boolean;
  distinctCount: number;
  hasNeeds: boolean;
  hasRunning: boolean;
  lastActivityMs: number;
  pinnedRoutines: Row[];
  directRows: Row[];
  subLayers: SubLayer[];
  allRows: Row[];
};

export type SessionTree = {
  pinned: Row[];
  needs: Row[];
  running: Row[];
  scopes: ScopeFolder[];
  untaggedCount: number;
  allLabels: string[];
};

const REPO_ROUTINE_PREFIXES = ['test-audit:', 'doc-audit:', 'code-hygiene:', 'maint:'] as const;
const ROUTINE_EXTENSION_PREFIXES = new Set(['briefing', 'inbox', 'news', 'watch']);
const EXTENSION_NAMESPACES = new Set([
  'automations', 'briefing', 'browser', 'contracts', 'doctor', 'eval',
  'google', 'homelab', 'inbox', 'memory', 'mockups', 'news',
  'remarkable', 'research', 'sleeper', 'watch',
]);
const STANDING_PREFIXES = ['home:', 'briefing:', 'inbox:', 'news:', 'watch:', 'homelab:updates', ...REPO_ROUTINE_PREFIXES] as const;
const REPO_KEY_RE = /^(?:github|impl|test-audit|doc-audit|code-hygiene|maint|dependabot-alert):([^/\s#:]+\/[^/\s#:]+)(?:[#:]|$)/;
const MOCKUP_REPO_RE = /^mockups:([^/\s:]+)\/([^/\s:]+)/;
const LABEL_SEGMENT_RE = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/;
const LABEL_PATH_MAX = 80;
const STALE_IDLE_MS = 24 * 3_600_000;
const UNTAGGED_ID = 'untagged';
const OTHER_LABEL = 'Other';

const SUB_ORDER: Record<string, number> = {
  prs: 0,
  issues: 1,
  reviews: 2,
  mockups: 3,
  docs: 4,
  ops: 5,
  general: 90,
  chats: 99,
};

/** Normalizes a `/`-delimited label path; returns undefined when invalid. */
export function normalizeLabelPath(raw: string): string | undefined {
  const cleaned = raw.trim().toLowerCase().replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned.length > LABEL_PATH_MAX || !LABEL_SEGMENT_RE.test(cleaned)) return undefined;
  return cleaned;
}

/** Converts free-form text (such as a legacy group name) into a valid label path segment. */
export function slugifyLabelSegment(raw: string): string | undefined {
  const slug = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return normalizeLabelPath(slug);
}

export function isStandingKey(key: string): boolean {
  return STANDING_PREFIXES.some((p) => (p.endsWith(':') ? key.startsWith(p) : key === p || key.startsWith(`${p}:`)));
}

/** True for recurring repo maintenance threads that pin to the top of their repo folder. */
export function isRepoRoutineKey(key: string): boolean {
  return REPO_ROUTINE_PREFIXES.some((p) => key.startsWith(p)) && Boolean(repoScopeOf(key));
}

/** Resolves a session key to its `owner/repo` scope when it belongs to a repository. */
export function repoScopeOf(key: string): string | undefined {
  const fromExt = EXTENSIONS.map((e) => e.scope?.(key)).find(Boolean);
  if (fromExt && fromExt.includes('/')) return fromExt;
  return REPO_KEY_RE.exec(key)?.[1];
}

const shortRepoName = (full: string): string => full.slice(full.indexOf('/') + 1);

const activityMs = (r: Pick<Row, 'lastActivity'>): number => {
  const ms = Date.parse(r.lastActivity);
  return Number.isNaN(ms) ? 0 : ms;
};

const needsAttention = (r: Pick<Row, 'pendingAsks' | 'failures'>): boolean => r.pendingAsks > 0 || r.failures.length > 0;

/** True when a deliverable has reached a terminal state or recorded a delivery timestamp. */
export function isDeliverableResolved(d: Pick<SessionDeliverable, 'status' | 'deliveredAt'>): boolean {
  return d.status === 'merged' || d.status === 'closed' || d.status === 'delivered' || Boolean(d.deliveredAt);
}

/** Counts delivered/resolved vs total expected deliverables; returns undefined when none are expected. */
export function deliverableProgress(r: Pick<Row, 'expectedDeliverables'>): { done: number; total: number } | undefined {
  const list = r.expectedDeliverables;
  if (!list?.length) return undefined;
  let done = 0;
  for (const item of list) {
    if (isDeliverableResolved(item)) done++;
  }
  return { done, total: list.length };
}

function prDeliverableLine(list: readonly SessionDeliverable[], done: number, total: number): string | undefined {
  if (total === 1) {
    const status = list[0]!.status;
    if (status === 'merged') return 'PR merged';
    if (status === 'closed') return 'PR closed';
    if (status === 'open') return undefined;
    return done >= 1 ? 'All delivered' : undefined;
  }
  const merged = list.filter((d) => d.status === 'merged').length;
  const open = list.filter((d) => d.status === 'open').length;
  if (merged === total) return 'All PRs merged';
  if (merged + open === total) return `${merged} of ${total} PRs merged`;
  return done >= total ? 'All delivered' : `${done} of ${total} delivered`;
}

/** Crisp single-fact subtitle for rows with expected deliverables. */
export function deliverableLine(r: Pick<Row, 'expectedDeliverables'>): string | undefined {
  const list = r.expectedDeliverables;
  const p = deliverableProgress(r);
  if (!list?.length || !p) return undefined;
  const allPr = list.every((d) => d.kind === 'github.pr');
  const hasStatus = list.some((d) => d.status !== undefined);
  if (allPr && hasStatus) return prDeliverableLine(list, p.done, p.total);
  return p.done >= p.total ? 'All delivered' : `${p.done} of ${p.total} delivered`;
}

/** Short display label for a tracked deliverable (e.g. `PR #2880`, `Issue #57`, or artifact kind). */
export function formatDeliverableRef(d: SessionDeliverable): string {
  const num = d.ref?.match(/#(\d+)$/)?.[1];
  if (d.kind === 'github.pr') return num ? `PR #${num}` : (d.ref ? `PR ${d.ref}` : 'PR');
  if (d.kind === 'github.issue') return num ? `Issue #${num}` : (d.ref ? `Issue ${d.ref}` : 'Issue');
  if (d.kind === 'dependabot.alert') return num ? `Alert #${num}` : (d.ref ?? 'Alert');
  if (d.ref) return d.ref;
  return d.kind.startsWith('mockup') ? 'Artifact' : d.kind;
}

const isRoutinePath = (path: string): boolean => path.split('/').includes('routines');

/** Rows inside a scope that can safely be bulk-archived (sparing pinned, running, asking, and routine threads). */
export function archivableInBranch(rows: Row[]): Row[] {
  return rows.filter((r) => {
    if (r.state === 'running' || r.state === 'archived' || r.pinned || r.pendingAsks > 0) return false;
    if (isStandingKey(r.key)) return false;
    return !(r.labels ?? []).some((l) => isRoutinePath(l.path));
  });
}

function repoSegmentMap(rows: readonly Pick<Row, 'key' | 'labels'>[]): Map<string, string> {
  const repos = new Set<string>();
  for (const r of rows) {
    if (r.labels !== undefined) continue;
    const repo = repoScopeOf(r.key);
    if (repo) repos.add(repo);
  }
  const shortCounts = new Map<string, number>();
  for (const full of repos) {
    const short = shortRepoName(full);
    shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1);
  }
  const map = new Map<string, string>();
  for (const full of repos) {
    const short = shortRepoName(full);
    const label = (shortCounts.get(short) ?? 0) > 1 ? full.replace('/', '.') : short;
    map.set(full, slugifyLabelSegment(label) ?? short.toLowerCase());
  }
  return map;
}

function extensionFallbackLabels(key: string): string[] {
  if (key.startsWith('mockups:')) {
    const m = MOCKUP_REPO_RE.exec(key);
    const repo = m?.[2] ? slugifyLabelSegment(m[2]) : undefined;
    return [repo ? `${repo}/mockups` : 'mockups'];
  }
  if (key === 'homelab:updates' || key.startsWith('homelab:updates:')) return ['homelab/routines'];
  const colon = key.indexOf(':');
  if (colon <= 0) return [];
  const ns = key.slice(0, colon).toLowerCase();
  if (ROUTINE_EXTENSION_PREFIXES.has(ns)) return [`${ns}/routines`];
  if (EXTENSION_NAMESPACES.has(ns)) return [ns];
  return [];
}

function legacyFallbackLabels(row: Pick<Row, 'key' | 'group'>, repoMap?: ReadonlyMap<string, string>): string[] {
  const groupSlug = row.group?.trim() ? slugifyLabelSegment(row.group) : undefined;
  if (groupSlug) return [groupSlug];
  const repo = repoScopeOf(row.key);
  if (repo) {
    const base = repoMap?.get(repo) ?? slugifyLabelSegment(shortRepoName(repo));
    if (!base) return [];
    if (isRepoRoutineKey(row.key)) return [`${base}/routines`];
    if (row.key.startsWith('github:')) return [`${base}/reviews`];
    if (row.key.startsWith('impl:') || row.key.startsWith('dependabot-alert:')) return [`${base}/issues`];
    return [base];
  }
  return extensionFallbackLabels(row.key);
}

/** Effective normalized label paths for a row, falling back cleanly for legacy sessions without `labels`. */
export function effectiveLabelsOf(row: Pick<Row, 'key' | 'group' | 'labels'>, repoMap?: ReadonlyMap<string, string>): string[] {
  if (row.labels !== undefined) {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of row.labels) {
      const p = normalizeLabelPath(item.path);
      if (p && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  }
  return legacyFallbackLabels(row, repoMap);
}

/** Sorted distinct effective label paths across a set of rows (including legacy fallbacks, for `+ label` suggestions). */
export function allLabelsOf(rows: readonly Pick<Row, 'key' | 'group' | 'labels'>[]): string[] {
  const repoMap = repoSegmentMap(rows);
  const set = new Set<string>();
  for (const r of rows) {
    for (const p of effectiveLabelsOf(r, repoMap)) set.add(p);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/** Sorted distinct catalog-stored label paths (and ancestor scope prefixes) from `row.labels`, excluding un-indexed fallbacks. */
export function storedLabelsOf(rows: readonly Pick<Row, 'labels'>[]): string[] {
  const set = new Set<string>();
  for (const r of rows) {
    for (const item of r.labels ?? []) {
      const p = normalizeLabelPath(item.path);
      if (!p) continue;
      const parts = p.split('/');
      for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join('/'));
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/** Active non-pinned sessions that have zero effective labels and are candidates for triage. */
export function untaggedRowsOf(rows: readonly Row[]): Row[] {
  const repoMap = repoSegmentMap(rows);
  return rows.filter((r) => r.state !== 'archived' && !r.pinned && effectiveLabelsOf(r, repoMap).length === 0);
}

/** Ungrouped, unlabeled, unpinned, non-standing idle threads older than 24 hours that may need organizing. */
export function staleOrganizableRows(rows: Row[], now: number): Row[] {
  const repoMap = repoSegmentMap(rows);
  return rows.filter((r) => {
    if (r.group?.trim() || r.pinned || isStandingKey(r.key)) return false;
    if (r.state === 'running' || r.state === 'archived' || r.pendingAsks > 0) return false;
    if (effectiveLabelsOf(r, repoMap).length > 0) return false;
    return now - activityMs(r) > STALE_IDLE_MS;
  });
}

/** Counts stale unorganized idle threads older than 24 hours. */
export function staleOrganizableCount(rows: Row[], now: number): number {
  return staleOrganizableRows(rows, now).length;
}

/** Returns a sanitized http(s) URL string, or undefined for invalid or non-HTTP schemes. */
export function safeHttpUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/** Sorted distinct custom group names present in the session list. */
export function customGroupsOf(rows: Row[]): string[] {
  const groups = new Set<string>();
  for (const r of rows) {
    const g = r.group?.trim();
    if (g) groups.add(g);
  }
  return [...groups].sort((a, b) => a.localeCompare(b));
}

function statusRank(r: Pick<Row, 'pendingAsks' | 'state' | 'failures'>): number {
  if (r.pendingAsks > 0) return 0;
  if (r.state === 'running') return 1;
  if (r.failures.length > 0) return 2;
  return 3;
}

/** Sorts rows by the active inbox sort mode while keeping pinned/routine leads anchored first. */
export function sortRows(
  rows: readonly Row[],
  mode: SortMode = 'activity',
  labelOf: (r: Row) => string = (r) => r.title ?? r.key,
  isPinnedLead: (r: Row) => boolean = (r) => Boolean(r.pinned),
): Row[] {
  return [...rows].sort((a, b) => {
    const pinDiff = Number(isPinnedLead(b)) - Number(isPinnedLead(a));
    if (pinDiff !== 0) return pinDiff;
    if (mode === 'title') return labelOf(a).localeCompare(labelOf(b)) || activityMs(b) - activityMs(a);
    if (mode === 'needs') {
      const rankDiff = statusRank(a) - statusRank(b);
      if (rankDiff !== 0) return rankDiff;
    }
    return activityMs(b) - activityMs(a);
  });
}

function formatSubLayerName(segment: string, hasBothMockupsAndDocs: boolean): string {
  if (segment === 'prs') return 'Pull requests';
  if (segment === 'issues') return 'Issues';
  if (segment === 'reviews') return 'Reviews';
  if (segment === 'mockups') return hasBothMockupsAndDocs ? 'Mockups' : 'Mockups & Docs';
  if (segment === 'docs') return hasBothMockupsAndDocs ? 'Docs' : 'Mockups & Docs';
  if (segment === 'ops') return 'Ops';
  if (segment === 'chats') return 'Chats';
  if (segment === 'general') return 'General';
  const words = segment.replace(/[-_.]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : segment;
}

const subLayerRank = (segment: string): number => SUB_ORDER[segment] ?? 50;

/** Quiet single right-aligned cue for a compact session row (multi-scope indicator, deliverable ref, or scope). */
export function rowCueOf(
  row: Pick<Row, 'key' | 'group' | 'labels' | 'expectedDeliverables'>,
  statusLine: string,
  scopeId?: string,
): string | undefined {
  const labels = effectiveLabelsOf(row);
  const scopes = [...new Set(labels.map((p) => p.split('/')[0]!))];
  if (scopes.length > 1) {
    if (scopeId && scopeId !== UNTAGGED_ID) {
      const others = scopes.filter((s) => s !== scopeId);
      if (others.length === 1) return `+ ${others[0]}`;
      if (others.length > 1) return `+${others.length}`;
    }
    return `+${scopes.length - 1}`;
  }
  if (/\d+ of \d+|All delivered|All PRs|PR merged|PR closed/i.test(statusLine)) return undefined;
  const delivs = row.expectedDeliverables ?? [];
  if (delivs.length === 1) {
    if (row.key.startsWith('github:') && delivs[0]!.kind === 'github.pr') return undefined;
    return formatDeliverableRef(delivs[0]!);
  }
  if (delivs.length > 1) {
    const p = deliverableProgress(row)!;
    const allPr = delivs.every((d) => d.kind === 'github.pr');
    return allPr ? `${p.done}/${p.total} PRs` : `${p.done}/${p.total} delivered`;
  }
  if (!scopeId && scopes.length === 1) return scopes[0];
  return undefined;
}

type ScopeDraft = {
  allByKey: Map<string, Row>;
  routinesByKey: Map<string, Row>;
  directByKey: Map<string, Row>;
  subs: Map<string, Map<string, Row>>;
};

function ensureScope(map: Map<string, ScopeDraft>, id: string): ScopeDraft {
  let draft = map.get(id);
  if (!draft) {
    draft = { allByKey: new Map(), routinesByKey: new Map(), directByKey: new Map(), subs: new Map() };
    map.set(id, draft);
  }
  return draft;
}

function addLabelToDraft(draft: ScopeDraft, row: Row, subSegment: string | undefined) {
  draft.allByKey.set(row.key, row);
  if (subSegment === 'routines' || isRepoRoutineKey(row.key)) {
    draft.routinesByKey.set(row.key, row);
    return;
  }
  if (!subSegment) {
    draft.directByKey.set(row.key, row);
    return;
  }
  const bucket = draft.subs.get(subSegment) ?? draft.subs.set(subSegment, new Map()).get(subSegment)!;
  bucket.set(row.key, row);
}

function finalizeScope(id: string, draft: ScopeDraft, sortMode: SortMode, labelOf: (r: Row) => string): ScopeFolder {
  const isUntagged = id === UNTAGGED_ID;
  const allRows = sortRows([...draft.allByKey.values()], sortMode, labelOf, (r) => draft.routinesByKey.has(r.key) || Boolean(r.pinned));
  const pinnedRoutines = sortRows([...draft.routinesByKey.values()], sortMode, labelOf, () => true);
  const pureDirect = [...draft.directByKey.values()].filter((r) => !draft.routinesByKey.has(r.key));
  const hasSubBuckets = draft.subs.size > 0;
  if (!isUntagged && hasSubBuckets && pureDirect.length > 0) {
    const gen = draft.subs.get('general') ?? draft.subs.set('general', new Map()).get('general')!;
    for (const r of pureDirect) gen.set(r.key, r);
  }
  const hasBoth = draft.subs.has('mockups') && draft.subs.has('docs');
  const subLayers: SubLayer[] = [...draft.subs.entries()]
    .map(([segment, byKey]) => {
      const rows = sortRows([...byKey.values()], sortMode, labelOf, (r) => Boolean(r.pinned));
      return {
        id: `${id}/${segment}`,
        segment,
        name: formatSubLayerName(segment, hasBoth),
        rows,
        hasNeeds: rows.some(needsAttention),
      };
    })
    .filter((s) => s.rows.length > 0)
    .sort((a, b) => subLayerRank(a.segment) - subLayerRank(b.segment) || a.segment.localeCompare(b.segment));

  const directRows = isUntagged || !hasSubBuckets
    ? sortRows(pureDirect, sortMode, labelOf, (r) => Boolean(r.pinned))
    : [];

  const isRepo = !isUntagged && (
    allRows.some((r) => Boolean(repoScopeOf(r.key)))
    || subLayers.some((s) => s.segment === 'prs' || s.segment === 'issues' || s.segment === 'reviews')
  );
  const lastActivityMs = allRows.reduce((max, r) => Math.max(max, activityMs(r)), 0);

  return {
    id,
    name: isUntagged ? OTHER_LABEL : id,
    isUntagged,
    isRepo,
    distinctCount: draft.allByKey.size,
    hasNeeds: allRows.some(needsAttention),
    hasRunning: allRows.some((r) => r.state === 'running'),
    lastActivityMs,
    pinnedRoutines,
    directRows,
    subLayers,
    allRows,
  };
}

function compareScopes(a: ScopeFolder, b: ScopeFolder, mode: SortMode): number {
  const otherDiff = Number(a.isUntagged) - Number(b.isUntagged);
  if (otherDiff !== 0) return otherDiff;
  if (mode === 'title') return a.name.localeCompare(b.name);
  if (mode === 'needs') {
    const needsDiff = Number(b.hasNeeds) - Number(a.hasNeeds);
    if (needsDiff !== 0) return needsDiff;
    const runDiff = Number(b.hasRunning) - Number(a.hasRunning);
    if (runDiff !== 0) return runDiff;
  }
  return b.lastActivityMs - a.lastActivityMs || a.name.localeCompare(b.name);
}

/** Organizes rows into top state bands (Pinned > Needs you > Running) and 2-layer collapsible scope folders. */
export function buildSessionTree(
  rows: readonly Row[],
  sortMode: SortMode = 'activity',
  labelOf: (r: Row) => string = (r) => r.title ?? r.key,
): SessionTree {
  const pinnedRaw: Row[] = [];
  const needsRaw: Row[] = [];
  const runningRaw: Row[] = [];
  const repoMap = repoSegmentMap(rows);
  const scopeDrafts = new Map<string, ScopeDraft>();
  const labelSet = new Set<string>();
  let untaggedCount = 0;

  for (const r of rows) {
    if (r.pinned) pinnedRaw.push(r);
    else if (needsAttention(r)) needsRaw.push(r);
    else if (r.state === 'running') runningRaw.push(r);

    const labels = effectiveLabelsOf(r, repoMap);
    if (labels.length === 0) {
      if (!r.pinned) {
        untaggedCount++;
        addLabelToDraft(ensureScope(scopeDrafts, UNTAGGED_ID), r, undefined);
      }
      continue;
    }
    for (const path of labels) {
      labelSet.add(path);
      const slash = path.indexOf('/');
      const scopeId = slash === -1 ? path : path.slice(0, slash);
      const subSeg = slash === -1 ? undefined : path.slice(slash + 1).split('/')[0];
      addLabelToDraft(ensureScope(scopeDrafts, scopeId), r, subSeg);
    }
  }

  const scopes = [...scopeDrafts.entries()]
    .map(([id, draft]) => finalizeScope(id, draft, sortMode, labelOf))
    .filter((s) => s.distinctCount > 0)
    .sort((a, b) => compareScopes(a, b, sortMode));

  return {
    pinned: sortRows(pinnedRaw, sortMode, labelOf, () => true),
    needs: sortRows(needsRaw, sortMode, labelOf, () => false),
    running: sortRows(runningRaw, sortMode, labelOf, () => false),
    scopes,
    untaggedCount,
    allLabels: [...labelSet].sort((a, b) => a.localeCompare(b)),
  };
}
