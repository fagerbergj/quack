import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { SessionNamingContext, type SessionNaming } from '../../extension.ts';
import type { Row } from '../../sessions.ts';
import { Badge, Button, EmptyState, FilterButton, FilterChip, ListCard, ToggleChip, type BadgeTone } from '../../ui/index.ts';
import { listAutomationRuns, type RunRecord, type AutomationItem } from './api.ts';
import { relativeAge } from './trigger-graph.ts';

const WHEN = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const PAGE_LIMIT = 50;

const STATUS_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['', 'All'],
  ['fired', 'Fired'],
  ['missed', 'Missed'],
  ['queued', 'Queued'],
  ['dropped', 'Dropped'],
  ['capped', 'Capped'],
  ['expired', 'Expired'],
];

const STATUS_TONE: Record<string, BadgeTone> = {
  fired: 'success',
  queued: 'info',
  missed: 'warning',
  dropped: 'danger',
  capped: 'warning',
  expired: 'neutral',
};

function formatTimestamp(raw: string): string {
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? raw : WHEN.format(new Date(ms));
}

/** Formats a run duration in milliseconds (e.g. `42ms`, `12.5s`, `2m 0s`). */
export function formatDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || Number.isNaN(ms)) return undefined;
  if (ms < 1000) return `${ms}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
}

function runTitle(run: RunRecord, byId: ReadonlyMap<string, AutomationItem>, rows: Row[] | undefined, naming: SessionNaming): string {
  const sched = byId.get(run.automationId);
  if (sched?.title) return sched.title;
  const key = run.sessionKey;
  if (key && !key.includes('{time}') && !key.includes('{{')) {
    const row = rows?.find((r) => r.key === key);
    if (row) return naming.titleOf(row);
  }
  return run.automationId;
}

const linkableKey = (key: string | undefined) => (key && !key.includes('{time}') && !key.includes('{{') ? key : undefined);

function RunRow({ run, byId, rows, nowMs }: {
  run: RunRecord; byId: ReadonlyMap<string, AutomationItem>; rows: Row[] | undefined; nowMs: number;
}) {
  const naming = useContext(SessionNamingContext);
  const title = runTitle(run, byId, rows, naming);
  const key = linkableKey(run.sessionKey);
  const href = key ? `#/s/${encodeURIComponent(key)}` : undefined;
  const age = relativeAge(run.at, nowMs);
  const duration = formatDuration(run.durationMs);
  const tone = STATUS_TONE[run.status] ?? 'neutral';
  return (
    <li className="flex flex-col gap-1.5 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={tone}>{run.status}</Badge>
          <span title={run.automationId} className="truncate text-[14px] font-semibold text-ink">{title}</span>
          {title !== run.automationId && <span className="truncate font-mono text-[11.5px] text-muted">{run.automationId}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] text-muted">
          <span title={run.at} className="tabular-nums">{formatTimestamp(run.at)}{age ? ` (${age})` : ''}</span>
          {duration && <span className="font-mono text-[11.5px] tabular-nums text-ink-2">{duration}</span>}
          {run.detail && (
            <>
              <span aria-hidden="true">·</span>
              <span className="min-w-0 [overflow-wrap:anywhere] text-ink-2">{run.detail}</span>
            </>
          )}
        </div>
      </div>
      {href && key && (
        <a
          href={href}
          className="focus-ring inline-flex min-h-8 max-w-full flex-none items-center truncate rounded-lg border border-line bg-soft px-2.5 font-mono text-[12px] text-link no-underline transition hover:border-line-strong hover:underline"
        >
          {key}
        </a>
      )}
    </li>
  );
}

function StatusFilterBar({ status, filterOpen, onToggleFilter, onSelect }: {
  status: string; filterOpen: boolean; onToggleFilter: () => void; onSelect: (next: string) => void;
}) {
  const activeLabel = STATUS_OPTIONS.find(([v]) => v === status)?.[1];
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[12.5px] font-semibold tracking-wider text-muted uppercase">Recent runs</span>
          {!filterOpen && status && activeLabel && (
            <FilterChip label={`Status: ${activeLabel}`} onRemove={() => onSelect('')} />
          )}
        </div>
        <FilterButton open={filterOpen} activeCount={status ? 1 : 0} onToggle={onToggleFilter} label="Filter runs" />
      </div>
      {filterOpen && (
        <div role="group" aria-label="Run status filter" className="flex flex-wrap items-center gap-1.5">
          {STATUS_OPTIONS.map(([val, label]) => (
            <ToggleChip key={val || 'all'} active={status === val} onToggle={() => onSelect(val)}>
              {label}
            </ToggleChip>
          ))}
        </div>
      )}
    </div>
  );
}

/** Paginated schedule and trigger run history with status filtering and session deep-links. */
export function RunHistory({ items, rows, nowMs }: { items: AutomationItem[]; rows: Row[] | undefined; nowMs: number }) {
  const [status, setStatus] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [runs, setRuns] = useState<RunRecord[] | undefined>(undefined);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const byId = useMemo(() => new Map(items.map((s) => [s.id, s])), [items]);
  const reqIdRef = useRef(0);

  const applyPage = useCallback((reqId: number, append: boolean, page: { runs: RunRecord[]; nextPageToken?: string }) => {
    if (reqId !== reqIdRef.current) return;
    setError('');
    setRuns((prev) => (append && prev ? [...prev, ...page.runs] : page.runs));
    setNextPageToken(page.nextPageToken);
  }, []);

  const applyError = useCallback((reqId: number, append: boolean, err: unknown) => {
    if (reqId !== reqIdRef.current) return;
    setError(err instanceof Error ? err.message : String(err));
    if (!append) setRuns([]);
  }, []);

  useEffect(() => {
    const reqId = ++reqIdRef.current;
    void listAutomationRuns({ status: status || undefined, limit: PAGE_LIMIT }).then(
      (page) => applyPage(reqId, false, page),
      (err: unknown) => applyError(reqId, false, err),
    );
    return () => { reqIdRef.current += 1; };
  }, [status, applyPage, applyError]);

  const onSelectStatus = (next: string) => {
    setLoadingMore(false);
    setStatus(next);
  };

  const onLoadMore = () => {
    if (!nextPageToken || loadingMore) return;
    const reqId = ++reqIdRef.current;
    setLoadingMore(true);
    void listAutomationRuns({ status: status || undefined, limit: PAGE_LIMIT, pageToken: nextPageToken }).then(
      (page) => applyPage(reqId, true, page),
      (err: unknown) => applyError(reqId, true, err),
    ).finally(() => {
      if (reqId === reqIdRef.current) setLoadingMore(false);
    });
  };

  return (
    <section aria-label="Run history" className="flex flex-col gap-3">
      <StatusFilterBar status={status} filterOpen={filterOpen} onToggleFilter={() => setFilterOpen((o) => !o)} onSelect={onSelectStatus} />
      {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
      {runs === undefined ? (
        <p className="m-0 text-sm text-muted">Loading run history…</p>
      ) : runs.length === 0 ? (
        <EmptyState title={status ? `No ${status} runs.` : 'No runs recorded yet.'} />
      ) : (
        <>
          <ListCard>
            {runs.map((r) => (
              <RunRow key={`${r.automationId}:${r.occurrence}`} run={r} byId={byId} rows={rows} nowMs={nowMs} />
            ))}
          </ListCard>
          {nextPageToken && (
            <div className="flex justify-center">
              <Button variant="secondary" size="sm" onClick={onLoadMore} disabled={loadingMore}>
                {loadingMore ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
