import { useCallback, useEffect, useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import { errMsg, usePoll } from '../../format.ts';
import type { Row } from '../../sessions.ts';
import { ActionMenu, Alert, Button, Card, EmptyState, FilterButton, FilterChip, MenuItem, PageHeader, SearchBar, ToggleChip, UndoBanner } from '../../ui/index.ts';
import { excludeSession, getMemoryStats, listArchivedSessions, restoreSession, searchArchive, startBackfill, type ArchivedSession, type MemoryStats, type SearchHit, type SearchMode, type SourceKind } from './api.ts';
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
const DATE_INPUT_CLS = 'focus-ring min-h-9 rounded-[10px] border border-line bg-canvas px-2.5 text-xs text-ink sm:min-h-[32px]';

const SOURCE_OPTIONS: ReadonlyArray<readonly [SourceKind, string]> = [['artifact', 'Artifacts'], ['session', 'Sessions'], ['tool_result', 'Tool results']];
const MODE_OPTIONS: ReadonlyArray<readonly [SearchMode, string]> = [['rrf', 'Hybrid'], ['fts', 'Keyword'], ['vector', 'Semantic']];
const DATE_PRESETS: ReadonlyArray<readonly [Exclude<DatePreset, 'custom'>, string]> = [['any', 'Any time'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['90d', 'Last 90 days']];
const PRESET_DAYS: Record<'7d' | '30d' | '90d', number> = { '7d': 7, '30d': 30, '90d': 90 };

const labelOf = <T extends string>(opts: ReadonlyArray<readonly [T, string]>, v: T) => opts.find(([k]) => k === v)?.[1] ?? v;
const singleSourceKind = (scopes: ReadonlySet<SourceKind>) => (scopes.size === 1 ? [...scopes][0] : undefined);

function toggleSourceScope(prev: ReadonlySet<SourceKind>, kind: SourceKind): ReadonlySet<SourceKind> {
  const next = new Set(prev);
  if (!next.delete(kind)) next.add(kind);
  return next.size === SOURCE_OPTIONS.length ? EMPTY_SCOPES : next;
}

function resolveDateBounds(date: DateRangeState, nowMs = Date.now()): DateBounds {
  if (date.preset === 'any') return { invalid: false };
  if (date.preset === 'custom') {
    const [after, before] = [date.after || undefined, date.before || undefined];
    return { after, before, invalid: Boolean(after && before && after > before) };
  }
  return { after: new Date(nowMs - PRESET_DAYS[date.preset] * DAY_MS).toISOString().slice(0, 10), invalid: false };
}

function dateChipLabel(date: DateRangeState): string | undefined {
  if (date.preset === 'any') return undefined;
  if (date.preset !== 'custom') return `Date: ${labelOf(DATE_PRESETS, date.preset)}`;
  if (date.after && date.before) return `Date: ${date.after} – ${date.before}`;
  if (date.after) return `Date: From ${date.after}`;
  return date.before ? `Date: Until ${date.before}` : undefined;
}

function useMemoryArchive(sourceKind: SourceKind | undefined, showExcluded: boolean) {
  const [stats, setStats] = useState<MemoryStats>();
  const [sessions, setSessions] = useState<ArchivedSession[]>();
  const [loadError, setLoadError] = useState('');
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let alive = true;
    Promise.all([getMemoryStats(), listArchivedSessions({ sourceKind, limit: SESSION_LIMIT, includeExcluded: showExcluded })]).then(
      ([nextStats, nextSessions]) => { if (alive) { setStats(nextStats); setSessions(nextSessions); setLoadError(''); } },
      (err: unknown) => { if (alive) setLoadError(errMsg(err)); },
    );
    return () => { alive = false; };
  }, [sourceKind, showExcluded, tick]);

  usePoll(Boolean(stats?.backfill.running), () =>
    getMemoryStats().then((next) => { setStats(next); if (!next.backfill.running) reload(); }, () => undefined),
  POLL_MS);

  return { stats, setStats, sessions, loadError, reload };
}

function useArchiveSearch(setActionError: (msg: string) => void) {
  const [query, setQuery] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>();
  const [searching, setSearching] = useState(false);
  const searchSeq = useRef(0);

  const runSearch = useCallback(async (text: string, scopes: ReadonlySet<SourceKind>, mode: SearchMode, date: DateRangeState) => {
    const trimmed = text.trim();
    const bounds = resolveDateBounds(date);
    if (!trimmed || bounds.invalid) return;
    const seq = ++searchSeq.current;
    setSearching(true); setActionError(''); setActiveQuery(trimmed);
    try {
      const sourceKind = singleSourceKind(scopes);
      const res = await searchArchive({
        query: trimmed, mode, ...(sourceKind && { sourceKind }),
        ...(scopes.size > 1 && { limit: MULTI_SCOPE_SEARCH_LIMIT }),
        ...(bounds.after && { after: bounds.after }), ...(bounds.before && { before: bounds.before }),
      });
      if (seq === searchSeq.current) setHits(scopes.size > 1 ? res.hits.filter((h) => scopes.has(h.sourceKind)) : res.hits);
    } catch (err) {
      if (seq === searchSeq.current) setActionError(errMsg(err));
    } finally {
      if (seq === searchSeq.current) setSearching(false);
    }
  }, [setActionError]);

  const clear = useCallback(() => {
    searchSeq.current += 1;
    setQuery(''); setActiveQuery(''); setHits(undefined); setSearching(false); setActionError('');
  }, [setActionError]);

  return { query, setQuery, activeQuery, hits, searching, runSearch, clear };
}

function FilterRow({ heading, align = 'center', children }: { heading: string; align?: 'center' | 'start'; children: ReactNode }) {
  return (
    <div className={`flex flex-col gap-1.5 sm:flex-row sm:items-${align} sm:gap-2`}>
      <span className={`w-14 flex-none text-[11px] font-medium tracking-wider text-muted uppercase ${align === 'start' ? 'pt-1' : ''}`}>{heading}</span>
      {children}
    </div>
  );
}

function StatsLead({ stats }: { stats: MemoryStats }) {
  const parts = statsLeadParts(stats);
  if (parts.length <= 1) return <span className="text-[12.5px] text-muted">{parts[0]}</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-[12px] tabular-nums">
      {parts.map((part) => <span key={part} className="rounded-full border border-line bg-soft px-2 py-0.5 whitespace-nowrap text-ink-2">{part}</span>)}
    </span>
  );
}

function MemoryFilterPanel({ scopes, mode, date, dateInvalid, showExcluded, onToggleScope, onClearScopes, onModeChange, onDatePresetChange, onDateCustomChange, onToggleExcluded }: {
  scopes: ReadonlySet<SourceKind>; mode: SearchMode; date: DateRangeState; dateInvalid: boolean; showExcluded: boolean;
  onToggleScope: (kind: SourceKind) => void; onClearScopes: () => void; onModeChange: (v: SearchMode) => void;
  onDatePresetChange: (preset: Exclude<DatePreset, 'custom'>) => void; onDateCustomChange: (field: 'after' | 'before', value: string) => void; onToggleExcluded: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-[22px] border border-line bg-surface p-4 shadow-card">
      <FilterRow heading="Scope" align="start">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div role="group" aria-label="Archive scope" className="flex flex-wrap items-center gap-1.5">
            <ToggleChip active={scopes.size === 0} onToggle={onClearScopes}>All</ToggleChip>
            {SOURCE_OPTIONS.map(([kind, text]) => <ToggleChip key={kind} active={scopes.has(kind)} onToggle={() => onToggleScope(kind)}>{text}</ToggleChip>)}
          </div>
          <span className="text-[11.5px] text-muted">{scopes.size === 0 ? 'All sources included. Pick one or more to narrow.' : 'Selecting all 3 resets to All.'}</span>
        </div>
      </FilterRow>
      <FilterRow heading="Date" align="start">
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div role="group" aria-label="Date range" className="flex flex-wrap items-center gap-1.5">
            {DATE_PRESETS.map(([preset, text]) => <ToggleChip key={preset} active={date.preset === preset} onToggle={() => onDatePresetChange(preset)}>{text}</ToggleChip>)}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            {([['after', 'From', 'From date'], ['before', 'To', 'To date']] as const).map(([field, label, aria]) => (
              <label key={field} className="inline-flex items-center gap-1.5">
                <span>{label}</span>
                <input type="date" aria-label={aria} value={date[field]} onChange={(e) => onDateCustomChange(field, e.target.value)} className={DATE_INPUT_CLS} />
              </label>
            ))}
          </div>
          {dateInvalid && <p role="alert" className="m-0 text-xs text-danger">From date must be on or before To date.</p>}
        </div>
      </FilterRow>
      <FilterRow heading="Mode">
        <div role="group" aria-label="Search mode" className="flex flex-wrap items-center gap-1.5">
          {MODE_OPTIONS.map(([val, text]) => <ToggleChip key={val} active={mode === val} onToggle={() => onModeChange(val)}>{text}</ToggleChip>)}
        </div>
      </FilterRow>
      <FilterRow heading="Archive">
        <div className="flex flex-wrap items-center gap-1.5">
          <ToggleChip active={showExcluded} onToggle={onToggleExcluded}>Show excluded sessions</ToggleChip>
        </div>
      </FilterRow>
    </div>
  );
}

function ActiveFilterChips({ scopes, dateChip, mode, showExcluded, onToggleScope, onClearDate, onResetMode, onToggleExcluded }: {
  scopes: ReadonlySet<SourceKind>; dateChip?: string; mode: SearchMode; showExcluded: boolean;
  onToggleScope: (k: SourceKind) => void; onClearDate: () => void; onResetMode: () => void; onToggleExcluded: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {SOURCE_OPTIONS.filter(([k]) => scopes.has(k)).map(([k, label]) => <FilterChip key={k} label={`Scope: ${label}`} onRemove={() => onToggleScope(k)} />)}
      {dateChip && <FilterChip label={dateChip} onRemove={onClearDate} />}
      {mode !== 'rrf' && <FilterChip label={`Mode: ${labelOf(MODE_OPTIONS, mode)}`} onRemove={onResetMode} />}
      {showExcluded && <FilterChip label="Showing excluded" onRemove={onToggleExcluded} />}
    </div>
  );
}

function MemoryResultsArea({ stats, search, visibleSessions, cappedTotal, backfilling, onBackfill, onExclude, onRestore }: {
  stats: MemoryStats; search: ReturnType<typeof useArchiveSearch>; visibleSessions?: ArchivedSession[];
  cappedTotal?: number; backfilling: boolean; onBackfill: () => void; onExclude: (s: ArchivedSession) => void; onRestore: (key: string) => void;
}) {
  if (search.activeQuery) {
    if (search.searching && !search.hits) return <p className="m-0 text-sm text-muted">Searching archive…</p>;
    return search.hits ? <SearchResults hits={search.hits} query={search.activeQuery} onClear={search.clear} /> : null;
  }
  if (!visibleSessions) return null;
  if (stats.totalChunks === 0 && visibleSessions.length === 0) {
    return (
      <EmptyState
        title="Archive is empty" detail="Backfill past sessions and artifacts to make them searchable here."
        action={<Button variant="primary" disabled={backfilling || stats.backfill.running} onClick={onBackfill}>Backfill archive</Button>}
      />
    );
  }
  if (visibleSessions.length === 0) {
    return <EmptyState title="No archived sessions match this filter." detail="Adjust the scope or date filter, or show excluded sessions to broaden this list." />;
  }
  return <SessionList sessions={visibleSessions} cappedTotal={cappedTotal} onExclude={onExclude} onRestore={(s) => onRestore(s.sessionKey)} />;
}

function filterSessions(sessions: ArchivedSession[] | undefined, scopes: ReadonlySet<SourceKind>, bounds: DateBounds) {
  return sessions?.filter((s) =>
    (scopes.size === 0 || s.sourceKinds.some((k) => scopes.has(k)))
    && (!bounds.after || s.date >= bounds.after)
    && (!bounds.before || s.date <= bounds.before),
  );
}

function computeCappedTotal(stats: MemoryStats | undefined, visible: ArchivedSession[] | undefined, scopes: ReadonlySet<SourceKind>, date: DateRangeState, showExcluded: boolean) {
  if (!stats || !visible || scopes.size > 0 || date.preset !== 'any' || visible.length < SESSION_LIMIT) return undefined;
  const total = showExcluded ? stats.totalSessions + stats.excludedSessions : stats.totalSessions;
  return total > visible.length ? total : undefined;
}

function MemoryStatusBanners({ stats, error }: { stats?: MemoryStats; error: string }) {
  return (
    <>
      {error && <Alert>{error}</Alert>}
      {!stats && !error && <p className="m-0 text-sm text-muted">Loading memory archive…</p>}
      {stats?.backfill.running && <Card role="status" padding="sm" className="border-accent/40 bg-soft text-[13px] text-ink">{backfillSummary(stats.backfill)}</Card>}
      {stats && !stats.backfill.running && stats.backfill.lastError && <Alert tone="warning">Last backfill reported an error: {stats.backfill.lastError}</Alert>}
    </>
  );
}

function useMemoryActions(setStats: React.Dispatch<React.SetStateAction<MemoryStats | undefined>>, reload: () => void, setActionError: (m: string) => void) {
  const [backfilling, setBackfilling] = useState(false);
  const [undoTarget, setUndoTarget] = useState<{ sessionKey: string; title: string }>();

  const handleBackfill = async () => {
    setBackfilling(true); setActionError('');
    try {
      const status = await startBackfill();
      setStats((prev) => (prev ? { ...prev, backfill: status } : prev));
      if (!status.running) reload();
    } catch (err) { setActionError(errMsg(err)); } finally { setBackfilling(false); }
  };
  const handleExclude = async (session: ArchivedSession) => {
    setActionError('');
    try { await excludeSession(session.sessionKey); setUndoTarget({ sessionKey: session.sessionKey, title: session.title || session.sessionKey }); reload(); }
    catch (err) { setActionError(errMsg(err)); }
  };
  const handleRestore = async (sessionKey: string) => {
    setActionError('');
    try { await restoreSession(sessionKey); setUndoTarget((prev) => (prev?.sessionKey === sessionKey ? undefined : prev)); reload(); }
    catch (err) { setActionError(errMsg(err)); }
  };
  return { backfilling, undoTarget, setUndoTarget, handleBackfill, handleExclude, handleRestore };
}

const formatMemoryError = (actionError: string, loadError: string, notMounted: boolean) =>
  actionError || (loadError ? (notMounted ? 'Memory archive is not connected.' : `Memory archive is unavailable: ${loadError}`) : '');

export function Memory(_props: { rows: Row[] | undefined }) {
  const [scopes, setScopes] = useState<ReadonlySet<SourceKind>>(EMPTY_SCOPES);
  const [mode, setMode] = useState<SearchMode>('rrf');
  const [date, setDate] = useState<DateRangeState>(EMPTY_DATE);
  const [showExcluded, setShowExcluded] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [actionError, setActionError] = useState('');

  const bounds = resolveDateBounds(date);
  const { stats, setStats, sessions, loadError, reload } = useMemoryArchive(singleSourceKind(scopes), showExcluded);
  const search = useArchiveSearch(setActionError);
  const { backfilling, undoTarget, setUndoTarget, handleBackfill, handleExclude, handleRestore } = useMemoryActions(setStats, reload, setActionError);
  const visibleSessions = filterSessions(sessions, scopes, bounds);

  const rerun = (nextScopes: ReadonlySet<SourceKind>, nextMode: SearchMode, nextDate: DateRangeState) => {
    if (search.activeQuery) void search.runSearch(search.activeQuery, nextScopes, nextMode, nextDate);
  };
  const onSubmit = (e: SubmitEvent) => { e.preventDefault(); void search.runSearch(search.query, scopes, mode, date); };
  const onToggleScope = (kind: SourceKind) => { const n = toggleSourceScope(scopes, kind); setScopes(n); rerun(n, mode, date); };
  const onModeChange = (n: SearchMode) => { setMode(n); rerun(scopes, n, date); };
  const onDatePreset = (preset: Exclude<DatePreset, 'custom'>) => { const n: DateRangeState = { preset, after: '', before: '' }; setDate(n); rerun(scopes, mode, n); };
  const onDateCustom = (field: 'after' | 'before', value: string) => {
    const [after, before] = [field === 'after' ? value : date.after, field === 'before' ? value : date.before];
    const n: DateRangeState = after || before ? { preset: 'custom', after, before } : EMPTY_DATE;
    setDate(n); rerun(scopes, mode, n);
  };

  const notMounted = isNotMountedError(loadError);
  const error = formatMemoryError(actionError, loadError, notMounted);
  const dateChip = dateChipLabel(date);
  const activeCount = scopes.size + Number(Boolean(dateChip)) + Number(mode !== 'rrf') + Number(showExcluded);
  const cappedTotal = computeCappedTotal(stats, visibleSessions, scopes, date, showExcluded);

  return (
    <div className="mx-auto flex w-full max-w-[960px] flex-col gap-4 px-4 pt-4 pb-10 sm:px-6 lg:pt-8">
      <PageHeader
        title="Memory" lead={stats ? <StatsLead stats={stats} /> : undefined} desktopOnlyTitle
        actions={!notMounted && <ActionMenu label="Memory actions" widthClass="min-w-44"><MenuItem onSelect={() => void handleBackfill()}>Backfill archive</MenuItem></ActionMenu>}
      />
      <MemoryStatusBanners stats={stats} error={error} />
      {stats && !notMounted && (
        <>
          <form onSubmit={onSubmit} className="flex flex-col gap-2">
            <div className="flex items-center gap-1.5">
              <SearchBar label="Search archive" placeholder="Search past sessions, reports, and notes…" value={search.query} onChange={search.setQuery} onClear={search.clear} showClear={Boolean(search.query || search.activeQuery)} submitMode submitting={search.searching} submitDisabled={bounds.invalid} />
              <FilterButton open={filtersOpen} activeCount={activeCount} onToggle={() => setFiltersOpen((v) => !v)} label="Filter memory" />
            </div>
            {filtersOpen && (
              <MemoryFilterPanel
                scopes={scopes} mode={mode} date={date} dateInvalid={bounds.invalid} showExcluded={showExcluded}
                onToggleScope={onToggleScope} onClearScopes={() => { setScopes(EMPTY_SCOPES); rerun(EMPTY_SCOPES, mode, date); }}
                onModeChange={onModeChange} onDatePresetChange={onDatePreset} onDateCustomChange={onDateCustom} onToggleExcluded={() => setShowExcluded((v) => !v)}
              />
            )}
            {!filtersOpen && activeCount > 0 && (
              <ActiveFilterChips
                scopes={scopes} dateChip={dateChip} mode={mode} showExcluded={showExcluded}
                onToggleScope={onToggleScope} onClearDate={() => { setDate(EMPTY_DATE); rerun(scopes, mode, EMPTY_DATE); }}
                onResetMode={() => onModeChange('rrf')} onToggleExcluded={() => setShowExcluded((v) => !v)}
              />
            )}
          </form>
          <MemoryResultsArea
            stats={stats} search={search} visibleSessions={visibleSessions} cappedTotal={cappedTotal}
            backfilling={backfilling} onBackfill={() => void handleBackfill()} onExclude={(s) => void handleExclude(s)} onRestore={(key) => void handleRestore(key)}
          />
        </>
      )}
      {undoTarget && <UndoBanner key={undoTarget.sessionKey} message={`Excluded ${undoTarget.title}`} onUndo={() => void handleRestore(undoTarget.sessionKey)} onDismiss={() => setUndoTarget(undefined)} />}
    </div>
  );
}
