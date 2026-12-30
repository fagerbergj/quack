import { useEffect, useState } from 'react';
import { plural } from '../../format.ts';
import { Button, Card, DisclosureCard, EmptyState, FilterButton, FilterChip, IconTile, Segmented, Select, StatusStrip, ToggleChip } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { getLeaderboard, type EvalTrack, type LeaderboardCell, type LeaderboardEntry, type LeaderboardMode, type LeaderboardRow, type LeaderboardSummary } from './api.ts';
import { fmtCost, fmtDuration, fmtPct } from './format.ts';
import { ScatterCurve } from './ui.tsx';

type SortKey = 'rank' | 'passRate' | 'meanScore' | 'speed' | 'cost' | 'taste';
type PairItem = { row: LeaderboardRow; entry: LeaderboardEntry };

const EMPTY: LeaderboardSummary = { track: 'agent', mode: 'latest', suites: [], models: [], entries: [] };
const SORT_LABELS: Record<SortKey, string> = {
  rank: 'Overall rank', passRate: 'Pass rate', meanScore: 'Mean score', speed: 'Fastest', cost: 'Lowest $/task', taste: 'Taste rating (BT)',
};
const PASS_TEXT = { success: 'text-success', warning: 'text-warning', danger: 'text-danger' } as const;
const passTone = (rate: number) => (rate >= 0.9 ? 'success' : rate >= 0.7 ? 'warning' : 'danger');

function entryFromLegacyRow(m: LeaderboardRow): LeaderboardEntry {
  const votes = m.humanWins + m.humanTies + m.humanLosses;
  return {
    modelId: m.modelKey, displayName: m.modelLabel,
    correctness: { passRate: m.passRate, meanScore: m.meanScore, suiteCoverage: { coveredSuites: m.suitesCovered, totalSuites: m.totalSuites, coverageRate: m.totalSuites ? m.suitesCovered / m.totalSuites : 0 }, trials: m.totalTrials },
    systems: { medianActiveLatencyMs: m.medianActiveMs || null, tokensPerActiveSec: m.tokensPerActiveSec, cacheHitRate: m.cacheHitRate, timeoutTrials: m.timeoutTrials, timeoutRate: m.totalTrials ? m.timeoutTrials / m.totalTrials : 0, costPerTaskUsd: m.costPerTaskUsd },
    preference: { rating: null, ratingCi: null, voteCount: votes, provisional: votes < 5, wins: m.humanWins, ties: m.humanTies, losses: m.humanLosses, winRate: m.abWinRate, meanMargin: null, ratingMethod: 'bradley-terry' },
    tasteAlignedJudge: null,
    pareto: { isParetoOptimal: m.paretoSpeed || m.paretoCost, dominatedBy: [] },
    freshnessSummary: { current: m.suitesCovered, stale: 0, missing: Math.max(0, m.totalSuites - m.suitesCovered), total: m.totalSuites },
    suites: Object.values(m.suites),
  };
}

function formatRating(p: LeaderboardEntry['preference']) {
  if (p.rating == null) return { text: '—', ci: null };
  const half = p.ratingCi ? Math.round((p.ratingCi.high - p.ratingCi.low) / 2) : null;
  return { text: String(Math.round(p.rating)), ci: half != null ? `± ${half}` : null };
}

const formatWinRate = (p: LeaderboardEntry['preference']) =>
  p.voteCount === 0 ? { text: '—' } : { text: fmtPct(p.winRate), title: `${plural(p.voteCount, 'vote')} (${p.wins}W/${p.ties}T/${p.losses}L)` };

const SORT_VALUE: Record<Exclude<SortKey, 'rank'>, (x: PairItem) => number> = {
  passRate: (x) => -x.entry.correctness.passRate,
  meanScore: (x) => -(x.entry.correctness.meanScore ?? -1),
  speed: (x) => x.entry.systems.medianActiveLatencyMs ?? Infinity,
  cost: (x) => x.entry.systems.costPerTaskUsd ?? Infinity,
  taste: (x) => -(x.entry.preference.rating ?? -Infinity),
};

const sortEntries = (list: PairItem[], sortBy: SortKey) =>
  sortBy === 'rank' ? list : [...list].sort((a, b) => SORT_VALUE[sortBy](a) - SORT_VALUE[sortBy](b));

function primarySubtitle(m: LeaderboardRow, e: LeaderboardEntry, fastestKey: string | null): { text: string; cls: string } {
  const stale = e.freshnessSummary.stale + e.freshnessSummary.missing;
  if (m.rank === 1) return { text: 'Leader', cls: 'text-accent-ink font-medium' };
  if (stale > 0) return { text: `${stale} stale`, cls: 'text-warning font-medium' };
  if (fastestKey === m.modelKey) return { text: 'Fastest', cls: 'text-muted' };
  if (e.systems.medianActiveLatencyMs) return { text: `${fmtDuration(e.systems.medianActiveLatencyMs)} median`, cls: 'text-muted' };
  return { text: `${e.correctness.suiteCoverage.coveredSuites}/${e.correctness.suiteCoverage.totalSuites} suites`, cls: 'text-muted' };
}

function ExpandedMetricsGrid({ m, e, onOpenArena }: { m: LeaderboardRow; e: LeaderboardEntry; onOpenArena?: () => void }) {
  const bt = formatRating(e.preference);
  const items: Array<[string, string]> = [
    ['Score', e.correctness.meanScore != null ? e.correctness.meanScore.toFixed(3) : '—'],
    ['Latency', e.systems.medianActiveLatencyMs ? fmtDuration(e.systems.medianActiveLatencyMs) : '—'],
    ['Speed', e.systems.tokensPerActiveSec != null ? `${e.systems.tokensPerActiveSec} tok/s` : '—'],
    ['Cache', fmtPct(e.systems.cacheHitRate)],
    ['Cost', fmtCost(e.systems.costPerTaskUsd)],
    ['Arena', e.preference.voteCount > 0 ? `${fmtPct(e.preference.winRate)} (${e.preference.wins}W/${e.preference.ties}T/${e.preference.losses}L)` : '—'],
    ['Taste', e.preference.rating != null ? `${bt.text}${bt.ci ? ` ${bt.ci}` : ''}` : e.preference.voteCount > 0 ? `<5 votes` : '—'],
    ['Judge', e.tasteAlignedJudge ? (e.tasteAlignedJudge.judgeRating != null ? String(e.tasteAlignedJudge.judgeRating) : fmtPct(e.tasteAlignedJudge.judgeWinRate)) : '—'],
  ];
  const issues: Array<[string, string]> = [
    ...(m.timeoutTrials > 0 ? [['Timeouts', String(m.timeoutTrials)] as [string, string]] : []),
    ...(e.freshnessSummary.stale > 0 ? [['Stale suites', String(e.freshnessSummary.stale)] as [string, string]] : []),
    ...(e.freshnessSummary.missing > 0 ? [['Missing suites', String(e.freshnessSummary.missing)] as [string, string]] : []),
  ];
  return (
    <div className="flex flex-col gap-2.5 pt-2.5">
      <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
        {[...items, ...issues].map(([k, v]) => (
          <div key={k}>
            <dt className="text-[11px] text-muted">{k}</dt>
            <dd className={`m-0 font-medium tabular-nums ${k === 'Timeouts' || k === 'Stale suites' || k === 'Missing suites' ? 'text-warning' : 'text-ink'}`}>{v}</dd>
          </div>
        ))}
      </dl>
      {onOpenArena && (
        <div className="flex justify-end">
          <Button size="sm" variant="ghost" onClick={onOpenArena}>Compare in Arena ›</Button>
        </div>
      )}
    </div>
  );
}

function LeaderboardMobileList({ items, fastestKey, expandedKey, onToggle, onOpenArena }: {
  items: PairItem[]; fastestKey: string | null; expandedKey: string | null; onToggle: (key: string) => void; onOpenArena?: () => void;
}) {
  return (
    <ul aria-label="Model rankings" className="m-0 flex list-none flex-col divide-y divide-line p-0 sm:hidden">
      {items.map(({ row: m, entry: e }) => {
        const sub = primarySubtitle(m, e, fastestKey);
        const expanded = expandedKey === m.modelKey;
        return (
          <li key={m.modelKey} className="py-3 first:pt-0 last:pb-0 tabular-nums">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => onToggle(m.modelKey)}
              className="focus-ring flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent p-0 text-left"
            >
              <IconTile tone={m.rank === 1 ? 'accent' : 'neutral'} className="text-xs font-semibold">#{m.rank}</IconTile>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[14.5px] font-semibold text-ink">{m.modelLabel}</div>
                <div className={`truncate text-xs ${sub.cls}`}>{sub.text}</div>
              </div>
              <div className="flex flex-none flex-col items-end leading-tight">
                <span className={`text-[15px] font-bold ${PASS_TEXT[passTone(e.correctness.passRate)]}`}>{fmtPct(e.correctness.passRate)}</span>
                <span className="text-[11px] text-muted">{m.passedTrials}/{m.totalTrials}</span>
              </div>
            </button>
            {expanded && <div className="pl-11"><ExpandedMetricsGrid m={m} e={e} onOpenArena={onOpenArena} /></div>}
          </li>
        );
      })}
    </ul>
  );
}

function DesktopRankingRow({ m, e, fastestKey, expanded, onToggle, onOpenArena }: {
  m: LeaderboardRow; e: LeaderboardEntry; fastestKey: string | null; expanded: boolean; onToggle: () => void; onOpenArena?: () => void;
}) {
  const sub = primarySubtitle(m, e, fastestKey);
  const bt = formatRating(e.preference);
  const wr = formatWinRate(e.preference);
  const staleCount = e.freshnessSummary.stale + e.freshnessSummary.missing;
  const judge = e.tasteAlignedJudge;
  return (
    <>
      <tr onClick={onToggle} className="cursor-pointer transition-colors hover:bg-soft/60">
        <td className="py-2.5 pr-3">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={`Details for ${m.modelLabel}`}
              onClick={(ev) => { ev.stopPropagation(); onToggle(); }}
              className="focus-ring grid h-6 w-6 flex-none cursor-pointer place-items-center rounded-md border-0 bg-transparent text-[10px] text-muted transition hover:bg-soft hover:text-ink"
            >
              {expanded ? '▲' : '▼'}
            </button>
            <span className={`w-5 text-xs font-semibold ${m.rank === 1 ? 'text-accent-ink' : 'text-muted'}`}>#{m.rank}</span>
            <div className="min-w-0">
              <div className="truncate font-semibold text-ink">{m.modelLabel}</div>
              <div className={`text-[11px] ${sub.cls}`}>{sub.text}</div>
            </div>
          </div>
        </td>
        <td className="py-2.5 pr-3 whitespace-nowrap">
          <span className={`font-semibold ${PASS_TEXT[passTone(e.correctness.passRate)]}`}>{fmtPct(e.correctness.passRate)}</span>
          <span className="ml-1.5 text-muted">{m.passedTrials}/{m.totalTrials}</span>
        </td>
        <td className="py-2.5 pr-3 whitespace-nowrap text-ink-2">{fmtDuration(e.systems.medianActiveLatencyMs ?? 0)}</td>
        <td title={wr.title} className="py-2.5 pr-3 whitespace-nowrap text-ink-2">{wr.text}</td>
        <td className="py-2.5 pr-3 whitespace-nowrap">
          {e.preference.rating != null ? (
            <span><strong className="text-ink">{bt.text}</strong> {bt.ci && <span className="text-muted">{bt.ci}</span>}</span>
          ) : (
            <span title="Fewer than 5 human Arena votes" className="text-muted">Provisional (&lt;5 votes)</span>
          )}
        </td>
        <td className="py-2.5 pr-3 whitespace-nowrap text-muted">
          {judge ? (
            <span title="Automated taste-aligned judge signal">{judge.judgeRating != null ? judge.judgeRating : fmtPct(judge.judgeWinRate)}</span>
          ) : '—'}
        </td>
        <td title={staleCount > 0 ? `${staleCount} stale or missing` : undefined} className={`py-2.5 text-right whitespace-nowrap ${staleCount > 0 ? 'font-medium text-warning' : 'text-muted'}`}>
          {e.correctness.suiteCoverage.coveredSuites}/{e.correctness.suiteCoverage.totalSuites}
        </td>
      </tr>
      {expanded && (
        <tr className="bg-soft/40">
          <td colSpan={7} className="px-4 pb-3"><ExpandedMetricsGrid m={m} e={e} onOpenArena={onOpenArena} /></td>
        </tr>
      )}
    </>
  );
}

function fastestModelKey(items: PairItem[]): string | null {
  let best: { key: string; ms: number } | null = null;
  for (const { row, entry } of items) {
    const ms = entry.systems.medianActiveLatencyMs;
    if (ms != null && ms > 0 && (!best || ms < best.ms)) best = { key: row.modelKey, ms };
  }
  return best?.key ?? null;
}

function ModelRankingsCard({ items, onOpenArena }: { items: PairItem[]; onOpenArena?: () => void }) {
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const fastestKey = items.length > 1 ? fastestModelKey(items) : null;
  const toggle = (key: string) => setExpandedKey((cur) => (cur === key ? null : key));
  return (
    <Card as="section" aria-label="Model leaderboard">
      <h2 className="m-0 mb-3 text-[15px] font-semibold text-ink">Model Rankings</h2>
      <LeaderboardMobileList items={items} fastestKey={fastestKey} expandedKey={expandedKey} onToggle={toggle} onOpenArena={onOpenArena} />
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-line text-[11px] font-medium tracking-wide text-muted uppercase">
              <th className="py-2 pr-3">Model</th>
              <th className="py-2 pr-3">Pass</th>
              <th className="py-2 pr-3">Latency</th>
              <th className="py-2 pr-3">Arena</th>
              <th className="py-2 pr-3">Taste</th>
              <th className="py-2 pr-3">Judge</th>
              <th className="py-2 text-right">Suites</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line tabular-nums">
            {items.map(({ row: m, entry: e }) => (
              <DesktopRankingRow key={m.modelKey} m={m} e={e} fastestKey={fastestKey} expanded={expandedKey === m.modelKey} onToggle={() => toggle(m.modelKey)} onOpenArena={onOpenArena} />
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function SuiteCellView({ cell, onOpen }: { cell: LeaderboardCell; onOpen: () => void }) {
  const title = [cell.runName, cell.meanScore != null && `score ${cell.meanScore.toFixed(2)}`].filter(Boolean).join(' — ');
  return (
    <button type="button" onClick={onOpen} title={title} className="focus-ring flex min-h-11 w-full cursor-pointer flex-col items-start justify-center rounded-[10px] border-0 bg-transparent px-2 py-1 text-left transition hover:bg-soft sm:min-h-[34px]">
      <div className="flex items-center gap-1.5 whitespace-nowrap">
        <span className={`font-semibold ${PASS_TEXT[passTone(cell.passRate ?? 0)]}`}>{fmtPct(cell.passRate)}</span>
        <span className="text-[11px] text-muted">{cell.passedTrials}/{cell.totalTrials}</span>
      </div>
      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] whitespace-nowrap">
        <span className="text-muted">{fmtDuration(cell.medianActiveMs)}</span>
        {cell.freshness === 'stale' && cell.evaluatedDatasetVersion != null && (
          <span className="rounded bg-soft px-1 text-[10px] font-medium text-warning">v{cell.evaluatedDatasetVersion}</span>
        )}
      </div>
    </button>
  );
}

function CrossSuiteMatrix({ models, suites, onOpenSuite }: {
  models: LeaderboardRow[]; suites: Array<{ suiteId: string; name: string; latestDatasetVersion?: number }>; onOpenSuite: (suiteId: string) => void;
}) {
  return (
    <DisclosureCard title="Cross-Suite Matrix" meta={`${plural(suites.length, 'suite')}`} keepMounted>
      <div className="overflow-x-auto">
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
                {suites.map((s) => (
                  <td key={s.suiteId} className="py-1.5 pr-2">
                    {m.suites[s.suiteId] ? <SuiteCellView cell={m.suites[s.suiteId]!} onOpen={() => onOpenSuite(s.suiteId)} /> : <span className="px-2 text-muted">—</span>}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </DisclosureCard>
  );
}

function LeaderboardFilterPanel({ open, mode, sortBy, freshOnly, minVotesOnly, includeRetired, onMode, onSortBy, onFreshOnly, onMinVotesOnly, onIncludeRetired }: {
  open: boolean; mode: LeaderboardMode; sortBy: SortKey; freshOnly: boolean; minVotesOnly: boolean; includeRetired: boolean;
  onMode: (m: LeaderboardMode) => void; onSortBy: (s: SortKey) => void;
  onFreshOnly: (v: boolean) => void; onMinVotesOnly: (v: boolean) => void; onIncludeRetired: (v: boolean) => void;
}) {
  if (open) {
    return (
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div role="group" aria-label="Run selection" className="flex items-center gap-1.5">
            <ToggleChip active={mode === 'latest'} onToggle={() => onMode('latest')}>Latest run</ToggleChip>
            <ToggleChip active={mode === 'best'} onToggle={() => onMode('best')}>Best run</ToggleChip>
          </div>
          <Select compact aria-label="Sort leaderboard" value={sortBy} onChange={(e) => onSortBy(e.target.value as SortKey)} className="bg-surface">
            {(Object.entries(SORT_LABELS) as Array<[SortKey, string]>).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </Select>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <ToggleChip active={freshOnly} onToggle={() => onFreshOnly(!freshOnly)}>Latest versions only</ToggleChip>
          <ToggleChip active={minVotesOnly} onToggle={() => onMinVotesOnly(!minVotesOnly)}>5+ Arena votes</ToggleChip>
          <ToggleChip active={includeRetired} onToggle={() => onIncludeRetired(!includeRetired)}>Include retired</ToggleChip>
        </div>
      </Card>
    );
  }
  const chips = [
    mode !== 'latest' && { label: 'Best run', clear: () => onMode('latest') },
    sortBy !== 'rank' && { label: `Sort: ${SORT_LABELS[sortBy]}`, clear: () => onSortBy('rank') },
    freshOnly && { label: 'Latest versions only', clear: () => onFreshOnly(false) },
    minVotesOnly && { label: '5+ votes only', clear: () => onMinVotesOnly(false) },
    includeRetired && { label: 'Including retired', clear: () => onIncludeRetired(false) },
  ].filter(Boolean) as Array<{ label: string; clear: () => void }>;
  return chips.length ? (
    <div className="flex flex-wrap items-center gap-1.5">{chips.map((c) => <FilterChip key={c.label} label={c.label} onRemove={c.clear} />)}</div>
  ) : null;
}

type BakeOffSummary = { jobId: string; modelKeys: string[]; track?: EvalTrack };

function deriveLeaderboardView(data: LeaderboardSummary, sortBy: SortKey, focusModels: string[] | null) {
  const entryMap = new Map((data.entries ?? []).map((e) => [e.modelId, e]));
  const combined = data.models.map((row) => ({ row, entry: entryMap.get(row.modelKey) ?? entryFromLegacyRow(row) }));
  const focusSet = focusModels ? new Set(focusModels) : null;
  const sorted = sortEntries(focusSet ? combined.filter(({ row }) => focusSet.has(row.modelKey)) : combined, sortBy);
  const staleCells = (data.freshnessSummary?.stale ?? 0) + (data.freshnessSummary?.missing ?? 0);
  const staleModelCount = combined.filter(({ entry }) => entry.configured !== false && entry.freshnessSummary.stale + entry.freshnessSummary.missing > 0).length;
  const speedPoints = sorted.flatMap(({ row: m }) => (m.medianActiveMs > 0 ? [{ id: m.modelKey, label: m.modelLabel, x: m.medianActiveMs, y: m.passRate, pareto: m.paretoSpeed }] : []));
  const costPoints = sorted.flatMap(({ row: m }) => (m.costPerTaskUsd != null ? [{ id: m.modelKey, label: m.modelLabel, x: m.costPerTaskUsd, y: m.passRate, pareto: m.paretoCost }] : []));
  return { sorted, staleCells, staleModelCount, speedPoints, costPoints };
}

function BakeOffFocusStrip({ job, active, onToggle, onOpenArena }: {
  job: BakeOffSummary; active: boolean; onToggle: () => void; onOpenArena?: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ToggleChip active={active} onToggle={onToggle}>
        {`Bake-off models (${job.modelKeys.length})`}
      </ToggleChip>
      {onOpenArena && <Button size="sm" variant="ghost" onClick={onOpenArena}>Compare in Arena ›</Button>}
    </div>
  );
}

function resolveActiveBakeOff(bakeOffJob: BakeOffSummary | null | undefined, track: EvalTrack): BakeOffSummary | null {
  if (!bakeOffJob || !bakeOffJob.modelKeys.length) return null;
  return !bakeOffJob.track || bakeOffJob.track === track ? bakeOffJob : null;
}

function LeaderboardContent({ sorted, suites, track, focusBakeOff, speedPoints, costPoints, onOpenSuite, onOpenArena }: {
  sorted: PairItem[]; suites: LeaderboardSummary['suites']; track: EvalTrack; focusBakeOff: boolean;
  speedPoints: Array<{ id: string; label: string; x: number; y: number; pareto: boolean }>;
  costPoints: Array<{ id: string; label: string; x: number; y: number; pareto: boolean }>;
  onOpenSuite: (suiteId: string) => void; onOpenArena?: () => void;
}) {
  if (sorted.length === 0) {
    return <EmptyState title={focusBakeOff ? 'No completed runs for those bake-off models yet.' : `No completed ${track} suite runs yet.`} />;
  }
  return (
    <>
      <ModelRankingsCard items={sorted} onOpenArena={onOpenArena} />
      {suites.length > 0 && <CrossSuiteMatrix models={sorted.map((x) => x.row)} suites={suites} onOpenSuite={onOpenSuite} />}
      <DisclosureCard title="Speed & cost curves" meta="2 charts" keepMounted>
        <div className="grid gap-4 md:grid-cols-2">
          <ScatterCurve title="Model Speed Frontier" xLabel="median time" yLabel="Pass rate" points={speedPoints} fmtX={fmtDuration} />
          <ScatterCurve title="Model Cost Frontier" xLabel="$/task" yLabel="Pass rate" points={costPoints} fmtX={fmtCost} />
        </div>
      </DisclosureCard>
    </>
  );
}

export function LeaderboardTab({ setError, onOpenSuite, onOpenArena, onOpenBaseline, refreshTick = 0, bakeOffJob }: {
  setError: (m: string) => void;
  onOpenSuite: (suiteId: string) => void;
  onOpenArena?: () => void;
  onOpenBaseline?: (opts?: { track?: EvalTrack; mode?: 'stale_and_missing' | 'force_all' }) => void;
  refreshTick?: number;
  bakeOffJob?: BakeOffSummary | null;
}) {
  const [track, setTrack] = useState<EvalTrack>('agent');
  const [mode, setMode] = useState<LeaderboardMode>('latest');
  const [sortBy, setSortBy] = useState<SortKey>('rank');
  const [freshOnly, setFreshOnly] = useState(false);
  const [minVotesOnly, setMinVotesOnly] = useState(false);
  const [includeRetired, setIncludeRetired] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [bakeOffFilterJobId, setBakeOffFilterJobId] = useState<string | null>(null);

  const { data, error: loadError } = useLoad(
    () => getLeaderboard({ track, mode, freshOnly: freshOnly || undefined, includeUnrated: minVotesOnly ? false : undefined, includeRetired: includeRetired || undefined }),
    [track, mode, freshOnly, minVotesOnly, includeRetired, refreshTick],
    EMPTY,
  );
  useEffect(() => { if (loadError) setError(loadError); }, [loadError, setError]);

  const activeBakeOff = resolveActiveBakeOff(bakeOffJob, track);
  const focusBakeOff = Boolean(activeBakeOff && bakeOffFilterJobId === activeBakeOff.jobId);
  const { sorted, staleCells, staleModelCount, speedPoints, costPoints } = deriveLeaderboardView(data, sortBy, focusBakeOff ? activeBakeOff!.modelKeys : null);
  const activeFilterCount = Number(mode !== 'latest') + Number(sortBy !== 'rank') + Number(freshOnly) + Number(minVotesOnly) + Number(includeRetired);
  const showStaleStrip = Boolean(staleCells > 0 && staleModelCount > 0 && onOpenBaseline);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <Segmented label="Leaderboard track" value={track} options={[['agent', 'Agent'], ['judge', 'Judge']]} onChange={setTrack} />
          <div className="flex items-center gap-1.5">
            {onOpenBaseline && (
              <Button size="sm" variant="secondary" onClick={() => onOpenBaseline({ track, mode: 'force_all' })}>Bake-off</Button>
            )}
            <FilterButton open={filtersOpen} activeCount={activeFilterCount} onToggle={() => setFiltersOpen((v) => !v)} label="Filter leaderboard" />
          </div>
        </div>
        <LeaderboardFilterPanel open={filtersOpen} mode={mode} sortBy={sortBy} freshOnly={freshOnly} minVotesOnly={minVotesOnly} includeRetired={includeRetired} onMode={setMode} onSortBy={setSortBy} onFreshOnly={setFreshOnly} onMinVotesOnly={setMinVotesOnly} onIncludeRetired={setIncludeRetired} />
        {activeBakeOff && (
          <BakeOffFocusStrip
            job={activeBakeOff}
            active={focusBakeOff}
            onToggle={() => setBakeOffFilterJobId((cur) => (cur === activeBakeOff.jobId ? null : activeBakeOff.jobId))}
            onOpenArena={onOpenArena}
          />
        )}
      </div>
      {showStaleStrip && (
        <StatusStrip tone="warning" message={`${staleModelCount} ${staleModelCount === 1 ? 'model has' : 'models have'} stale or missing suite runs`} actionLabel="Re-run baseline" onAction={() => onOpenBaseline!({ track, mode: 'stale_and_missing' })} />
      )}
      <LeaderboardContent sorted={sorted} suites={data.suites} track={track} focusBakeOff={focusBakeOff} speedPoints={speedPoints} costPoints={costPoints} onOpenSuite={onOpenSuite} onOpenArena={onOpenArena} />
    </div>
  );
}
