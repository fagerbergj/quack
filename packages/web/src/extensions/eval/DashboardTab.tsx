import { useEffect, useState } from 'react';
import { StatusMark } from '../../StatusIcon.tsx';
import { Badge, Card, EmptyState, Select, ToggleChip } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { getDashboard, type DashboardArm, type DashboardCaseRow, type DashboardSummary, type Dataset } from './api.ts';
import { fmtCost, fmtDuration, fmtPct, fmtTokens, trackLabel } from './format.ts';
import { buildParetoPoints, ScatterCurve } from './ui.tsx';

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
    `${fmtTokens(t.input)} in`, `${fmtTokens(t.output)} out`, `${fmtTokens(t.cacheRead)} cached`,
    ...(t.reasoning > 0 ? [`${fmtTokens(t.reasoning)} reasoning`] : []),
    ...(t.cacheWrite > 0 ? [`${fmtTokens(t.cacheWrite)} cache write`] : []),
  ] : [];
  return <span title={parts.length > 0 ? parts.join(', ') : undefined}>{fmtTokens(total)}</span>;
}

function EfficiencyTable({ arms, perPassed, paretoCost, paretoSpeed }: {
  arms: DashboardArm[]; perPassed: boolean; paretoCost: Set<string>; paretoSpeed: Set<string>;
}) {
  return (
    <Card as="section" aria-label="Efficiency summary" className="overflow-x-auto">
      <h2 className="m-0 mb-3 text-[15px] font-semibold text-ink">Run Efficiency</h2>
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-line text-muted">
            <th className="py-2 pr-3 font-medium">Run / Model</th>
            <th className="py-2 pr-3 font-medium">Pass</th>
            <th className="py-2 pr-3 font-medium">Score</th>
            <th className="py-2 pr-3 font-medium">{perPassed ? '$/Passed' : '$/Task'}</th>
            <th className="py-2 pr-3 font-medium">Time (total / median)</th>
            <th className="py-2 pr-3 font-medium">Tokens</th>
            <th className="py-2 pr-3 font-medium">Cache</th>
            <th className="py-2 pr-3 font-medium">tok/s</th>
            <th className="py-2 font-medium">A/B (W/T/L)</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line tabular-nums">
          {arms.map((a) => (
            <tr key={a.runId}>
              <td className="py-2.5 pr-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-ink">{a.name}</span>
                  {paretoCost.has(a.runId) && <Badge tone="accent">Best $/task</Badge>}
                  {paretoSpeed.has(a.runId) && <Badge tone="accent">Fastest</Badge>}
                </div>
                <div className="text-[11px] text-muted">{a.modelLabel}</div>
              </td>
              <td className="py-2.5 pr-3 whitespace-nowrap">{fmtPct(a.passRate)} <span className="text-muted">({a.passedTrials}/{a.totalTrials})</span></td>
              <td className="py-2.5 pr-3">{a.meanScore?.toFixed(2) ?? '—'}</td>
              <td className="py-2.5 pr-3 whitespace-nowrap">{fmtCost(perPassed ? a.costPerPassedTaskUsd : a.costPerTaskUsd)}</td>
              <td
                title={a.meanTurns ? `p90 ${fmtDuration(a.p90WallMs ?? a.p90ActiveMs)}, ${a.meanTurns} avg turns` : `p90 ${fmtDuration(a.p90WallMs ?? a.p90ActiveMs)}`}
                className="py-2.5 pr-3 whitespace-nowrap"
              >
                <div>{fmtDuration(a.totalWallMs ?? a.medianActiveMs)} / {fmtDuration(a.medianWallMs ?? a.medianActiveMs)}</div>
                <div className="text-[11px] text-muted">p90 {fmtDuration(a.p90WallMs ?? a.p90ActiveMs)}</div>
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
                      <span title={`Cost ${fmtCost(cell.costUsd)}`} className="inline-flex items-center gap-1.5">
                        <StatusMark mark={cell.passed ? 'ok' : 'bad'} label={cell.passed ? 'Passed' : 'Failed'} />
                        <span>{fmtDuration(cell.activeMs)}</span>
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
      <div role="group" aria-label="Quality axis" className="flex items-center gap-1.5">
        <ToggleChip active={yMetric === 'passRate'} onToggle={() => onMetric('passRate')}>Pass rate</ToggleChip>
        <ToggleChip active={yMetric === 'meanScore'} onToggle={() => onMetric('meanScore')}>Mean score</ToggleChip>
      </div>
      <ToggleChip active={perPassed} onToggle={onPerPassed}>Per passed task</ToggleChip>
    </div>
  );
}

const Y_METRICS = {
  passRate: { label: 'Pass rate', value: (a: DashboardArm) => a.passRate, fmtY: undefined, fmtYDetail: undefined },
  meanScore: { label: 'Mean score', value: (a: DashboardArm) => a.meanScore, fmtY: (n: number) => n.toFixed(1), fmtYDetail: (n: number) => n.toFixed(2) },
} as const;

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

  const metric = Y_METRICS[yMetric];
  const costPoints = buildParetoPoints(data.arms, (a) => a.runId, (a) => a.name, (a) => (perPassed ? a.costPerPassedTaskUsd : a.costPerTaskUsd), metric.value);
  const speedPoints = buildParetoPoints(data.arms, (a) => a.runId, (a) => a.name, (a) => (perPassed ? a.activeMsPerPassedTask : (a.passedTrials > 0 || a.medianActiveMs > 0 ? a.medianActiveMs : null)), metric.value);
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
            <ScatterCurve title="Price / Task Curve" xLabel={perPassed ? '$/passed' : '$/task'} yLabel={metric.label} points={costPoints} fmtX={fmtCost} fmtY={metric.fmtY} fmtYDetail={metric.fmtYDetail} />
            <ScatterCurve title="Speed / Task Curve" xLabel={perPassed ? 'time/passed' : 'median time'} yLabel={metric.label} points={speedPoints} fmtX={fmtDuration} fmtY={metric.fmtY} fmtYDetail={metric.fmtYDetail} />
          </div>
          <EfficiencyTable arms={data.arms} perPassed={perPassed} paretoCost={paretoCost} paretoSpeed={paretoSpeed} />
          {data.cases.length > 0 && <CaseMatrix arms={data.arms} cases={data.cases} />}
        </>
      )}
    </div>
  );
}
