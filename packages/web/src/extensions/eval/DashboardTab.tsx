import { useEffect, useState } from 'react';
import { StatusMark } from '../../StatusIcon.tsx';
import { Card, EmptyState, Segmented, Select, ToggleChip } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { getDashboard, type DashboardArm, type DashboardCaseRow, type DashboardSummary, type Dataset } from './api.ts';
import { fmtCost, fmtDuration, fmtPct, fmtTokens, trackLabel } from './format.ts';

type Point = { id: string; label: string; x: number; y: number; pareto: boolean };

/** Marks Pareto-optimal points directly on the plotted (minimize x, maximize y) coordinates. */
function buildPoints(arms: DashboardArm[], getX: (a: DashboardArm) => number | null, getY: (a: DashboardArm) => number | null): Point[] {
  const raw = arms.flatMap((a) => {
    const [x, y] = [getX(a), getY(a)];
    return x != null && y != null ? [{ id: a.runId, label: a.name, x, y, pareto: false }] : [];
  });
  return raw.map((p) => ({
    ...p,
    pareto: !raw.some((q) => q.id !== p.id && q.y >= p.y && q.x <= p.x && (q.y > p.y || q.x < p.x)),
  }));
}

function ScatterCurve({ title, xLabel, yLabel, points, fmtX }: {
  title: string; xLabel: string; yLabel: string; points: Point[]; fmtX: (n: number) => string;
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
            <text x={PAD - 6} y={sy(t) + 3} textAnchor="end" fill="currentColor" opacity={0.6}>{(t * 100).toFixed(0)}%</text>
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
              <title>{`${p.label}: ${(p.y * 100).toFixed(1)}% @ ${fmtX(p.x)}${p.pareto ? ' (Pareto)' : ''}`}</title>
            </circle>
            {inlineLabels && <text x={sx(p.x) + 7} y={sy(p.y) + 3} fill="currentColor" opacity={p.pareto ? 0.95 : 0.65}>{p.label.slice(0, 20)}</text>}
          </g>
        ))}
      </svg>
    </Card>
  );
}

function formatAbCell(a: DashboardArm): string {
  const total = a.humanWins + a.humanTies + a.humanLosses;
  if (total === 0) return '—';
  const rate = a.abWinRate ?? (a.humanWins + 0.5 * a.humanTies) / total;
  return `${fmtPct(rate)} (${a.humanWins}/${a.humanTies}/${a.humanLosses})`;
}

function TokenCell({ arm }: { arm: DashboardArm }) {
  const t = arm.tokens;
  const total = arm.totalTokens ?? (t ? t.input + t.cacheRead + t.cacheWrite + t.output + t.reasoning : null);
  if (total == null) return <>—</>;
  const parts = t ? [
    `${fmtTokens(t.input)} in`, `${fmtTokens(t.output)} out`, `${fmtTokens(t.cacheRead)} cr`,
    ...(t.reasoning > 0 ? [`${fmtTokens(t.reasoning)} r`] : []),
    ...(t.cacheWrite > 0 ? [`${fmtTokens(t.cacheWrite)} cw`] : []),
  ] : [];
  return (
    <div>
      <div>{fmtTokens(total)}</div>
      {parts.length > 0 && <div className="text-[11px] text-muted">{parts.join(' · ')}</div>}
    </div>
  );
}

function EfficiencyTable({ arms, perPassed, paretoCost, paretoSpeed }: {
  arms: DashboardArm[]; perPassed: boolean; paretoCost: Set<string>; paretoSpeed: Set<string>;
}) {
  return (
    <Card as="section" aria-label="Efficiency summary" className="overflow-x-auto">
      <h2 className="m-0 mb-3 text-[15px] font-semibold text-ink">Model & Arm Efficiency</h2>
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-line text-muted">
            <th className="py-2 pr-3 font-medium">Run / Model</th>
            <th className="py-2 pr-3 font-medium">Pass</th>
            <th className="py-2 pr-3 font-medium">Score</th>
            <th className="py-2 pr-3 font-medium">{perPassed ? '$/Passed' : '$/Task'}</th>
            <th className="py-2 pr-3 font-medium">Wall (tot / p50)</th>
            <th className="py-2 pr-3 font-medium">Tokens (in / out / cr)</th>
            <th className="py-2 pr-3 font-medium">Cache</th>
            <th className="py-2 pr-3 font-medium">tok/s</th>
            <th className="py-2 font-medium">A/B (W/T/L)</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line tabular-nums">
          {arms.map((a) => (
            <tr key={a.runId}>
              <td className="py-2.5 pr-3">
                <div className="font-semibold text-ink">{a.name}</div>
                <div className="text-[11px] text-muted">
                  {a.modelLabel}
                  {paretoCost.has(a.runId) && <span className="text-accent-ink"> · Pareto $</span>}
                  {paretoSpeed.has(a.runId) && <span className="text-accent-ink"> · Pareto speed</span>}
                </div>
              </td>
              <td className="py-2.5 pr-3 whitespace-nowrap">{fmtPct(a.passRate)} <span className="text-muted">({a.passedTrials}/{a.totalTrials})</span></td>
              <td className="py-2.5 pr-3">{a.meanScore?.toFixed(2) ?? '—'}</td>
              <td className="py-2.5 pr-3 whitespace-nowrap">{fmtCost(perPassed ? a.costPerPassedTaskUsd : a.costPerTaskUsd)}</td>
              <td className="py-2.5 pr-3 whitespace-nowrap">
                <div>{fmtDuration(a.totalWallMs ?? a.medianActiveMs)} / {fmtDuration(a.medianWallMs ?? a.medianActiveMs)}</div>
                <div className="text-[11px] text-muted">p90 {fmtDuration(a.p90WallMs ?? a.p90ActiveMs)}{a.meanTurns ? ` · ${a.meanTurns}t` : ''}</div>
              </td>
              <td className="py-2.5 pr-3 whitespace-nowrap"><TokenCell arm={a} /></td>
              <td className="py-2.5 pr-3">{fmtPct(a.cacheHitRate)}</td>
              <td className="py-2.5 pr-3">{a.tokensPerActiveSec ?? '—'}</td>
              <td className="py-2.5 whitespace-nowrap">{formatAbCell(a)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function CaseMatrix({ arms, cases }: { arms: DashboardArm[]; cases: DashboardCaseRow[] }) {
  return (
    <Card as="section" aria-label="Per-case matrix" className="overflow-x-auto">
      <h2 className="m-0 mb-3 text-[15px] font-semibold text-ink">Per-Case Task Matrix</h2>
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-line text-muted">
            <th className="py-2 pr-3 font-medium">Case</th>
            {arms.map((a) => <th key={a.runId} className="py-2 pr-3 font-medium whitespace-nowrap">{a.name}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-line tabular-nums">
          {cases.map((row) => (
            <tr key={row.caseId}>
              <td className="py-2.5 pr-3 font-medium text-ink">{row.title}</td>
              {arms.map((a) => {
                const cell = row.cells[a.runId];
                return (
                  <td key={a.runId} className="py-2.5 pr-3 text-muted whitespace-nowrap">
                    {cell ? (
                      <span className="inline-flex items-center gap-1.5">
                        <StatusMark mark={cell.passed ? 'ok' : 'bad'} label={cell.passed ? 'Passed' : 'Failed'} />
                        <span>{fmtDuration(cell.activeMs)} · {fmtCost(cell.costUsd)}</span>
                      </span>
                    ) : '—'}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

const EMPTY: DashboardSummary = { warnings: [], arms: [], cases: [], preferencesCount: 0 };

function DashboardControls({ pinned, fixedDatasetId, chosen, onDataset, yMetric, onMetric, perPassed, onPerPassed }: {
  pinned: Dataset[]; fixedDatasetId?: string; chosen: string; onDataset: (id: string) => void;
  yMetric: 'passRate' | 'meanScore'; onMetric: (m: 'passRate' | 'meanScore') => void; perPassed: boolean; onPerPassed: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {!fixedDatasetId && (
        <Select aria-label="Dataset" value={chosen} onChange={(e) => onDataset(e.target.value)} className="max-w-full bg-surface">
          {pinned.length === 0 && <option value="">No pinned datasets</option>}
          {pinned.map((d) => <option key={d.id} value={d.id}>{d.name} ({trackLabel(d.track)} v{d.latestVersion})</option>)}
        </Select>
      )}
      <Segmented label="Quality axis" value={yMetric} options={[['passRate', 'Pass rate'], ['meanScore', 'Mean score']]} onChange={onMetric} />
      <ToggleChip active={perPassed} onToggle={onPerPassed}>Per passed task</ToggleChip>
    </div>
  );
}

export function DashboardTab({ datasets, fixedDatasetId, fixedSuiteId, setError }: { datasets: Dataset[]; fixedDatasetId?: string; fixedSuiteId?: string; setError: (m: string) => void }) {
  const pinned = datasets.filter((d) => d.latestVersion > 0);
  const [datasetId, setDatasetId] = useState(fixedDatasetId ?? pinned[0]?.id ?? '');
  const [yMetric, setYMetric] = useState<'passRate' | 'meanScore'>('passRate');
  const [perPassed, setPerPassed] = useState(false);

  const chosen = fixedDatasetId ?? (datasetId && pinned.some((d) => d.id === datasetId) ? datasetId : (pinned[0]?.id ?? ''));
  const { data, error: loadError } = useLoad(
    () => (chosen ? getDashboard({ datasetId: chosen, ...(fixedSuiteId && { suiteId: fixedSuiteId }) }) : Promise.resolve(EMPTY)),
    [chosen, fixedSuiteId],
    EMPTY,
  );

  useEffect(() => { if (loadError) setError(loadError); }, [loadError, setError]);

  const yOf = (a: DashboardArm) => (yMetric === 'meanScore' ? a.meanScore : a.passRate);
  const yLabel = yMetric === 'passRate' ? 'Pass rate' : 'Mean score';
  const costPoints = buildPoints(data.arms, (a) => (perPassed ? a.costPerPassedTaskUsd : a.costPerTaskUsd), yOf);
  const speedPoints = buildPoints(data.arms, (a) => (perPassed ? a.activeMsPerPassedTask : (a.passedTrials > 0 || a.medianActiveMs > 0 ? a.medianActiveMs : null)), yOf);
  const paretoCost = new Set(costPoints.filter((p) => p.pareto).map((p) => p.id));
  const paretoSpeed = new Set(speedPoints.filter((p) => p.pareto).map((p) => p.id));

  return (
    <div className="flex flex-col gap-4">
      <DashboardControls pinned={pinned} fixedDatasetId={fixedDatasetId} chosen={chosen} onDataset={setDatasetId} yMetric={yMetric} onMetric={setYMetric} perPassed={perPassed} onPerPassed={() => setPerPassed((v) => !v)} />

      {data.warnings && data.warnings.length > 0 && (
        <div role="note" className="rounded-xl bg-warning-bg px-3.5 py-2.5 text-xs text-warning">
          {data.warnings.map((w) => <p key={w} className="m-0">{w}</p>)}
        </div>
      )}

      {data.arms.length === 0 ? (
        <EmptyState title="No finished runs for this dataset yet." />
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            <ScatterCurve title="Price / Task Curve" xLabel={perPassed ? '$/passed' : '$/task'} yLabel={yLabel} points={costPoints} fmtX={fmtCost} />
            <ScatterCurve title="Speed / Task Curve" xLabel={perPassed ? 'time/passed' : 'p50 time'} yLabel={yLabel} points={speedPoints} fmtX={fmtDuration} />
          </div>
          <EfficiencyTable arms={data.arms} perPassed={perPassed} paretoCost={paretoCost} paretoSpeed={paretoSpeed} />
          {data.cases.length > 0 && <CaseMatrix arms={data.arms} cases={data.cases} />}
        </>
      )}
    </div>
  );
}
