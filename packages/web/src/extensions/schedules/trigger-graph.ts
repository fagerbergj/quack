import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { EventTriggerDef, ScheduleItem } from './api.ts';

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

export type EventNodeModel = {
  id: string;
  event: string;
  triggerIds: string[];
  width: number;
  height: number;
};

export type TriggerNodeModel = {
  id: string;
  schedule: ScheduleItem;
  title: string;
  namespace?: string;
  chips: Array<{ key: string; text: string; exclude: boolean }>;
  paused: boolean;
  width: number;
  height: number;
};

export type TargetNodeModel = {
  id: string;
  kind: 'workflow' | 'session';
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

function targetBucket(s: ScheduleItem): { id: string; kind: 'workflow' | 'session'; label: string; subtitle: string } {
  if (s.workflow) return { id: `target:workflow:${s.workflow}`, kind: 'workflow', label: s.workflow, subtitle: 'Workflow' };
  const key = s.sessionKey.trim();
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
const TRIGGER_WIDTH = 272;
const TARGET_WIDTH = 216;
const TARGET_HEIGHT = 68;

function triggerHeight(chips: number, hasMeta: boolean): number {
  const chipRows = chips === 0 ? 0 : Math.min(2, Math.ceil(chips / 2));
  return 54 + (hasMeta ? 22 : 0) + chipRows * 24;
}

/** Derives a generic 3-layer Event -> Trigger -> Target graph purely from configured event triggers. */
export function buildTriggerGraph(items: ScheduleItem[]): TriggerGraphModel {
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
    const hasMeta = Boolean(s.enabled === false || s.trust || on.when?.maxRounds || on.when?.sessionExists);
    triggers.push({
      id: trigNodeId,
      schedule: s,
      title: ns.title,
      namespace: ns.groupKey === 'other' ? undefined : ns.groupLabel,
      chips,
      paused: s.enabled === false,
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

const elk = new ELK();
const ELK_OPTIONS: Record<string, string> = {
  'elk.algorithm': 'layered',
  'elk.direction': 'RIGHT',
  'elk.edgeRouting': 'ORTHOGONAL',
  'elk.spacing.nodeNode': '20',
  'elk.layered.spacing.nodeNodeBetweenLayers': '72',
};

/** Places the Event -> Trigger -> Target graph left to right via ELK layered layout. */
export async function layoutTriggerGraph(model: TriggerGraphModel): Promise<{
  positions: Map<string, { x: number; y: number }>;
  width: number;
  height: number;
}> {
  const allNodes = [...model.events, ...model.triggers, ...model.targets];
  if (!allNodes.length) return { positions: new Map(), width: 0, height: 0 };
  const elkEdges = model.edges.map(({ id, source, target }) => ({ id, sources: [source], targets: [target] }));
  const graph: ElkNode = {
    id: 'triggers-root',
    layoutOptions: ELK_OPTIONS,
    children: allNodes.map(({ id, width, height }) => ({ id, width, height })),
    edges: elkEdges,
  };
  const laid = await elk.layout(graph);
  const positions = new Map<string, { x: number; y: number }>();
  for (const child of laid.children ?? []) positions.set(child.id, { x: child.x ?? 0, y: child.y ?? 0 });
  return { positions, width: laid.width ?? 0, height: laid.height ?? 0 };
}
