import { useEffect, useState } from 'react';
import { useLoad } from '../../useLoad.ts';
import { getDashboard, type DashboardArm, type DashboardSummary, type Dataset } from './api.ts';

const fmtPct = (v: number | null) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
const fmtUsd = (v: number | null) => (v == null ? '—' : `$${v.toFixed(4)}`);
const fmtSec = (ms: number | null) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`);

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
  const [W, H, PAD] = [360, 210, 38];
  const maxX = Math.max(...points.map((p) => p.x), 0.0001) * 1.12;
  const sx = (x: number) => PAD + (x / maxX) * (W - PAD * 1.5);
  const sy = (y: number) => H - PAD - Math.max(0, Math.min(1, y)) * (H - PAD * 1.6);
  const frontier = points.filter((p) => p.pareto).sort((a, b) => a.x - b.x);
  const poly = frontier.map((p) => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ');
  const inlineLabels = points.length <= 6;

  return (
    <figure className="m-0 rounded-[18px] border border-line bg-surface p-3.5 shadow-card">
      <figcaption className="mb-2 flex items-center justify-between text-xs font-semibold text-ink">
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
            {inlineLabels && <text x={sx(p.x) + 7} y={sy(p.y) + 3} fill="currentColor" opacity={p.pareto ? 0.95 : 0.65}>{p.label.slice(0, 22)}</text>}
          </g>
        ))}
      </svg>
    </figure>
  );
}

const EMPTY: DashboardSummary = { warnings: [], arms: [], cases: [], preferencesCount: 0 };

export function DashboardTab({ datasets, setError }: { datasets: Dataset[]; setError: (m: string) => void }) {
  const pinned = datasets.filter((d) => d.latestVersion > 0);
  const [datasetId, setDatasetId] = useState(pinned[0]?.id ?? '');
  const [yMetric, setYMetric] = useState<'passRate' | 'meanScore'>('passRate');
  const [perPassed, setPerPassed] = useState(false);

  const chosen = datasetId && pinned.some((d) => d.id === datasetId) ? datasetId : (pinned[0]?.id ?? '');
  const { data, error: loadError } = useLoad(() => (chosen ? getDashboard({ datasetId: chosen }) : Promise.resolve(EMPTY)), [chosen], EMPTY);

  useEffect(() => { if (loadError) setError(loadError); }, [loadError, setError]);

  const yOf = (a: DashboardArm) => (yMetric === 'meanScore' ? a.meanScore : a.passRate);
  const costPoints = buildPoints(data.arms, (a) => (perPassed ? a.costPerPassedTaskUsd : a.costPerTaskUsd), yOf);
  const speedPoints = buildPoints(data.arms, (a) => {
    const ms = perPassed ? a.activeMsPerPassedTask : (a.passedTrials > 0 || a.medianActiveMs > 0 ? a.medianActiveMs : null);
    return ms == null ? null : ms / 1000;
  }, yOf);
  const paretoCostIds = new Set(costPoints.filter((p) => p.pareto).map((p) => p.id));
  const paretoSpeedIds = new Set(speedPoints.filter((p) => p.pareto).map((p) => p.id));

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3 text-xs text-muted">
        <label className="flex items-center gap-1.5">
          Dataset
          <select value={chosen} onChange={(e) => setDatasetId(e.target.value)} className="rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-ink">
            {pinned.length === 0 && <option value="">No pinned datasets</option>}
            {pinned.map((d) => <option key={d.id} value={d.id}>{d.name} ({d.track}, v{d.latestVersion})</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          Quality axis
          <select value={yMetric} onChange={(e) => setYMetric(e.target.value as 'passRate' | 'meanScore')} className="rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-ink">
            <option value="passRate">Pass rate</option>
            <option value="meanScore">Mean score</option>
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={perPassed} onChange={(e) => setPerPassed(e.target.checked)} />
          Per passed task (cost/time adjusted for failures)
        </label>
      </div>

      {data.warnings && data.warnings.length > 0 && (
        <div role="note" className="mb-3 rounded-xl bg-warning-bg px-3 py-2 text-xs text-warning">
          {data.warnings.map((w) => <p key={w} className="m-0">{w}</p>)}
        </div>
      )}

      {data.arms.length === 0 ? (
        <p className="text-sm text-muted">No finished runs for this dataset yet.</p>
      ) : (
        <>
          <div className="mb-5 grid gap-3 md:grid-cols-2">
            <ScatterCurve title="Price / Task Curve" xLabel={perPassed ? '$/passed task' : '$/task'} yLabel={yMetric === 'passRate' ? 'Pass rate' : 'Mean score'} points={costPoints} fmtX={(n) => `$${n.toFixed(4)}`} />
            <ScatterCurve title="Speed / Task Curve" xLabel={perPassed ? 'active s/passed' : 'active p50 (s)'} yLabel={yMetric === 'passRate' ? 'Pass rate' : 'Mean score'} points={speedPoints} fmtX={(n) => `${n.toFixed(1)}s`} />
          </div>

          <section aria-label="Efficiency summary" className="mb-5 overflow-x-auto rounded-[18px] border border-line bg-surface p-3.5 shadow-card">
            <h2 className="m-0 mb-2 text-[14px] font-semibold text-ink">Model & Arm Efficiency</h2>
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-line text-muted">
                  <th className="py-1.5 pr-3 font-medium">Run / Model</th>
                  <th className="py-1.5 pr-3 font-medium">Pass</th>
                  <th className="py-1.5 pr-3 font-medium">Score</th>
                  <th className="py-1.5 pr-3 font-medium">$/Task</th>
                  <th className="py-1.5 pr-3 font-medium">$/Passed</th>
                  <th className="py-1.5 pr-3 font-medium">p50 / p90</th>
                  <th className="py-1.5 pr-3 font-medium">Cache</th>
                  <th className="py-1.5 pr-3 font-medium">tok/s</th>
                  <th className="py-1.5 font-medium">Human W/T/L</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line tabular-nums">
                {data.arms.map((a) => (
                  <tr key={a.runId}>
                    <td className="py-2 pr-3">
                      <div className="font-semibold text-ink">{a.name}</div>
                      <div className="text-[11px] text-muted">
                        {a.modelLabel}
                        {paretoCostIds.has(a.runId) && ' · Pareto $'}
                        {paretoSpeedIds.has(a.runId) && ' · Pareto speed'}
                      </div>
                    </td>
                    <td className="py-2 pr-3">{fmtPct(a.passRate)} ({a.passedTrials}/{a.totalTrials})</td>
                    <td className="py-2 pr-3">{a.meanScore?.toFixed(3) ?? '—'}</td>
                    <td className="py-2 pr-3">{fmtUsd(a.costPerTaskUsd)}</td>
                    <td className="py-2 pr-3">{fmtUsd(a.costPerPassedTaskUsd)}</td>
                    <td className="py-2 pr-3">{fmtSec(a.medianActiveMs)} / {fmtSec(a.p90ActiveMs)}</td>
                    <td className="py-2 pr-3">{fmtPct(a.cacheHitRate)}</td>
                    <td className="py-2 pr-3">{a.tokensPerActiveSec ?? '—'}</td>
                    <td className="py-2">{a.humanWins + a.humanTies + a.humanLosses > 0 ? `${a.humanWins}/${a.humanTies}/${a.humanLosses}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          {data.cases.length > 0 && (
            <section aria-label="Per-case matrix" className="overflow-x-auto rounded-[18px] border border-line bg-surface p-3.5 shadow-card">
              <h2 className="m-0 mb-2 text-[14px] font-semibold text-ink">Per-Case Task Matrix</h2>
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-line text-muted">
                    <th className="py-1.5 pr-3 font-medium">Case</th>
                    {data.arms.map((a) => <th key={a.runId} className="py-1.5 pr-3 font-medium">{a.name}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line tabular-nums">
                  {data.cases.map((row) => (
                    <tr key={row.caseId}>
                      <td className="py-2 pr-3 font-medium text-ink">{row.title}</td>
                      {data.arms.map((a) => {
                        const cell = row.cells[a.runId];
                        return (
                          <td key={a.runId} className="py-2 pr-3 text-muted">
                            {cell ? `${cell.passed ? 'pass' : 'fail'} · ${fmtSec(cell.activeMs)} · ${fmtUsd(cell.costUsd)}` : '—'}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </>
      )}
    </div>
  );
}
