import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { formatTargetName, lazyPick, SessionNamingContext, type SessionNaming } from '../../extension.ts';
import { errMsg, isAppMissing } from '../../format.ts';
import type { Row } from '../../sessions.ts';
import { ActionMenu, Alert, Badge, Button, Card, EmptyState, FilterButton, FilterChip, IconButton, IconTile, ListCard, MenuItem, PageHeader, SearchBar, Section, TabBar, ToggleChip, UndoBanner } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { useUrlFilters } from '../../urlFilters.ts';
import { deleteAutomation, dropPendingTrigger, listPendingTriggers, loadAutomations, patchAutomation, pauseAutomations, resumeAutomations, runAutomationNow, upsertAutomation, type AutomationInput, type AutomationItem, type AutomationsSnapshot, type PendingTriggerItem } from './api.ts';
import { EventTriggerList, groupTriggers } from './EventTriggers.tsx';
import { RunHistory } from './RunHistory.tsx';
import { NewAutomationModal, RunNowModal, ScheduleEditModal } from './ScheduleModals.tsx';
import { relativeAge, splitNamespace } from './trigger-graph.ts';

const TriggerPipelineView = lazyPick(() => import('./TriggerPipeline.tsx'), 'TriggerPipelineView');

const WHEN = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const CLOCK = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const DAY = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const UNDO_MS = 5000;
const REPEAT = 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3';

type Entry = { s: AutomationItem; title: string; time: string; repeat: boolean };
type Group = { day: string; note?: string; entries: Entry[] };
type AutomationsViewMode = 'automations' | 'pipeline' | 'history';
type TypeFilter = 'all' | 'cron' | 'event';
type StatusFilter = 'all' | 'active' | 'paused';

const TYPE_OPTIONS: ReadonlyArray<readonly [TypeFilter, string]> = [['all', 'All'], ['cron', 'Cron'], ['event', 'Event triggers']];
const STATUS_OPTIONS: ReadonlyArray<readonly [StatusFilter, string]> = [['all', 'All'], ['active', 'Active'], ['paused', 'Paused']];

function cadence(cron: string, zone = 'UTC') {
  const [m = '', h = '', dom, mon, dow = ''] = cron.split(/\s+/);
  const daily = /^\d+$/.test(m) && /^\d+$/.test(h) && dom === '*' && mon === '*';
  const short = !daily ? undefined : dow === '*' ? 'Every day' : dow === '1-5' ? 'Weekdays' : /^\d$/.test(dow) ? `Every ${DAYS[+dow % 7]}` : undefined;
  return short ? { short, full: `${short} at ${h}:${m.padStart(2, '0')} ${zone}`, named: true } : { short: 'Repeats', full: `${cron} (${zone})`, named: false };
}

const sessionOf = (s: AutomationItem) => (!s.sessionKey || s.sessionKey.includes('{time}') || s.sessionKey.includes('{{') ? undefined : s.sessionKey);
const targetOf = (s: AutomationItem) => s.action ?? s.workflow ?? s.agent ?? '';
const titleFor = (s: AutomationItem, rows: Row[] | undefined, naming: SessionNaming) => {
  const [key, target] = [sessionOf(s), targetOf(s)];
  return key ? naming.titleOf(rows?.find((r) => r.key === key) ?? { key, agent: target, title: undefined }) : target;
};

function agenda(items: AutomationItem[], rows: Row[] | undefined, now: Date, naming: SessionNaming): Group[] {
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const rank = (s: AutomationItem) => (s.nextRun ? 0 : s.enabled === false ? 2 : 1);
  const compare = (a: AutomationItem, b: AutomationItem) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    const [ta, tb] = [a.nextRun ? Date.parse(a.nextRun) : 0, b.nextRun ? Date.parse(b.nextRun) : 0];
    return ta === tb ? 0 : ta < tb ? -1 : 1;
  };
  const groups: Group[] = [];
  for (const s of items.toSorted(compare)) {
    const next = s.nextRun ? new Date(s.nextRun) : undefined;
    const day = next ? DAY.format(next) : s.enabled === false ? 'Paused' : 'No upcoming run';
    const time = next ? CLOCK.format(next) : '';
    let g = groups.at(-1);
    if (g?.day !== day) {
      const note = next && (next.toDateString() === now.toDateString() ? 'Today' : next.toDateString() === tomorrow.toDateString() ? 'Tomorrow' : undefined);
      groups.push((g = { day, note, entries: [] }));
    }
    g.entries.push({ s, title: titleFor(s, rows, naming), time, repeat: !!time && g.entries.at(-1)?.time === time });
  }
  return groups;
}

function Reveal({ short, full }: { short: string; full: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button type="button" aria-expanded={open} aria-label={open ? `Hide cron expression ${full}` : `Show cron expression: ${full}`} onClick={() => setOpen(!open)} className="focus-ring relative z-10 inline-flex min-h-7 cursor-pointer items-center rounded border-0 bg-transparent px-1 text-inherit [font:inherit] hover:underline">
      {open ? full : short}
    </button>
  );
}

function Detail({ s }: { s: AutomationItem }) {
  const rawTarget = sessionOf(s) ? targetOf(s) : undefined;
  const who = rawTarget ? formatTargetName(rawTarget) : 'New session each run';
  if (!s.cron) {
    const timesNote = (s.times?.length ?? 0) > 1 ? `${s.times!.length} set times` : undefined;
    return <span title={[rawTarget, timesNote].filter(Boolean).join(', ') || undefined} className="truncate text-[12.5px] text-muted">{who}</span>;
  }
  const { short, full, named } = cadence(s.cron, s.tz);
  const lastRunLabel = s.lastRun && !Number.isNaN(Date.parse(s.lastRun)) ? `last ran ${WHEN.format(new Date(s.lastRun))}` : undefined;
  const tip = [full, who, lastRunLabel].filter(Boolean).join(' — ');
  return (
    <span title={tip} className="truncate text-[12.5px] text-accent-ink">
      <svg width="12" height="12" className="mr-1 inline align-[-1px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={REPEAT} /></svg>
      {named ? <><span aria-hidden="true">{short}</span><span className="sr-only">{full}</span></> : <Reveal short={short} full={full} />}
    </span>
  );
}

function Item({ e, onRun, onEdit, onToggle, remove }: { e: Entry; onRun: () => void; onEdit: () => void; onToggle: () => void; remove: () => void }) {
  const naming = useContext(SessionNamingContext);
  const { s, title } = e;
  const paused = s.enabled === false;
  const key = sessionOf(s);
  const href = key && `#/s/${encodeURIComponent(key)}`;
  const icon = naming.iconOf({ key: key ?? s.sessionKey ?? s.id, agent: targetOf(s), title: undefined });
  const dim = paused ? 'opacity-65' : '';
  return (
    <li className="relative flex min-h-14 items-center gap-3 py-2 pr-1.5 pl-3.5 hover:bg-soft">
      <span className={`w-[4.5rem] flex-none text-[13.5px] font-semibold tabular-nums ${dim}`}><span className={e.repeat ? 'sr-only' : ''}>{e.time}</span></span>
      <IconTile tone="neutral" aria-hidden="true" className={`hidden sm:grid ${dim}`}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={icon} /></svg>
      </IconTile>
      <span className={`flex min-w-0 flex-1 flex-col gap-0.5 ${dim}`}>
        <span className="flex min-w-0 items-center gap-1.5">
          {href ? <a href={href} className="truncate text-[14.5px] font-semibold text-ink no-underline after:absolute after:inset-0">{title}</a> : <span className="truncate text-[14.5px] font-semibold">{title}</span>}
          {paused && <Badge tone="neutral">paused</Badge>}
        </span>
        <Detail s={s} />
      </span>
      {s.missedRuns.length > 0 && <Badge tone="warning">{s.missedRuns.length} missed</Badge>}
      <ActionMenu label={`More for ${title}`}>
        <MenuItem onSelect={onRun}>Run now</MenuItem>
        <MenuItem onSelect={onEdit}>Edit schedule</MenuItem>
        {href && <MenuItem href={href}>Open session</MenuItem>}
        {s.cron && <MenuItem onSelect={onToggle}>{paused ? 'Resume' : 'Pause'}</MenuItem>}
        <MenuItem tone="danger" onSelect={remove}>Delete schedule</MenuItem>
      </ActionMenu>
    </li>
  );
}

// A failed DELETE no live page can show (it unmounted, or the tab was closing); the next visit says so, since the row is back.
let lost: string | undefined;
/** Reads and clears the carried failure. */
export const takeLost = () => { const c = lost; lost = undefined; return c; };

const prune = (h: ReadonlySet<string>, items: AutomationItem[]) => {
  const kept = [...h].filter((id) => items.some((s) => s.id === id));
  return kept.length === h.size ? h : new Set(kept);
};

function useUndoDelete(items: AutomationItem[] | undefined, reload: () => void, setError: (e: string) => void) {
  const [pending, setPending] = useState<Entry>();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [prevItems, setPrevItems] = useState(items);
  if (items !== prevItems) { setPrevItems(items); if (items) setHidden((h) => prune(h, items)); }
  const held = useRef<{ e: Entry; timer: ReturnType<typeof setTimeout> }>(undefined);
  const alive = useRef(true);
  const leaving = useRef(false);
  const show = useCallback((id: string, on: boolean) => setHidden((h) => new Set([...h].filter((x) => x !== id).concat(on ? [] : [id]))), []);
  const settle = useCallback((send: boolean) => {
    const p = held.current;
    if (!p) return;
    clearTimeout(p.timer);
    held.current = undefined;
    setPending(undefined);
    if (!send) return show(p.e.s.id, true);
    void deleteAutomation(p.e.s.id).then(
      () => { setError(''); reload(); },
      (err: unknown) => {
        const msg = errMsg(err);
        if (!alive.current || leaving.current) lost = `Could not delete ${p.e.title}: ${msg}`;
        if (alive.current) { show(p.e.s.id, true); setError(msg); }
      },
    );
  }, [reload, setError, show]);
  useEffect(() => {
    alive.current = true; leaving.current = false;
    const carried = takeLost();
    if (carried) setError(carried);
    const flush = () => { leaving.current = true; settle(true); };
    const back = () => { leaving.current = false; lost = undefined; };
    addEventListener('pagehide', flush);
    addEventListener('pageshow', back);
    return () => { removeEventListener('pagehide', flush); removeEventListener('pageshow', back); alive.current = false; settle(true); };
  }, [setError, settle]);
  const remove = (e: Entry) => {
    settle(true); show(e.s.id, false); setPending(e);
    held.current = { e, timer: setTimeout(() => settle(true), UNDO_MS) };
  };
  return { pending, hidden, remove, undo: () => settle(false) };
}

function FilterRow({ title, groupLabel, children }: { title: string; groupLabel: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
      <span className="w-16 flex-none text-[11px] font-medium tracking-wider text-muted uppercase">{title}</span>
      <div role="group" aria-label={groupLabel} className="flex flex-wrap items-center gap-1.5">{children}</div>
    </div>
  );
}

function AutomationsFilterPanel({ open, typeFilter, statusFilter, activeGroup, groups, activeFilterCount, onType, onStatus, onGroup }: {
  open: boolean; typeFilter: TypeFilter; statusFilter: StatusFilter; activeGroup: string;
  groups: ReturnType<typeof groupTriggers>; activeFilterCount: number;
  onType: (v: TypeFilter) => void; onStatus: (v: StatusFilter) => void; onGroup: (v: string) => void;
}) {
  if (open) {
    return (
      <Card className="flex flex-col gap-2.5">
        <FilterRow title="Type" groupLabel="Automation type">
          {TYPE_OPTIONS.map(([val, label]) => <ToggleChip key={val} active={typeFilter === val} onToggle={() => onType(val)}>{label}</ToggleChip>)}
        </FilterRow>
        <FilterRow title="Status" groupLabel="Automation status">
          {STATUS_OPTIONS.map(([val, label]) => <ToggleChip key={val} active={statusFilter === val} onToggle={() => onStatus(val)}>{label}</ToggleChip>)}
        </FilterRow>
        {typeFilter !== 'cron' && groups.length > 1 && (
          <FilterRow title="Group" groupLabel="Trigger groups">
            <ToggleChip active={activeGroup === 'all'} onToggle={() => onGroup('all')}>All</ToggleChip>
            {groups.map((g) => <ToggleChip key={g.key} active={activeGroup === g.key} onToggle={() => onGroup(g.key)}>{`${g.label} (${g.items.length})`}</ToggleChip>)}
          </FilterRow>
        )}
      </Card>
    );
  }
  if (!activeFilterCount) return null;
  const typeLabel = TYPE_OPTIONS.find(([v]) => v === typeFilter)?.[1];
  const statusLabel = STATUS_OPTIONS.find(([v]) => v === statusFilter)?.[1];
  const groupLabel = groups.find((g) => g.key === activeGroup)?.label;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {typeFilter !== 'all' && typeLabel && <FilterChip label={`Type: ${typeLabel}`} onRemove={() => onType('all')} />}
      {statusFilter !== 'all' && statusLabel && <FilterChip label={`Status: ${statusLabel}`} onRemove={() => onStatus('all')} />}
      {activeGroup !== 'all' && groupLabel && <FilterChip label={`Group: ${groupLabel}`} onRemove={() => onGroup('all')} />}
    </div>
  );
}

function matchesAutomation(s: AutomationItem, statusFilter: StatusFilter, q: string, rows: Row[] | undefined, naming: SessionNaming): boolean {
  if (statusFilter === 'paused' && s.enabled !== false) return false;
  if (statusFilter === 'active' && s.enabled === false) return false;
  return !q || [s.id, s.title, titleFor(s, rows, naming), s.cron, s.on?.event, s.sessionKey, s.agent, s.workflow, s.action, s.input].filter(Boolean).join(' ').toLowerCase().includes(q);
}

type ScheduleCallbacks = {
  onRun: (e: Entry) => void;
  onEdit: (s: AutomationItem) => void;
  onToggle: (s: AutomationItem) => void;
  onSave: (id: string, input: AutomationInput) => Promise<void>;
  onRemove: (e: Entry) => void;
};

const AUTOMATION_FILTER_KEYS = ['type', 'status', 'group'] as const;

function AutomationsView({ timeItems, eventItems, rows, now, onRun, onEdit, onToggle, onSave, onRemove }: {
  timeItems: AutomationItem[]; eventItems: AutomationItem[]; rows: Row[] | undefined; now: Date;
} & ScheduleCallbacks) {
  const naming = useContext(SessionNamingContext);
  const { text: search, setText: setSearch, values: urlFilters, setValues: setUrlFilters } = useUrlFilters('automations', AUTOMATION_FILTER_KEYS);
  const typeFilter: TypeFilter = urlFilters.type === 'cron' || urlFilters.type === 'event' ? urlFilters.type : 'all';
  const statusFilter: StatusFilter = urlFilters.status === 'active' || urlFilters.status === 'paused' ? urlFilters.status : 'all';
  const groupFilter = urlFilters.group || 'all';
  const setTypeFilter = (v: TypeFilter) => setUrlFilters({ ...urlFilters, type: v === 'all' ? '' : v });
  const setStatusFilter = (v: StatusFilter) => setUrlFilters({ ...urlFilters, status: v === 'all' ? '' : v });
  const setGroupFilter = (v: string) => setUrlFilters({ ...urlFilters, group: v === 'all' ? '' : v });
  const [filtersOpen, setFiltersOpen] = useState(false);

  const groups = useMemo(() => groupTriggers(eventItems), [eventItems]);
  const activeGroup = groupFilter !== 'all' && typeFilter !== 'cron' && groups.some((g) => g.key === groupFilter) ? groupFilter : 'all';
  const q = search.trim().toLowerCase();

  const { filteredTime, filteredEvents } = useMemo(() => ({
    filteredTime: typeFilter === 'event' ? [] : timeItems.filter((s) => matchesAutomation(s, statusFilter, q, rows, naming)),
    filteredEvents: typeFilter === 'cron' ? [] : eventItems.filter((s) => (activeGroup === 'all' || splitNamespace(s.id).groupKey === activeGroup) && matchesAutomation(s, statusFilter, q, rows, naming)),
  }), [timeItems, eventItems, typeFilter, statusFilter, activeGroup, q, rows, naming]);

  const activeFilterCount = Number(typeFilter !== 'all') + Number(statusFilter !== 'all') + Number(activeGroup !== 'all');

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-1.5">
          <SearchBar label="Search automations" placeholder="Search schedules and triggers…" value={search} onChange={setSearch} onClear={() => setSearch('')} />
          <FilterButton open={filtersOpen} activeCount={activeFilterCount} onToggle={() => setFiltersOpen((o) => !o)} label="Filter automations" />
        </div>
        <AutomationsFilterPanel open={filtersOpen} typeFilter={typeFilter} statusFilter={statusFilter} activeGroup={activeGroup} groups={groups} activeFilterCount={activeFilterCount} onType={setTypeFilter} onStatus={setStatusFilter} onGroup={setGroupFilter} />
      </div>
      {filteredTime.length === 0 && filteredEvents.length === 0 ? (
        <EmptyState title="No matching automations" detail="Clear or adjust filters to see all schedules and triggers." />
      ) : (
        <>
          {agenda(filteredTime, rows, now, naming).map((g) => (
            <Section key={g.day} title={<>{g.day}{g.note && <span className="font-medium normal-case">{g.note}</span>}</>} label={g.note ? `${g.day}, ${g.note}` : g.day}>
              <ListCard>{g.entries.map((e) => <Item key={e.s.id} e={e} onRun={() => onRun(e)} onEdit={() => onEdit(e.s)} onToggle={() => onToggle(e.s)} remove={() => onRemove(e)} />)}</ListCard>
            </Section>
          ))}
          {filteredEvents.length > 0 && (
            <EventTriggerList items={filteredEvents} onToggle={onToggle} onSave={onSave} onDelete={(s) => onRemove({ s, title: s.id, time: '', repeat: false })} />
          )}
        </>
      )}
    </div>
  );
}

function formatPendingTime(item: PendingTriggerItem, nowMs: number) {
  const parsedAt = Date.parse(item.at);
  const label = relativeAge(item.at, nowMs) || (Number.isNaN(parsedAt) ? item.at : WHEN.format(new Date(parsedAt)));
  const expMs = item.expiresAt ? Date.parse(item.expiresAt) : Number.NaN;
  const tip = [
    Number.isNaN(parsedAt) ? item.at : `Queued ${WHEN.format(new Date(parsedAt))}`,
    !Number.isNaN(expMs) && `expires ${WHEN.format(new Date(expMs))}`,
  ].filter(Boolean).join(' — ');
  return { label, tip };
}

function PendingTriggerRow({ item, nowMs, dropping, onDrop }: {
  item: PendingTriggerItem; nowMs: number; dropping: boolean; onDrop: () => void;
}) {
  const { label: timeLabel, tip: timeTip } = formatPendingTime(item, nowMs);
  const showTriggerId = item.triggerId !== item.title;
  const showDetail = Boolean(item.detail) && item.detail !== item.title;
  const metaTip = [item.triggerId, item.detail, item.sessionKey].filter(Boolean).join(' — ');
  return (
    <li className="flex items-center justify-between gap-2 px-3.5 py-2">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[13px] font-medium text-ink">{item.title}</span>
        {(showTriggerId || showDetail) && (
          <span title={metaTip} className="flex min-w-0 flex-wrap items-center gap-x-2 text-[11.5px] text-muted">
            {showTriggerId && <span className="truncate font-mono">{item.triggerId}</span>}
            {showDetail && <span className="truncate">{item.detail}</span>}
          </span>
        )}
      </span>
      <span className="flex flex-none items-center gap-2">
        <time dateTime={item.at} title={timeTip} className="whitespace-nowrap text-[11.5px] tabular-nums text-muted">{timeLabel}</time>
        <Button variant="ghost" size="sm" disabled={dropping} onClick={onDrop} className="text-muted hover:text-danger">
          {dropping ? 'Dropping…' : 'Drop'}
        </Button>
      </span>
    </li>
  );
}

function PendingQueuePanel({ loading, error, items, nowMs, droppingId, onDrop }: {
  loading: boolean; error: string; items: PendingTriggerItem[] | undefined; nowMs: number; droppingId: string; onDrop: (item: PendingTriggerItem) => void;
}) {
  return (
    <div className="border-t border-line">
      {error && <p role="alert" className="m-0 px-3.5 py-2 text-xs text-danger">{error}</p>}
      {loading && items === undefined ? (
        <p className="m-0 px-3.5 py-2.5 text-xs text-muted">Loading queued triggers…</p>
      ) : items && items.length > 0 ? (
        <ul aria-label="Queued triggers" className="m-0 flex list-none flex-col divide-y divide-line p-0">
          {items.map((item) => (
            <PendingTriggerRow key={item.id} item={item} nowMs={nowMs} dropping={droppingId === item.id} onDrop={() => onDrop(item)} />
          ))}
        </ul>
      ) : !error ? (
        <p className="m-0 px-3.5 py-2.5 text-xs text-muted">No queued triggers.</p>
      ) : null}
    </div>
  );
}

function formatPausedCopy(pausedAt: string | null, reason: string | null) {
  const since = pausedAt && !Number.isNaN(Date.parse(pausedAt)) ? WHEN.format(new Date(pausedAt)) : undefined;
  const detail = reason ? `Automations paused — ${reason}` : since ? `Automations paused since ${since}` : 'Automations paused — runs won\u2019t fire until resumed';
  return { since, detail };
}

function usePendingQueue(onReload: () => void) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<PendingTriggerItem[] | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [droppingId, setDroppingId] = useState('');
  const reqIdRef = useRef(0);

  const loadPending = useCallback(() => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    void listPendingTriggers().then(
      (list) => { if (reqId === reqIdRef.current) { setItems(list); setListError(''); } },
      (err: unknown) => { if (reqId === reqIdRef.current) setListError(errMsg(err)); },
    ).finally(() => { if (reqId === reqIdRef.current) setLoading(false); });
  }, []);

  useEffect(() => () => { reqIdRef.current += 1; }, []);

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (next) loadPending();
  };

  const dropItem = (item: PendingTriggerItem) => {
    if (droppingId) return;
    setDroppingId(item.id);
    void dropPendingTrigger(item.id).then(
      () => { setListError(''); setItems((prev) => prev?.filter((x) => x.id !== item.id)); onReload(); },
      (err: unknown) => setListError(errMsg(err)),
    ).finally(() => setDroppingId(''));
  };

  return { open, items, loading, listError, droppingId, toggleOpen, dropItem };
}

function PausedBanner({ snapshot, nowMs, busy, onResume, onReload }: {
  snapshot: AutomationsSnapshot; nowMs: number; busy: boolean; onResume: () => void; onReload: () => void;
}) {
  const { open, items, loading, listError, droppingId, toggleOpen, dropItem } = usePendingQueue(onReload);
  const { since, detail } = formatPausedCopy(snapshot.pausedAt, snapshot.reason);
  const queueCount = open && items !== undefined ? items.length : snapshot.pendingCount;
  const showPanel = open && (queueCount > 0 || loading || Boolean(listError) || snapshot.pendingCount > 0);

  return (
    <div role="status" className="rounded-2xl border border-line bg-soft text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
        <span className="flex min-w-0 flex-1 items-center gap-2 text-ink-2">
          <span aria-hidden="true" className="h-1.5 w-1.5 flex-none rounded-full bg-warning" />
          <span title={since ? `Paused ${since}` : undefined} className="truncate">{detail}</span>
        </span>
        <span className="flex flex-none items-center gap-3">
          {queueCount > 0 && (
            <button
              type="button"
              aria-expanded={showPanel}
              onClick={toggleOpen}
              className="focus-ring inline-flex min-h-11 cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1 text-xs font-medium text-ink-2 hover:text-ink hover:underline sm:min-h-[30px]"
            >
              <span className="tabular-nums">{`${queueCount} queued`}</span>
              <span aria-hidden="true" className={`inline-block text-[14px] leading-none text-muted transition-transform ${showPanel ? 'rotate-90' : ''}`}>›</span>
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={onResume}
            className="focus-ring flex-none cursor-pointer border-0 bg-transparent px-1 py-2 text-xs font-semibold text-link hover:underline disabled:opacity-50 sm:p-0"
          >
            {busy ? 'Resuming…' : 'Resume'}
          </button>
        </span>
      </div>
      {showPanel && <PendingQueuePanel loading={loading} error={listError} items={items} nowMs={nowMs} droppingId={droppingId} onDrop={dropItem} />}
    </div>
  );
}

function AutomationsHeaderActions({ hasSnapshot, paused, togglingPause, onTogglePause, onCreate }: {
  hasSnapshot: boolean; paused: boolean; togglingPause: boolean; onTogglePause: () => void; onCreate: () => void;
}) {
  return (
    <>
      <IconButton label="New automation" title="New automation" onClick={onCreate}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
      </IconButton>
      {hasSnapshot && (
        <ActionMenu label="Automations actions">
          <MenuItem disabled={togglingPause} onSelect={onTogglePause}>
            {paused ? 'Resume automations' : 'Pause automations'}
          </MenuItem>
        </ActionMenu>
      )}
    </>
  );
}

function AutomationsContent({ shown, error, activeView, timeItems, eventItems, rows, now, ...cb }: {
  shown: AutomationItem[] | undefined; error: string; activeView: AutomationsViewMode;
  timeItems: AutomationItem[]; eventItems: AutomationItem[]; rows: Row[] | undefined; now: Date;
} & ScheduleCallbacks) {
  if (!shown) return error ? null : <p className="m-0 text-sm text-muted">Loading automations…</p>;
  if (activeView === 'history') return <RunHistory items={shown} rows={rows} nowMs={+now} />;
  if (activeView === 'pipeline') {
    return (
      <Suspense fallback={null}>
        <TriggerPipelineView items={eventItems} nowMs={+now} onToggle={cb.onToggle} onSave={cb.onSave} onDelete={(s) => cb.onRemove({ s, title: s.id, time: '', repeat: false })} />
      </Suspense>
    );
  }
  if (!shown.length) return <EmptyState title="No automations yet." />;
  return <AutomationsView timeItems={timeItems} eventItems={eventItems} rows={rows} now={now} {...cb} />;
}

type ModalState = { kind: 'create' } | { kind: 'edit'; item: AutomationItem } | { kind: 'run'; item: AutomationItem };

function AutomationsModal({ modal, onClose, reload }: { modal: ModalState | undefined; onClose: () => void; reload: () => void }) {
  if (!modal) return null;
  if (modal.kind === 'create') return <NewAutomationModal onClose={onClose} onCreated={() => { onClose(); reload(); }} />;
  if (modal.kind === 'edit') return <ScheduleEditModal item={modal.item} onClose={onClose} onSaved={() => { onClose(); reload(); }} />;
  return <RunNowModal item={modal.item} onClose={onClose} onCompleted={reload} />;
}

function useAutomationMutations(paused: boolean, reload: () => void, setError: (e: string) => void, setNotice: (n: string) => void) {
  const [togglingPause, setTogglingPause] = useState(false);
  const toggleAutomation = (s: AutomationItem) => {
    void patchAutomation(s.id, { enabled: s.enabled === false }).then(() => { setError(''); reload(); }, (err: unknown) => setError(errMsg(err)));
  };
  const toggleGlobalPause = () => {
    if (togglingPause) return;
    setTogglingPause(true);
    void (paused ? resumeAutomations() : pauseAutomations())
      .then(() => { setError(''); reload(); }, (err: unknown) => setError(errMsg(err)))
      .finally(() => setTogglingPause(false));
  };
  const saveTrigger = async (id: string, input: AutomationInput) => { await upsertAutomation(id, input); setError(''); reload(); };
  const runSessionNow = (e: Entry) => {
    void runAutomationNow(e.s.id).then(
      (res) => {
        if (res.ok) { setError(''); setNotice(`Ran ${e.title}`); }
        else { setNotice(''); setError(res.detail || `Could not run ${e.title}`); }
        reload();
      },
      (err: unknown) => { setNotice(''); setError(errMsg(err)); },
    );
  };
  return { togglingPause, toggleAutomation, toggleGlobalPause, saveTrigger, runSessionNow };
}

const automationsTabs = (total: number, events: number): ReadonlyArray<readonly [AutomationsViewMode, string]> => [
  ['automations', total ? `Automations (${total})` : 'Automations'],
  ['pipeline', events ? `Pipeline (${events})` : 'Pipeline'],
  ['history', 'History'],
];

const formatAutomationsLoadError = (loadError: string) =>
  !loadError ? '' : isAppMissing(loadError) ? 'Automations is not connected.' : `Automations is unavailable: ${loadError}`;

export function Automations({ rows }: { rows: Row[] | undefined }) {
  const { data: snapshot, error: loadError, reload } = useLoad<AutomationsSnapshot | undefined>(loadAutomations, [], undefined);
  const paused = snapshot?.paused ?? false;
  const [removeError, setRemoveError] = useState('');
  const [notice, setNotice] = useState('');
  const [modal, setModal] = useState<ModalState>();
  const [activeView, setActiveView] = useState<AutomationsViewMode>('automations');
  const [now] = useState(() => new Date());
  const { pending, hidden, remove, undo } = useUndoDelete(snapshot?.items, reload, setRemoveError);
  const { togglingPause, toggleAutomation, toggleGlobalPause, saveTrigger, runSessionNow } = useAutomationMutations(paused, reload, setRemoveError, setNotice);

  const error = removeError || formatAutomationsLoadError(loadError);
  const shown = snapshot?.items.filter((s) => !hidden.has(s.id));
  const timeItems = shown?.filter((s) => !s.on) ?? [];
  const eventItems = shown?.filter((s) => Boolean(s.on)) ?? [];
  const handleRun = (e: Entry) => (e.s.action ? setModal({ kind: 'run', item: e.s }) : runSessionNow(e));

  return (
    <div className={`mx-auto flex flex-col gap-4 px-4 py-4 lg:py-8 ${activeView === 'pipeline' ? 'max-w-6xl' : 'max-w-3xl'}`}>
      <div className="flex flex-col gap-3">
        <PageHeader title="Automations" desktopOnlyTitle actions={!loadError && <AutomationsHeaderActions hasSnapshot={snapshot !== undefined} paused={paused} togglingPause={togglingPause} onTogglePause={toggleGlobalPause} onCreate={() => setModal({ kind: 'create' })} />} />
        {!loadError && shown !== undefined && <TabBar label="Automations view" value={activeView} options={automationsTabs(shown.length, eventItems.length)} onChange={setActiveView} />}
      </div>
      {snapshot?.paused && <PausedBanner snapshot={snapshot} nowMs={+now} busy={togglingPause} onResume={toggleGlobalPause} onReload={reload} />}
      {notice && <Alert tone="success" onDismiss={() => setNotice('')}>{notice}</Alert>}
      {error && <Alert>{error}</Alert>}
      <AutomationsContent shown={shown} error={error} activeView={activeView} timeItems={timeItems} eventItems={eventItems} rows={rows} now={now} onRun={handleRun} onEdit={(item) => setModal({ kind: 'edit', item })} onToggle={toggleAutomation} onSave={saveTrigger} onRemove={remove} />
      {pending && <UndoBanner key={pending.s.id} message={`Deleted ${pending.title}`} onUndo={undo} />}
      <AutomationsModal modal={modal} onClose={() => setModal(undefined)} reload={reload} />
    </div>
  );
}
