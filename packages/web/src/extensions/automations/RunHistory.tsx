import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { SessionNamingContext, type SessionNaming } from '../../extension.ts';
import type { Row } from '../../sessions.ts';
import { Button, EmptyState, FilterButton, FilterChip, IconTile, ListCard, Section, ToggleChip, type BadgeTone } from '../../ui/index.ts';
import { listAutomationRuns, type AutomationItem, type RunRecord } from './api.ts';
import { relativeAge, splitNamespace } from './trigger-graph.ts';

const WHEN = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const CLOCK = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const DAY = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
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

const STATUS_META: Record<string, { tone: BadgeTone; text: string; icon: string }> = {
  fired: { tone: 'success', text: 'text-success', icon: 'M5 13l4 4L19 7' },
  queued: { tone: 'info', text: 'text-info', icon: 'M12 6v6l4 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z' },
  missed: { tone: 'warning', text: 'text-warning', icon: 'M12 8v5M12 16h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z' },
  dropped: { tone: 'danger', text: 'text-danger', icon: 'M15 9l-6 6M9 9l6 6M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z' },
  capped: { tone: 'warning', text: 'text-warning', icon: 'M12 8v5M12 16h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z' },
  expired: { tone: 'neutral', text: 'text-muted', icon: 'M5 12h14' },
};

const ROW_CLASS = 'flex min-h-14 w-full items-center gap-3 px-3.5 py-2.5 text-left text-ink no-underline sm:px-4';
const hasTemplate = (s: string | undefined) => Boolean(s && (s.includes('{{') || s.includes('{time}')));
const linkableKey = (key: string | undefined) => (key && !hasTemplate(key) ? key : undefined);
const targetOf = (s: AutomationItem | undefined) => s?.action ?? s?.workflow ?? s?.agent ?? '';

function midnight(ms: number): number {
  return new Date(ms).setHours(0, 0, 0, 0);
}

function runDayLabel(raw: string, nowMs: number): string {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return 'Earlier';
  const days = Math.round((midnight(nowMs) - midnight(ms)) / 86_400_000);
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : DAY.format(new Date(ms));
}

function formatClock(raw: string): string {
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? raw : CLOCK.format(new Date(ms));
}

function formatTooltipTime(raw: string, nowMs: number): string {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return raw;
  const age = relativeAge(raw, nowMs);
  const full = WHEN.format(new Date(ms));
  return age ? `${full} (${age})` : full;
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
  const key = linkableKey(run.sessionKey);
  if (key) {
    const row = rows?.find((r) => r.key === key);
    if (row) return naming.titleOf(row);
  }
  if (run.title && !hasTemplate(run.title)) return run.title;
  if (sched?.title && !hasTemplate(sched.title)) return sched.title;
  if (key) return naming.titleOf({ key, agent: targetOf(sched), title: undefined });
  return splitNamespace(run.automationId).title;
}

function StatusTile({ status }: { status: string }) {
  const meta = STATUS_META[status] ?? STATUS_META.expired!;
  return (
    <IconTile tone={meta.tone} aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
        <path d={meta.icon} />
      </svg>
    </IconTile>
  );
}

function RunSubtitle({ run, title }: { run: RunRecord; title: string }) {
  const meta = STATUS_META[run.status] ?? STATUS_META.expired!;
  const autoLabel = splitNamespace(run.automationId).title;
  const primaryText = run.detail ?? (autoLabel.toLowerCase() !== title.toLowerCase() ? autoLabel : undefined);
  const textCls = run.status === 'fired' ? (run.detail ? 'text-ink-2' : 'text-muted') : meta.text;
  const tooltip = [run.status !== 'fired' ? run.status : undefined, autoLabel, run.detail].filter(Boolean).join(' — ');
  return (
    <span title={tooltip || run.automationId} className={`truncate text-[12.5px] ${textCls}`}>
      <span className="sr-only">{run.status}</span>
      {primaryText ? <>{' '}{primaryText}</> : (run.status !== 'fired' ? <span className="capitalize">{run.status}</span> : null)}
    </span>
  );
}

function RunRow({ run, byId, rows, nowMs }: {
  run: RunRecord; byId: ReadonlyMap<string, AutomationItem>; rows: Row[] | undefined; nowMs: number;
}) {
  const naming = useContext(SessionNamingContext);
  const title = runTitle(run, byId, rows, naming);
  const key = linkableKey(run.sessionKey);
  const href = key ? `#/s/${encodeURIComponent(key)}` : undefined;
  const duration = formatDuration(run.durationMs);
  const timeText = formatClock(run.at);
  const timeTitle = formatTooltipTime(run.at, nowMs);

  const inner = (
    <>
      <StatusTile status={run.status} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[14.5px] font-semibold text-ink">{title}</span>
        {' '}
        <RunSubtitle run={run} title={title} />
      </span>
      {' '}
      <span className="flex flex-none items-center gap-2 text-xs tabular-nums text-muted">
        <span className="flex flex-col items-end gap-0.5">
          <time dateTime={run.at} title={timeTitle} className="whitespace-nowrap">{timeText}</time>
          {duration && <span className="text-[11px] text-muted">{duration}</span>}
        </span>
        {href && <span aria-hidden="true" className="text-[16px] leading-none text-muted">›</span>}
      </span>
    </>
  );

  return (
    <li>
      {href ? (
        <a href={href} title={key} className={`focus-ring ${ROW_CLASS} transition hover:bg-soft`}>
          {inner}
        </a>
      ) : (
        <div className={ROW_CLASS}>{inner}</div>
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

function groupRunsByDay(runs: readonly RunRecord[], nowMs: number): Array<{ day: string; runs: RunRecord[] }> {
  const groups: Array<{ day: string; runs: RunRecord[] }> = [];
  for (const run of runs) {
    const day = runDayLabel(run.at, nowMs);
    const tail = groups.at(-1);
    if (tail?.day === day) tail.runs.push(run);
    else groups.push({ day, runs: [run] });
  }
  return groups;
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

  const dayGroups = useMemo(() => (runs ? groupRunsByDay(runs, nowMs) : []), [runs, nowMs]);

  return (
    <section aria-label="Run history" className="flex flex-col gap-4">
      <StatusFilterBar status={status} filterOpen={filterOpen} onToggleFilter={() => setFilterOpen((o) => !o)} onSelect={onSelectStatus} />
      {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
      {runs === undefined ? (
        <p className="m-0 text-sm text-muted">Loading run history…</p>
      ) : runs.length === 0 ? (
        <EmptyState title={status ? `No ${status} runs.` : 'No runs recorded yet.'} />
      ) : (
        <>
          {dayGroups.map((g) => (
            <Section key={g.day} title={g.day}>
              <ListCard>
                {g.runs.map((r) => (
                  <RunRow key={`${r.automationId}:${r.occurrence}`} run={r} byId={byId} rows={rows} nowMs={nowMs} />
                ))}
              </ListCard>
            </Section>
          ))}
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
