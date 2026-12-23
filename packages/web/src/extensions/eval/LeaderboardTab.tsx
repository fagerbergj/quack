import { useEffect, useState } from 'react';
import { Card, EmptyState, Meter, Segmented, Select } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { getLeaderboard, type EvalTrack, type LeaderboardCell, type LeaderboardMode, type LeaderboardRow, type LeaderboardSummary } from './api.ts';
import { fmtCost, fmtDuration, fmtPct } from './format.ts';
import { ScatterCurve } from './ui.tsx';

type SortKey = 'rank' | 'passRate' | 'meanScore' | 'speed' | 'cost';

const EMPTY: LeaderboardSummary = { track: 'agent', mode: 'latest', suites: [], models: [] };

function passTone(rate: number): 'success' | 'warning' | 'danger' {
  if (rate >= 0.9) return 'success';
  if (rate >= 0.7) return 'warning';
  return 'danger';
}

function formatAb(m: LeaderboardRow): string {
  const total = m.humanWins + m.humanTies + m.humanLosses;
  if (total === 0) return '—';
  return `${fmtPct(m.abWinRate)} (${m.humanWins}/${m.humanTies}/${m.humanLosses})`;
}

function sortModels(models: LeaderboardRow[], sortBy: SortKey): LeaderboardRow[] {
  if (sortBy === 'rank') return models;
  return [...models].sort((a, b) => {
    if (sortBy === 'passRate') return b.passRate - a.passRate || (b.meanScore ?? -1) - (a.meanScore ?? -1);
    if (sortBy === 'meanScore') return (b.meanScore ?? -1) - (a.meanScore ?? -1) || b.passRate - a.passRate;
    if (sortBy === 'speed') return (a.medianActiveMs || Infinity) - (b.medianActiveMs || Infinity);
    return (a.costPerTaskUsd ?? Infinity) - (b.costPerTaskUsd ?? Infinity);
  });
}

function LeaderboardTable({ models }: { models: LeaderboardRow[] }) {
  return (
    <Card as="section" aria-label="Model leaderboard" className="overflow-x-auto">
      <h2 className="m-0 mb-3 text-[15px] font-semibold text-ink">Model Rankings</h2>
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-line text-muted">
            <th className="py-2 pr-3 font-medium">#</th>
            <th className="py-2 pr-3 font-medium">Model</th>
            <th className="py-2 pr-3 font-medium">Suites</th>
            <th className="py-2 pr-3 font-medium">Pass Rate</th>
            <th className="py-2 pr-3 font-medium">Score</th>
            <th className="py-2 pr-3 font-medium">p50 Speed</th>
            <th className="py-2 pr-3 font-medium">tok/s</th>
            <th className="py-2 pr-3 font-medium">Cache</th>
            <th className="py-2 pr-3 font-medium">$/Task</th>
            <th className="py-2 font-medium">A/B (W/T/L)</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line tabular-nums">
          {models.map((m) => (
            <tr key={m.modelKey}>
              <td className="py-2.5 pr-3 font-semibold text-muted">#{m.rank}</td>
              <td className="py-2.5 pr-3">
                <div className="font-semibold text-ink">{m.modelLabel}</div>
                {(m.rank === 1 || m.paretoSpeed || m.paretoCost || m.timeoutTrials > 0) && (
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
                    {m.rank === 1 && <span className="font-semibold text-accent-ink">Leader</span>}
                    {m.paretoSpeed && <span>Fastest frontier</span>}
                    {m.paretoCost && <span>Best $/task</span>}
                    {m.timeoutTrials > 0 && (
                      <span title={`${m.timeoutTrials} timed out`} className="font-medium text-danger">
                        {m.timeoutTrials} timeout{m.timeoutTrials === 1 ? '' : 's'}
                      </span>
                    )}
                  </div>
                )}
              </td>
              <td className="py-2.5 pr-3 whitespace-nowrap">
                <span className={m.suitesCovered === m.totalSuites ? 'font-medium text-ink' : 'text-muted'}>
                  {m.suitesCovered}/{m.totalSuites}
                </span>
              </td>
              <td className="py-2.5 pr-3 whitespace-nowrap">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-ink">{fmtPct(m.passRate)}</span>
                  <span className="text-muted">({m.passedTrials}/{m.totalTrials})</span>
                </div>
                <div className="mt-1 w-24">
                  <Meter value={m.passRate * 100} max={100} label={`${m.modelLabel} pass rate`} tone={passTone(m.passRate)} />
                </div>
              </td>
              <td className="py-2.5 pr-3">{m.meanScore != null ? m.meanScore.toFixed(3) : '—'}</td>
              <td className="py-2.5 pr-3 whitespace-nowrap">{fmtDuration(m.medianActiveMs)}</td>
              <td className="py-2.5 pr-3">{m.tokensPerActiveSec ?? '—'}</td>
              <td className="py-2.5 pr-3">{fmtPct(m.cacheHitRate)}</td>
              <td className="py-2.5 pr-3 whitespace-nowrap">{fmtCost(m.costPerTaskUsd)}</td>
              <td className="py-2.5 whitespace-nowrap">{formatAb(m)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function SuiteCellView({ cell, onOpen }: { cell: LeaderboardCell; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      title={cell.runName}
      className="focus-ring flex min-h-11 w-full cursor-pointer flex-col items-start justify-center rounded-[10px] border-0 bg-transparent px-2 py-1 text-left transition hover:bg-soft sm:min-h-[34px]"
    >
      <div className="flex items-center gap-1.5 whitespace-nowrap">
        <span className={`font-semibold ${passTone(cell.passRate) === 'success' ? 'text-success' : passTone(cell.passRate) === 'warning' ? 'text-warning' : 'text-danger'}`}>
          {fmtPct(cell.passRate)}
        </span>
        <span className="text-[11px] text-muted">{cell.passedTrials}/{cell.totalTrials}</span>
      </div>
      <div className="mt-0.5 text-[11px] text-muted whitespace-nowrap">
        {cell.meanScore != null ? `${cell.meanScore.toFixed(2)} · ` : ''}{fmtDuration(cell.medianActiveMs)}
      </div>
    </button>
  );
}

function CrossSuiteMatrix({ models, suites, onOpenSuite }: {
  models: LeaderboardRow[]; suites: Array<{ suiteId: string; name: string }>; onOpenSuite: (suiteId: string) => void;
}) {
  return (
    <Card as="section" aria-label="Cross-suite matrix" className="overflow-x-auto">
      <h2 className="m-0 mb-3 text-[15px] font-semibold text-ink">Cross-Suite Matrix</h2>
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b border-line text-muted">
            <th className="py-2 pr-3 font-medium">Model</th>
            {suites.map((s) => (
              <th key={s.suiteId} className="py-2 pr-3 font-medium whitespace-nowrap">
                <button
                  type="button"
                  onClick={() => onOpenSuite(s.suiteId)}
                  className="focus-ring cursor-pointer border-0 bg-transparent p-0 font-medium text-link hover:underline"
                >
                  {s.name}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line tabular-nums">
          {models.map((m) => (
            <tr key={m.modelKey}>
              <td className="py-2 pr-3 font-semibold text-ink whitespace-nowrap">{m.modelLabel}</td>
              {suites.map((s) => {
                const cell = m.suites[s.suiteId];
                return (
                  <td key={s.suiteId} className="py-1.5 pr-2">
                    {cell ? <SuiteCellView cell={cell} onOpen={() => onOpenSuite(s.suiteId)} /> : <span className="px-2 text-muted">—</span>}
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

export function LeaderboardTab({ setError, onOpenSuite }: { setError: (m: string) => void; onOpenSuite: (suiteId: string) => void }) {
  const [track, setTrack] = useState<EvalTrack>('agent');
  const [mode, setMode] = useState<LeaderboardMode>('latest');
  const [sortBy, setSortBy] = useState<SortKey>('rank');

  const { data, error: loadError } = useLoad(
    () => getLeaderboard({ track, mode }),
    [track, mode],
    EMPTY,
  );

  useEffect(() => { if (loadError) setError(loadError); }, [loadError, setError]);

  const sorted = sortModels(data.models, sortBy);
  const speedPoints = sorted.flatMap((m) => (m.medianActiveMs > 0 ? [{ id: m.modelKey, label: m.modelLabel, x: m.medianActiveMs, y: m.passRate, pareto: m.paretoSpeed }] : []));
  const costPoints = sorted.flatMap((m) => (m.costPerTaskUsd != null ? [{ id: m.modelKey, label: m.modelLabel, x: m.costPerTaskUsd, y: m.passRate, pareto: m.paretoCost }] : []));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented label="Leaderboard track" value={track} options={[['agent', 'Agent'], ['judge', 'Judge']]} onChange={setTrack} />
        <Segmented label="Run selection" value={mode} options={[['latest', 'Latest run'], ['best', 'Best run']]} onChange={setMode} />
        <Select aria-label="Sort leaderboard" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortKey)} className="bg-surface">
          <option value="rank">Sort: Overall rank</option>
          <option value="passRate">Sort: Pass rate</option>
          <option value="meanScore">Sort: Mean score</option>
          <option value="speed">Sort: Fastest p50</option>
          <option value="cost">Sort: Lowest $/task</option>
        </Select>
      </div>

      {sorted.length === 0 ? (
        <EmptyState title={`No completed ${track} suite runs yet.`} />
      ) : (
        <>
          <LeaderboardTable models={sorted} />
          {data.suites.length > 0 && <CrossSuiteMatrix models={sorted} suites={data.suites} onOpenSuite={onOpenSuite} />}
          <div className="grid gap-4 md:grid-cols-2">
            <ScatterCurve title="Model Speed Frontier" xLabel="median p50" yLabel="Pass rate" points={speedPoints} fmtX={fmtDuration} />
            <ScatterCurve title="Model Cost Frontier" xLabel="$/task" yLabel="Pass rate" points={costPoints} fmtX={fmtCost} />
          </div>
        </>
      )}
    </div>
  );
}
