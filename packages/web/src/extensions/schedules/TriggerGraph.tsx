import { Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '../../ui/index.ts';
import { useMedia } from '../../useDesktop.ts';
import type { ScheduleItem } from './api.ts';
import {
  buildTriggerGraph,
  layoutTriggerGraph,
  type EventNodeModel,
  type TargetNodeModel,
  type TriggerGraphModel,
  type TriggerNodeModel,
} from './trigger-graph.ts';

type Selection =
  | { kind: 'trigger'; id: string }
  | { kind: 'event'; id: string }
  | { kind: 'target'; id: string };

type GraphCtx = { selection?: Selection; select: (s: Selection) => void };
const Ctx = createContext<GraphCtx>({ select: () => {} });

type EventFlowNode = Node<{ model: EventNodeModel }, 'event'>;
type TriggerFlowNode = Node<{ model: TriggerNodeModel }, 'trigger'>;
type TargetFlowNode = Node<{ model: TargetNodeModel }, 'target'>;
type AnyFlowNode = EventFlowNode | TriggerFlowNode | TargetFlowNode;

function EventNodeView({ data: { model } }: NodeProps<EventFlowNode>) {
  const { selection, select } = useContext(Ctx);
  const selected = selection?.kind === 'event' && selection.id === model.id;
  return (
    <button
      type="button"
      onClick={(e) => (e.stopPropagation(), select({ kind: 'event', id: model.id }))}
      style={{ width: model.width, height: model.height }}
      className={`nodrag nopan focus-ring flex cursor-pointer flex-col justify-center gap-1 rounded-xl border bg-surface px-3 py-2 text-left transition ${selected ? 'border-link shadow-ring' : 'border-line-strong hover:border-ink-2'}`}
    >
      <span className="flex items-center justify-between gap-2 text-[10.5px] font-semibold tracking-wider text-muted uppercase">
        <span>Event</span>
        {model.triggerIds.length > 1 && <span className="rounded bg-soft px-1.5 py-0.5 text-[10px] font-medium text-ink-2">{model.triggerIds.length}×</span>}
      </span>
      <span title={model.event} className="truncate font-mono text-[12px] font-semibold text-ink">{model.event}</span>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </button>
  );
}

function TriggerBadges({ schedule, paused }: { schedule: ScheduleItem; paused: boolean }) {
  const when = schedule.on?.when;
  if (!paused && !schedule.trust && !when?.maxRounds && !when?.sessionExists) return null;
  return (
    <span className="flex flex-wrap items-center gap-1">
      {paused && <Badge tone="neutral">paused</Badge>}
      {schedule.trust && <Badge tone={schedule.trust === 'public' ? 'warning' : 'neutral'}>{schedule.trust}</Badge>}
      {when?.maxRounds && <Badge tone="neutral">max {when.maxRounds}×</Badge>}
      {when?.sessionExists && <Badge tone="neutral">existing only</Badge>}
    </span>
  );
}

function TriggerNodeView({ data: { model } }: NodeProps<TriggerFlowNode>) {
  const { selection, select } = useContext(Ctx);
  const selected = selection?.kind === 'trigger' && selection.id === model.schedule.id;
  const visibleChips = model.chips.slice(0, 3);
  const extra = model.chips.length - visibleChips.length;
  return (
    <button
      type="button"
      onClick={(e) => (e.stopPropagation(), select({ kind: 'trigger', id: model.schedule.id }))}
      style={{ width: model.width, height: model.height }}
      className={`nodrag nopan focus-ring flex cursor-pointer flex-col justify-center gap-1.5 rounded-xl border bg-surface px-3 py-2 text-left transition ${model.paused ? 'border-dashed opacity-70' : ''} ${selected ? 'border-link shadow-ring' : 'border-line hover:border-line-strong'}`}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <span className="flex items-center justify-between gap-1.5">
        <span title={model.schedule.id} className="truncate text-[13px] font-semibold text-ink">{model.title}</span>
        {model.namespace && <span className="flex-none rounded bg-soft px-1.5 py-0.5 text-[10px] font-medium text-ink-2">{model.namespace}</span>}
      </span>
      <TriggerBadges schedule={model.schedule} paused={model.paused} />
      {visibleChips.length > 0 && (
        <span className="flex flex-wrap gap-1 overflow-hidden">
          {visibleChips.map((c) => (
            <code key={c.key} title={c.text} className="max-w-[238px] truncate rounded bg-soft px-1.5 py-0.5 font-mono text-[11px] text-ink-2">
              {c.text}
            </code>
          ))}
          {extra > 0 && <span className="rounded bg-soft px-1.5 py-0.5 text-[11px] text-ink-2">+{extra}</span>}
        </span>
      )}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </button>
  );
}

function TargetNodeView({ data: { model } }: NodeProps<TargetFlowNode>) {
  const { selection, select } = useContext(Ctx);
  const selected = selection?.kind === 'target' && selection.id === model.id;
  return (
    <button
      type="button"
      onClick={(e) => (e.stopPropagation(), select({ kind: 'target', id: model.id }))}
      style={{ width: model.width, height: model.height }}
      className={`nodrag nopan focus-ring flex cursor-pointer flex-col justify-center gap-1 rounded-xl border bg-surface px-3 py-2 text-left transition ${selected ? 'border-link shadow-ring' : 'border-line-strong hover:border-ink-2'}`}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <span className="flex items-center justify-between gap-2 text-[10.5px] font-semibold tracking-wider text-muted uppercase">
        <span>{model.subtitle}</span>
        {model.triggerIds.length > 1 && <span className="rounded bg-soft px-1.5 py-0.5 text-[10px] font-medium text-ink-2">{model.triggerIds.length}×</span>}
      </span>
      <span title={model.label} className="truncate font-mono text-[12.5px] font-semibold text-ink">{model.label}</span>
    </button>
  );
}

const nodeTypes = { event: EventNodeView, trigger: TriggerNodeView, target: TargetNodeView };

function highlightedTriggerIds(model: TriggerGraphModel, selection?: Selection): Set<string> {
  if (!selection) return new Set();
  if (selection.kind === 'trigger') return new Set([selection.id]);
  if (selection.kind === 'event') return new Set(model.events.find((e) => e.id === selection.id)?.triggerIds ?? []);
  return new Set(model.targets.find((t) => t.id === selection.id)?.triggerIds ?? []);
}

function useFlowLayout(model: TriggerGraphModel, selection?: Selection) {
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>();
  useEffect(() => {
    let live = true;
    void layoutTriggerGraph(model).then((res) => { if (live) setPositions(res.positions); });
    return () => { live = false; };
  }, [model]);

  return useMemo(() => {
    if (!positions) return undefined;
    const active = highlightedTriggerIds(model, selection);
    const nodes: AnyFlowNode[] = [
      ...model.events.map((m): EventFlowNode => ({ id: m.id, type: 'event', position: positions.get(m.id) ?? { x: 0, y: 0 }, data: { model: m }, width: m.width, height: m.height })),
      ...model.triggers.map((m): TriggerFlowNode => ({ id: m.id, type: 'trigger', position: positions.get(m.id) ?? { x: 0, y: 0 }, data: { model: m }, width: m.width, height: m.height })),
      ...model.targets.map((m): TargetFlowNode => ({ id: m.id, type: 'target', position: positions.get(m.id) ?? { x: 0, y: 0 }, data: { model: m }, width: m.width, height: m.height })),
    ];
    const edges: Edge[] = model.edges.map((e) => {
      const lit = active.has(e.triggerId);
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        type: 'smoothstep',
        markerEnd: { type: MarkerType.ArrowClosed, color: lit ? 'var(--color-link)' : undefined },
        style: lit ? { stroke: 'var(--color-link)', strokeWidth: 2 } : undefined,
      };
    });
    return { nodes, edges };
  }, [model, positions, selection]);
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

function GroupInspector({ heading, subtitle, triggerIds, items, onPick }: {
  heading: string; subtitle: string; triggerIds: string[]; items: ScheduleItem[]; onPick: (id: string) => void;
}) {
  const matched = items.filter((s) => triggerIds.includes(s.id));
  return (
    <div className="flex flex-col gap-2.5 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <code className="font-mono text-[14px] font-semibold text-ink">{heading}</code>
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
  if (prev?.kind === 'trigger' && model.triggers.some((t) => t.schedule.id === prev.id)) return prev;
  if (prev?.kind === 'event' && model.events.some((e) => e.id === prev.id)) return prev;
  if (prev?.kind === 'target' && model.targets.some((t) => t.id === prev.id)) return prev;
  return model.triggers[0] ? { kind: 'trigger', id: model.triggers[0].schedule.id } : undefined;
}

/** Interactive React Flow graph mapping Event -> Trigger -> Target for any configured event triggers. */
export function TriggerGraph({ items, renderInspector }: {
  items: ScheduleItem[];
  renderInspector: (s: ScheduleItem) => React.ReactNode;
}) {
  const model = useMemo(() => buildTriggerGraph(items), [items]);
  const [picked, setPicked] = useState<Selection | undefined>(undefined);
  const selection = resolveSelection(picked, model);

  const flow = useFlowLayout(model, selection);
  const touch = useMedia('(pointer: coarse)');
  const frameRef = useRef<HTMLDivElement>(null);
  const room = useContainerWidth(frameRef);
  const ctx = useMemo<GraphCtx>(() => ({ selection, select: setPicked }), [selection]);

  const selectedTrigger = selection?.kind === 'trigger' ? items.find((s) => s.id === selection.id) : undefined;
  const selectedEvent = selection?.kind === 'event' ? model.events.find((e) => e.id === selection.id) : undefined;
  const selectedTarget = selection?.kind === 'target' ? model.targets.find((t) => t.id === selection.id) : undefined;
  const layoutKey = `${model.triggers.map((t) => t.id).join(',')}`;

  return (
    <section aria-label="Event trigger graph" className="flex flex-col gap-3">
      <div ref={frameRef} className={`class-diagram h-[420px] overflow-hidden rounded-2xl border border-line bg-surface sm:h-[520px] ${touch ? 'diagram-touch' : ''}`}>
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
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={20} size={1} />
              <Controls showInteractive={false} orientation="horizontal" />
              {room >= 640 && <MiniMap pannable zoomable ariaLabel="Overview of event triggers" />}
            </ReactFlow>
          )}
        </Ctx>
      </div>
      <div aria-live="polite">
        {selectedTrigger && (
          <div className="overflow-hidden rounded-2xl border border-line bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
              <span className="text-[14px] font-semibold text-ink">{selectedTrigger.id}</span>
              <span className="text-[12px] text-muted">Click any node in the graph to inspect</span>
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
            subtitle={`${selectedTarget.subtitle} · ${selectedTarget.triggerIds.length} ${selectedTarget.triggerIds.length === 1 ? 'trigger' : 'triggers'}`}
            triggerIds={selectedTarget.triggerIds}
            items={items}
            onPick={(id) => setPicked({ kind: 'trigger', id })}
          />
        )}
      </div>
    </section>
  );
}
