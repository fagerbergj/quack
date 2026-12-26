import { Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '../../ui/index.ts';
import { useMedia } from '../../useDesktop.ts';
import type { AutomationItem } from './api.ts';
import {
  buildTriggerGraph,
  humanizeChip,
  humanizeEvent,
  layoutTriggerGraph,
  relativeAge,
  type EventNodeModel,
  type TargetNodeModel,
  type TriggerGraphModel,
  type TriggerNodeModel,
} from './trigger-graph.ts';

type Selection =
  | { kind: 'trigger'; id: string }
  | { kind: 'event'; id: string }
  | { kind: 'target'; id: string };

type GraphCtx = { selection?: Selection; activeNodeIds: ReadonlySet<string>; nowMs: number; select: (s: Selection) => void };
const Ctx = createContext<GraphCtx>({ activeNodeIds: new Set(), nowMs: 0, select: () => {} });

type EventFlowNode = Node<{ model: EventNodeModel }, 'event'>;
type TriggerFlowNode = Node<{ model: TriggerNodeModel }, 'trigger'>;
type TargetFlowNode = Node<{ model: TargetNodeModel }, 'target'>;
type AnyFlowNode = EventFlowNode | TriggerFlowNode | TargetFlowNode;

function EventNodeView({ data: { model } }: NodeProps<EventFlowNode>) {
  const { selection, activeNodeIds, select } = useContext(Ctx);
  const selected = selection?.kind === 'event' && selection.id === model.id;
  const dimmed = selection !== undefined && !activeNodeIds.has(model.id);
  const label = humanizeEvent(model.event);
  return (
    <button
      type="button"
      aria-label={`${label} (${model.event})`}
      onClick={(e) => (e.stopPropagation(), select({ kind: 'event', id: model.id }))}
      style={{ width: model.width, height: model.height }}
      className={`nodrag nopan focus-ring flex cursor-pointer flex-col justify-center gap-1 rounded-xl border bg-surface px-3 py-2 text-left transition ${selected ? 'border-link shadow-ring' : 'border-line-strong hover:border-ink-2'} ${dimmed ? 'opacity-45' : ''}`}
    >
      <span className="flex items-center justify-between gap-2 text-[10.5px] font-semibold tracking-wider text-muted uppercase">
        <span>Event</span>
        {model.triggerIds.length > 1 && <span className="rounded bg-soft px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-ink-2">{model.triggerIds.length}×</span>}
      </span>
      <span title={model.event} className="truncate text-[13px] font-semibold text-ink">{label}</span>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </button>
  );
}

function TriggerBadges({ schedule, paused, round }: {
  schedule: AutomationItem; paused: boolean; round?: { count: number; max?: number; capped: boolean };
}) {
  const when = schedule.on?.when;
  if (!paused && !schedule.trust && !when?.maxRounds && !when?.sessionExists && !round) return null;
  const roundLabel = round ? (round.max ? `${round.count}/${round.max} rounds` : `${round.count} rounds`) : undefined;
  return (
    <span className="flex flex-wrap items-center gap-1">
      {paused && <Badge tone="neutral">paused</Badge>}
      {schedule.trust && <Badge tone={schedule.trust === 'public' ? 'warning' : 'neutral'}>{schedule.trust}</Badge>}
      {roundLabel ? <Badge tone={round!.capped ? 'warning' : 'accent'}>{roundLabel}</Badge> : when?.maxRounds && <Badge tone="neutral">max {when.maxRounds}×</Badge>}
      {when?.sessionExists && <Badge tone="neutral">existing only</Badge>}
    </span>
  );
}

function TriggerNodeView({ data: { model } }: NodeProps<TriggerFlowNode>) {
  const { selection, activeNodeIds, nowMs, select } = useContext(Ctx);
  const selected = selection?.kind === 'trigger' && selection.id === model.schedule.id;
  const dimmed = selection !== undefined && !activeNodeIds.has(model.id);
  const visibleChips = model.chips.slice(0, 2);
  const extra = model.chips.length - visibleChips.length;
  const age = relativeAge(model.schedule.lastRun, nowMs);
  return (
    <button
      type="button"
      onClick={(e) => (e.stopPropagation(), select({ kind: 'trigger', id: model.schedule.id }))}
      style={{ width: model.width, height: model.height }}
      className={`nodrag nopan focus-ring flex cursor-pointer flex-col justify-center gap-1 rounded-xl border bg-surface px-3 py-2 text-left transition ${model.paused ? 'border-dashed opacity-70' : ''} ${selected ? 'border-link shadow-ring' : 'border-line hover:border-line-strong'} ${dimmed ? 'opacity-45' : ''}`}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <span className="flex items-center justify-between gap-2">
        <span title={model.schedule.id} className="truncate text-[13px] font-semibold text-ink">{model.title}</span>
        {age && (
          <span title={`Last ran ${model.schedule.lastRun}`} className="flex-none text-[10.5px] tabular-nums text-muted">{age}</span>
        )}
      </span>
      <TriggerBadges schedule={model.schedule} paused={model.paused} round={model.round} />
      {visibleChips.length > 0 && (
        <span className="flex items-center gap-1 overflow-hidden">
          {visibleChips.map((c) => (
            <span key={c.key} title={c.text} className="max-w-[160px] truncate rounded bg-soft px-1.5 py-0.5 text-[11px] text-ink-2">
              {humanizeChip(c)}
            </span>
          ))}
          {extra > 0 && <span className="flex-none rounded bg-soft px-1.5 py-0.5 text-[11px] text-ink-2">+{extra}</span>}
        </span>
      )}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </button>
  );
}

function TargetNodeView({ data: { model } }: NodeProps<TargetFlowNode>) {
  const { selection, activeNodeIds, select } = useContext(Ctx);
  const selected = selection?.kind === 'target' && selection.id === model.id;
  const dimmed = selection !== undefined && !activeNodeIds.has(model.id);
  return (
    <button
      type="button"
      onClick={(e) => (e.stopPropagation(), select({ kind: 'target', id: model.id }))}
      style={{ width: model.width, height: model.height }}
      className={`nodrag nopan focus-ring flex cursor-pointer flex-col justify-center gap-1 rounded-xl border bg-surface px-3 py-2 text-left transition ${selected ? 'border-link shadow-ring' : 'border-line-strong hover:border-ink-2'} ${dimmed ? 'opacity-45' : ''}`}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <span className="flex items-center justify-between gap-2 text-[10.5px] font-semibold tracking-wider text-muted uppercase">
        <span>{model.subtitle}</span>
        {model.triggerIds.length > 1 && <span className="rounded bg-soft px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-ink-2">{model.triggerIds.length}×</span>}
      </span>
      <span title={model.label} className="truncate font-mono text-[12.5px] font-semibold text-ink">{model.label}</span>
    </button>
  );
}

const nodeTypes = { event: EventNodeView, trigger: TriggerNodeView, target: TargetNodeView };

function highlightedSets(model: TriggerGraphModel, selection?: Selection): { triggerIds: Set<string>; nodeIds: Set<string> } {
  if (!selection) return { triggerIds: new Set(), nodeIds: new Set() };
  const triggerIds = selection.kind === 'trigger'
    ? new Set([selection.id])
    : selection.kind === 'event'
      ? new Set(model.events.find((e) => e.id === selection.id)?.triggerIds ?? [])
      : new Set(model.targets.find((t) => t.id === selection.id)?.triggerIds ?? []);
  const nodeIds = new Set<string>();
  for (const e of model.edges) {
    if (triggerIds.has(e.triggerId)) {
      nodeIds.add(e.source);
      nodeIds.add(e.target);
    }
  }
  return { triggerIds, nodeIds };
}

function useFlowLayout(model: TriggerGraphModel, selection: Selection | undefined, activeTriggerIds: ReadonlySet<string>) {
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>();
  useEffect(() => {
    let live = true;
    void layoutTriggerGraph(model).then((res) => { if (live) setPositions(res.positions); });
    return () => { live = false; };
  }, [model]);

  return useMemo(() => {
    if (!positions) return undefined;
    const nodes: AnyFlowNode[] = [
      ...model.events.map((m): EventFlowNode => ({ id: m.id, type: 'event', position: positions.get(m.id) ?? { x: 0, y: 0 }, data: { model: m }, width: m.width, height: m.height })),
      ...model.triggers.map((m): TriggerFlowNode => ({ id: m.id, type: 'trigger', position: positions.get(m.id) ?? { x: 0, y: 0 }, data: { model: m }, width: m.width, height: m.height })),
      ...model.targets.map((m): TargetFlowNode => ({ id: m.id, type: 'target', position: positions.get(m.id) ?? { x: 0, y: 0 }, data: { model: m }, width: m.width, height: m.height })),
    ];
    const hasSelection = selection !== undefined;
    const edges: Edge[] = model.edges.map((e) => {
      const lit = activeTriggerIds.has(e.triggerId);
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        type: 'smoothstep',
        markerEnd: { type: MarkerType.ArrowClosed, color: lit ? 'var(--color-link)' : 'var(--color-muted)' },
        style: lit
          ? { stroke: 'var(--color-link)', strokeWidth: 2 }
          : { stroke: 'var(--color-muted)', opacity: hasSelection ? 0.25 : 0.7 },
      };
    });
    return { nodes, edges };
  }, [model, positions, selection, activeTriggerIds]);
}

function useContainerWidth(el: React.RefObject<HTMLDivElement | null>) {
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!el.current) return;
    const ro = new ResizeObserver(([e]) => setW(e!.contentRect.width));
    ro.observe(el.current);
    return () => ro.disconnect();
  }, [el]);
  return w;
}

function GroupInspector({ heading, badge, subtitle, triggerIds, items, onPick }: {
  heading: string; badge?: string; subtitle: string; triggerIds: string[]; items: AutomationItem[]; onPick: (id: string) => void;
}) {
  const matched = items.filter((s) => triggerIds.includes(s.id));
  return (
    <div className="flex flex-col gap-2.5 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <code className="font-mono text-[14px] font-semibold text-ink">{heading}</code>
          {badge && <Badge tone="neutral">{badge}</Badge>}
        </div>
        <span className="text-[12px] text-muted">{subtitle}</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {matched.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => onPick(s.id)}
            className="focus-ring cursor-pointer rounded-lg border border-line bg-soft px-2.5 py-1.5 font-mono text-[12.5px] text-ink hover:border-link"
          >
            {s.id}
          </button>
        ))}
      </div>
    </div>
  );
}

function resolveSelection(prev: Selection | undefined, model: TriggerGraphModel): Selection | undefined {
  if (!prev) return undefined;
  if (prev.kind === 'trigger' && model.triggers.some((t) => t.schedule.id === prev.id)) return prev;
  if (prev.kind === 'event' && model.events.some((e) => e.id === prev.id)) return prev;
  if (prev.kind === 'target' && model.targets.some((t) => t.id === prev.id)) return prev;
  return undefined;
}

function PipelineStep({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <span className="relative flex min-w-0 flex-col gap-0.5 pl-3">
      <span aria-hidden="true" className="absolute top-1.5 left-[-5px] size-2 rounded-full border border-line-strong bg-surface" />
      <span className="text-[10px] font-semibold tracking-wider text-muted uppercase">{label}</span>
      <span className="min-w-0 text-[12.5px] text-ink">{children}</span>
    </span>
  );
}

function MobilePipelineCard({ trigger, target, selected, nowMs, onSelect }: {
  trigger: TriggerNodeModel; target: TargetNodeModel | undefined; selected: boolean; nowMs: number; onSelect: () => void;
}) {
  const on = trigger.schedule.on!;
  const age = relativeAge(trigger.schedule.lastRun, nowMs);
  return (
    <div role="listitem" className="min-w-0">
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className={`focus-ring flex w-full min-w-0 cursor-pointer flex-col gap-2.5 overflow-hidden rounded-xl border bg-surface p-3 text-left transition ${trigger.paused ? 'border-dashed opacity-70' : ''} ${selected ? 'border-link shadow-ring' : 'border-line hover:border-line-strong'}`}
      >
        <span className="ml-1 flex min-w-0 flex-col gap-2 border-l-2 border-line py-0.5">
          <PipelineStep label="Event">
            <span className="block truncate font-semibold text-ink">{humanizeEvent(on.event)}</span>
            <span className="block truncate font-mono text-[11px] text-muted">{on.event}</span>
          </PipelineStep>
          <PipelineStep label="Trigger">
            <span className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="truncate font-semibold text-ink">{trigger.title}</span>
              {age && <span className="flex-none text-[11px] tabular-nums text-muted">{age}</span>}
            </span>
            <TriggerBadges schedule={trigger.schedule} paused={trigger.paused} round={trigger.round} />
          </PipelineStep>
          <PipelineStep label="Filter">
            {trigger.chips.length > 0 ? (
              <span className="flex flex-wrap gap-1">
                {trigger.chips.map((c) => (
                  <span key={c.key} className="max-w-full truncate rounded bg-soft px-1.5 py-0.5 text-[11px] text-ink-2">
                    {humanizeChip(c)}
                  </span>
                ))}
              </span>
            ) : (
              <span className="text-muted">Any payload</span>
            )}
          </PipelineStep>
          <PipelineStep label="Target">
            <span className="block truncate font-mono text-[12px] font-semibold text-ink">
              {target?.label ?? trigger.schedule.sessionKey ?? trigger.schedule.action ?? ''}
            </span>
            {target && <span className="block truncate text-[11px] text-muted">{target.subtitle}</span>}
          </PipelineStep>
        </span>
      </button>
    </div>
  );
}

function MobilePipelineList({ model, selection, nowMs, onToggle }: {
  model: TriggerGraphModel; selection: Selection | undefined; nowMs: number; onToggle: (id: string) => void;
}) {
  const targetByTrigger = useMemo(() => {
    const map = new Map<string, TargetNodeModel>();
    for (const t of model.targets) {
      for (const id of t.triggerIds) map.set(id, t);
    }
    return map;
  }, [model.targets]);
  return (
    <div role="list" aria-label="Trigger pipelines" className="flex flex-col gap-2.5 sm:hidden">
      {model.triggers.map((t) => (
        <MobilePipelineCard
          key={t.id}
          trigger={t}
          target={targetByTrigger.get(t.schedule.id)}
          selected={selection?.kind === 'trigger' && selection.id === t.schedule.id}
          nowMs={nowMs}
          onSelect={() => onToggle(t.schedule.id)}
        />
      ))}
    </div>
  );
}

/** Interactive React Flow graph mapping Event -> Trigger -> Target for any configured event triggers. */
export function TriggerGraph({ items, nowMs, renderInspector }: {
  items: AutomationItem[];
  nowMs: number;
  renderInspector: (s: AutomationItem) => React.ReactNode;
}) {
  const model = useMemo(() => buildTriggerGraph(items), [items]);
  const [picked, setPicked] = useState<Selection | undefined>(undefined);
  const selection = resolveSelection(picked, model);
  const { triggerIds: activeTriggerIds, nodeIds: activeNodeIds } = useMemo(
    () => highlightedSets(model, selection),
    [model, selection],
  );

  const flow = useFlowLayout(model, selection, activeTriggerIds);
  const touch = useMedia('(pointer: coarse)');
  const frameRef = useRef<HTMLDivElement>(null);
  const room = useContainerWidth(frameRef);
  const ctx = useMemo<GraphCtx>(() => ({ selection, activeNodeIds, nowMs, select: setPicked }), [selection, activeNodeIds, nowMs]);

  const selectedTrigger = selection?.kind === 'trigger' ? items.find((s) => s.id === selection.id) : undefined;
  const selectedEvent = selection?.kind === 'event' ? model.events.find((e) => e.id === selection.id) : undefined;
  const selectedTarget = selection?.kind === 'target' ? model.targets.find((t) => t.id === selection.id) : undefined;
  const layoutKey = `${model.triggers.map((t) => t.id).join(',')}`;

  const toggleTriggerSelection = (id: string) =>
    setPicked((prev) => (prev?.kind === 'trigger' && prev.id === id ? undefined : { kind: 'trigger', id }));

  return (
    <section aria-label="Event trigger graph" className="flex flex-col gap-3">
      <div role="region" aria-label="Trigger graph canvas" className="hidden overflow-hidden rounded-xl border border-line bg-surface sm:block">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 px-3 py-1.5 text-[11px] text-muted">
          <span className="font-semibold tracking-[0.06em] uppercase">Events → Triggers → Targets</span>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2.5 w-3.5 rounded-[3px] border border-dashed border-muted" aria-hidden="true" />
              Paused
            </span>
            <span>N× Shared</span>
            {selection && (
              <button type="button" onClick={() => setPicked(undefined)} className="focus-ring inline-flex min-h-7 cursor-pointer items-center rounded border-0 bg-transparent px-2 text-[11px] font-medium text-link hover:underline">
                Clear selection
              </button>
            )}
          </div>
        </div>
        <div ref={frameRef} className={`class-diagram h-[420px] overflow-hidden bg-surface sm:h-[520px] ${touch ? 'diagram-touch' : ''}`}>
          <Ctx value={ctx}>
            {flow && (
              <ReactFlow
                key={layoutKey}
                nodes={flow.nodes}
                edges={flow.edges}
                nodeTypes={nodeTypes}
                fitView
                minZoom={0.25}
                maxZoom={1.5}
                fitViewOptions={{ padding: 0.14 }}
                nodesDraggable={false}
                nodesConnectable={false}
                panOnDrag={!touch}
                zoomOnScroll={false}
                preventScrolling={false}
                onPaneClick={() => setPicked(undefined)}
                proOptions={{ hideAttribution: true }}
              >
                <Background gap={20} size={1} />
                <Controls showInteractive={false} orientation="horizontal" />
                {room >= 640 && <MiniMap pannable zoomable ariaLabel="Overview of event triggers" />}
              </ReactFlow>
            )}
          </Ctx>
        </div>
      </div>
      <MobilePipelineList model={model} selection={selection} nowMs={nowMs} onToggle={toggleTriggerSelection} />
      <div aria-live="polite">
        {selectedTrigger && (
          <div className="overflow-hidden rounded-2xl border border-line bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
              <span className="text-[14px] font-semibold text-ink">{selectedTrigger.id}</span>
              <span className="text-[12px] text-muted">Click empty canvas to clear highlight</span>
            </div>
            {renderInspector(selectedTrigger)}
          </div>
        )}
        {selectedEvent && (
          <GroupInspector
            heading={selectedEvent.event}
            subtitle={`${selectedEvent.triggerIds.length} subscribed ${selectedEvent.triggerIds.length === 1 ? 'trigger' : 'triggers'}`}
            triggerIds={selectedEvent.triggerIds}
            items={items}
            onPick={(id) => setPicked({ kind: 'trigger', id })}
          />
        )}
        {selectedTarget && (
          <GroupInspector
            heading={selectedTarget.label}
            badge={selectedTarget.subtitle}
            subtitle={`${selectedTarget.triggerIds.length} ${selectedTarget.triggerIds.length === 1 ? 'trigger' : 'triggers'}`}
            triggerIds={selectedTarget.triggerIds}
            items={items}
            onPick={(id) => setPicked({ kind: 'trigger', id })}
          />
        )}
      </div>
    </section>
  );
}
