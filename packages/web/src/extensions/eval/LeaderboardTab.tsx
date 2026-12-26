import { useEffect, useState } from 'react';
import { Badge, Button, Card, EmptyState, FilterButton, FilterChip, IconButton, Meter, Select, TabBar, ToggleChip } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import {
  getLeaderboard,
  type EvalTrack,
  type LeaderboardCell,
  type LeaderboardEntry,
  type LeaderboardMode,
  type LeaderboardRow,
  type LeaderboardSummary,
} from './api.ts';
import { fmtCost, fmtDuration, fmtPct } from './format.ts';
import { ScatterCurve } from './ui.tsx';

type SortKey = 'rank' | 'passRate' | 'meanScore' | 'speed' | 'cost' | 'taste';

const EMPTY: LeaderboardSummary = { track: 'agent', mode: 'latest', suites: [], models: [], entries: [] };

const SORT_LABELS: Record<SortKey, string> = {
  rank: 'Overall rank',
  passRate: 'Pass rate',
  meanScore: 'Mean score',
  speed: 'Fastest',
  cost: 'Lowest $/task',
  taste: 'Taste rating (BT)',
};

function passTone(rate: number): 'success' | 'warning' | 'danger' {
  if (rate >= 0.9) return 'success';
  if (rate >= 0.7) return 'warning';
  return 'danger';
}

function entryFromLegacyRow(m: LeaderboardRow): LeaderboardEntry {
  const votes = m.humanWins + m.humanTies + m.humanLosses;
  return {
    modelId: m.modelKey,
    displayName: m.modelLabel,
    correctness: {
      passRate: m.passRate,
      meanScore: m.meanScore,
      suiteCoverage: { coveredSuites: m.suitesCovered, totalSuites: m.totalSuites, coverageRate: m.totalSuites ? m.suitesCovered / m.totalSuites : 0 },
      trials: m.totalTrials,
    },
    systems: {
      medianActiveLatencyMs: m.medianActiveMs || null,
      tokensPerActiveSec: m.tokensPerActiveSec,
      cacheHitRate: m.cacheHitRate,
      timeoutTrials: m.timeoutTrials,
      timeoutRate: m.totalTrials ? m.timeoutTrials / m.totalTrials : 0,
      costPerTaskUsd: m.costPerTaskUsd,
    },
    preference: {
      rating: null,
      ratingCi: null,
      voteCount: votes,
      provisional: votes < 5,
      wins: m.humanWins,
      ties: m.humanTies,
      losses: m.humanLosses,
      winRate: m.abWinRate,
      meanMargin: null,
      ratingMethod: 'bradley-terry',
    },
    tasteAlignedJudge: null,
    pareto: { isParetoOptimal: m.paretoSpeed || m.paretoCost, dominatedBy: [] },
    freshnessSummary: { current: m.suitesCovered, stale: 0, missing: Math.max(0, m.totalSuites - m.suitesCovered), total: m.totalSuites },
    suites: Object.values(m.suites),
  };
}

function formatRating(p: LeaderboardEntry['preference']): { text: string; ci: string | null } {
  if (p.rating == null) return { text: '—', ci: null };
  const half = p.ratingCi ? Math.round((p.ratingCi.high - p.ratingCi.low) / 2) : null;
  return { text: String(Math.round(p.rating)), ci: half != null ? `± ${half}` : null };
}

function formatWinVotes(p: LeaderboardEntry['preference']): string {
  if (p.voteCount === 0) return '—';
  return `${fmtPct(p.winRate)} · ${p.voteCount}`;
}

function sortEntries(list: Array<{ row: LeaderboardRow; entry: LeaderboardEntry }>, sortBy: SortKey) {
  if (sortBy === 'rank') return list;
  return [...list].sort((a, b) => {
    if (sortBy === 'passRate') return b.entry.correctness.passRate - a.entry.correctness.passRate;
    if (sortBy === 'meanScore') return (b.entry.correctness.meanScore ?? -1) - (a.entry.correctness.meanScore ?? -1);
    if (sortBy === 'speed') return (a.entry.systems.medianActiveLatencyMs ?? Infinity) - (b.entry.systems.medianActiveLatencyMs ?? Infinity);
    if (sortBy === 'cost') return (a.entry.systems.costPerTaskUsd ?? Infinity) - (b.entry.systems.costPerTaskUsd ?? Infinity);
    return (b.entry.preference.rating ?? -Infinity) - (a.entry.preference.rating ?? -Infinity);
  });
}

function ModelTags({ m, e }: { m: LeaderboardRow; e: LeaderboardEntry }) {
  const stale = e.freshnessSummary.stale + e.freshnessSummary.missing;
  if (m.rank !== 1 && !m.paretoSpeed && !m.paretoCost && m.timeoutTrials === 0 && stale === 0) return null;
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
      {m.rank === 1 && <span className="font-semibold text-accent-ink">Leader</span>}
      {m.paretoSpeed && <span>Fastest</span>}
      {m.paretoCost && <span>Best $/task</span>}
      {stale > 0 && <span className="font-medium text-warning">{stale} stale</span>}
      {m.timeoutTrials > 0 && (
        <span title={`${m.timeoutTrials} timed out`} className="font-medium text-danger">
          {m.timeoutTrials} timeout{m.timeoutTrials === 1 ? '' : 's'}
        </span>
      )}
    </div>
  );
}

function LeaderboardMobileCards({ items, onOpenArena }: { items: Array<{ row: LeaderboardRow; entry: LeaderboardEntry }>; onOpenArena?: () => void }) {
  return (
    <ul aria-label="Model rankings" className="m-0 flex list-none flex-col divide-y divide-line p-0 sm:hidden">
      {items.map(({ row: m, entry: e }) => {
        const bt = formatRating(e.preference);
        return (
          <li key={m.modelKey} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 tabular-nums">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-1.5">
                  <span className="text-xs font-semibold text-muted">#{m.rank}</span>
                  <span className="truncate text-[13.5px] font-semibold text-ink">{m.modelLabel}</span>
                </div>
                <ModelTags m={m} e={e} />
              </div>
              {onOpenArena && <Button size="sm" variant="primary" onClick={onOpenArena}>Arena</Button>}
            </div>
            <Meter value={e.correctness.passRate * 100} max={100} label={`${m.modelLabel} pass rate`} tone={passTone(e.correctness.passRate)} />
            <dl className="m-0 grid grid-cols-3 gap-x-3 gap-y-1.5 pt-0.5 text-xs">
              <div><dt className="text-[10.5px] text-muted">Pass</dt><dd className="m-0 font-medium text-ink">{fmtPct(e.correctness.passRate)}</dd></div>
              <div><dt className="text-[10.5px] text-muted">Score</dt><dd className="m-0 font-medium text-ink">{e.correctness.meanScore != null ? e.correctness.meanScore.toFixed(3) : '—'}</dd></div>
              <div><dt className="text-[10.5px] text-muted">Latency</dt><dd className="m-0 font-medium text-ink">{fmtDuration(e.systems.medianActiveLatencyMs ?? 0)}</dd></div>
              <div><dt className="text-[10.5px] text-muted">tok/s</dt><dd className="m-0 font-medium text-ink">{e.systems.tokensPerActiveSec ?? '—'}</dd></div>
              <div><dt className="text-[10.5px] text-muted">Cache</dt><dd className="m-0 font-medium text-ink">{fmtPct(e.systems.cacheHitRate)}</dd></div>
              <div>
                <dt className="text-[10.5px] text-muted">Taste (BT)</dt>
                <dd className="m-0 font-medium text-ink">
                  {bt.text}{bt.ci ? ` ${bt.ci}` : ''}
                  {e.preference.provisional && e.preference.voteCount > 0 && <span className="ml-1 text-[10px] text-warning">Provisional</span>}
                </dd>
              </div>
              {e.tasteAlignedJudge && (
                <div><dt className="text-[10.5px] text-muted">Judge (auto)</dt><dd className="m-0 font-medium text-muted">{e.tasteAlignedJudge.judgeRating ?? fmtPct(e.tasteAlignedJudge.judgeWinRate)}</dd></div>
              )}
            </dl>
          </li>
        );
      })}
    </ul>
  );
}

function TasteJudgeCell({ judge }: { judge: LeaderboardEntry['tasteAlignedJudge'] }) {
  if (!judge) return <span className="text-muted">—</span>;
  return (
    <span title="Automated taste-aligned judge signal — separate from your votes" className="inline-block rounded-lg border border-dashed border-line-strong px-2 py-0.5 italic text-muted">
      {judge.judgeRating != null ? judge.judgeRating : fmtPct(judge.judgeWinRate)}
    </span>
  );
}

function ThreePillarRowGroup({ m, e, expanded, onToggle, onOpenArena }: {
  m: LeaderboardRow; e: LeaderboardEntry; expanded: boolean; onToggle: () => void; onOpenArena?: () => void;
}) {
  const bt = formatRating(e.preference);
  const staleCount = e.freshnessSummary.stale + e.freshnessSummary.missing;
  const detailParts = [
    e.systems.timeoutTrials > 0 ? `${e.systems.timeoutTrials} timeout(s)` : '',
    e.freshnessSummary.stale > 0 ? `${e.freshnessSummary.stale} stale suite(s)` : '',
    e.freshnessSummary.missing > 0 ? `${e.freshnessSummary.missing} missing suite(s)` : '',
  ].filter(Boolean);

  return (
    <>
      <tr>
        <td className="py-2.5 pr-3">
          <div className="flex items-baseline gap-1.5">
            <span className="font-semibold text-muted">#{m.rank}</span>
            <span className="font-semibold text-ink">{m.modelLabel}</span>
          </div>
          <ModelTags m={m} e={e} />
        </td>
        <td className="py-2.5 pr-3 whitespace-nowrap">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-ink">{fmtPct(e.correctness.passRate)}</span>
            <span className="text-muted">({m.passedTrials}/{m.totalTrials})</span>
          </div>
          <div className="mt-1 w-20">
            <Meter value={e.correctness.passRate * 100} max={100} label={`${m.modelLabel} pass rate`} tone={passTone(e.correctness.passRate)} />
          </div>
        </td>
        <td className="py-2.5 pr-3">{e.correctness.meanScore != null ? e.correctness.meanScore.toFixed(3) : '—'}</td>
        <td className="py-2.5 pr-3 whitespace-nowrap">
          <span>{e.correctness.suiteCoverage.coveredSuites}/{e.correctness.suiteCoverage.totalSuites}</span>
          {staleCount > 0 && <span className="ml-1.5 text-[11px] font-medium text-warning">· {staleCount} stale</span>}
        </td>
        <td className="py-2.5 pr-3 whitespace-nowrap">{fmtDuration(e.systems.medianActiveLatencyMs ?? 0)}</td>
        <td className="py-2.5 pr-3">{e.systems.tokensPerActiveSec ?? '—'}</td>
        <td className="py-2.5 pr-3">{fmtPct(e.systems.cacheHitRate)}</td>
        <td className="py-2.5 pr-3 whitespace-nowrap">{fmtCost(e.systems.costPerTaskUsd)}</td>
        <td className="py-2.5 pr-3 whitespace-nowrap">
          {e.preference.rating != null ? (
            <span><strong className="text-ink">{bt.text}</strong> {bt.ci && <span className="text-muted">{bt.ci}</span>}</span>
          ) : (
            <Badge tone="warning" title="Fewer than 5 human Arena votes">Provisional (&lt;5 votes)</Badge>
          )}
        </td>
        <td className="py-2.5 pr-3 whitespace-nowrap">{formatWinVotes(e.preference)}</td>
        <td className="py-2.5 pr-3 whitespace-nowrap"><TasteJudgeCell judge={e.tasteAlignedJudge} /></td>
        <td className="py-2.5 pl-2 text-right whitespace-nowrap">
          <div className="inline-flex items-center gap-0.5">
            {onOpenArena && <IconButton label={`Compare ${m.modelLabel} in Arena`} size="sm" onClick={onOpenArena}>⇄</IconButton>}
            <IconButton label={`Details for ${m.modelLabel}`} size="sm" onClick={onToggle}>{expanded ? '▲' : '▼'}</IconButton>
          </div>
        </td>
      </tr>
      {expanded && (
        <tr className="bg-soft/60 text-xs text-ink-2">
          <td colSpan={12} className="px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                W/T/L: <strong>{e.preference.wins}/{e.preference.ties}/{e.preference.losses}</strong>
                {detailParts.length > 0 ? ` · ${detailParts.join(' · ')}` : ''}
              </span>
              {onOpenArena && <Button size="sm" onClick={onOpenArena}>Vote on it in Arena →</Button>}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function ThreePillarTable({ items, onOpenArena }: { items: Array<{ row: LeaderboardRow; entry: LeaderboardEntry }>; onOpenArena?: () => void }) {
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  return (
    <Card as="section" aria-label="Model leaderboard">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-[15px] font-semibold text-ink">Model Rankings</h2>
        <div className="flex flex-wrap gap-3 text-[11px] text-muted">
          <span><strong className="text-ink">1 · Correctness</strong></span>
          <span><strong className="text-ink">2 · Speed &amp; Caching</strong></span>
          <span><strong className="text-ink">3 · Taste</strong></span>
        </div>
      </div>
      <LeaderboardMobileCards items={items} onOpenArena={onOpenArena} />
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-line bg-soft/60 text-[11px] uppercase tracking-wide text-muted">
              <th rowSpan={2} className="py-2 pr-3 font-medium">Model</th>
              <th colSpan={3} className="border-b border-line py-1.5 text-center font-medium">Correctness</th>
              <th colSpan={4} className="border-b border-line py-1.5 text-center font-medium">Speed &amp; Caching</th>
              <th colSpan={3} className="border-b border-line py-1.5 text-center font-medium">Taste / Preference</th>
              <th rowSpan={2} className="py-2 pl-2 text-right font-medium">Actions</th>
            </tr>
            <tr className="border-b border-line text-muted">
              <th className="py-2 pr-3 font-medium">Pass Rate</th>
              <th className="py-2 pr-3 font-medium">Score</th>
              <th className="py-2 pr-3 font-medium">Coverage</th>
              <th className="py-2 pr-3 font-medium">Latency</th>
              <th className="py-2 pr-3 font-medium">tok/s</th>
              <th className="py-2 pr-3 font-medium">Cache</th>
              <th className="py-2 pr-3 font-medium">$/Task</th>
              <th className="py-2 pr-3 font-medium">Taste (BT)</th>
              <th className="py-2 pr-3 font-medium">Win · Votes</th>
              <th className="py-2 pr-3 font-medium" title="Automated judge signal — separate from human votes">Judge (auto)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line tabular-nums">
            {items.map(({ row: m, entry: e }) => (
              <ThreePillarRowGroup
                key={m.modelKey}
                m={m}
                e={e}
                expanded={expandedKey === m.modelKey}
                onToggle={() => setExpandedKey(expandedKey === m.modelKey ? null : m.modelKey)}
                onOpenArena={onOpenArena}
              />
            ))}
          </tbody>
        </table>
      </div>
      <p className="m-0 mt-3 text-[11.5px] text-muted">
        <strong>Your Bradley–Terry rating</strong> comes only from your Arena votes — <span className="font-mono">±</span> shows its 95% confidence interval, and models with fewer than 5 votes are <strong>Provisional</strong>. <strong>Judge (auto)</strong> is an automated signal shown separately in dashed type.
      </p>
    </Card>
  );
}

function SuiteCellView({ cell, onOpen }: { cell: LeaderboardCell; onOpen: () => void }) {
  const rate = cell.passRate ?? 0;
  return (
    <button
      type="button"
      onClick={onOpen}
      title={cell.runName ?? ''}
      className="focus-ring flex min-h-11 w-full cursor-pointer flex-col items-start justify-center rounded-[10px] border-0 bg-transparent px-2 py-1 text-left transition hover:bg-soft sm:min-h-[34px]"
    >
      <div className="flex items-center gap-1.5 whitespace-nowrap">
        <span className={`font-semibold ${passTone(rate) === 'success' ? 'text-success' : passTone(rate) === 'warning' ? 'text-warning' : 'text-danger'}`}>
          {fmtPct(cell.passRate)}
        </span>
        <span className="text-[11px] text-muted">{cell.passedTrials}/{cell.totalTrials}</span>
        {cell.freshness === 'stale' && <Badge tone="warning">v{cell.evaluatedDatasetVersion}</Badge>}
      </div>
      <div className="mt-0.5 text-[11px] text-muted whitespace-nowrap">
        {cell.meanScore != null ? `${cell.meanScore.toFixed(2)} · ` : ''}{fmtDuration(cell.medianActiveMs)}
      </div>
    </button>
  );
}

function CrossSuiteMatrix({ models, suites, onOpenSuite }: {
  models: LeaderboardRow[]; suites: Array<{ suiteId: string; name: string; latestDatasetVersion?: number }>; onOpenSuite: (suiteId: string) => void;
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
                <button type="button" onClick={() => onOpenSuite(s.suiteId)} className="focus-ring cursor-pointer border-0 bg-transparent p-0 font-medium text-link hover:underline">
                  {s.name}{s.latestDatasetVersion ? ` (v${s.latestDatasetVersion})` : ''}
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

function LeaderboardFilterPanel({ open, mode, sortBy, freshOnly, minVotesOnly, includeRetired, onMode, onSortBy, onFreshOnly, onMinVotesOnly, onIncludeRetired }: {
  open: boolean; mode: LeaderboardMode; sortBy: SortKey; freshOnly: boolean; minVotesOnly: boolean; includeRetired: boolean;
  onMode: (m: LeaderboardMode) => void; onSortBy: (s: SortKey) => void;
  onFreshOnly: (v: boolean) => void; onMinVotesOnly: (v: boolean) => void; onIncludeRetired: (v: boolean) => void;
}) {
  if (open) {
    return (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-xl border border-line bg-surface p-3 shadow-card">
        <div role="group" aria-label="Run selection" className="flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 text-[11px] font-medium tracking-wider text-muted uppercase">Run</span>
          <ToggleChip active={mode === 'latest'} onToggle={() => onMode('latest')}>Latest run</ToggleChip>
          <ToggleChip active={mode === 'best'} onToggle={() => onMode('best')}>Best run</ToggleChip>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-medium tracking-wider text-muted uppercase">Sort</span>
          <Select aria-label="Sort leaderboard" value={sortBy} onChange={(e) => onSortBy(e.target.value as SortKey)} className="bg-surface">
            <option value="rank">Overall rank</option>
            <option value="passRate">Pass rate</option>
            <option value="meanScore">Mean score</option>
            <option value="speed">Fastest</option>
            <option value="cost">Lowest $/task</option>
            <option value="taste">Taste rating (BT)</option>
          </Select>
        </div>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-ink-2">
          <input type="checkbox" checked={freshOnly} onChange={(e) => onFreshOnly(e.target.checked)} />
          <span>Latest suite versions only</span>
        </label>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-ink-2">
          <input type="checkbox" checked={minVotesOnly} onChange={(e) => onMinVotesOnly(e.target.checked)} />
          <span>Only rated models (5+ votes)</span>
        </label>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-ink-2">
          <input type="checkbox" checked={includeRetired} onChange={(e) => onIncludeRetired(e.target.checked)} />
          <span>Include retired models</span>
        </label>
      </div>
    );
  }
  const chips: Array<{ label: string; clear: () => void }> = [];
  if (mode !== 'latest') chips.push({ label: 'Best run', clear: () => onMode('latest') });
  if (sortBy !== 'rank') chips.push({ label: `Sort: ${SORT_LABELS[sortBy]}`, clear: () => onSortBy('rank') });
  if (freshOnly) chips.push({ label: 'Latest suite versions only', clear: () => onFreshOnly(false) });
  if (minVotesOnly) chips.push({ label: '5+ votes only', clear: () => onMinVotesOnly(false) });
  if (includeRetired) chips.push({ label: 'Including retired', clear: () => onIncludeRetired(false) });
  if (chips.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {chips.map((c) => <FilterChip key={c.label} label={c.label} onRemove={c.clear} />)}
    </div>
  );
}

export function LeaderboardTab({ setError, onOpenSuite, onOpenArena, onOpenBaseline, search = '' }: {
  setError: (m: string) => void;
  onOpenSuite: (suiteId: string) => void;
  onOpenArena?: () => void;
  onOpenBaseline?: () => void;
  search?: string;
}) {
  const [track, setTrack] = useState<EvalTrack>('agent');
  const [mode, setMode] = useState<LeaderboardMode>('latest');
  const [sortBy, setSortBy] = useState<SortKey>('rank');
  const [freshOnly, setFreshOnly] = useState(false);
  const [minVotesOnly, setMinVotesOnly] = useState(false);
  const [includeRetired, setIncludeRetired] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const { data, error: loadError } = useLoad(
    () => getLeaderboard({ track, mode, ...(freshOnly && { freshOnly: true }), ...(minVotesOnly && { includeUnrated: false }), ...(includeRetired && { includeRetired: true }) }),
    [track, mode, freshOnly, minVotesOnly, includeRetired],
    EMPTY,
  );

  useEffect(() => { if (loadError) setError(loadError); }, [loadError, setError]);

  const entryMap = new Map((data.entries ?? []).map((e) => [e.modelId, e]));
  const combined = data.models
    .filter((m) => !search || m.modelLabel.toLowerCase().includes(search.toLowerCase()))
    .map((row) => ({ row, entry: entryMap.get(row.modelKey) ?? entryFromLegacyRow(row) }));
  const sorted = sortEntries(combined, sortBy);
  const activeFilterCount = Number(mode !== 'latest') + Number(sortBy !== 'rank') + Number(freshOnly) + Number(minVotesOnly) + Number(includeRetired);

  const staleCells = (data.freshnessSummary?.stale ?? 0) + (data.freshnessSummary?.missing ?? 0);
  const staleModelCount = combined.filter(({ entry }) => entry.configured !== false && entry.freshnessSummary.stale + entry.freshnessSummary.missing > 0).length;

  const speedPoints = sorted.flatMap(({ row: m }) => (m.medianActiveMs > 0 ? [{ id: m.modelKey, label: m.modelLabel, x: m.medianActiveMs, y: m.passRate, pareto: m.paretoSpeed }] : []));
  const costPoints = sorted.flatMap(({ row: m }) => (m.costPerTaskUsd != null ? [{ id: m.modelKey, label: m.modelLabel, x: m.costPerTaskUsd, y: m.passRate, pareto: m.paretoCost }] : []));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <TabBar
          label="Leaderboard track"
          value={track}
          options={[['agent', 'Agent'], ['judge', 'Judge']]}
          onChange={setTrack}
          trailing={
            <div className="flex items-center gap-1.5">
              <FilterButton open={filtersOpen} activeCount={activeFilterCount} onToggle={() => setFiltersOpen((v) => !v)} label="Filter leaderboard" />
              {onOpenArena && <Button size="sm" variant="primary" onClick={onOpenArena}>Open Blind Arena</Button>}
            </div>
          }
        />
        <LeaderboardFilterPanel
          open={filtersOpen} mode={mode} sortBy={sortBy} freshOnly={freshOnly} minVotesOnly={minVotesOnly} includeRetired={includeRetired}
          onMode={setMode} onSortBy={setSortBy} onFreshOnly={setFreshOnly} onMinVotesOnly={setMinVotesOnly} onIncludeRetired={setIncludeRetired}
        />
      </div>

      {staleCells > 0 && staleModelCount > 0 && onOpenBaseline && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning-bg px-3.5 py-2.5 text-xs">
          <div>
            <strong className="text-ink">{staleModelCount} model{staleModelCount === 1 ? '' : 's'} have stale or missing suite runs.</strong>
            <div className="text-muted">Refresh stale &amp; missing baseline cells to compare on the latest dataset versions.</div>
          </div>
          <Button size="sm" variant="primary" onClick={onOpenBaseline}>Re-run baseline</Button>
        </div>
      )}

      {sorted.length === 0 ? (
        <EmptyState title={`No completed ${track} suite runs yet.`} />
      ) : (
        <>
          <ThreePillarTable items={sorted} onOpenArena={onOpenArena} />
          {data.suites.length > 0 && <CrossSuiteMatrix models={sorted.map((x) => x.row)} suites={data.suites} onOpenSuite={onOpenSuite} />}
          <div className="grid gap-4 md:grid-cols-2">
            <ScatterCurve title="Model Speed Frontier" xLabel="median time" yLabel="Pass rate" points={speedPoints} fmtX={fmtDuration} />
            <ScatterCurve title="Model Cost Frontier" xLabel="$/task" yLabel="Pass rate" points={costPoints} fmtX={fmtCost} />
          </div>
        </>
      )}
    </div>
  );
}
