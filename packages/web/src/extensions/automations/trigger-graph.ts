import type { EventTriggerDef, AutomationItem } from './api.ts';

const UPPER_WORDS = new Set(['pr', 'ci', 'ui', 'api', 'id', 'sdlc', 'qa']);

export function humanizeSlug(slug: string): string {
  const words = slug.split(/[-_]+/).filter(Boolean);
  return words.map((w, i) => {
    const lower = w.toLowerCase();
    if (UPPER_WORDS.has(lower)) return lower.toUpperCase();
    return i === 0 ? lower[0]!.toUpperCase() + lower.slice(1) : lower;
  }).join(' ');
}

export function splitNamespace(id: string): { groupKey: string; groupLabel: string; shortSlug: string; title: string } {
  const slash = id.indexOf('/');
  if (slash <= 0) return { groupKey: 'other', groupLabel: 'Other', shortSlug: id, title: humanizeSlug(id) };
  const prefix = id.slice(0, slash).toLowerCase();
  const rest = id.slice(slash + 1);
  return {
    groupKey: prefix,
    groupLabel: humanizeSlug(prefix),
    shortSlug: rest,
    title: humanizeSlug(rest),
  };
}

export function matchChips(match?: EventTriggerDef['match'], notMatch?: EventTriggerDef['notMatch']): Array<{ key: string; text: string; exclude: boolean }> {
  const include = match ? Object.entries(match).map(([k, v]) => ({ key: `in:${k}`, text: `${k}=${Array.isArray(v) ? v.join('|') : String(v)}`, exclude: false })) : [];
  const exclude = notMatch ? Object.entries(notMatch).map(([k, v]) => ({ key: `ex:${k}`, text: `${k}!=${Array.isArray(v) ? v.join('|') : String(v)}`, exclude: true })) : [];
  return [...include, ...exclude];
}

const EVENT_LABELS: Record<string, string> = {
  'artifact.approved': 'Artifact approved',
  'artifact.delivered': 'Artifact delivered',
  'github.dependabot_alert.*': 'Dependabot alert',
  'github.issue_comment': 'Issue or PR comment',
  'github.issue.labeled': 'Issue labeled',
  'github.pr.checks_completed': 'PR checks completed',
  'github.pr.labeled': 'PR labeled',
  'github.pr.review_submitted': 'PR review submitted',
  'github.pr.synchronize': 'PR commits pushed',
  'remarkable.document.changed': 'Notebook changed',
};

const BRAND_WORDS: Record<string, string> = {
  github: 'GitHub',
  remarkable: 'reMarkable',
};

/** Plain-English label for a dot-delimited trigger event ID. */
export function humanizeEvent(event: string): string {
  if (EVENT_LABELS[event]) return EVENT_LABELS[event]!;
  return event
    .replace(/\.\*$/, '')
    .split(/[._-]+/)
    .filter(Boolean)
    .map((w, i) => {
      const lower = w.toLowerCase();
      if (Object.hasOwn(BRAND_WORDS, lower)) return BRAND_WORDS[lower]!;
      if (UPPER_WORDS.has(lower)) return lower.toUpperCase();
      return i === 0 ? lower[0]!.toUpperCase() + lower.slice(1) : lower;
    })
    .join(' ');
}

const EXACT_CHIP_LABELS: Record<string, string> = {
  'isPr=true': 'PR',
  'isPr=false': 'issue',
  'conclusion=failure': 'CI failed',
  'conclusion=success': 'CI passed',
  'state=changes_requested': 'changes requested',
  'state=approved': 'approved',
  'state=open': 'open',
  'author=dependabot[bot]': 'dependabot',
  'prAuthor=dependabot[bot]': 'dependabot',
  'author!=dependabot[bot]': 'not dependabot',
  'prAuthor!=dependabot[bot]': 'not dependabot',
};

/** Concise human-readable text for a match/notMatch filter chip on graph cards. */
export function humanizeChip(chip: { text: string; exclude: boolean }): string {
  if (EXACT_CHIP_LABELS[chip.text]) return EXACT_CHIP_LABELS[chip.text]!;
  const sep = chip.exclude ? '!=' : '=';
  const idx = chip.text.indexOf(sep);
  if (idx <= 0) return chip.text;
  const key = chip.text.slice(0, idx);
  const val = chip.text.slice(idx + sep.length);
  if (key === 'command' || key === 'label') return chip.exclude ? `not ${val}` : val;
  const label = key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return chip.exclude ? `not ${label}: ${val}` : `${label}: ${val}`;
}

function parseFilterValue(raw: string, prior?: string | number | boolean | string[]): string | number | boolean | string[] {
  if (typeof prior === 'number' && String(prior) === raw) return prior;
  if (raw.includes('|')) return raw.split('|').map((s) => s.trim()).filter(Boolean);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw;
}

/** Parses comma-separated `key=value` / `key!=value` filter pairs (supporting `a|b` arrays, booleans, and preserving unchanged numeric values). */
export function parseMatchFilters(
  raw: string,
  existing?: { match?: EventTriggerDef['match']; notMatch?: EventTriggerDef['notMatch'] },
): {
  match?: Record<string, string | number | boolean | string[]>;
  notMatch?: Record<string, string | number | boolean | string[]>;
} {
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return {};
  const match: Record<string, string | number | boolean | string[]> = {};
  const notMatch: Record<string, string | number | boolean | string[]> = {};
  for (const pair of parts) {
    const neq = pair.indexOf('!=');
    const eq = pair.indexOf('=');
    const isExclude = neq > 0 && (eq < 0 || neq < eq);
    const sep = isExclude ? neq : eq;
    const key = sep > 0 ? pair.slice(0, sep).trim() : '';
    const val = sep > 0 ? pair.slice(sep + (isExclude ? 2 : 1)).trim() : '';
    if (!key || !val) throw new Error(`Invalid match "${pair}"; expected key=value or key!=value`);
    const prior = isExclude ? existing?.notMatch?.[key] : existing?.match?.[key];
    (isExclude ? notMatch : match)[key] = parseFilterValue(val, prior);
  }
  return {
    ...(Object.keys(match).length > 0 && { match }),
    ...(Object.keys(notMatch).length > 0 && { notMatch }),
  };
}

/** Formats `match` and `notMatch` back into comma-separated `key=value, key!=value` form. */
export function formatMatchFilters(match?: EventTriggerDef['match'], notMatch?: EventTriggerDef['notMatch']): string {
  return matchChips(match, notMatch).map((c) => c.text).join(', ');
}

/** Parses comma-separated `key=value` action parameters into a typed map. */
export function parseActionParams(raw: string): Record<string, string | number | boolean> | undefined {
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const pair of parts) {
    const eq = pair.indexOf('=');
    const k = eq > 0 ? pair.slice(0, eq).trim() : '';
    const v = eq > 0 ? pair.slice(eq + 1).trim() : '';
    if (!k || !v) throw new Error(`Invalid param "${pair}"; expected key=value`);
    out[k] = v === 'true' ? true : v === 'false' ? false : v;
  }
  return out;
}

/** Formats action parameters back into comma-separated `key=value` form. */
export function formatActionParams(params?: Record<string, string | number | boolean>): string {
  return params ? Object.entries(params).map(([k, v]) => `${k}=${String(v)}`).join(', ') : '';
}

/** Compact relative age for a recent ISO timestamp (e.g. `12m ago`, `3h ago`, `2d ago`). */
export function relativeAge(iso: string | null, nowMs: number): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return undefined;
  const sec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

/** Peak active round counter across a trigger's round buckets, or undefined when none are active. */
export function peakRound(s: AutomationItem): { count: number; max?: number; capped: boolean } | undefined {
  const counts = (s.rounds ?? []).map((r) => r.count).filter((c) => c > 0);
  if (!counts.length) return undefined;
  const count = Math.max(...counts);
  const max = s.on?.when?.maxRounds;
  return { count, max, capped: max !== undefined && count >= max };
}

export type EventNodeModel = {
  id: string;
  event: string;
  triggerIds: string[];
  width: number;
  height: number;
};

export type TriggerNodeModel = {
  id: string;
  schedule: AutomationItem;
  title: string;
  namespace?: string;
  chips: Array<{ key: string; text: string; exclude: boolean }>;
  paused: boolean;
  round?: { count: number; max?: number; capped: boolean };
  width: number;
  height: number;
};

export type TargetNodeModel = {
  id: string;
  kind: 'workflow' | 'session' | 'action';
  label: string;
  subtitle: string;
  triggerIds: string[];
  width: number;
  height: number;
};

export type TriggerGraphEdge = {
  id: string;
  source: string;
  target: string;
  triggerId: string;
};

export type TriggerGraphModel = {
  events: EventNodeModel[];
  triggers: TriggerNodeModel[];
  targets: TargetNodeModel[];
  edges: TriggerGraphEdge[];
};

function targetBucket(s: AutomationItem): { id: string; kind: 'workflow' | 'session' | 'action'; label: string; subtitle: string } {
  if (s.action) return { id: `target:action:${s.action}`, kind: 'action', label: s.action, subtitle: 'Action' };
  if (s.workflow) return { id: `target:workflow:${s.workflow}`, kind: 'workflow', label: s.workflow, subtitle: 'Workflow' };
  const key = (s.sessionKey ?? '').trim();
  if (key === '{{linkedSession}}') return { id: 'target:session:linked', kind: 'session', label: 'Linked session', subtitle: '{{linkedSession}}' };
  if (key === '{{session}}') return { id: 'target:session:same', kind: 'session', label: 'Same session', subtitle: '{{session}}' };
  const colon = key.indexOf(':');
  if (colon > 0 && key.includes('{{')) {
    const prefix = key.slice(0, colon);
    return { id: `target:session:${prefix}:*`, kind: 'session', label: `${prefix}:*`, subtitle: s.agent ? `Agent · ${s.agent}` : 'Session' };
  }
  return { id: `target:session:${key}`, kind: 'session', label: key, subtitle: s.agent ? `Agent · ${s.agent}` : 'Session' };
}

const EVENT_WIDTH = 228;
const EVENT_HEIGHT = 68;
const TRIGGER_WIDTH = 280;
const TARGET_WIDTH = 216;
const TARGET_HEIGHT = 68;

function triggerHeight(chips: number, hasMeta: boolean): number {
  const hasChips = chips > 0;
  return 54 + (hasMeta ? 22 : 0) + (hasChips ? 24 : 0);
}

/** Derives a generic 3-layer Event -> Trigger -> Target graph purely from configured event triggers. */
export function buildTriggerGraph(items: AutomationItem[]): TriggerGraphModel {
  const sorted = items.filter((s) => Boolean(s.on)).toSorted((a, b) => a.id.localeCompare(b.id));
  const eventMap = new Map<string, EventNodeModel>();
  const targetMap = new Map<string, TargetNodeModel>();
  const triggers: TriggerNodeModel[] = [];
  const edges: TriggerGraphEdge[] = [];

  for (const s of sorted) {
    const on = s.on!;
    const trigNodeId = `trigger:${s.id}`;
    const eventNodeId = `event:${on.event}`;
    const ev = eventMap.get(eventNodeId) ?? { id: eventNodeId, event: on.event, triggerIds: [], width: EVENT_WIDTH, height: EVENT_HEIGHT };
    ev.triggerIds.push(s.id);
    eventMap.set(eventNodeId, ev);

    const ns = splitNamespace(s.id);
    const chips = matchChips(on.match, on.notMatch);
    const round = peakRound(s);
    const hasMeta = Boolean(s.enabled === false || s.trust || on.when?.maxRounds || on.when?.sessionExists || round);
    triggers.push({
      id: trigNodeId,
      schedule: s,
      title: ns.title,
      namespace: ns.groupKey === 'other' ? undefined : ns.groupLabel,
      chips,
      paused: s.enabled === false,
      round,
      width: TRIGGER_WIDTH,
      height: triggerHeight(chips.length, hasMeta),
    });

    const bucket = targetBucket(s);
    const target = targetMap.get(bucket.id) ?? { ...bucket, triggerIds: [], width: TARGET_WIDTH, height: TARGET_HEIGHT };
    target.triggerIds.push(s.id);
    targetMap.set(bucket.id, target);

    edges.push(
      { id: `e:${eventNodeId}->${trigNodeId}`, source: eventNodeId, target: trigNodeId, triggerId: s.id },
      { id: `e:${trigNodeId}->${bucket.id}`, source: trigNodeId, target: bucket.id, triggerId: s.id },
    );
  }

  return {
    events: [...eventMap.values()].toSorted((a, b) => a.event.localeCompare(b.event)),
    triggers,
    targets: [...targetMap.values()].toSorted((a, b) => a.label.localeCompare(b.label)),
    edges,
  };
}

const NODE_GAP = 26;
const LAYER_GAP = 88;

function placeColumn(nodes: ReadonlyArray<{ id: string; height: number }>, x: number, totalHeight: number, positions: Map<string, { x: number; y: number }>) {
  const colHeight = nodes.reduce((sum, n, i) => sum + n.height + (i > 0 ? NODE_GAP : 0), 0);
  let y = Math.max(0, Math.round((totalHeight - colHeight) / 2));
  for (const n of nodes) {
    positions.set(n.id, { x, y });
    y += n.height + NODE_GAP;
  }
}

const columnHeight = (nodes: ReadonlyArray<{ height: number }>) =>
  nodes.reduce((sum, n, i) => sum + n.height + (i > 0 ? NODE_GAP : 0), 0);

/** Places the fixed 3-layer Event -> Trigger -> Target graph left to right with barycenter vertical ordering. */
export function layoutTriggerGraph(model: TriggerGraphModel): Promise<{
  positions: Map<string, { x: number; y: number }>;
  width: number;
  height: number;
}> {
  const allNodes = [...model.events, ...model.triggers, ...model.targets];
  if (!allNodes.length) return Promise.resolve({ positions: new Map(), width: 0, height: 0 });
  const eventRank = new Map(model.events.map((e, i) => [e.id, i]));
  const orderedTriggers = model.triggers.toSorted((a, b) => {
    const ra = eventRank.get(`event:${a.schedule.on?.event ?? ''}`) ?? 0;
    const rb = eventRank.get(`event:${b.schedule.on?.event ?? ''}`) ?? 0;
    return ra - rb || a.id.localeCompare(b.id);
  });
  const triggerRank = new Map(orderedTriggers.map((t, i) => [t.schedule.id, i]));
  const avgRank = (ids: readonly string[]) =>
    ids.reduce((s, id) => s + (triggerRank.get(id) ?? 0), 0) / Math.max(ids.length, 1);
  const orderedTargets = model.targets.toSorted((a, b) => avgRank(a.triggerIds) - avgRank(b.triggerIds) || a.label.localeCompare(b.label));

  const height = Math.max(columnHeight(model.events), columnHeight(orderedTriggers), columnHeight(orderedTargets));
  const positions = new Map<string, { x: number; y: number }>();
  placeColumn(model.events, 0, height, positions);
  placeColumn(orderedTriggers, EVENT_WIDTH + LAYER_GAP, height, positions);
  placeColumn(orderedTargets, EVENT_WIDTH + TRIGGER_WIDTH + LAYER_GAP * 2, height, positions);
  const width = EVENT_WIDTH + TRIGGER_WIDTH + TARGET_WIDTH + LAYER_GAP * 2;
  return Promise.resolve({ positions, width, height });
}
