import { useMemo, useState } from 'react';
import type { ExtensionEdge, ExtensionNode } from './api.ts';

type Pos = { x: number; y: number };

const NODE_W = 148;
const NODE_H = 40;
const COL_GAP = 64;
const ROW_GAP = 18;
const PAD = 20;

function computeDepths(nodes: readonly ExtensionNode[], edges: readonly ExtensionEdge[]): Map<string, number> {
  const deps = new Map<string, string[]>();
  for (const n of nodes) deps.set(n.name, []);
  for (const e of edges) deps.get(e.from)?.push(e.to);

  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (name: string): number => {
    const cached = memo.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) return 0;
    visiting.add(name);
    const list = deps.get(name) ?? [];
    const d = list.length ? 1 + Math.max(...list.map(depth)) : 0;
    visiting.delete(name);
    memo.set(name, d);
    return d;
  };
  for (const n of nodes) depth(n.name);
  return memo;
}

function layoutGraph(nodes: readonly ExtensionNode[], edges: readonly ExtensionEdge[]) {
  const connected = new Set<string>();
  for (const e of edges) {
    connected.add(e.from);
    connected.add(e.to);
  }
  const linked = nodes.filter((n) => connected.has(n.name));
  const standalone = nodes.filter((n) => !connected.has(n.name)).sort((a, b) => a.name.localeCompare(b.name));
  const depths = computeDepths(linked, edges);

  const columns = new Map<number, ExtensionNode[]>();
  for (const n of linked) {
    const col = depths.get(n.name) ?? 0;
    const list = columns.get(col) ?? [];
    list.push(n);
    columns.set(col, list);
  }

  const pos = new Map<string, Pos>();
  const colKeys = [...columns.keys()].sort((a, b) => a - b);
  let maxY = PAD;
  let maxX = PAD;

  colKeys.forEach((col, ci) => {
    const items = columns.get(col)!.sort((a, b) => a.name.localeCompare(b.name));
    items.forEach((n, ri) => {
      const x = PAD + ci * (NODE_W + COL_GAP);
      const y = PAD + ri * (NODE_H + ROW_GAP);
      pos.set(n.name, { x, y });
      maxX = Math.max(maxX, x + NODE_W);
      maxY = Math.max(maxY, y + NODE_H);
    });
  });

  if (standalone.length) {
    const startY = linked.length ? maxY + 34 : PAD;
    const cols = Math.max(3, colKeys.length || 4);
    standalone.forEach((n, idx) => {
      const x = PAD + (idx % cols) * (NODE_W + 20);
      const y = startY + Math.floor(idx / cols) * (NODE_H + 14);
      pos.set(n.name, { x, y });
      maxX = Math.max(maxX, x + NODE_W);
      maxY = Math.max(maxY, y + NODE_H);
    });
  }

  return { pos, width: Math.max(520, maxX + PAD), height: Math.max(160, maxY + PAD), hasStandalone: standalone.length > 0 && linked.length > 0, dividerY: linked.length ? maxY - (standalone.length ? Math.ceil(standalone.length / Math.max(3, colKeys.length || 4)) * (NODE_H + 14) + 18 : 0) : 0 };
}

const DOT_FILL: Record<ExtensionNode['state'], string> = {
  loaded: 'var(--color-success, #1f7a63)',
  unloaded: 'var(--color-muted, #8a9490)',
  error: 'var(--color-danger, #c53b3b)',
};

function edgePath(from: Pos, to: Pos): string {
  // Edges point from dependency (left) -> dependent (right) visually so load order flows left-to-right.
  const x1 = to.x + NODE_W;
  const y1 = to.y + NODE_H / 2;
  const x2 = from.x;
  const y2 = from.y + NODE_H / 2;
  const dx = Math.max(28, Math.abs(x2 - x1) * 0.45);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

export function ExtensionGraph({
  nodes,
  edges,
  selected,
  onSelect,
}: {
  nodes: readonly ExtensionNode[];
  edges: readonly ExtensionEdge[];
  selected: string | null;
  onSelect: (name: string) => void;
}) {
  const [hovered, setHovered] = useState<string | null>(null);
  const active = hovered ?? selected;

  const layout = useMemo(() => layoutGraph(nodes, edges), [nodes, edges]);
  const highlighted = useMemo(() => {
    if (!active) return null;
    const set = new Set<string>([active]);
    for (const e of edges) {
      if (e.from === active || e.to === active) {
        set.add(e.from);
        set.add(e.to);
      }
    }
    return set;
  }, [active, edges]);

  return (
    <div className="overflow-x-auto rounded-xl border border-line bg-soft/40 p-2">
      <svg
        role="img"
        aria-label="Extension dependency graph"
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block max-w-none select-none"
      >
        <defs>
          <marker id="ext-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="currentColor" />
          </marker>
        </defs>

        {edges.map((e) => {
          const fromPos = layout.pos.get(e.from);
          const toPos = layout.pos.get(e.to);
          if (!fromPos || !toPos) return null;
          const isHot = !active || e.from === active || e.to === active;
          const color = e.from === active || e.to === active ? 'text-link' : 'text-muted';
          return (
            <path
              key={`${e.from}-${e.to}-${e.kind}`}
              d={edgePath(fromPos, toPos)}
              fill="none"
              stroke="currentColor"
              strokeWidth={e.from === active || e.to === active ? 2 : 1.3}
              strokeDasharray={e.kind === 'optional' ? '4 3' : undefined}
              markerEnd="url(#ext-arrow)"
              className={`${color} transition-opacity`}
              opacity={isHot ? 0.9 : 0.18}
            />
          );
        })}

        {nodes.map((n) => {
          const p = layout.pos.get(n.name);
          if (!p) return null;
          const isSelected = selected === n.name;
          const dimmed = Boolean(highlighted && !highlighted.has(n.name));
          return (
            <g
              key={n.name}
              transform={`translate(${p.x}, ${p.y})`}
              role="button"
              tabIndex={0}
              aria-label={`Extension ${n.name} (${n.state})`}
              onClick={() => onSelect(n.name)}
              onMouseEnter={() => setHovered(n.name)}
              onMouseLeave={() => setHovered((cur) => (cur === n.name ? null : cur))}
              onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onSelect(n.name); } }}
              className="cursor-pointer outline-none"
              opacity={dimmed ? 0.35 : 1}
            >
              <rect
                width={NODE_W}
                height={NODE_H}
                rx={10}
                className={isSelected ? 'fill-surface stroke-link' : 'fill-surface stroke-line'}
                strokeWidth={isSelected ? 2 : 1}
              />
              <circle cx={15} cy={NODE_H / 2} r={4.5} fill={DOT_FILL[n.state]} />
              <text x={27} y={NODE_H / 2 + 4} className="fill-ink text-[12px] font-medium" style={{ fontFamily: 'var(--font-mono, monospace)' }}>
                {n.name.length > 14 ? `${n.name.slice(0, 13)}…` : n.name}
              </text>
              {n.source === 'downloaded' && (
                <text x={NODE_W - 10} y={13} textAnchor="end" className="fill-muted text-[9px] uppercase">
                  ext
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
