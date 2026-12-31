import { EXTENSIONS } from './extensions/index.ts';
import type { Row } from './sessions.ts';

export type BranchKind = 'custom' | 'repo' | 'standing' | 'chats';

export type TreeBranch = {
  id: string;
  name: string;
  kind: BranchKind;
  rows: Row[];
};

export type SessionTree = {
  pinned: Row[];
  needs: Row[];
  running: Row[];
  branches: TreeBranch[];
};

const REPO_ROUTINE_PREFIXES = ['test-audit:', 'doc-audit:', 'code-hygiene:', 'maint:'] as const;
const STANDING_PREFIXES = ['home:', 'briefing:', 'inbox:', 'news:', 'homelab:updates', ...REPO_ROUTINE_PREFIXES] as const;
const REPO_KEY_RE = /^(?:github|impl|test-audit|doc-audit|code-hygiene|maint|dependabot-alert):([^/\s#:]+\/[^/\s#:]+)(?:[#:]|$)/;
const STALE_IDLE_MS = 24 * 3_600_000;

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

const maxActivityMs = (rows: Row[]): number => rows.reduce((best, r) => Math.max(best, activityMs(r)), 0);

const byActivityDesc = (a: Row, b: Row): number => activityMs(b) - activityMs(a);

const byBranchActivityDesc = (a: TreeBranch, b: TreeBranch): number =>
  maxActivityMs(b.rows) - maxActivityMs(a.rows) || a.name.localeCompare(b.name);

const needsAttention = (r: Row): boolean => r.pendingAsks > 0 || r.failures.length > 0;

/** Counts delivered vs total expected deliverables; returns undefined when none are expected. */
export function deliverableProgress(r: Pick<Row, 'expectedDeliverables'>): { done: number; total: number } | undefined {
  const list = r.expectedDeliverables;
  if (!list?.length) return undefined;
  let done = 0;
  for (const item of list) {
    if (item.deliveredAt) done++;
  }
  return { done, total: list.length };
}

/** Crisp single-fact subtitle for rows with expected deliverables. */
export function deliverableLine(r: Pick<Row, 'expectedDeliverables'>): string | undefined {
  const p = deliverableProgress(r);
  if (!p) return undefined;
  return p.done >= p.total ? 'All delivered' : `${p.done} of ${p.total} delivered`;
}

/** Rows inside a branch that can safely be bulk-archived (sparing pinned and routine threads). */
export function archivableInBranch(rows: Row[]): Row[] {
  return rows.filter((r) => r.state !== 'running' && r.state !== 'archived' && !r.pinned && !isStandingKey(r.key) && r.pendingAsks === 0);
}

/** Ungrouped, unpinned, non-standing idle threads older than 24 hours that may need organizing. */
export function staleOrganizableRows(rows: Row[], now: number): Row[] {
  return rows.filter((r) => {
    if (r.group?.trim() || r.pinned || isStandingKey(r.key)) return false;
    if (r.state === 'running' || r.state === 'archived' || r.pendingAsks > 0) return false;
    return now - activityMs(r) > STALE_IDLE_MS;
  });
}

/** Counts ungrouped, unpinned, non-standing idle threads older than 24 hours that may need organizing. */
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

function repoDisplayNames(scopes: string[]): Map<string, string> {
  const shortCounts = new Map<string, number>();
  for (const s of scopes) {
    const short = shortRepoName(s);
    shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1);
  }
  const names = new Map<string, string>();
  for (const s of scopes) {
    const short = shortRepoName(s);
    names.set(s, (shortCounts.get(short) ?? 0) > 1 ? s : short);
  }
  return names;
}

function bucketBranchRows(rows: Row[]): TreeBranch[] {
  const customMap = new Map<string, Row[]>();
  const repoMap = new Map<string, Row[]>();
  const standing: Row[] = [];
  const chats: Row[] = [];

  for (const r of rows) {
    const groupName = r.group?.trim();
    if (groupName) {
      (customMap.get(groupName) ?? customMap.set(groupName, []).get(groupName)!).push(r);
      continue;
    }
    const repo = repoScopeOf(r.key);
    if (repo) {
      (repoMap.get(repo) ?? repoMap.set(repo, []).get(repo)!).push(r);
      continue;
    }
    if (isStandingKey(r.key)) standing.push(r);
    else chats.push(r);
  }

  const customBranches: TreeBranch[] = [...customMap.entries()]
    .map(([name, items]) => ({ id: `custom:${name}`, name, kind: 'custom' as const, rows: items }))
    .sort(byBranchActivityDesc);

  const byRepoOrder = (a: Row, b: Row) => Number(isRepoRoutineKey(b.key)) - Number(isRepoRoutineKey(a.key)) || byActivityDesc(a, b);
  const displayNames = repoDisplayNames([...repoMap.keys()]);
  const repoBranches: TreeBranch[] = [...repoMap.entries()]
    .map(([full, items]) => ({ id: `repo:${full}`, name: displayNames.get(full) ?? full, kind: 'repo' as const, rows: [...items].sort(byRepoOrder) }))
    .sort(byBranchActivityDesc);

  return [
    ...customBranches,
    ...repoBranches,
    ...(standing.length ? [{ id: 'standing', name: 'Routines', kind: 'standing' as const, rows: standing }] : []),
    ...(chats.length ? [{ id: 'chats', name: 'Chats', kind: 'chats' as const, rows: chats }] : []),
  ];
}

/** Organizes active rows into priority buckets (Pinned, Needs you, Running) and collapsible tree branches. */
export function buildSessionTree(rows: Row[]): SessionTree {
  const pinned: Row[] = [];
  const needs: Row[] = [];
  const running: Row[] = [];
  const rest: Row[] = [];

  for (const r of rows) {
    if (r.pinned) pinned.push(r);
    else if (needsAttention(r)) needs.push(r);
    else if (r.state === 'running') running.push(r);
    else rest.push(r);
  }

  pinned.sort(byActivityDesc);
  return { pinned, needs, running, branches: bucketBranchRows(rest) };
}
