import { relativeTime } from '../../format.ts';
import type { AutomationItem, EventTriggerDef } from './api.ts';

const UPPER_WORDS = new Set(['pr', 'ci', 'ui', 'api', 'id', 'sdlc', 'qa']);
const BRAND_WORDS: Record<string, string> = { github: 'GitHub', remarkable: 'reMarkable' };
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
const EXACT_CHIP_LABELS: Record<string, string> = {
  'isPr=true': 'PR', 'isPr=false': 'issue',
  'conclusion=failure': 'CI failed', 'conclusion=success': 'CI passed',
  'state=changes_requested': 'changes requested', 'state=approved': 'approved', 'state=open': 'open',
  'author=dependabot[bot]': 'dependabot', 'prAuthor=dependabot[bot]': 'dependabot',
  'author!=dependabot[bot]': 'not dependabot', 'prAuthor!=dependabot[bot]': 'not dependabot',
};

const formatWord = (w: string, i: number, useBrands = false) => {
  const lower = w.toLowerCase();
  if (useBrands && Object.hasOwn(BRAND_WORDS, lower)) return BRAND_WORDS[lower]!;
  if (UPPER_WORDS.has(lower)) return lower.toUpperCase();
  return i === 0 ? lower[0]!.toUpperCase() + lower.slice(1) : lower;
};

export const humanizeSlug = (slug: string): string =>
  slug.split(/[-_]+/).filter(Boolean).map((w, i) => formatWord(w, i)).join(' ');

export function splitNamespace(id: string) {
  const slash = id.indexOf('/');
  if (slash <= 0) return { groupKey: 'other', groupLabel: 'Other', shortSlug: id, title: humanizeSlug(id) };
  const [prefix, rest] = [id.slice(0, slash).toLowerCase(), id.slice(slash + 1)];
  return { groupKey: prefix, groupLabel: humanizeSlug(prefix), shortSlug: rest, title: humanizeSlug(rest) };
}

export function matchChips(match?: EventTriggerDef['match'], notMatch?: EventTriggerDef['notMatch']) {
  const toChips = (map: EventTriggerDef['match'], exclude: boolean) =>
    Object.entries(map ?? {}).map(([k, v]) => ({
      key: `${exclude ? 'ex' : 'in'}:${k}`,
      text: `${k}${exclude ? '!=' : '='}${Array.isArray(v) ? v.join('|') : String(v)}`,
      exclude,
    }));
  return [...toChips(match, false), ...toChips(notMatch, true)];
}

/** Plain-English label for a dot-delimited trigger event ID. */
export const humanizeEvent = (event: string): string =>
  EVENT_LABELS[event] ?? event.replace(/\.\*$/, '').split(/[._-]+/).filter(Boolean).map((w, i) => formatWord(w, i, true)).join(' ');

/** Concise human-readable text for a match/notMatch filter chip on graph cards. */
export function humanizeChip(chip: { text: string; exclude: boolean }): string {
  if (EXACT_CHIP_LABELS[chip.text]) return EXACT_CHIP_LABELS[chip.text]!;
  const sep = chip.exclude ? '!=' : '=';
  const idx = chip.text.indexOf(sep);
  if (idx <= 0) return chip.text;
  const [key, val] = [chip.text.slice(0, idx), chip.text.slice(idx + sep.length)];
  if (key === 'command' || key === 'label') return chip.exclude ? `not ${val}` : val;
  const label = key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return chip.exclude ? `not ${label}: ${val}` : `${label}: ${val}`;
}

export function parseMaxRounds(raw: string): number | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isInteger(n) || n < 1) throw new Error('Max rounds must be a positive whole number');
  return n;
}

function parseFilterValue(raw: string, prior?: string | number | boolean | string[]): string | number | boolean | string[] {
  if (typeof prior === 'number' && String(prior) === raw) return prior;
  if (raw.includes('|')) return raw.split('|').map((s) => s.trim()).filter(Boolean);
  return raw === 'true' ? true : raw === 'false' ? false : raw;
}

/** Parses comma-separated `key=value` / `key!=value` filter pairs. */
export function parseMatchFilters(
  raw: string,
  existing?: { match?: EventTriggerDef['match']; notMatch?: EventTriggerDef['notMatch'] },
): { match?: EventTriggerDef['match']; notMatch?: EventTriggerDef['notMatch'] } {
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return {};
  const match: NonNullable<EventTriggerDef['match']> = {};
  const notMatch: NonNullable<EventTriggerDef['notMatch']> = {};
  for (const pair of parts) {
    const [neq, eq] = [pair.indexOf('!='), pair.indexOf('=')];
    const isExclude = neq > 0 && (eq < 0 || neq < eq);
    const sep = isExclude ? neq : eq;
    const [key, val] = sep > 0 ? [pair.slice(0, sep).trim(), pair.slice(sep + (isExclude ? 2 : 1)).trim()] : ['', ''];
    if (!key || !val) throw new Error(`Invalid match "${pair}"; expected key=value or key!=value`);
    (isExclude ? notMatch : match)[key] = parseFilterValue(val, (isExclude ? existing?.notMatch : existing?.match)?.[key]);
  }
  return { ...(Object.keys(match).length && { match }), ...(Object.keys(notMatch).length && { notMatch }) };
}

export const formatMatchFilters = (match?: EventTriggerDef['match'], notMatch?: EventTriggerDef['notMatch']): string =>
  matchChips(match, notMatch).map((c) => c.text).join(', ');

/** Parses comma-separated `key=value` action parameters into a typed map. */
export function parseActionParams(raw: string): Record<string, string | number | boolean> | undefined {
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const pair of parts) {
    const eq = pair.indexOf('=');
    const [k, v] = eq > 0 ? [pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()] : ['', ''];
    if (!k || !v) throw new Error(`Invalid param "${pair}"; expected key=value`);
    out[k] = v === 'true' ? true : v === 'false' ? false : v;
  }
  return out;
}

export const formatActionParams = (params?: Record<string, string | number | boolean>): string =>
  params ? Object.entries(params).map(([k, v]) => `${k}=${String(v)}`).join(', ') : '';

/** Compact relative age for a recent ISO timestamp (e.g. `12m ago`, `3h ago`, `2d ago`). */
export const relativeAge = (iso: string | null, nowMs: number): string | undefined =>
  iso && !Number.isNaN(Date.parse(iso)) ? relativeTime(iso, nowMs) : undefined;

/** Peak active round counter across a trigger's round buckets, or undefined when none are active. */
export function peakRound(s: AutomationItem): { count: number; max?: number; capped: boolean } | undefined {
  const counts = (s.rounds ?? []).map((r) => r.count).filter((c) => c > 0);
  if (!counts.length) return undefined;
  const count = Math.max(...counts);
  const max = s.on?.when?.maxRounds;
  return { count, max, capped: max !== undefined && count >= max };
}

export type EventNodeModel = { id: string; event: string; triggerIds: string[]; width: number; height: number };
export type TriggerNodeModel = {
  id: string; schedule: AutomationItem; title: string; namespace?: string;
  chips: Array<{ key: string; text: string; exclude: boolean }>; paused: boolean;
  round?: { count: number; max?: number; capped: boolean }; width: number; height: number;
};
export type TargetNodeModel = { id: string; kind: 'workflow' | 'session' | 'action'; label: string; subtitle: string; triggerIds: string[]; width: number; height: number };
export type TriggerGraphEdge = { id: string; source: string; target: string; triggerId: string };
export type TriggerGraphModel = { events: EventNodeModel[]; triggers: TriggerNodeModel[]; targets: TargetNodeModel[]; edges: TriggerGraphEdge[] };

function targetBucket(s: AutomationItem): Pick<TargetNodeModel, 'id' | 'kind' | 'label' | 'subtitle'> {
  if (s.action) return { id: `target:action:${s.action}`, kind: 'action', label: s.action, subtitle: 'Action' };
  if (s.workflow) return { id: `target:workflow:${s.workflow}`, kind: 'workflow', label: s.workflow, subtitle: 'Workflow' };
  const key = (s.sessionKey ?? '').trim();
  if (key === '{{linkedSession}}') return { id: 'target:session:linked', kind: 'session', label: 'Linked session', subtitle: '{{linkedSession}}' };
  if (key === '{{session}}') return { id: 'target:session:same', kind: 'session', label: 'Same session', subtitle: '{{session}}' };
  const colon = key.indexOf(':');
  const subtitle = s.agent ? `Agent: ${s.agent}` : 'Session';
  if (colon > 0 && key.includes('{{')) {
    const prefix = key.slice(0, colon);
    return { id: `target:session:${prefix}:*`, kind: 'session', label: `${prefix}:*`, subtitle };
  }
  return { id: `target:session:${key}`, kind: 'session', label: key, subtitle };
}

const [EVENT_W, EVENT_H, TRIGGER_W, TARGET_W, TARGET_H, NODE_GAP, LAYER_GAP] = [228, 68, 280, 216, 68, 26, 88];

/** Derives a generic 3-layer Event -> Trigger -> Target graph purely from configured event triggers. */
export function buildTriggerGraph(items: AutomationItem[]): TriggerGraphModel {
  const sorted = items.filter((s) => Boolean(s.on)).toSorted((a, b) => a.id.localeCompare(b.id));
  const eventMap = new Map<string, EventNodeModel>();
  const targetMap = new Map<string, TargetNodeModel>();
  const triggers: TriggerNodeModel[] = [];
  const edges: TriggerGraphEdge[] = [];

  for (const s of sorted) {
    const on = s.on!;
    const [trigNodeId, eventNodeId] = [`trigger:${s.id}`, `event:${on.event}`];
    const ev = eventMap.get(eventNodeId) ?? { id: eventNodeId, event: on.event, triggerIds: [], width: EVENT_W, height: EVENT_H };
    ev.triggerIds.push(s.id);
    eventMap.set(eventNodeId, ev);

    const ns = splitNamespace(s.id);
    const chips = matchChips(on.match, on.notMatch);
    const round = peakRound(s);
    const hasMeta = Boolean(s.enabled === false || s.trust || on.when?.maxRounds || on.when?.sessionExists || round);
    triggers.push({
      id: trigNodeId, schedule: s, title: ns.title, namespace: ns.groupKey === 'other' ? undefined : ns.groupLabel,
      chips, paused: s.enabled === false, round, width: TRIGGER_W, height: 54 + (hasMeta ? 22 : 0) + (chips.length ? 24 : 0),
    });

    const bucket = targetBucket(s);
    const target = targetMap.get(bucket.id) ?? { ...bucket, triggerIds: [], width: TARGET_W, height: TARGET_H };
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

const columnHeight = (nodes: ReadonlyArray<{ height: number }>) =>
  nodes.reduce((sum, n, i) => sum + n.height + (i > 0 ? NODE_GAP : 0), 0);

function placeColumn(nodes: ReadonlyArray<{ id: string; height: number }>, x: number, totalHeight: number, positions: Map<string, { x: number; y: number }>) {
  let y = Math.max(0, Math.round((totalHeight - columnHeight(nodes)) / 2));
  for (const n of nodes) { positions.set(n.id, { x, y }); y += n.height + NODE_GAP; }
}

/** Places the fixed 3-layer Event -> Trigger -> Target graph left to right with barycenter vertical ordering. */
export function layoutTriggerGraph(model: TriggerGraphModel): Promise<{ positions: Map<string, { x: number; y: number }>; width: number; height: number }> {
  if (!model.events.length && !model.triggers.length && !model.targets.length) return Promise.resolve({ positions: new Map(), width: 0, height: 0 });
  const eventRank = new Map(model.events.map((e, i) => [e.id, i]));
  const orderedTriggers = model.triggers.toSorted((a, b) =>
    ((eventRank.get(`event:${a.schedule.on?.event ?? ''}`) ?? 0) - (eventRank.get(`event:${b.schedule.on?.event ?? ''}`) ?? 0)) || a.id.localeCompare(b.id),
  );
  const triggerRank = new Map(orderedTriggers.map((t, i) => [t.schedule.id, i]));
  const avgRank = (ids: readonly string[]) => ids.reduce((s, id) => s + (triggerRank.get(id) ?? 0), 0) / Math.max(ids.length, 1);
  const orderedTargets = model.targets.toSorted((a, b) => avgRank(a.triggerIds) - avgRank(b.triggerIds) || a.label.localeCompare(b.label));

  const height = Math.max(columnHeight(model.events), columnHeight(orderedTriggers), columnHeight(orderedTargets));
  const positions = new Map<string, { x: number; y: number }>();
  placeColumn(model.events, 0, height, positions);
  placeColumn(orderedTriggers, EVENT_W + LAYER_GAP, height, positions);
  placeColumn(orderedTargets, EVENT_W + TRIGGER_W + LAYER_GAP * 2, height, positions);
  return Promise.resolve({ positions, width: EVENT_W + TRIGGER_W + TARGET_W + LAYER_GAP * 2, height });
}
