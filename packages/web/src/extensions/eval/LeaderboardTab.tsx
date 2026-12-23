import { useEffect, useState } from 'react';
import { Card, EmptyState, FilterButton, FilterChip, Meter, Select, TabBar, ToggleChip } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { getLeaderboard, type EvalTrack, type LeaderboardCell, type LeaderboardMode, type LeaderboardRow, type LeaderboardSummary } from './api.ts';
import { fmtCost, fmtDuration, fmtPct } from './format.ts';
import { ScatterCurve } from './ui.tsx';

type SortKey = 'rank' | 'passRate' | 'meanScore' | 'speed' | 'cost';

const EMPTY: LeaderboardSummary = { track: 'agent', mode: 'latest', suites: [], models: [] };

const SORT_LABELS: Record<SortKey, string> = {
  rank: 'Overall rank',
  passRate: 'Pass rate',
  meanScore: 'Mean score',
  speed: 'Fastest',
  cost: 'Lowest $/task',
};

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

function ModelTags({ m }: { m: LeaderboardRow }) {
  if (m.rank !== 1 && !m.paretoSpeed && !m.paretoCost && m.timeoutTrials === 0) return null;
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
      {m.rank === 1 && <span className="font-semibold text-accent-ink">Leader</span>}
      {m.paretoSpeed && <span>Fastest</span>}
      {m.paretoCost && <span>Best $/task</span>}
      {m.timeoutTrials > 0 && (
        <span title={`${m.timeoutTrials} timed out`} className="font-medium text-danger">
          {m.timeoutTrials} timeout{m.timeoutTrials === 1 ? '' : 's'}
        </span>
      )}
    </div>
  );
}

function LeaderboardMobileCards({ models }: { models: LeaderboardRow[] }) {
  return (
    <ul aria-label="Model rankings" className="m-0 flex list-none flex-col divide-y divide-line p-0 sm:hidden">
      {models.map((m) => (
        <li key={m.modelKey} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 tabular-nums">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5">
                <span className="text-xs font-semibold text-muted">#{m.rank}</span>
                <span className="truncate text-[13.5px] font-semibold text-ink">{m.modelLabel}</span>
              </div>
              <ModelTags m={m} />
            </div>
            <div className="flex-none text-right">
              <div className="text-[13.5px] font-semibold text-ink">{fmtPct(m.passRate)}</div>
              <div className="text-[11px] text-muted">{m.passedTrials}/{m.totalTrials} · {m.suitesCovered}/{m.totalSuites} suites</div>
            </div>
          </div>
          <Meter value={m.passRate * 100} max={100} label={`${m.modelLabel} pass rate`} tone={passTone(m.passRate)} />
          <dl className="m-0 grid grid-cols-3 gap-x-3 gap-y-1.5 pt-0.5 text-xs">
            <div>
              <dt className="text-[10.5px] text-muted">Score</dt>
              <dd className="m-0 font-medium text-ink">{m.meanScore != null ? m.meanScore.toFixed(3) : '—'}</dd>
            </div>
            <div>
              <dt className="text-[10.5px] text-muted">Speed</dt>
              <dd className="m-0 font-medium text-ink">{fmtDuration(m.medianActiveMs)}</dd>
            </div>
            <div>
              <dt className="text-[10.5px] text-muted">tok/s</dt>
              <dd className="m-0 font-medium text-ink">{m.tokensPerActiveSec ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-[10.5px] text-muted">Cache</dt>
              <dd className="m-0 font-medium text-ink">{fmtPct(m.cacheHitRate)}</dd>
            </div>
            <div>
              <dt className="text-[10.5px] text-muted">$/Task</dt>
              <dd className="m-0 font-medium text-ink">{fmtCost(m.costPerTaskUsd)}</dd>
            </div>
            <div>
              <dt className="text-[10.5px] text-muted">A/B</dt>
              <dd className="m-0 whitespace-nowrap font-medium text-ink">{formatAb(m)}</dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

function LeaderboardTable({ models }: { models: LeaderboardRow[] }) {
  return (
    <Card as="section" aria-label="Model leaderboard">
      <h2 className="m-0 mb-3 text-[15px] font-semibold text-ink">Model Rankings</h2>
      <LeaderboardMobileCards models={models} />
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-line text-muted">
              <th className="py-2 pr-3 font-medium">#</th>
              <th className="py-2 pr-3 font-medium">Model</th>
              <th className="py-2 pr-3 font-medium">Suites</th>
              <th className="py-2 pr-3 font-medium">Pass Rate</th>
              <th className="py-2 pr-3 font-medium">Score</th>
              <th className="py-2 pr-3 font-medium">Median speed</th>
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
                  <ModelTags m={m} />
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
      </div>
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
  const [filtersOpen, setFiltersOpen] = useState(false);

  const { data, error: loadError } = useLoad(
    () => getLeaderboard({ track, mode }),
    [track, mode],
    EMPTY,
  );

  useEffect(() => { if (loadError) setError(loadError); }, [loadError, setError]);

  const activeFilterCount = (mode !== 'latest' ? 1 : 0) + (sortBy !== 'rank' ? 1 : 0);
  const sorted = sortModels(data.models, sortBy);
  const speedPoints = sorted.flatMap((m) => (m.medianActiveMs > 0 ? [{ id: m.modelKey, label: m.modelLabel, x: m.medianActiveMs, y: m.passRate, pareto: m.paretoSpeed }] : []));
  const costPoints = sorted.flatMap((m) => (m.costPerTaskUsd != null ? [{ id: m.modelKey, label: m.modelLabel, x: m.costPerTaskUsd, y: m.passRate, pareto: m.paretoCost }] : []));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <TabBar
          label="Leaderboard track"
          value={track}
          options={[['agent', 'Agent'], ['judge', 'Judge']]}
          onChange={setTrack}
          trailing={
            <FilterButton
              open={filtersOpen}
              activeCount={activeFilterCount}
              onToggle={() => setFiltersOpen((v) => !v)}
              label="Filter leaderboard"
            />
          }
        />
        {filtersOpen && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-xl border border-line bg-surface p-3 shadow-card">
            <div role="group" aria-label="Run selection" className="flex flex-wrap items-center gap-1.5">
              <span className="mr-0.5 text-[11px] font-medium tracking-wider text-muted uppercase">Run</span>
              <ToggleChip active={mode === 'latest'} onToggle={() => setMode('latest')}>Latest run</ToggleChip>
              <ToggleChip active={mode === 'best'} onToggle={() => setMode('best')}>Best run</ToggleChip>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-medium tracking-wider text-muted uppercase">Sort</span>
              <Select aria-label="Sort leaderboard" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortKey)} className="bg-surface">
                <option value="rank">Overall rank</option>
                <option value="passRate">Pass rate</option>
                <option value="meanScore">Mean score</option>
                <option value="speed">Fastest</option>
                <option value="cost">Lowest $/task</option>
              </Select>
            </div>
          </div>
        )}
        {!filtersOpen && activeFilterCount > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {mode !== 'latest' && <FilterChip label="Best run" onRemove={() => setMode('latest')} />}
            {sortBy !== 'rank' && <FilterChip label={`Sort: ${SORT_LABELS[sortBy]}`} onRemove={() => setSortBy('rank')} />}
          </div>
        )}
      </div>

      {sorted.length === 0 ? (
        <EmptyState title={`No completed ${track} suite runs yet.`} />
      ) : (
        <>
          <LeaderboardTable models={sorted} />
          {data.suites.length > 0 && <CrossSuiteMatrix models={sorted} suites={data.suites} onOpenSuite={onOpenSuite} />}
          <div className="grid gap-4 md:grid-cols-2">
            <ScatterCurve title="Model Speed Frontier" xLabel="median time" yLabel="Pass rate" points={speedPoints} fmtX={fmtDuration} />
            <ScatterCurve title="Model Cost Frontier" xLabel="$/task" yLabel="Pass rate" points={costPoints} fmtX={fmtCost} />
          </div>
        </>
      )}
    </div>
  );
}
