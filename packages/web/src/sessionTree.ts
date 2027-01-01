import type { SessionDeliverable } from './api.ts';
import { EXTENSIONS } from './extensions/index.ts';
import type { Row } from './sessions.ts';

export type SortMode = 'activity' | 'needs' | 'title';

export type ScopeFolder = {
  id: string;
  segment: string;
  name: string;
  depth: number;
  isUntagged: boolean;
  isRepo: boolean;
  distinctCount: number;
  hasNeeds: boolean;
  hasRunning: boolean;
  lastActivityMs: number;
  pinnedRoutines: Row[];
  directRows: Row[];
  children: ScopeFolder[];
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

const REPO_ROUTINE_PREFIXES = ['test-audit:', 'doc-audit:', 'code-hygiene:', 'dep-adopt:', 'maint:'] as const;
const ROUTINE_EXTENSION_PREFIXES = new Set(['briefing', 'inbox', 'news', 'watch']);
const EXTENSION_NAMESPACES = new Set([
  'automations', 'briefing', 'browser', 'computer-use', 'contracts', 'doctor', 'eval',
  'google', 'homelab', 'inbox', 'memory', 'mockups', 'news', 'playtest',
  'remarkable', 'research', 'sentry', 'sleeper', 'watch',
]);
const STANDING_PREFIXES = ['home:', 'briefing:', 'inbox:', 'news:', 'watch:', 'homelab:updates', ...REPO_ROUTINE_PREFIXES] as const;
const REPO_KEY_RE = /^(?:github|impl|test-audit|doc-audit|code-hygiene|dep-adopt|maint|dependabot-alert):([^/\s#:]+\/[^/\s#:]+)(?:[#:]|$)/;
const MOCKUP_REPO_RE = /^mockups:([^/\s:]+)\/([^/\s:]+)/;
const SENTRY_PROJECT_RE = /^sentry:([^#:/]+)#/i;
const SLEEPER_KEY_RE = /^sleeper:[^:]+:(\d+):[a-z-]+(?::|$)/;
const LEGACY_SLEEPER_GROUP_RE = /^sleeper(?:\s*[—–-]\s*week\s*\d+)?$/i;
const SEASON_OR_WEEK_RE = /^(?:season|week)-(\d+)$/;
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

const parseMs = (iso: string): number => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
};

const activityMs = (r: Pick<Row, 'lastActivity'>): number => parseMs(r.lastActivity);
const createdMs = (r: Pick<Row, 'createdAt'>): number => parseMs(r.createdAt);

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

type LabelRowInput = Pick<Row, 'key' | 'group' | 'labels'> & Partial<Pick<Row, 'createdAt' | 'lastActivity'>>;

function nflSeasonFromIso(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return undefined;
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  return d.getUTCMonth() < 4 ? year - 1 : year;
}

function sleeperFallbackLabel(row: Pick<Row, 'key'> & Partial<Pick<Row, 'createdAt' | 'lastActivity'>>): string | undefined {
  const m = SLEEPER_KEY_RE.exec(row.key);
  if (!m) return undefined;
  const week = Number(m[1]);
  const season = nflSeasonFromIso(row.createdAt || row.lastActivity);
  const parts = ['sleeper'];
  if (season !== undefined) parts.push(`season-${season}`);
  if (Number.isInteger(week) && week >= 1) parts.push(`week-${week}`);
  return parts.join('/');
}

function extensionFallbackLabels(row: Pick<Row, 'key'> & Partial<Pick<Row, 'createdAt' | 'lastActivity'>>): string[] {
  const { key } = row;
  if (key.startsWith('mockups:')) {
    const m = MOCKUP_REPO_RE.exec(key);
    const repo = m?.[2] ? slugifyLabelSegment(m[2]) : undefined;
    return [repo ? `mockups/${repo}` : 'mockups'];
  }
  if (key.startsWith('sentry:')) {
    const m = SENTRY_PROJECT_RE.exec(key);
    const project = m?.[1] ? slugifyLabelSegment(m[1]) : undefined;
    return [project ? `sentry/${project}` : 'sentry'];
  }
  const sleeper = sleeperFallbackLabel(row);
  if (sleeper) return [sleeper];
  if (key === 'homelab:updates' || key.startsWith('homelab:updates:')) return ['homelab/routines'];
  const colon = key.indexOf(':');
  if (colon <= 0) return [];
  const ns = key.slice(0, colon).toLowerCase();
  if (ROUTINE_EXTENSION_PREFIXES.has(ns)) return [`${ns}/routines`];
  if (EXTENSION_NAMESPACES.has(ns)) return [ns];
  return [];
}

function legacyFallbackLabels(row: Pick<Row, 'key' | 'group'> & Partial<Pick<Row, 'createdAt' | 'lastActivity'>>, repoMap?: ReadonlyMap<string, string>): string[] {
  const trimmedGroup = row.group?.trim() ?? '';
  const skipLegacySleeperGroup = Boolean(trimmedGroup) && SLEEPER_KEY_RE.test(row.key) && LEGACY_SLEEPER_GROUP_RE.test(trimmedGroup);
  const groupSlug = trimmedGroup && !skipLegacySleeperGroup ? slugifyLabelSegment(trimmedGroup) : undefined;
  if (groupSlug) return [groupSlug];
  const repo = repoScopeOf(row.key);
  if (repo) {
    const base = repoMap?.get(repo) ?? slugifyLabelSegment(shortRepoName(repo));
    if (!base) return [];
    if (isRepoRoutineKey(row.key)) return [`github/${base}/routines`];
    if (row.key.startsWith('github:')) return [`github/${base}/reviews`];
    if (row.key.startsWith('impl:') || row.key.startsWith('dependabot-alert:')) return [`github/${base}/issues`];
    return [`github/${base}`];
  }
  return extensionFallbackLabels(row);
}

/** Effective normalized label paths for a row, falling back cleanly for legacy sessions without `labels`. */
export function effectiveLabelsOf(row: LabelRowInput, repoMap?: ReadonlyMap<string, string>): string[] {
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
export function allLabelsOf(rows: readonly LabelRowInput[]): string[] {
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
    if (mode === 'title') return labelOf(a).localeCompare(labelOf(b)) || activityMs(b) - activityMs(a) || a.key.localeCompare(b.key);
    if (mode === 'needs') {
      const rankDiff = statusRank(a) - statusRank(b);
      if (rankDiff !== 0) return rankDiff;
    }
    return activityMs(b) - activityMs(a) || a.key.localeCompare(b.key);
  });
}

/** Stably orders running rows by creation time (newest first) or title, ignoring live `lastActivity` churn. */
export function sortRunningRows(
  rows: readonly Row[],
  mode: SortMode = 'activity',
  labelOf: (r: Row) => string = (r) => r.title ?? r.key,
): Row[] {
  return [...rows].sort((a, b) => {
    if (mode === 'title') return labelOf(a).localeCompare(labelOf(b)) || createdMs(b) - createdMs(a) || a.key.localeCompare(b.key);
    return createdMs(b) - createdMs(a) || a.key.localeCompare(b.key);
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

function labelUnit(path: string): string {
  const parts = path.split('/');
  return parts[0] === 'github' && parts[1] ? parts[1] : parts[0]!;
}

function multiUnitCue(units: readonly string[], scopeId?: string): string {
  if (scopeId && scopeId !== UNTAGGED_ID) {
    const currentUnit = labelUnit(scopeId);
    if (units.includes(currentUnit)) {
      const others = units.filter((u) => u !== currentUnit);
      if (others.length === 1) return `+ ${others[0]}`;
      if (others.length > 1) return `+${others.length}`;
    }
  }
  return `+${units.length - 1}`;
}

/** Quiet single right-aligned cue for a compact session row (multi-scope indicator, deliverable ref, or scope). */
export function rowCueOf(
  row: Pick<Row, 'key' | 'group' | 'labels' | 'expectedDeliverables'>,
  statusLine: string,
  scopeId?: string,
): string | undefined {
  const labels = effectiveLabelsOf(row);
  const units = [...new Set(labels.map(labelUnit))];
  if (units.length > 1) return multiUnitCue(units, scopeId);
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
  if (!scopeId && units.length === 1) return units[0];
  return undefined;
}

type ScopeDraft = {
  id: string;
  segment: string;
  depth: number;
  parentId?: string;
  allByKey: Map<string, Row>;
  routinesByKey: Map<string, Row>;
  directByKey: Map<string, Row>;
  children: Map<string, ScopeDraft>;
};

function ensureDraft(
  map: Map<string, ScopeDraft>,
  id: string,
  segment: string,
  depth: number,
  parentId?: string,
): ScopeDraft {
  let draft = map.get(segment);
  if (!draft) {
    draft = {
      id,
      segment,
      depth,
      ...(parentId !== undefined && { parentId }),
      allByKey: new Map(),
      routinesByKey: new Map(),
      directByKey: new Map(),
      children: new Map(),
    };
    map.set(segment, draft);
  }
  return draft;
}

function isRepoCandidateNode(draft: ScopeDraft): boolean {
  return draft.parentId === 'github'
    || (draft.depth === 0 && draft.id !== 'github' && draft.id !== UNTAGGED_ID);
}

function insertLabelPath(roots: Map<string, ScopeDraft>, segments: readonly string[], row: Row) {
  let map = roots;
  let parent: ScopeDraft | undefined;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === 'routines' && parent) {
      parent.routinesByKey.set(row.key, row);
      return;
    }
    const id = parent ? `${parent.id}/${seg}` : seg;
    const draft = ensureDraft(map, id, seg, i, parent?.id);
    draft.allByKey.set(row.key, row);
    if (isRepoRoutineKey(row.key) && isRepoCandidateNode(draft)) {
      draft.routinesByKey.set(row.key, row);
      return;
    }
    if (i === segments.length - 1) {
      draft.directByKey.set(row.key, row);
      return;
    }
    parent = draft;
    map = draft.children;
  }
}

function formatNodeName(draft: ScopeDraft, siblingHasBoth: boolean): string {
  if (draft.id === UNTAGGED_ID) return OTHER_LABEL;
  if (draft.depth === 0) return draft.id;
  if (draft.parentId === 'github' || draft.parentId === 'mockups' || draft.parentId === 'sentry') {
    return draft.segment === 'general' ? 'General' : draft.segment;
  }
  return formatSubLayerName(draft.segment, siblingHasBoth);
}

function isRepoNode(draft: ScopeDraft, allRows: readonly Row[], children: readonly ScopeFolder[]): boolean {
  if (draft.id === UNTAGGED_ID || (draft.depth === 0 && draft.id === 'github')) return false;
  if (draft.parentId === 'github') return draft.segment !== 'general';
  if (draft.parentId === 'mockups') {
    return draft.segment !== 'general' && allRows.some((r) => MOCKUP_REPO_RE.test(r.key) || Boolean(repoScopeOf(r.key)));
  }
  if (draft.depth === 0) {
    return !EXTENSION_NAMESPACES.has(draft.id) && (
      allRows.some((r) => Boolean(repoScopeOf(r.key)))
      || children.some((c) => c.segment === 'prs' || c.segment === 'issues' || c.segment === 'reviews')
    );
  }
  return false;
}

function compareNumericChildren(a: ScopeFolder, b: ScopeFolder, mode: SortMode): number {
  const genDiff = Number(a.segment === 'general') - Number(b.segment === 'general');
  if (genDiff !== 0) return genDiff;
  if (mode === 'needs') {
    const needsDiff = Number(b.hasNeeds) - Number(a.hasNeeds) || Number(b.hasRunning) - Number(a.hasRunning);
    if (needsDiff !== 0) return needsDiff;
  }
  const ma = SEASON_OR_WEEK_RE.exec(a.segment);
  const mb = SEASON_OR_WEEK_RE.exec(b.segment);
  if (ma && mb) {
    const diff = Number(ma[1]) - Number(mb[1]);
    return mode === 'title' ? diff : -diff;
  }
  return compareScopes(a, b, mode);
}

function compareChildren(parentId: string | undefined, a: ScopeFolder, b: ScopeFolder, mode: SortMode): number {
  if (parentId === undefined) return compareScopes(a, b, mode);
  if (parentId === 'github' || parentId === 'mockups' || parentId === 'sentry') {
    const genDiff = Number(a.segment === 'general') - Number(b.segment === 'general');
    return genDiff !== 0 ? genDiff : compareScopes(a, b, mode);
  }
  if (parentId === 'sleeper' || parentId.startsWith('sleeper/season-')) {
    return compareNumericChildren(a, b, mode);
  }
  return subLayerRank(a.segment) - subLayerRank(b.segment) || a.segment.localeCompare(b.segment);
}

function finalizeScope(draft: ScopeDraft, sortMode: SortMode, labelOf: (r: Row) => string, siblingHasBoth = false): ScopeFolder {
  const isUntagged = draft.id === UNTAGGED_ID;
  const allRows = sortRows([...draft.allByKey.values()], sortMode, labelOf, (r) => draft.routinesByKey.has(r.key) || Boolean(r.pinned));
  const pinnedRoutines = sortRows([...draft.routinesByKey.values()], sortMode, labelOf, () => true);
  const pureDirect = [...draft.directByKey.values()].filter((r) => !draft.routinesByKey.has(r.key));
  const hasChildren = draft.children.size > 0;
  if (!isUntagged && hasChildren && pureDirect.length > 0) {
    const gen = ensureDraft(draft.children, `${draft.id}/general`, 'general', draft.depth + 1, draft.id);
    for (const r of pureDirect) {
      gen.allByKey.set(r.key, r);
      gen.directByKey.set(r.key, r);
    }
  }
  const hasBoth = draft.children.has('mockups') && draft.children.has('docs');
  const children = [...draft.children.values()]
    .map((child) => finalizeScope(child, sortMode, labelOf, hasBoth))
    .filter((c) => c.distinctCount > 0)
    .sort((a, b) => compareChildren(draft.id, a, b, sortMode));

  const directRows = isUntagged || !hasChildren
    ? sortRows(pureDirect, sortMode, labelOf, (r) => Boolean(r.pinned))
    : [];
  const lastActivityMs = allRows.reduce((max, r) => Math.max(max, activityMs(r)), 0);

  return {
    id: draft.id,
    segment: draft.segment,
    name: formatNodeName(draft, siblingHasBoth),
    depth: draft.depth,
    isUntagged,
    isRepo: isRepoNode(draft, allRows, children),
    distinctCount: draft.allByKey.size,
    hasNeeds: allRows.some(needsAttention),
    hasRunning: allRows.some((r) => r.state === 'running'),
    lastActivityMs,
    pinnedRoutines,
    directRows,
    children,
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

/** Organizes rows into top state bands (Pinned > Needs you > Running) and recursive collapsible label folders. */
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
        insertLabelPath(scopeDrafts, [UNTAGGED_ID], r);
      }
      continue;
    }
    for (const path of labels) {
      labelSet.add(path);
      insertLabelPath(scopeDrafts, path.split('/'), r);
    }
  }

  const scopes = [...scopeDrafts.values()]
    .map((draft) => finalizeScope(draft, sortMode, labelOf))
    .filter((s) => s.distinctCount > 0)
    .sort((a, b) => compareChildren(undefined, a, b, sortMode));

  return {
    pinned: sortRows(pinnedRaw, sortMode, labelOf, () => true),
    needs: sortRows(needsRaw, sortMode, labelOf, () => false),
    running: sortRunningRows(runningRaw, sortMode, labelOf),
    scopes,
    untaggedCount,
    allLabels: [...labelSet].sort((a, b) => a.localeCompare(b)),
  };
}
