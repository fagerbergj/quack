import { useId, useMemo, useState } from 'react';
import type { ExtensionEdge, ExtensionNode } from './api.ts';

type Pos = { x: number; y: number };
type LaneLabel = { text: string; x: number; y: number };

const NODE_W = 148, NODE_H = 38, COL_GAP = 60, ROW_GAP = 14, PAD = 18, HEADER_H = 22;

const DOT_FILL: Record<ExtensionNode['state'], string> = {
  loaded: 'var(--color-success, #1f7a63)',
  unloaded: 'var(--color-muted, #8a9490)',
  error: 'var(--color-danger, #b42318)',
};

function classifyOptionalAddons(nodes: readonly ExtensionNode[], edges: readonly ExtensionEdge[]): Set<string> {
  const outgoing = new Set<string>(), hardIn = new Set<string>(), optIn = new Set<string>();
  for (const e of edges) {
    outgoing.add(e.from);
    (e.kind === 'optional' ? optIn : hardIn).add(e.to);
  }
  return new Set(nodes.filter((n) => !outgoing.has(n.name) && !hardIn.has(n.name) && optIn.has(n.name)).map((n) => n.name));
}

function computePrimaryDepths(nodes: readonly ExtensionNode[], edges: readonly ExtensionEdge[], addons: ReadonlySet<string>): Map<string, number> {
  const deps = new Map<string, string[]>(nodes.map((n) => [n.name, []]));
  const hasPrimaryDep = new Set<string>();
  for (const e of edges) {
    if (addons.has(e.to)) continue;
    deps.get(e.from)?.push(e.to);
    hasPrimaryDep.add(e.to);
  }
  const memo = new Map<string, number>(), visiting = new Set<string>();
  const depth = (name: string): number => {
    const hit = memo.get(name);
    if (hit !== undefined) return hit;
    if (visiting.has(name)) return 0;
    visiting.add(name);
    const list = deps.get(name) ?? [];
    const d = list.length ? 1 + Math.max(...list.map(depth)) : hasPrimaryDep.has(name) ? 0 : 1;
    visiting.delete(name);
    memo.set(name, d);
    return d;
  };
  for (const n of nodes) depth(n.name);
  return memo;
}

const byName = (a: ExtensionNode, b: ExtensionNode) => a.name.localeCompare(b.name);

function layoutGraph(nodes: readonly ExtensionNode[], edges: readonly ExtensionEdge[]) {
  const connected = new Set<string>();
  for (const e of edges) { connected.add(e.from); connected.add(e.to); }
  const addons = classifyOptionalAddons(nodes, edges);
  const linked = nodes.filter((n) => connected.has(n.name) && !addons.has(n.name));
  const addonNodes = nodes.filter((n) => addons.has(n.name)).sort(byName);
  const standalone = nodes.filter((n) => !connected.has(n.name)).sort(byName);

  const depths = computePrimaryDepths(linked, edges, addons);
  const columns = new Map<number, ExtensionNode[]>();
  for (const n of linked) {
    const col = depths.get(n.name) ?? 0;
    columns.set(col, [...(columns.get(col) ?? []), n]);
  }

  const pos = new Map<string, Pos>(), labels: LaneLabel[] = [];
  const colKeys = [...columns.keys()].sort((a, b) => a - b);
  let maxX = PAD, maxY = PAD;

  const placeColumn = (title: string, items: readonly ExtensionNode[], colIdx: number) => {
    const x = PAD + colIdx * (NODE_W + COL_GAP);
    labels.push({ text: title, x, y: PAD + 10 });
    items.forEach((n, ri) => {
      const y = PAD + HEADER_H + ri * (NODE_H + ROW_GAP);
      pos.set(n.name, { x, y });
      maxX = Math.max(maxX, x + NODE_W);
      maxY = Math.max(maxY, y + NODE_H);
    });
  };

  colKeys.forEach((col, ci) => placeColumn(col === 0 ? 'FOUNDATION' : 'EXTENDS', columns.get(col)!.sort(byName), ci));
  if (addonNodes.length) placeColumn('OPTIONAL ADD-ON', addonNodes, colKeys.length);

  let dividerY: number | null = null;
  if (standalone.length) {
    const hasTop = linked.length > 0 || addonNodes.length > 0;
    dividerY = hasTop ? maxY + 20 : null;
    const labelY = hasTop ? maxY + 38 : PAD + 10;
    labels.push({ text: `STANDALONE (${standalone.length})`, x: PAD, y: labelY });
    const cols = Math.max(3, colKeys.length + (addonNodes.length ? 1 : 0));
    standalone.forEach((n, idx) => {
      const x = PAD + (idx % cols) * (NODE_W + 16), y = labelY + 12 + Math.floor(idx / cols) * (NODE_H + 12);
      pos.set(n.name, { x, y });
      maxX = Math.max(maxX, x + NODE_W);
      maxY = Math.max(maxY, y + NODE_H);
    });
  }
  return { pos, labels, dividerY, addons, width: Math.max(520, maxX + PAD), height: Math.max(150, maxY + PAD) };
}

function edgeCurve(a: Pos, b: Pos): string {
  const [left, right] = a.x <= b.x ? [a, b] : [b, a];
  const x1 = left.x + NODE_W, y1 = left.y + NODE_H / 2, x2 = right.x, y2 = right.y + NODE_H / 2;
  const dx = Math.max(24, Math.abs(x2 - x1) * 0.45);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function GraphMicroLegend({ hasError, selected, onClear }: { hasError: boolean; selected: string | null; onClear: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 px-3 py-1.5 text-[11px] text-muted">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-1.5"><svg width="16" height="6" viewBox="0 0 16 6" aria-hidden="true"><line x1="0" y1="3" x2="16" y2="3" stroke="currentColor" strokeWidth="1.5" /></svg>Required</span>
        <span className="inline-flex items-center gap-1.5"><svg width="16" height="6" viewBox="0 0 16 6" aria-hidden="true"><line x1="0" y1="3" x2="16" y2="3" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 2.5" /></svg>Optional</span>
        <span className="inline-flex items-center gap-1"><span className="inline-block h-1.5 w-1.5 rounded-full bg-success" aria-hidden="true" />Loaded</span>
        <span className="inline-flex items-center gap-1"><span className="inline-block h-1.5 w-1.5 rounded-full bg-muted/60" aria-hidden="true" />Unloaded</span>
        {hasError && <span className="inline-flex items-center gap-1"><span className="inline-block h-1.5 w-1.5 rounded-full bg-danger" aria-hidden="true" />Error</span>}
      </div>
      {selected ? <button type="button" onClick={onClear} className="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-link hover:underline">Clear selection</button>
        : <span className="hidden sm:inline">Click a node to inspect</span>}
    </div>
  );
}

/** Interactive SVG dependency graph grouping foundations, dependents, optional add-ons, and standalone extensions. */
export function ExtensionGraph({ nodes, edges, selected, onSelect }: {
  nodes: readonly ExtensionNode[]; edges: readonly ExtensionEdge[]; selected: string | null; onSelect: (name: string | null) => void;
}) {
  const uid = useId().replace(/:/g, '');
  const [hovered, setHovered] = useState<string | null>(null);
  const active = hovered ?? selected;
  const layout = useMemo(() => layoutGraph(nodes, edges), [nodes, edges]);
  const highlighted = useMemo(() => {
    if (!active) return null;
    const set = new Set<string>([active]);
    for (const e of edges) if (e.from === active || e.to === active) { set.add(e.from); set.add(e.to); }
    return set;
  }, [active, edges]);
  const toggleSelect = (name: string) => onSelect(selected === name ? null : name);

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-soft/35">
      <GraphMicroLegend hasError={nodes.some((n) => n.state === 'error')} selected={selected} onClear={() => onSelect(null)} />
      <div className="overflow-x-auto p-1.5">
        <svg role="img" aria-label="Extension dependency graph" width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} className="block max-w-none select-none">
          <defs>
            {(['muted', 'link'] as const).map((k) => (
              <marker key={k} id={`${uid}-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto">
                <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill={k === 'link' ? 'var(--color-link, #2f5fb3)' : 'var(--color-muted, #66726d)'} />
              </marker>
            ))}
          </defs>
          {layout.dividerY !== null && <line x1={PAD} y1={layout.dividerY} x2={layout.width - PAD} y2={layout.dividerY} stroke="var(--color-line)" strokeWidth="1" />}
          {layout.labels.map((l) => <text key={`${l.text}-${l.x}-${l.y}`} x={l.x} y={l.y} className="fill-muted text-[9.5px] font-semibold tracking-[0.06em]">{l.text}</text>)}
          {edges.map((e) => {
            const fromPos = layout.pos.get(e.from), toPos = layout.pos.get(e.to);
            if (!fromPos || !toPos) return null;
            const focused = e.from === active || e.to === active, isOptional = e.kind === 'optional';
            return (
              <path
                key={`${e.from}-${e.to}-${e.kind}`} d={edgeCurve(fromPos, toPos)} fill="none"
                stroke={focused ? 'var(--color-link)' : 'var(--color-muted)'} strokeWidth={focused ? 1.8 : 1.2}
                strokeDasharray={isOptional ? '4 3' : undefined} markerEnd={isOptional ? undefined : `url(#${uid}-${focused ? 'link' : 'muted'})`}
                className="transition-opacity" opacity={!active || focused ? (isOptional ? 0.72 : 0.85) : 0.16}
              />
            );
          })}
          {nodes.map((n) => {
            const p = layout.pos.get(n.name);
            if (!p) return null;
            const isSelected = selected === n.name, isAddon = layout.addons.has(n.name);
            return (
              <g
                key={n.name} transform={`translate(${p.x}, ${p.y})`} role="button" tabIndex={0}
                aria-label={`Extension ${n.name} (${n.state})`} aria-pressed={isSelected}
                onClick={() => toggleSelect(n.name)} onMouseEnter={() => setHovered(n.name)}
                onMouseLeave={() => setHovered((cur) => (cur === n.name ? null : cur))}
                onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggleSelect(n.name); } }}
                className="group/node cursor-pointer outline-none" opacity={highlighted && !highlighted.has(n.name) ? 0.3 : 1}
              >
                <title>{n.description ? `${n.name} — ${n.description}` : n.name}</title>
                <rect width={NODE_W} height={NODE_H} rx={9} strokeDasharray={isAddon && !isSelected ? '3 2.5' : undefined} className={isSelected ? 'fill-surface stroke-link' : 'fill-surface stroke-line group-hover/node:stroke-line-strong group-focus-visible/node:stroke-link'} strokeWidth={isSelected ? 1.75 : 1} />
                <circle cx={14} cy={NODE_H / 2} r={3.8} fill={DOT_FILL[n.state]} />
                <text x={25} y={NODE_H / 2 + 4} className="fill-ink text-[12px] font-medium" style={{ fontFamily: 'var(--font-mono, monospace)' }}>{n.name.length > 14 ? `${n.name.slice(0, 13)}…` : n.name}</text>
                {n.source === 'downloaded' && <text x={NODE_W - 9} y={12} textAnchor="end" className="fill-muted text-[8.5px] uppercase">ext</text>}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
