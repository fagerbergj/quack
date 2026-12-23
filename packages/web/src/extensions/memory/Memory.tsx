import { useCallback, useEffect, useRef, useState, type SubmitEvent } from 'react';
import type { Row } from '../../sessions.ts';
import {
  ActionMenu,
  Button,
  Card,
  EmptyState,
  Field,
  MenuItem,
  PageHeader,
  Segmented,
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
import { backfillSummary, isNotMountedError, statsLead } from './format.ts';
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

function SearchCard({
  query,
  scope,
  mode,
  searching,
  showClear,
  showExcluded,
  onQueryChange,
  onScopeChange,
  onModeChange,
  onToggleExcluded,
  onSubmit,
  onClear,
}: {
  query: string;
  scope: Scope;
  mode: SearchMode;
  searching: boolean;
  showClear: boolean;
  showExcluded: boolean;
  onQueryChange: (v: string) => void;
  onScopeChange: (v: Scope) => void;
  onModeChange: (v: SearchMode) => void;
  onToggleExcluded: () => void;
  onSubmit: (e: SubmitEvent) => void;
  onClear: () => void;
}) {
  return (
    <Card>
      <form onSubmit={onSubmit} className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Field
            type="search"
            aria-label="Search archive"
            placeholder="Search past sessions, reports, and notes..."
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            className="min-w-[200px] flex-1"
          />
          <Button type="submit" variant="primary" disabled={searching || !query.trim()}>
            {searching ? 'Searching…' : 'Search'}
          </Button>
          {showClear && (
            <Button variant="ghost" onClick={onClear}>
              Clear
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <Segmented label="Archive scope" value={scope} options={SCOPE_OPTIONS} onChange={onScopeChange} />
          <Segmented label="Search mode" value={mode} options={MODE_OPTIONS} onChange={onModeChange} />
          {showExcluded && (
            <ToggleChip active onToggle={onToggleExcluded}>
              Showing excluded
            </ToggleChip>
          )}
        </div>
      </form>
    </Card>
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
  const total = showExcluded ? stats.totalSessions : Math.max(0, stats.totalSessions - stats.excludedSessions);
  return total > sessions.length ? total : undefined;
}

export function Memory(_props: { rows: Row[] | undefined }) {
  const [scope, setScope] = useState<Scope>('all');
  const [mode, setMode] = useState<SearchMode>('rrf');
  const [showExcluded, setShowExcluded] = useState(false);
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
        lead={stats ? statsLead(stats) : undefined}
        desktopOnlyTitle
        actions={
          !notMounted && (
            <ActionMenu label="Memory actions" widthClass="min-w-52">
              <MenuItem onSelect={() => void handleBackfill()}>Backfill archive</MenuItem>
              <MenuItem onSelect={() => setShowExcluded((v) => !v)}>
                {showExcluded ? 'Hide excluded sessions' : 'Show excluded sessions'}
              </MenuItem>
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
          <SearchCard
            query={search.query}
            scope={scope}
            mode={mode}
            searching={search.searching}
            showClear={Boolean(search.query || search.activeQuery)}
            showExcluded={showExcluded}
            onQueryChange={search.setQuery}
            onScopeChange={handleScopeChange}
            onModeChange={handleModeChange}
            onToggleExcluded={() => setShowExcluded((v) => !v)}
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
