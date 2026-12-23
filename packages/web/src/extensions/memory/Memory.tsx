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

type Scope = 'all' | SourceKind;

const SESSION_LIMIT = 50;
const POLL_MS = 2_500;
const SCOPE_OPTIONS: ReadonlyArray<readonly [Scope, string]> = [
  ['all', 'All'],
  ['artifact', 'Artifacts'],
  ['session', 'Sessions'],
  ['tool_result', 'Tool results'],
];
const MODE_OPTIONS: ReadonlyArray<readonly [SearchMode, string]> = [
  ['rrf', 'Hybrid'],
  ['fts', 'Keyword'],
  ['vector', 'Semantic'],
];

const SCOPE_LABELS: Record<Scope, string> = {
  all: 'All',
  artifact: 'Artifacts',
  session: 'Sessions',
  tool_result: 'Tool results',
};
const MODE_LABELS: Record<SearchMode, string> = {
  rrf: 'Hybrid',
  fts: 'Keyword',
  vector: 'Semantic',
};

const sourceKindOf = (scope: Scope): SourceKind | undefined => (scope === 'all' ? undefined : scope);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function formatLoadError(err: string): string {
  if (!err) return '';
  return isNotMountedError(err) ? 'Memory archive is not connected.' : `Memory archive is unavailable: ${err}`;
}

function useMemoryArchive(scope: Scope, showExcluded: boolean) {
  const [stats, setStats] = useState<MemoryStats>();
  const [sessions, setSessions] = useState<ArchivedSession[]>();
  const [loadError, setLoadError] = useState('');
  const [tick, setTick] = useState(0);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let alive = true;
    const sourceKind = sourceKindOf(scope);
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
  }, [scope, showExcluded, tick]);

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
    async (text: string, scope: Scope, mode: SearchMode) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const seq = ++searchSeq.current;
      setSearching(true);
      setActionError('');
      setActiveQuery(trimmed);
      try {
        const sourceKind = sourceKindOf(scope);
        const res = await searchArchive({ query: trimmed, mode, ...(sourceKind && { sourceKind }) });
        if (seq === searchSeq.current) setHits(res.hits);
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

function MemoryFilterPanel({
  scope,
  mode,
  showExcluded,
  onScopeChange,
  onModeChange,
  onToggleExcluded,
}: {
  scope: Scope;
  mode: SearchMode;
  showExcluded: boolean;
  onScopeChange: (v: Scope) => void;
  onModeChange: (v: SearchMode) => void;
  onToggleExcluded: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-3 shadow-card">
      <OptionFilterRow heading="Scope" groupLabel="Archive scope" value={scope} options={SCOPE_OPTIONS} onChange={onScopeChange} />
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

function SearchToolbar({
  query,
  scope,
  mode,
  searching,
  showClear,
  showExcluded,
  filtersOpen,
  onQueryChange,
  onScopeChange,
  onModeChange,
  onToggleExcluded,
  onToggleFilters,
  onSubmit,
  onClear,
}: {
  query: string;
  scope: Scope;
  mode: SearchMode;
  searching: boolean;
  showClear: boolean;
  showExcluded: boolean;
  filtersOpen: boolean;
  onQueryChange: (v: string) => void;
  onScopeChange: (v: Scope) => void;
  onModeChange: (v: SearchMode) => void;
  onToggleExcluded: () => void;
  onToggleFilters: () => void;
  onSubmit: (e: SubmitEvent) => void;
  onClear: () => void;
}) {
  const activeCount = (scope !== 'all' ? 1 : 0) + (mode !== 'rrf' ? 1 : 0) + (showExcluded ? 1 : 0);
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
              disabled={searching}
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
          scope={scope}
          mode={mode}
          showExcluded={showExcluded}
          onScopeChange={onScopeChange}
          onModeChange={onModeChange}
          onToggleExcluded={onToggleExcluded}
        />
      )}
      {!filtersOpen && activeCount > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {scope !== 'all' && <FilterChip label={`Scope: ${SCOPE_LABELS[scope]}`} onRemove={() => onScopeChange('all')} />}
          {mode !== 'rrf' && <FilterChip label={`Mode: ${MODE_LABELS[mode]}`} onRemove={() => onModeChange('rrf')} />}
          {showExcluded && <FilterChip label="Showing excluded" onRemove={onToggleExcluded} />}
        </div>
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
        detail="Switch the scope filter or show excluded sessions to broaden this list."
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

function cappedTotalOf(scope: Scope, showExcluded: boolean, sessions: ArchivedSession[] | undefined, stats: MemoryStats): number | undefined {
  if (scope !== 'all' || !sessions || sessions.length < SESSION_LIMIT) return undefined;
  const total = showExcluded ? stats.totalSessions + stats.excludedSessions : stats.totalSessions;
  return total > sessions.length ? total : undefined;
}

export function Memory(_props: { rows: Row[] | undefined }) {
  const [scope, setScope] = useState<Scope>('all');
  const [mode, setMode] = useState<SearchMode>('rrf');
  const [showExcluded, setShowExcluded] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [actionError, setActionError] = useState('');
  const [undoTarget, setUndoTarget] = useState<{ sessionKey: string; title: string }>();

  const { stats, setStats, sessions, loadError, reload } = useMemoryArchive(scope, showExcluded);
  const search = useArchiveSearch(setActionError);

  const handleSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    void search.runSearch(search.query, scope, mode);
  };

  const handleScopeChange = (next: Scope) => {
    setScope(next);
    if (search.activeQuery) void search.runSearch(search.activeQuery, next, mode);
  };

  const handleModeChange = (next: SearchMode) => {
    setMode(next);
    if (search.activeQuery) void search.runSearch(search.activeQuery, scope, next);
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
            scope={scope}
            mode={mode}
            searching={search.searching}
            showClear={Boolean(search.query || search.activeQuery)}
            showExcluded={showExcluded}
            filtersOpen={filtersOpen}
            onQueryChange={search.setQuery}
            onScopeChange={handleScopeChange}
            onModeChange={handleModeChange}
            onToggleExcluded={() => setShowExcluded((v) => !v)}
            onToggleFilters={() => setFiltersOpen((v) => !v)}
            onSubmit={handleSubmit}
            onClear={search.clear}
          />
          <ResultsOrBrowse
            stats={stats}
            sessions={sessions}
            cappedTotal={cappedTotalOf(scope, showExcluded, sessions, stats)}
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
