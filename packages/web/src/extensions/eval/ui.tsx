import { Card, Field, Select, ToggleChip } from '../../ui/index.ts';
import type { Dataset, EvalTrack, TraitModality } from './api.ts';

export type ScatterPoint = { id: string; label: string; x: number; y: number; pareto: boolean };

/** Marks Pareto-optimal points directly on the plotted (minimize x, maximize y) coordinates. */
export function buildParetoPoints<T>(
  items: T[],
  getId: (item: T) => string,
  getLabel: (item: T) => string,
  getX: (item: T) => number | null,
  getY: (item: T) => number | null,
): ScatterPoint[] {
  const raw = items.flatMap((item) => {
    const [x, y] = [getX(item), getY(item)];
    return x != null && y != null ? [{ id: getId(item), label: getLabel(item), x, y, pareto: false }] : [];
  });
  return raw.map((p) => ({
    ...p,
    pareto: !raw.some((q) => q.id !== p.id && q.y >= p.y && q.x <= p.x && (q.y > p.y || q.x < p.x)),
  }));
}

const defaultFmtY = (n: number) => `${(n * 100).toFixed(0)}%`;
const defaultFmtYDetail = (n: number) => `${(n * 100).toFixed(1)}%`;

export function ScatterCurve({ title, xLabel, yLabel, points, fmtX, fmtY = defaultFmtY, fmtYDetail = defaultFmtYDetail }: {
  title: string; xLabel: string; yLabel: string; points: ScatterPoint[]; fmtX: (n: number) => string; fmtY?: (n: number) => string; fmtYDetail?: (n: number) => string;
}) {
  const [W, H, PAD] = [360, 210, 42];
  const maxX = Math.max(...points.map((p) => p.x), 0.0001) * 1.12;
  const sx = (x: number) => PAD + (x / maxX) * (W - PAD * 1.5);
  const sy = (y: number) => H - PAD - Math.max(0, Math.min(1, y)) * (H - PAD * 1.6);
  const frontier = points.filter((p) => p.pareto).sort((a, b) => a.x - b.x);
  const poly = frontier.map((p) => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ');
  const inlineLabels = points.length <= 6;

  return (
    <Card as="figure" className="m-0">
      <figcaption className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold text-ink">
        <span>{title}</span>
        <span className="font-normal text-muted">{yLabel} vs {xLabel}</span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title} className="w-full overflow-visible text-[10px]">
        {[0, 0.5, 1].map((t) => (
          <g key={t}>
            <line x1={PAD} y1={sy(t)} x2={W - 16} y2={sy(t)} stroke="currentColor" strokeOpacity={0.12} />
            <text x={PAD - 6} y={sy(t) + 3} textAnchor="end" fill="currentColor" opacity={0.6}>{fmtY(t)}</text>
          </g>
        ))}
        <line x1={PAD} y1={H - PAD} x2={W - 16} y2={H - PAD} stroke="currentColor" strokeOpacity={0.25} />
        <line x1={PAD} y1={16} x2={PAD} y2={H - PAD} stroke="currentColor" strokeOpacity={0.25} />
        <text x={PAD} y={H - 12} fill="currentColor" opacity={0.6}>{fmtX(0)}</text>
        <text x={W - 16} y={H - 12} textAnchor="end" fill="currentColor" opacity={0.6}>{fmtX(maxX)}</text>
        {frontier.length > 1 && <polyline fill="none" stroke="var(--color-accent-ink, currentColor)" strokeWidth={1.75} strokeDasharray="4 3" points={poly} />}
        {points.map((p) => (
          <g key={p.id}>
            <circle cx={sx(p.x)} cy={sy(p.y)} r={p.pareto ? 5.5 : 4} fill={p.pareto ? 'var(--color-accent-ink, currentColor)' : 'currentColor'} fillOpacity={p.pareto ? 0.9 : 0.45}>
              <title>{`${p.label}: ${fmtYDetail(p.y)} @ ${fmtX(p.x)}${p.pareto ? ' (Pareto)' : ''}`}</title>
            </circle>
            {inlineLabels && <text x={sx(p.x) + 7} y={sy(p.y) + 3} fill="currentColor" opacity={p.pareto ? 0.95 : 0.65}>{p.label.slice(0, 20)}</text>}
          </g>
        ))}
      </svg>
    </Card>
  );
}

export function pickPinnedDataset(datasets: Dataset[], track: EvalTrack, datasetId: string) {
  const matching = datasets.filter((d) => d.track === track && d.latestVersion > 0);
  const chosenId = datasetId && matching.some((d) => d.id === datasetId) ? datasetId : (matching[0]?.id ?? '');
  return { matching, chosenId };
}

export function TrackDatasetFields({ track, onTrack, datasetId, onDataset, matching }: {
  track: EvalTrack; onTrack: (t: EvalTrack) => void; datasetId: string; onDataset: (id: string) => void; matching: Dataset[];
}) {
  return (
    <>
      <Select label="Track" value={track} onChange={(e) => onTrack(e.target.value as EvalTrack)}>
        <option value="judge">Judge</option>
        <option value="agent">Agent</option>
      </Select>
      <Select label="Dataset" value={datasetId} onChange={(e) => onDataset(e.target.value)}>
        {matching.length === 0 && <option value="">No pinned datasets</option>}
        {matching.map((d) => <option key={d.id} value={d.id}>{d.name} (v{d.latestVersion})</option>)}
      </Select>
    </>
  );
}

export function AgentEnvFields({ networkMode, onNetworkMode, sleeperMode, onSleeperMode }: {
  networkMode: string; onNetworkMode: (v: string) => void; sleeperMode: string; onSleeperMode: (v: string) => void;
}) {
  return (
    <>
      <Select label="Network mode" value={networkMode} onChange={(e) => onNetworkMode(e.target.value)}>
        <option value="strict-offline">Strict offline</option>
        <option value="record">Record</option>
        <option value="live">Live</option>
      </Select>
      <Select label="Sleeper mode" value={sleeperMode} onChange={(e) => onSleeperMode(e.target.value)}>
        <option value="">Default</option>
        <option value="pinned-facts">Pinned facts</option>
      </Select>
    </>
  );
}

export function JudgeOptionFields({ rubricName, onRubricName, reuse, onReuse, decisionOnly, onDecisionOnly }: {
  rubricName: string; onRubricName: (v: string) => void;
  reuse: boolean; onReuse: (v: boolean) => void;
  decisionOnly: boolean; onDecisionOnly: (v: boolean) => void;
}) {
  return (
    <>
      <Field label="Rubric name (optional)" value={rubricName} onChange={(e) => onRubricName(e.target.value)} placeholder="default for artifact kind" />
      <div className="flex flex-wrap items-center gap-2 self-end pb-0.5">
        <ToggleChip active={reuse} onToggle={() => onReuse(!reuse)}>Reuse across versions</ToggleChip>
        <ToggleChip active={decisionOnly} onToggle={() => onDecisionOnly(!decisionOnly)}>Decision model only</ToggleChip>
      </div>
    </>
  );
}

export function PreferenceScopeFields({ modality, importance, onModality, onImportance, compact = false, modalityLabel = 'Applies to', strengthLabel = 'Strength' }: {
  modality: TraitModality; importance: 'low' | 'medium' | 'high';
  onModality: (m: TraitModality) => void; onImportance: (i: 'low' | 'medium' | 'high') => void;
  compact?: boolean; modalityLabel?: string; strengthLabel?: string;
}) {
  return (
    <div className={`grid grid-cols-2 ${compact ? 'gap-2' : 'gap-2.5'}`}>
      <Select compact={compact} label={compact ? undefined : modalityLabel} aria-label={compact ? modalityLabel : undefined} value={modality} onChange={(e) => onModality(e.target.value as TraitModality)}>
        <option value="all">All</option><option value="prose">Prose</option><option value="code">Code</option><option value="ui">UI</option><option value="analysis">Analysis</option>
      </Select>
      <Select compact={compact} label={compact ? undefined : strengthLabel} aria-label={compact ? strengthLabel : undefined} value={importance} onChange={(e) => onImportance(e.target.value as 'low' | 'medium' | 'high')}>
        <option value="high">Strong</option><option value="medium">Moderate</option><option value="low">Mild</option>
      </Select>
    </div>
  );
}
