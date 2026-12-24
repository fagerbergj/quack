import { useCallback, useEffect, useRef, useState, type SubmitEvent } from 'react';
import type { Row } from '../../sessions.ts';
import {
  ActionMenu,
  Button,
  Card,
  EmptyState,
  FilterButton,
  FilterChip,
  MenuItem,
  PageHeader,
  ToggleChip,
  UndoBanner,
} from '../../ui/index.ts';
import {
  excludeSession,
  getMemoryStats,
  listArchivedSessions,
  restoreSession,
  searchArchive,
  startBackfill,
  type ArchivedSession,
  type MemoryStats,
  type SearchHit,
  type SearchMode,
  type SourceKind,
} from './api.ts';
import { backfillSummary, isNotMountedError, statsLeadParts } from './format.ts';
import { SearchResults, SessionList } from './Results.tsx';

type DatePreset = 'any' | '7d' | '30d' | '90d' | 'custom';
type DateRangeState = { preset: DatePreset; after: string; before: string };
type DateBounds = { after?: string; before?: string; invalid: boolean };

const SESSION_LIMIT = 50;
const MULTI_SCOPE_SEARCH_LIMIT = 25;
const POLL_MS = 2_500;
const DAY_MS = 86_400_000;
const EMPTY_SCOPES: ReadonlySet<SourceKind> = new Set();
const EMPTY_DATE: DateRangeState = { preset: 'any', after: '', before: '' };

const SOURCE_OPTIONS: ReadonlyArray<readonly [SourceKind, string]> = [
  ['artifact', 'Artifacts'],
  ['session', 'Sessions'],
  ['tool_result', 'Tool results'],
];
const MODE_OPTIONS: ReadonlyArray<readonly [SearchMode, string]> = [
  ['rrf', 'Hybrid'],
  ['fts', 'Keyword'],
  ['vector', 'Semantic'],
];
const DATE_PRESETS: ReadonlyArray<readonly [Exclude<DatePreset, 'custom'>, string]> = [
  ['any', 'Any time'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
  ['90d', 'Last 90 days'],
];
const PRESET_DAYS: Record<'7d' | '30d' | '90d', number> = { '7d': 7, '30d': 30, '90d': 90 };
const DATE_PRESET_LABELS: Record<'7d' | '30d' | '90d', string> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
};
const SCOPE_LABELS: Record<SourceKind, string> = {
  artifact: 'Artifacts',
  session: 'Sessions',
  tool_result: 'Tool results',
};
const MODE_LABELS: Record<SearchMode, string> = {
  rrf: 'Hybrid',
  fts: 'Keyword',
  vector: 'Semantic',
};

const singleSourceKind = (scopes: ReadonlySet<SourceKind>): SourceKind | undefined =>
  (scopes.size === 1 ? [...scopes][0] : undefined);

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function toggleSourceScope(prev: ReadonlySet<SourceKind>, kind: SourceKind): ReadonlySet<SourceKind> {
  const next = new Set(prev);
  if (!next.delete(kind)) next.add(kind);
  return next.size === SOURCE_OPTIONS.length ? EMPTY_SCOPES : next;
}

function resolveDateBounds(date: DateRangeState, nowMs = Date.now()): DateBounds {
  if (date.preset === 'any') return { invalid: false };
  if (date.preset === 'custom') {
    const after = date.after || undefined;
    const before = date.before || undefined;
    return { after, before, invalid: Boolean(after && before && after > before) };
  }
  const after = new Date(nowMs - PRESET_DAYS[date.preset] * DAY_MS).toISOString().slice(0, 10);
  return { after, invalid: false };
}

function dateChipLabel(date: DateRangeState): string | undefined {
  if (date.preset === 'any') return undefined;
  if (date.preset !== 'custom') return `Date: ${DATE_PRESET_LABELS[date.preset]}`;
  if (date.after && date.before) return `Date: ${date.after} – ${date.before}`;
  if (date.after) return `Date: From ${date.after}`;
  if (date.before) return `Date: Until ${date.before}`;
  return undefined;
}

function filterSessions(
  sessions: ArchivedSession[] | undefined,
  scopes: ReadonlySet<SourceKind>,
  bounds: DateBounds,
): ArchivedSession[] | undefined {
  if (!sessions) return undefined;
  if (scopes.size === 0 && !bounds.after && !bounds.before) return sessions;
  return sessions.filter((s) => {
    if (scopes.size > 0 && !s.sourceKinds.some((k) => scopes.has(k))) return false;
    if (bounds.after && s.date < bounds.after) return false;
    if (bounds.before && s.date > bounds.before) return false;
    return true;
  });
}

function formatLoadError(err: string): string {
  if (!err) return '';
  return isNotMountedError(err) ? 'Memory archive is not connected.' : `Memory archive is unavailable: ${err}`;
}

function useMemoryArchive(sourceKind: SourceKind | undefined, showExcluded: boolean) {
  const [stats, setStats] = useState<MemoryStats>();
  const [sessions, setSessions] = useState<ArchivedSession[]>();
  const [loadError, setLoadError] = useState('');
  const [tick, setTick] = useState(0);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let alive = true;
    Promise.all([
      getMemoryStats(),
      listArchivedSessions({ sourceKind, limit: SESSION_LIMIT, includeExcluded: showExcluded }),
    ]).then(
      ([nextStats, nextSessions]) => {
        if (!alive) return;
        setStats(nextStats);
        setSessions(nextSessions);
        setLoadError('');
      },
      (err: unknown) => {
        if (!alive) return;
        setLoadError(messageOf(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [sourceKind, showExcluded, tick]);

  const running = stats?.backfill.running ?? false;
  useEffect(() => {
    if (!running) return;
    let alive = true;
    const id = setInterval(() => {
      getMemoryStats().then(
        (next) => {
          if (!alive) return;
          setStats(next);
          if (!next.backfill.running) reload();
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [running, reload]);

  return { stats, setStats, sessions, loadError, reload };
}

function useArchiveSearch(setActionError: (msg: string) => void) {
  const [query, setQuery] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>();
  const [searching, setSearching] = useState(false);
  const searchSeq = useRef(0);

  const runSearch = useCallback(
    async (text: string, scopes: ReadonlySet<SourceKind>, mode: SearchMode, date: DateRangeState) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const bounds = resolveDateBounds(date);
      if (bounds.invalid) return;
      const seq = ++searchSeq.current;
      setSearching(true);
      setActionError('');
      setActiveQuery(trimmed);
      try {
        const sourceKind = singleSourceKind(scopes);
        const res = await searchArchive({
          query: trimmed,
          mode,
          ...(sourceKind && { sourceKind }),
          ...(scopes.size > 1 && { limit: MULTI_SCOPE_SEARCH_LIMIT }),
          ...(bounds.after && { after: bounds.after }),
          ...(bounds.before && { before: bounds.before }),
        });
        const filtered = scopes.size > 1 ? res.hits.filter((h) => scopes.has(h.sourceKind)) : res.hits;
        if (seq === searchSeq.current) setHits(filtered);
      } catch (err) {
        if (seq === searchSeq.current) setActionError(messageOf(err));
      } finally {
        if (seq === searchSeq.current) setSearching(false);
      }
    },
    [setActionError],
  );

  const clear = useCallback(() => {
    searchSeq.current += 1;
    setQuery('');
    setActiveQuery('');
    setHits(undefined);
    setSearching(false);
    setActionError('');
  }, [setActionError]);

  return { query, setQuery, activeQuery, hits, searching, runSearch, clear };
}

function StatsLead({ stats }: { stats: MemoryStats }) {
  const parts = statsLeadParts(stats);
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px] tabular-nums">
      {parts.map((part, i) => (
        <span key={part} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span>{part}</span>
          {i < parts.length - 1 && <span aria-hidden="true" className="text-muted">·</span>}
        </span>
      ))}
    </span>
  );
}

function OptionFilterRow<T extends string>({
  heading,
  groupLabel,
  value,
  options,
  onChange,
}: {
  heading: string;
  groupLabel: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (v: T) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
      <span className="w-14 flex-none text-[11px] font-medium tracking-wider text-muted uppercase">{heading}</span>
      <div role="group" aria-label={groupLabel} className="flex flex-wrap items-center gap-1.5">
        {options.map(([val, text]) => (
          <ToggleChip key={val} active={value === val} onToggle={() => onChange(val)}>
            {text}
          </ToggleChip>
        ))}
      </div>
    </div>
  );
}

function ScopeFilterRow({
  scopes,
  onToggleScope,
  onClearScopes,
}: {
  scopes: ReadonlySet<SourceKind>;
  onToggleScope: (kind: SourceKind) => void;
  onClearScopes: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:gap-2">
      <span className="w-14 flex-none pt-1 text-[11px] font-medium tracking-wider text-muted uppercase">Scope</span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div role="group" aria-label="Archive scope" className="flex flex-wrap items-center gap-1.5">
          <ToggleChip active={scopes.size === 0} onToggle={onClearScopes}>
            All
          </ToggleChip>
          {SOURCE_OPTIONS.map(([kind, text]) => (
            <ToggleChip key={kind} active={scopes.has(kind)} onToggle={() => onToggleScope(kind)}>
              {text}
            </ToggleChip>
          ))}
        </div>
        <span className="text-[11.5px] text-muted">
          {scopes.size === 0 ? 'All sources included. Pick one or more to narrow.' : 'Selecting all 3 resets to All.'}
        </span>
      </div>
    </div>
  );
}

const DATE_INPUT_CLS = 'focus-ring min-h-9 rounded-[10px] border border-line bg-canvas px-2.5 text-xs text-ink sm:min-h-[32px]';

function DateFilterRow({
  date,
  dateInvalid,
  onPresetChange,
  onCustomChange,
}: {
  date: DateRangeState;
  dateInvalid: boolean;
  onPresetChange: (preset: Exclude<DatePreset, 'custom'>) => void;
  onCustomChange: (field: 'after' | 'before', value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:gap-2">
      <span className="w-14 flex-none pt-1 text-[11px] font-medium tracking-wider text-muted uppercase">Date</span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div role="group" aria-label="Date range" className="flex flex-wrap items-center gap-1.5">
          {DATE_PRESETS.map(([preset, text]) => (
            <ToggleChip key={preset} active={date.preset === preset} onToggle={() => onPresetChange(preset)}>
              {text}
            </ToggleChip>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <label className="inline-flex items-center gap-1.5">
            <span>From</span>
            <input
              type="date"
              aria-label="From date"
              value={date.after}
              onChange={(e) => onCustomChange('after', e.target.value)}
              className={DATE_INPUT_CLS}
            />
          </label>
          <label className="inline-flex items-center gap-1.5">
            <span>To</span>
            <input
              type="date"
              aria-label="To date"
              value={date.before}
              onChange={(e) => onCustomChange('before', e.target.value)}
              className={DATE_INPUT_CLS}
            />
          </label>
        </div>
        {dateInvalid && (
          <p role="alert" className="m-0 text-xs text-danger">
            From date must be on or before To date.
          </p>
        )}
      </div>
    </div>
  );
}

function MemoryFilterPanel({
  scopes,
  mode,
  date,
  dateInvalid,
  showExcluded,
  onToggleScope,
  onClearScopes,
  onModeChange,
  onDatePresetChange,
  onDateCustomChange,
  onToggleExcluded,
}: {
  scopes: ReadonlySet<SourceKind>;
  mode: SearchMode;
  date: DateRangeState;
  dateInvalid: boolean;
  showExcluded: boolean;
  onToggleScope: (kind: SourceKind) => void;
  onClearScopes: () => void;
  onModeChange: (v: SearchMode) => void;
  onDatePresetChange: (preset: Exclude<DatePreset, 'custom'>) => void;
  onDateCustomChange: (field: 'after' | 'before', value: string) => void;
  onToggleExcluded: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-3 shadow-card">
      <ScopeFilterRow scopes={scopes} onToggleScope={onToggleScope} onClearScopes={onClearScopes} />
      <DateFilterRow
        date={date}
        dateInvalid={dateInvalid}
        onPresetChange={onDatePresetChange}
        onCustomChange={onDateCustomChange}
      />
      <OptionFilterRow heading="Mode" groupLabel="Search mode" value={mode} options={MODE_OPTIONS} onChange={onModeChange} />
      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
        <span className="w-14 flex-none text-[11px] font-medium tracking-wider text-muted uppercase">Archive</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <ToggleChip active={showExcluded} onToggle={onToggleExcluded}>
            Show excluded sessions
          </ToggleChip>
        </div>
      </div>
    </div>
  );
}

function ActiveFilterChips({
  scopes,
  dateChip,
  mode,
  showExcluded,
  onToggleScope,
  onClearDate,
  onResetMode,
  onToggleExcluded,
}: {
  scopes: ReadonlySet<SourceKind>;
  dateChip?: string;
  mode: SearchMode;
  showExcluded: boolean;
  onToggleScope: (kind: SourceKind) => void;
  onClearDate: () => void;
  onResetMode: () => void;
  onToggleExcluded: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {SOURCE_OPTIONS.filter(([k]) => scopes.has(k)).map(([k]) => (
        <FilterChip key={k} label={`Scope: ${SCOPE_LABELS[k]}`} onRemove={() => onToggleScope(k)} />
      ))}
      {dateChip && <FilterChip label={dateChip} onRemove={onClearDate} />}
      {mode !== 'rrf' && <FilterChip label={`Mode: ${MODE_LABELS[mode]}`} onRemove={onResetMode} />}
      {showExcluded && <FilterChip label="Showing excluded" onRemove={onToggleExcluded} />}
    </div>
  );
}

function SearchToolbar({
  query,
  scopes,
  mode,
  date,
  dateInvalid,
  searching,
  showClear,
  showExcluded,
  filtersOpen,
  onQueryChange,
  onToggleScope,
  onClearScopes,
  onModeChange,
  onDatePresetChange,
  onDateCustomChange,
  onClearDate,
  onToggleExcluded,
  onToggleFilters,
  onSubmit,
  onClear,
}: {
  query: string;
  scopes: ReadonlySet<SourceKind>;
  mode: SearchMode;
  date: DateRangeState;
  dateInvalid: boolean;
  searching: boolean;
  showClear: boolean;
  showExcluded: boolean;
  filtersOpen: boolean;
  onQueryChange: (v: string) => void;
  onToggleScope: (kind: SourceKind) => void;
  onClearScopes: () => void;
  onModeChange: (v: SearchMode) => void;
  onDatePresetChange: (preset: Exclude<DatePreset, 'custom'>) => void;
  onDateCustomChange: (field: 'after' | 'before', value: string) => void;
  onClearDate: () => void;
  onToggleExcluded: () => void;
  onToggleFilters: () => void;
  onSubmit: (e: SubmitEvent) => void;
  onClear: () => void;
}) {
  const dateChip = dateChipLabel(date);
  const activeCount = scopes.size + (dateChip ? 1 : 0) + (mode !== 'rrf' ? 1 : 0) + (showExcluded ? 1 : 0);
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <div className="focus-ring flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl border border-line bg-surface px-3 shadow-card sm:min-h-[38px]">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none text-muted">
            <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
          </svg>
          <input
            type="search"
            aria-label="Search archive"
            placeholder="Search past sessions, reports, and notes…"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            className="min-w-0 flex-1 border-0 bg-transparent text-[14px] text-ink outline-none placeholder:text-muted sm:text-[13.5px] [&::-webkit-search-cancel-button]:hidden"
          />
          {showClear && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={onClear}
              className="focus-ring grid size-7 flex-none cursor-pointer place-items-center rounded-md border-0 bg-transparent text-muted hover:bg-soft hover:text-ink"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          )}
          {query.trim() && (
            <button
              type="submit"
              disabled={searching || dateInvalid}
              className="focus-ring inline-flex h-7 flex-none cursor-pointer items-center rounded-lg border-0 bg-ink px-2.5 text-xs font-medium text-on-ink transition hover:bg-ink-2 disabled:opacity-50"
            >
              {searching ? 'Searching…' : 'Search'}
            </button>
          )}
        </div>
        <FilterButton
          open={filtersOpen}
          activeCount={activeCount}
          onToggle={onToggleFilters}
          label="Filter memory"
          className="h-11 w-11 sm:h-[38px] sm:w-[38px]"
        />
      </div>
      {filtersOpen && (
        <MemoryFilterPanel
          scopes={scopes}
          mode={mode}
          date={date}
          dateInvalid={dateInvalid}
          showExcluded={showExcluded}
          onToggleScope={onToggleScope}
          onClearScopes={onClearScopes}
          onModeChange={onModeChange}
          onDatePresetChange={onDatePresetChange}
          onDateCustomChange={onDateCustomChange}
          onToggleExcluded={onToggleExcluded}
        />
      )}
      {!filtersOpen && activeCount > 0 && (
        <ActiveFilterChips
          scopes={scopes}
          dateChip={dateChip}
          mode={mode}
          showExcluded={showExcluded}
          onToggleScope={onToggleScope}
          onClearDate={onClearDate}
          onResetMode={() => onModeChange('rrf')}
          onToggleExcluded={onToggleExcluded}
        />
      )}
    </form>
  );
}

function BackfillBanner({ stats }: { stats: MemoryStats }) {
  if (stats.backfill.running) {
    return (
      <Card role="status" padding="sm" className="border-accent/40 bg-soft text-[13px] text-ink">
        {backfillSummary(stats.backfill)}
      </Card>
    );
  }
  if (stats.backfill.lastError) {
    return (
      <p role="alert" className="m-0 rounded-xl bg-warning-bg px-3.5 py-2.5 text-[13px] text-warning">
        Last backfill reported an error: {stats.backfill.lastError}
      </p>
    );
  }
  return null;
}

function BrowseBody({
  stats,
  sessions,
  cappedTotal,
  backfilling,
  onBackfill,
  onExclude,
  onRestore,
}: {
  stats: MemoryStats;
  sessions: ArchivedSession[];
  cappedTotal?: number;
  backfilling: boolean;
  onBackfill: () => void;
  onExclude: (s: ArchivedSession) => void;
  onRestore: (s: ArchivedSession) => void;
}) {
  if (stats.totalChunks === 0 && sessions.length === 0) {
    return (
      <EmptyState
        title="Archive is empty"
        detail="Backfill past sessions and artifacts to make them searchable here."
        action={
          <Button variant="primary" disabled={backfilling || stats.backfill.running} onClick={onBackfill}>
            Backfill archive
          </Button>
        }
      />
    );
  }
  if (sessions.length === 0) {
    return (
      <EmptyState
        title="No archived sessions match this filter."
        detail="Adjust the scope or date filter, or show excluded sessions to broaden this list."
      />
    );
  }
  return <SessionList sessions={sessions} cappedTotal={cappedTotal} onExclude={onExclude} onRestore={onRestore} />;
}

function ResultsOrBrowse({
  stats,
  sessions,
  cappedTotal,
  activeQuery,
  hits,
  searching,
  backfilling,
  onClear,
  onBackfill,
  onExclude,
  onRestore,
}: {
  stats: MemoryStats;
  sessions: ArchivedSession[] | undefined;
  cappedTotal?: number;
  activeQuery: string;
  hits: SearchHit[] | undefined;
  searching: boolean;
  backfilling: boolean;
  onClear: () => void;
  onBackfill: () => void;
  onExclude: (s: ArchivedSession) => void;
  onRestore: (s: ArchivedSession) => void;
}) {
  if (activeQuery) {
    if (searching && !hits) return <p className="m-0 text-sm text-muted">Searching archive…</p>;
    return hits ? <SearchResults hits={hits} query={activeQuery} onClear={onClear} /> : null;
  }
  if (!sessions) return null;
  return (
    <BrowseBody
      stats={stats}
      sessions={sessions}
      cappedTotal={cappedTotal}
      backfilling={backfilling}
      onBackfill={onBackfill}
      onExclude={onExclude}
      onRestore={onRestore}
    />
  );
}

function cappedTotalOf(
  scopes: ReadonlySet<SourceKind>,
  hasDate: boolean,
  showExcluded: boolean,
  sessions: ArchivedSession[] | undefined,
  stats: MemoryStats,
): number | undefined {
  if (scopes.size > 0 || hasDate || !sessions || sessions.length < SESSION_LIMIT) return undefined;
  const total = showExcluded ? stats.totalSessions + stats.excludedSessions : stats.totalSessions;
  return total > sessions.length ? total : undefined;
}

export function Memory(_props: { rows: Row[] | undefined }) {
  const [scopes, setScopes] = useState<ReadonlySet<SourceKind>>(EMPTY_SCOPES);
  const [mode, setMode] = useState<SearchMode>('rrf');
  const [date, setDate] = useState<DateRangeState>(EMPTY_DATE);
  const [showExcluded, setShowExcluded] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [actionError, setActionError] = useState('');
  const [undoTarget, setUndoTarget] = useState<{ sessionKey: string; title: string }>();

  const sourceKind = singleSourceKind(scopes);
  const bounds = resolveDateBounds(date);
  const { stats, setStats, sessions, loadError, reload } = useMemoryArchive(sourceKind, showExcluded);
  const search = useArchiveSearch(setActionError);
  const visibleSessions = filterSessions(sessions, scopes, bounds);

  const rerunIfSearching = (nextScopes: ReadonlySet<SourceKind>, nextMode: SearchMode, nextDate: DateRangeState) => {
    if (search.activeQuery) void search.runSearch(search.activeQuery, nextScopes, nextMode, nextDate);
  };

  const handleSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    void search.runSearch(search.query, scopes, mode, date);
  };

  const handleToggleScope = (kind: SourceKind) => {
    const next = toggleSourceScope(scopes, kind);
    setScopes(next);
    rerunIfSearching(next, mode, date);
  };

  const handleClearScopes = () => {
    setScopes(EMPTY_SCOPES);
    rerunIfSearching(EMPTY_SCOPES, mode, date);
  };

  const handleModeChange = (next: SearchMode) => {
    setMode(next);
    rerunIfSearching(scopes, next, date);
  };

  const handleDatePresetChange = (preset: Exclude<DatePreset, 'custom'>) => {
    const next: DateRangeState = { preset, after: '', before: '' };
    setDate(next);
    rerunIfSearching(scopes, mode, next);
  };

  const handleDateCustomChange = (field: 'after' | 'before', value: string) => {
    const after = field === 'after' ? value : date.after;
    const before = field === 'before' ? value : date.before;
    const next: DateRangeState = after || before ? { preset: 'custom', after, before } : EMPTY_DATE;
    setDate(next);
    rerunIfSearching(scopes, mode, next);
  };

  const handleClearDate = () => {
    setDate(EMPTY_DATE);
    rerunIfSearching(scopes, mode, EMPTY_DATE);
  };

  const handleBackfill = async () => {
    setBackfilling(true);
    setActionError('');
    try {
      const status = await startBackfill();
      setStats((prev) => (prev ? { ...prev, backfill: status } : prev));
      if (!status.running) reload();
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setBackfilling(false);
    }
  };

  const handleExclude = async (session: ArchivedSession) => {
    setActionError('');
    try {
      await excludeSession(session.sessionKey);
      setUndoTarget({ sessionKey: session.sessionKey, title: session.title || session.sessionKey });
      reload();
    } catch (err) {
      setActionError(messageOf(err));
    }
  };

  const handleRestore = async (sessionKey: string) => {
    setActionError('');
    try {
      await restoreSession(sessionKey);
      setUndoTarget((prev) => (prev?.sessionKey === sessionKey ? undefined : prev));
      reload();
    } catch (err) {
      setActionError(messageOf(err));
    }
  };

  const notMounted = isNotMountedError(loadError);
  const error = actionError || formatLoadError(loadError);

  return (
    <div className="mx-auto flex w-full max-w-[960px] flex-col gap-4 px-4 pt-4 pb-10 sm:px-6 lg:pt-8">
      <PageHeader
        title="Memory"
        lead={stats ? <StatsLead stats={stats} /> : undefined}
        desktopOnlyTitle
        actions={
          !notMounted && (
            <ActionMenu label="Memory actions" widthClass="min-w-44">
              <MenuItem onSelect={() => void handleBackfill()}>Backfill archive</MenuItem>
            </ActionMenu>
          )
        }
      />
      {error && (
        <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-[13.5px] text-danger">
          {error}
        </p>
      )}
      {!stats && !error && <p className="m-0 text-sm text-muted">Loading memory archive…</p>}
      {stats && <BackfillBanner stats={stats} />}
      {stats && !notMounted && (
        <>
          <SearchToolbar
            query={search.query}
            scopes={scopes}
            mode={mode}
            date={date}
            dateInvalid={bounds.invalid}
            searching={search.searching}
            showClear={Boolean(search.query || search.activeQuery)}
            showExcluded={showExcluded}
            filtersOpen={filtersOpen}
            onQueryChange={search.setQuery}
            onToggleScope={handleToggleScope}
            onClearScopes={handleClearScopes}
            onModeChange={handleModeChange}
            onDatePresetChange={handleDatePresetChange}
            onDateCustomChange={handleDateCustomChange}
            onClearDate={handleClearDate}
            onToggleExcluded={() => setShowExcluded((v) => !v)}
            onToggleFilters={() => setFiltersOpen((v) => !v)}
            onSubmit={handleSubmit}
            onClear={search.clear}
          />
          <ResultsOrBrowse
            stats={stats}
            sessions={visibleSessions}
            cappedTotal={cappedTotalOf(scopes, date.preset !== 'any', showExcluded, visibleSessions, stats)}
            activeQuery={search.activeQuery}
            hits={search.hits}
            searching={search.searching}
            backfilling={backfilling}
            onClear={search.clear}
            onBackfill={() => void handleBackfill()}
            onExclude={(s) => void handleExclude(s)}
            onRestore={(s) => void handleRestore(s.sessionKey)}
          />
        </>
      )}
      {undoTarget && (
        <UndoBanner
          key={undoTarget.sessionKey}
          message={`Excluded ${undoTarget.title}`}
          onUndo={() => void handleRestore(undoTarget.sessionKey)}
          onDismiss={() => setUndoTarget(undefined)}
        />
      )}
    </div>
  );
}
