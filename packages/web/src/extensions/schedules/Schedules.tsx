import { useEffect, useRef, useState } from 'react';
import { sessionTitle } from '../../kinds.ts';
import { titleOf, type Row } from '../../sessions.ts';
import { ActionMenu, Badge, EmptyState, ListCard, MenuItem, PageHeader, Section, UndoBanner } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { deleteSchedule, listSchedules, type ScheduleItem } from './api.ts';

const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', o);
const WHEN = fmt({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const CLOCK = fmt({ hour: 'numeric', minute: '2-digit' });
const DAY = fmt({ weekday: 'short', month: 'short', day: 'numeric' });
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const UNDO_MS = 5000;
const REPEAT = 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3';

// The common cron shapes in words: `short` goes on screen, `full` (with the time and zone) in the tooltip; anything else shows its expression there.
function cadence(cron: string, zone = 'UTC'): { short: string; full: string; named: boolean } {
  const [m = '', h = '', dom, mon, dow = ''] = cron.split(/\s+/);
  const daily = /^\d+$/.test(m) && /^\d+$/.test(h) && dom === '*' && mon === '*';
  const short = !daily ? undefined : dow === '*' ? 'Every day' : dow === '1-5' ? 'Weekdays' : /^\d$/.test(dow) ? `Every ${DAYS[+dow % 7]}` : undefined;
  return short ? { short, full: `${short} at ${h}:${m.padStart(2, '0')} ${zone}`, named: true } : { short: 'Repeats', full: `${cron} (${zone})`, named: false };
}

// A key with {time} opens a new session per run, so there is no single one to link or name.
const sessionOf = (s: ScheduleItem) => (s.sessionKey.includes('{time}') ? undefined : s.sessionKey);

const targetOf = (s: ScheduleItem) => s.workflow ?? s.agent ?? '';

function titleFor(s: ScheduleItem, rows: Row[] | undefined): string {
  const key = sessionOf(s);
  const target = targetOf(s);
  if (!key) return target;
  return titleOf(rows?.find((r) => r.key === key) ?? { key, agent: target, title: undefined });
}

type Entry = { s: ScheduleItem; title: string; time: string; repeat: boolean };
type Group = { day: string; note?: string; entries: Entry[] };

function dayNote(d: Date, now: Date): string | undefined {
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  return d.toDateString() === now.toDateString() ? 'Today' : d.toDateString() === tomorrow.toDateString() ? 'Tomorrow' : undefined;
}

/** Schedules by local day of their next run, soonest first; a run in the same minute as the row above repeats no time. */
function agenda(items: ScheduleItem[], rows: Row[] | undefined, now: Date): Group[] {
  const at = (s: ScheduleItem) => (s.nextRun ? Date.parse(s.nextRun) : Infinity);
  const sorted = items.toSorted((a, b) => (at(a) === at(b) ? 0 : at(a) < at(b) ? -1 : 1));
  const groups: Group[] = [];
  for (const s of sorted) {
    const next = s.nextRun ? new Date(s.nextRun) : undefined;
    const day = next ? DAY.format(next) : 'No upcoming run';
    const time = next ? CLOCK.format(next) : '';
    let g = groups.at(-1);
    if (g?.day !== day) groups.push((g = { day, note: next && dayNote(next, now), entries: [] }));
    const prev = g.entries.at(-1);
    g.entries.push({ s, title: titleFor(s, rows), time, repeat: !!time && prev?.time === time });
  }
  return groups;
}

function RowMenu({ title, href, remove }: { title: string; href?: string; remove: () => void }) {
  return (
    <ActionMenu label={`More for ${title}`}>
      {href && <MenuItem href={href}>Open session</MenuItem>}
      <MenuItem tone="danger" onSelect={remove}>Delete schedule</MenuItem>
    </ActionMenu>
  );
}

// A shape with no words has only its expression, and a tooltip needs a hover, so on touch its one word opens the expression in place.
function Reveal({ short, full }: { short: string; full: string }) {
  const [open, setOpen] = useState(false);
  return <button type="button" aria-hidden="true" tabIndex={-1} onClick={() => setOpen(!open)} className="relative z-10 cursor-pointer border-0 bg-transparent p-0 text-inherit [font:inherit]">{open ? full : short}</button>;
}

function Detail({ s }: { s: ScheduleItem }) {
  const who = sessionOf(s) ? targetOf(s) : 'New session each run';
  // One set time is the default and says nothing; several say how many are coming.
  if (!s.cron) return <span className="text-[12.5px] text-muted">{(s.times?.length ?? 0) > 1 ? `${who} · ${s.times!.length} set times` : who}</span>;
  const { short, full, named } = cadence(s.cron, s.tz);
  return (
    <span className="truncate text-[12.5px] text-muted">
      {who} · <span title={full} className="text-accent-ink">
        <svg width="12" height="12" className="mr-1 inline align-[-1px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={REPEAT} /></svg>
        {named ? <span aria-hidden="true">{short}</span> : <Reveal short={short} full={full} />}<span className="sr-only">{full}</span>
      </span>
      {s.lastRun && <span> · last ran {WHEN.format(new Date(s.lastRun))}</span>}
    </span>
  );
}

function Item({ e, remove }: { e: Entry; remove: () => void }) {
  const { s, title } = e;
  const key = sessionOf(s);
  const href = key && `#/s/${encodeURIComponent(key)}`;
  const icon = sessionTitle({ key: key ?? s.sessionKey, agent: targetOf(s), title: undefined }).icon;
  return (
    <li className="relative flex min-h-14 items-center gap-3 py-2 pr-1.5 pl-3.5 hover:bg-soft">
      <span className="w-[4.5rem] flex-none text-[13.5px] font-semibold tabular-nums"><span className={e.repeat ? 'sr-only' : ''}>{e.time}</span></span>
      <span aria-hidden="true" className="hidden size-8 flex-none place-items-center rounded-lg bg-soft text-ink-2 sm:grid">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={icon} /></svg>
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {/* The link's box covers the row, so a tap anywhere opens the session; the menu sits above it. */}
        {href ? <a href={href} className="truncate text-[14.5px] font-semibold text-ink no-underline after:absolute after:inset-0">{title}</a> : <span className="truncate text-[14.5px] font-semibold">{title}</span>}
        <Detail s={s} />
      </span>
      {s.missedRuns.length > 0 && <Badge tone="warning">{s.missedRuns.length} missed</Badge>}
      <RowMenu title={title} href={href} remove={remove} />
    </li>
  );
}

// A failed DELETE no live page can show (it unmounted, or the tab was closing); the next visit says so, since the row is back.
let lost: string | undefined;
/** Reads and clears the carried failure. */
export const takeLost = () => {
  const carried = lost;
  lost = undefined;
  return carried;
};

// Ids the server no longer lists need hiding no more; the same set comes back when nothing dropped, so a read costs no render.
const prune = (h: ReadonlySet<string>, items: ScheduleItem[]) => {
  const kept = [...h].filter((id) => items.some((s) => s.id === id));
  return kept.length === h.size ? h : new Set(kept);
};

// Deleting hides the row at once; the DELETE goes out once, when the Undo window lapses, another delete starts, the page unmounts or the tab closes.
function useUndoDelete(items: ScheduleItem[] | undefined, reload: () => void, setError: (e: string) => void) {
  const [pending, setPending] = useState<Entry>();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const held = useRef<{ e: Entry; timer: ReturnType<typeof setTimeout> }>(undefined);
  const alive = useRef(true);
  const leaving = useRef(false);
  const show = (id: string, on: boolean) => setHidden((h) => new Set([...h].filter((x) => x !== id).concat(on ? [] : [id])));
  const failed = (e: Entry, err: Error) => {
    if (!alive.current || leaving.current) lost = `Could not delete ${e.title}: ${err.message}`;
    if (alive.current) (show(e.s.id, true), setError(err.message));
  };
  const settle = (send: boolean) => {
    const p = held.current;
    if (!p) return;
    clearTimeout(p.timer);
    held.current = undefined;
    setPending(undefined);
    if (!send) return show(p.e.s.id, true);
    deleteSchedule(p.e.s.id).then(() => (setError(''), reload()), (err: Error) => failed(p.e, err));
  };
  // A tab close or reload never unmounts React, so pagehide settles the window too; a page restored from the back-forward cache is live again.
  useEffect(() => {
    alive.current = true;
    leaving.current = false;
    const carried = takeLost();
    if (carried) setError(carried);
    const flush = () => ((leaving.current = true), settle(true));
    // A page restored from the back-forward cache has shown the failure live, so its carry is spent.
    const back = () => void ((leaving.current = false), (lost = undefined));
    addEventListener('pagehide', flush);
    addEventListener('pageshow', back);
    return () => {
      removeEventListener('pagehide', flush);
      removeEventListener('pageshow', back);
      alive.current = false;
      settle(true);
    };
  }, []);
  useEffect(() => void (items && setHidden((h) => prune(h, items))), [items]);
  const remove = (e: Entry) => {
    settle(true);
    show(e.s.id, false);
    setPending(e);
    held.current = { e, timer: setTimeout(() => settle(true), UNDO_MS) };
  };
  return { pending, hidden, remove, undo: () => settle(false) };
}

export function Schedules({ rows }: { rows: Row[] | undefined }) {
  const { data: items, error: loadError, reload } = useLoad<ScheduleItem[] | undefined>(listSchedules, [], undefined);
  const [removeError, setRemoveError] = useState('');
  const { pending, hidden, remove, undo } = useUndoDelete(items, reload, setRemoveError);
  const error = removeError || (loadError && (loadError === 'no such app' ? 'Schedules is not connected.' : `Schedules is unavailable: ${loadError}`));
  const shown = items?.filter((s) => !hidden.has(s.id));
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-4 lg:py-8">
      <PageHeader title="Schedules" desktopOnlyTitle />
      {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
      {!items && !error && <p className="m-0 text-sm text-muted">Loading schedules…</p>}
      {shown?.length === 0 && <EmptyState title="No schedules yet." />}
      {agenda(shown ?? [], rows, new Date()).map((g) => (
        <Section
          key={g.day}
          title={<>{g.day}{g.note && <span className="font-medium normal-case">{g.note}</span>}</>}
          label={g.note ? `${g.day}, ${g.note}` : g.day}
        >
          <ListCard>
            {g.entries.map((e) => <Item key={e.s.id} e={e} remove={() => remove(e)} />)}
          </ListCard>
        </Section>
      ))}
      {pending && <UndoBanner key={pending.s.id} message={`Deleted ${pending.title}`} onUndo={undo} />}
    </div>
  );
}
