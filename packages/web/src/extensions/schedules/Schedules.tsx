import { Suspense, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { listTargets, type AgentSummary, type WorkflowSummary } from '../../api.ts';
import { formatTargetName, lazyPick, SessionNamingContext, type SessionNaming } from '../../extension.ts';
import { Modal, useAction } from '../../Housekeeping.tsx';
import type { Row } from '../../sessions.ts';
import { ActionMenu, Badge, EmptyState, ListCard, MenuItem, PageHeader, Section, TabBar, UndoBanner } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { deleteSchedule, getTriggerCatalog, listSchedules, patchSchedule, upsertSchedule, type ScheduleInput, type ScheduleItem, type TriggerCatalog } from './api.ts';
import { RunHistory } from './RunHistory.tsx';
import { parseActionParams, parseMatchFilters } from './trigger-graph.ts';

const EventTriggersView = lazyPick(() => import('./EventTriggers.tsx'), 'EventTriggersView');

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

// A key with {time} or {{template}} opens a dynamic session per run, so there is no single one to link or name.
const sessionOf = (s: ScheduleItem) => (!s.sessionKey || s.sessionKey.includes('{time}') || s.sessionKey.includes('{{') ? undefined : s.sessionKey);

const targetOf = (s: ScheduleItem) => s.action ?? s.workflow ?? s.agent ?? '';

function titleFor(s: ScheduleItem, rows: Row[] | undefined, naming: SessionNaming): string {
  const key = sessionOf(s);
  const target = targetOf(s);
  if (!key) return target;
  return naming.titleOf(rows?.find((r) => r.key === key) ?? { key, agent: target, title: undefined });
}

type Entry = { s: ScheduleItem; title: string; time: string; repeat: boolean };
type Group = { day: string; note?: string; entries: Entry[] };

function dayNote(d: Date, now: Date): string | undefined {
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  return d.toDateString() === now.toDateString() ? 'Today' : d.toDateString() === tomorrow.toDateString() ? 'Tomorrow' : undefined;
}

/** Schedules by local day of their next run, soonest first; a run in the same minute as the row above repeats no time. */
function agenda(items: ScheduleItem[], rows: Row[] | undefined, now: Date, naming: SessionNaming): Group[] {
  const at = (s: ScheduleItem) => (s.nextRun ? Date.parse(s.nextRun) : Infinity);
  const sorted = items.toSorted((a, b) => (at(a) === at(b) ? 0 : at(a) < at(b) ? -1 : 1));
  const groups: Group[] = [];
  for (const s of sorted) {
    const next = s.nextRun ? new Date(s.nextRun) : undefined;
    const day = next ? DAY.format(next) : s.enabled === false ? 'Paused' : 'No upcoming run';
    const time = next ? CLOCK.format(next) : '';
    let g = groups.at(-1);
    if (g?.day !== day) groups.push((g = { day, note: next && dayNote(next, now), entries: [] }));
    const prev = g.entries.at(-1);
    g.entries.push({ s, title: titleFor(s, rows, naming), time, repeat: !!time && prev?.time === time });
  }
  return groups;
}


function RowMenu({ title, href, toggleLabel, onToggle, remove }: {
  title: string; href?: string; toggleLabel?: string; onToggle?: () => void; remove: () => void;
}) {
  return (
    <ActionMenu label={`More for ${title}`}>
      {href && <MenuItem href={href}>Open session</MenuItem>}
      {toggleLabel && onToggle && <MenuItem onSelect={onToggle}>{toggleLabel}</MenuItem>}
      <MenuItem tone="danger" onSelect={remove}>Delete schedule</MenuItem>
    </ActionMenu>
  );
}

// A shape with no words has only its expression; toggling reveals it in place for keyboard, touch, and screen readers.
function Reveal({ short, full }: { short: string; full: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={open ? `Hide cron expression ${full}` : `Show cron expression: ${full}`}
      onClick={() => setOpen(!open)}
      className="focus-ring relative z-10 inline-flex min-h-7 cursor-pointer items-center rounded border-0 bg-transparent px-1 text-inherit [font:inherit] hover:underline"
    >
      {open ? full : short}
    </button>
  );
}

function Detail({ s }: { s: ScheduleItem }) {
  const rawTarget = sessionOf(s) ? targetOf(s) : undefined;
  const who = rawTarget ? formatTargetName(rawTarget) : 'New session each run';
  // One set time is the default and says nothing; several say how many are coming.
  if (!s.cron) return <span title={rawTarget} className="text-[12.5px] text-muted">{(s.times?.length ?? 0) > 1 ? `${who} · ${s.times!.length} set times` : who}</span>;
  const { short, full, named } = cadence(s.cron, s.tz);
  return (
    <span className="truncate text-[12.5px] text-muted">
      <span title={rawTarget}>{who}</span> · <span title={full} className="text-accent-ink">
        <svg width="12" height="12" className="mr-1 inline align-[-1px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={REPEAT} /></svg>
        {named ? <><span aria-hidden="true">{short}</span><span className="sr-only">{full}</span></> : <Reveal short={short} full={full} />}
      </span>
      {s.lastRun && <span> · last ran {WHEN.format(new Date(s.lastRun))}</span>}
    </span>
  );
}

function Item({ e, onToggle, remove }: { e: Entry; onToggle: () => void; remove: () => void }) {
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
      <span aria-hidden="true" className={`hidden size-8 flex-none place-items-center rounded-lg bg-soft text-ink-2 sm:grid ${dim}`}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={icon} /></svg>
      </span>
      <span className={`flex min-w-0 flex-1 flex-col gap-0.5 ${dim}`}>
        <span className="flex min-w-0 items-center gap-1.5">
          {/* The link's box covers the row, so a tap anywhere opens the session; the menu sits above it. */}
          {href ? <a href={href} className="truncate text-[14.5px] font-semibold text-ink no-underline after:absolute after:inset-0">{title}</a> : <span className="truncate text-[14.5px] font-semibold">{title}</span>}
          {paused && <Badge tone="neutral">paused</Badge>}
        </span>
        <Detail s={s} />
      </span>
      {s.missedRuns.length > 0 && <Badge tone="warning">{s.missedRuns.length} missed</Badge>}
      <RowMenu title={title} href={href} toggleLabel={s.cron ? (paused ? 'Resume' : 'Pause') : undefined} onToggle={s.cron ? onToggle : undefined} remove={remove} />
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
  const [prevItems, setPrevItems] = useState(items);
  if (items !== prevItems) {
    setPrevItems(items);
    if (items) setHidden((h) => prune(h, items));
  }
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
    void deleteSchedule(p.e.s.id).then(
      () => {
        setError('');
        reload();
      },
      (err: Error) => {
        if (!alive.current || leaving.current) lost = `Could not delete ${p.e.title}: ${err.message}`;
        if (alive.current) {
          show(p.e.s.id, true);
          setError(err.message);
        }
      },
    );
  }, [reload, setError, show]);
  // A tab close or reload never unmounts React, so pagehide settles the window too; a page restored from the back-forward cache is live again.
  useEffect(() => {
    alive.current = true;
    leaving.current = false;
    const carried = takeLost();
    if (carried) setError(carried);
    const flush = () => {
      leaving.current = true;
      settle(true);
    };
    // A page restored from the back-forward cache has shown the failure live, so its carry is spent.
    const back = () => {
      leaving.current = false;
      lost = undefined;
    };
    addEventListener('pagehide', flush);
    addEventListener('pageshow', back);
    return () => {
      removeEventListener('pagehide', flush);
      removeEventListener('pageshow', back);
      alive.current = false;
      settle(true);
    };
  }, [setError, settle]);
  const remove = (e: Entry) => {
    settle(true);
    show(e.s.id, false);
    setPending(e);
    held.current = { e, timer: setTimeout(() => settle(true), UNDO_MS) };
  };
  return { pending, hidden, remove, undo: () => settle(false) };
}

const NO_TARGETS: { agents: AgentSummary[]; workflows: WorkflowSummary[]; targets: string[] } = { agents: [], workflows: [], targets: [] };
const NO_CATALOG: TriggerCatalog = { events: [], actions: [] };
const FIELD = 'focus-ring min-h-11 rounded-xl border border-line bg-surface px-3 py-2 text-[14.5px] text-ink';

function parseMaxRounds(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1) throw new Error('Max rounds must be a positive whole number');
  return n;
}

type ModalPayloadArgs = {
  mode: 'time' | 'event'; target: string; sessionKey: string; cron: string; tz: string;
  eventName: string; matchText: string; maxRounds: string; trust: string; input: string; paramsText?: string;
};

function targetPayload(args: ModalPayloadArgs): ScheduleInput {
  const name = args.target.slice(args.target.indexOf(':') + 1);
  const trust = args.trust === 'public' || args.trust === 'private' ? args.trust : undefined;
  if (args.target.startsWith('action:')) {
    const params = parseActionParams(args.paramsText ?? '');
    return { action: name, ...(params && { params }), ...(trust && { trust }) };
  }
  const keyFallback = args.mode === 'event' ? 'event:{{eventId}}' : `schedule:${name.replace(/[^\w.-]+/g, '-')}-{time}`;
  return {
    ...(args.target.startsWith('workflow:') ? { workflow: name } : { agent: name }),
    ...(trust && { trust }),
    sessionKey: args.sessionKey.trim() || keyFallback,
    input: args.input.trim(),
  };
}

function buildSchedulePayload(args: ModalPayloadArgs): ScheduleInput {
  const base = targetPayload(args);
  if (args.mode === 'event') {
    const { match, notMatch } = parseMatchFilters(args.matchText);
    const rounds = parseMaxRounds(args.maxRounds);
    return { ...base, on: { event: args.eventName.trim(), ...(match && { match }), ...(notMatch && { notMatch }), ...(rounds && { when: { maxRounds: rounds } }) } };
  }
  return { ...base, cron: args.cron.trim(), ...(args.tz.trim() && { tz: args.tz.trim() }) };
}

function TargetSelect(p: {
  target: string; setTarget: (v: string) => void; firstTarget: string; loadError: string;
  agents: string[]; workflows: string[]; actions: TriggerCatalog['actions'];
}) {
  return (
    <label className="flex flex-col gap-1 text-[13px] text-muted">
      Target
      <select value={p.target} onChange={(e) => p.setTarget(e.target.value)} disabled={!p.firstTarget} className={FIELD}>
        {!p.firstTarget && <option value="">{p.loadError ? 'Targets unavailable' : 'Loading targets…'}</option>}
        {p.agents.length > 0 && <optgroup label="Agents">{p.agents.map((a) => <option key={`agent:${a}`} value={`agent:${a}`}>{a}</option>)}</optgroup>}
        {p.workflows.length > 0 && <optgroup label="Workflows">{p.workflows.map((w) => <option key={`workflow:${w}`} value={`workflow:${w}`}>{w}</option>)}</optgroup>}
        {p.actions.length > 0 && <optgroup label="Actions">{p.actions.map((a) => <option key={`action:${a.id}`} value={`action:${a.id}`}>{a.id}</option>)}</optgroup>}
      </select>
    </label>
  );
}

function TargetInputs(p: {
  isAction: boolean; mode: 'time' | 'event'; paramsPlaceholder: string;
  paramsText: string; setParamsText: (v: string) => void;
  sessionKey: string; setSessionKey: (v: string) => void;
  input: string; setInput: (v: string) => void;
}) {
  if (p.isAction) {
    return (
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        Parameters (key=value, ...)
        <input value={p.paramsText} onChange={(e) => p.setParamsText(e.target.value)} placeholder={p.paramsPlaceholder} className={`${FIELD} font-mono text-[13px]`} />
      </label>
    );
  }
  return (
    <>
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        Session key (optional)
        <input value={p.sessionKey} onChange={(e) => p.setSessionKey(e.target.value)} placeholder={p.mode === 'event' ? 'impl:{{fullRepo}}#{{number}}' : 'Auto: new session each run'} className={FIELD} />
      </label>
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        Input
        <textarea value={p.input} onChange={(e) => p.setInput(e.target.value)} rows={3} placeholder="Prompt or JSON input for each run" className="field-grow focus-ring min-h-[3lh] max-h-[10lh] rounded-xl border border-line bg-surface px-3 py-2 text-[14.5px] text-ink" />
      </label>
    </>
  );
}

const firstTargetOf = (agents: string[], workflows: string[], actions: TriggerCatalog['actions']) =>
  agents[0] ? `agent:${agents[0]}` : workflows[0] ? `workflow:${workflows[0]}` : actions[0] ? `action:${actions[0].id}` : '';

function NewScheduleModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const { data, error: loadError } = useLoad(listTargets, [], NO_TARGETS);
  const { data: catalog } = useLoad(getTriggerCatalog, [], NO_CATALOG);
  const agentOptions = data.agents.map((a) => a.name);
  const workflowOptions = data.workflows.map((w) => w.name);
  const firstTarget = firstTargetOf(agentOptions, workflowOptions, catalog.actions);
  const [mode, setMode] = useState<'time' | 'event'>('time');
  const [pickedTarget, setPickedTarget] = useState('');
  const target = pickedTarget || firstTarget;
  const isAction = target.startsWith('action:');
  const [cron, setCron] = useState('0 8 * * *');
  const [tz, setTz] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [eventName, setEventName] = useState('github.issue.labeled');
  const [matchText, setMatchText] = useState('label=quack:implement');
  const [maxRounds, setMaxRounds] = useState('');
  const [trust, setTrust] = useState('');
  const [sessionKey, setSessionKey] = useState('');
  const [input, setInput] = useState('');
  const [paramsText, setParamsText] = useState('');
  const [validationError, setValidationError] = useState('');
  const { busy, error: submitError, go } = useAction(async () => {
    const id = `ui-${crypto.randomUUID().slice(0, 8)}`;
    await upsertSchedule(id, buildSchedulePayload({ mode, target, sessionKey, cron, tz, eventName, matchText, maxRounds, trust, input, paramsText }));
  }, onCreated);
  const submit = () => {
    if (!target) return setValidationError('Wait for targets to finish loading before creating a schedule.');
    if (mode === 'time' && !cron.trim()) return setValidationError('Enter a cron expression.');
    if (mode === 'event' && !eventName.trim()) return setValidationError('Enter an event name.');
    if (!isAction && !input.trim()) return setValidationError('Enter an input prompt for each run.');
    setValidationError('');
    go();
  };
  const error = validationError || submitError || (loadError ? `Could not load targets: ${loadError}` : '');
  const selectedAction = isAction ? catalog.actions.find((a) => `action:${a.id}` === target) : undefined;
  const paramsPlaceholder = selectedAction?.params.map((k) => `${k}={{${k}}}`).join(', ') || 'key={{field}}';
  return (
    <Modal title="New schedule" onClose={onClose} onSubmit={submit} action="Create" busy={busy} error={error}>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-[13px] text-muted">
            Trigger type
            <select value={mode} onChange={(e) => setMode(e.target.value as 'time' | 'event')} className={FIELD}>
              <option value="time">Time (cron)</option>
              <option value="event">Event</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-[13px] text-muted">
            Trust tier
            <select value={trust} onChange={(e) => setTrust(e.target.value)} className={FIELD}>
              <option value="">Inherit event / default</option>
              <option value="public">Public (no personal MCPs)</option>
              <option value="private">Private (all MCPs)</option>
            </select>
          </label>
        </div>
        <TargetSelect target={target} setTarget={setPickedTarget} firstTarget={firstTarget} loadError={loadError} agents={agentOptions} workflows={workflowOptions} actions={catalog.actions} />
        <TriggerFields mode={mode} cron={cron} setCron={setCron} tz={tz} setTz={setTz} eventName={eventName} setEventName={setEventName} matchText={matchText} setMatchText={setMatchText} maxRounds={maxRounds} setMaxRounds={setMaxRounds} events={catalog.events} />
        <TargetInputs isAction={isAction} mode={mode} paramsPlaceholder={paramsPlaceholder} paramsText={paramsText} setParamsText={setParamsText} sessionKey={sessionKey} setSessionKey={setSessionKey} input={input} setInput={setInput} />
      </div>
    </Modal>
  );
}

function TriggerFields(p: {
  mode: 'time' | 'event'; cron: string; setCron: (v: string) => void; tz: string; setTz: (v: string) => void;
  eventName: string; setEventName: (v: string) => void; matchText: string; setMatchText: (v: string) => void;
  maxRounds: string; setMaxRounds: (v: string) => void; events: TriggerCatalog['events'];
}) {
  if (p.mode === 'time') {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-[13px] text-muted">
          Cron expression
          <input value={p.cron} onChange={(e) => p.setCron(e.target.value)} placeholder="0 8 * * *" className={FIELD} />
        </label>
        <label className="flex flex-col gap-1 text-[13px] text-muted">
          Time zone
          <input value={p.tz} onChange={(e) => p.setTz(e.target.value)} placeholder="UTC" className={FIELD} />
        </label>
      </div>
    );
  }
  const matched = p.events.find((e) => e.type === p.eventName.trim());
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        Event name
        <input list="quack-event-catalog" value={p.eventName} onChange={(e) => p.setEventName(e.target.value)} placeholder="github.issue.labeled" className={FIELD} />
        {p.events.length > 0 && (
          <datalist id="quack-event-catalog">
            {p.events.map((ev) => <option key={ev.type} value={ev.type}>{ev.description}</option>)}
          </datalist>
        )}
      </label>
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        Match filters (key=value, key!=value)
        <input value={p.matchText} onChange={(e) => p.setMatchText(e.target.value)} placeholder="label=quack:implement" className={FIELD} />
      </label>
      <label className="flex flex-col gap-1 text-[13px] text-muted">
        Max rounds (optional)
        <input value={p.maxRounds} onChange={(e) => p.setMaxRounds(e.target.value)} placeholder="e.g. 3" className={FIELD} />
      </label>
      {matched && matched.fields.length > 0 && (
        <div className="flex flex-col justify-center gap-0.5 text-[12px] text-muted sm:col-span-2">
          <span>{matched.description}</span>
          <span className="font-mono text-[11.5px] text-ink-2 [overflow-wrap:anywhere]">Fields: {matched.fields.join(', ')}</span>
        </div>
      )}
    </div>
  );
}

type SchedulesView = 'upcoming' | 'triggers' | 'history';

function buildViewTabs(timeCount: number, eventCount: number): ReadonlyArray<readonly [SchedulesView, string]> {
  const tabs: Array<readonly [SchedulesView, string]> = [];
  if (timeCount > 0 || eventCount === 0) tabs.push(['upcoming', timeCount > 0 ? `Upcoming (${timeCount})` : 'Upcoming']);
  if (eventCount > 0) tabs.push(['triggers', `Triggers (${eventCount})`]);
  tabs.push(['history', 'History']);
  return tabs;
}

function SchedulesToolbar({ showTabs, activeView, timeCount, eventCount, onView, addButton }: {
  showTabs: boolean; activeView: SchedulesView; timeCount: number; eventCount: number;
  onView: (v: SchedulesView) => void; addButton: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3">
      <PageHeader title="Schedules" desktopOnlyTitle actions={addButton} />
      {showTabs && (
        <TabBar
          label="Schedules view"
          value={activeView}
          options={buildViewTabs(timeCount, eventCount)}
          onChange={onView}
        />
      )}
    </div>
  );
}

function UpcomingAgenda({ items, rows, now, onToggle, onRemove }: {
  items: ScheduleItem[]; rows: Row[] | undefined; now: Date; onToggle: (s: ScheduleItem) => void; onRemove: (e: Entry) => void;
}) {
  const naming = useContext(SessionNamingContext);
  return (
    <>
      {agenda(items, rows, now, naming).map((g) => (
        <Section
          key={g.day}
          title={<>{g.day}{g.note && <span className="font-medium normal-case">{g.note}</span>}</>}
          label={g.note ? `${g.day}, ${g.note}` : g.day}
        >
          <ListCard>
            {g.entries.map((e) => <Item key={e.s.id} e={e} onToggle={() => onToggle(e.s)} remove={() => onRemove(e)} />)}
          </ListCard>
        </Section>
      ))}
    </>
  );
}

const loadErrorText = (err: string | undefined) =>
  err && (err === 'no such app' ? 'Schedules is not connected.' : `Schedules is unavailable: ${err}`);

function partitionSchedules(items: ScheduleItem[] | undefined, hidden: ReadonlySet<string>, view: SchedulesView | undefined) {
  const shown = items?.filter((s) => !hidden.has(s.id));
  const timeItems = shown?.filter((s) => !s.on) ?? [];
  const eventItems = shown?.filter((s) => Boolean(s.on)) ?? [];
  const fallback: SchedulesView = eventItems.length > 0 && timeItems.length === 0 ? 'triggers' : 'upcoming';
  const activeView: SchedulesView = view === 'history'
    ? 'history'
    : view === 'triggers' && eventItems.length > 0
      ? 'triggers'
      : view === 'upcoming' && (timeItems.length > 0 || eventItems.length === 0)
        ? 'upcoming'
        : fallback;
  return { shown, timeItems, eventItems, activeView };
}

function SchedulesBody({ shown, error, activeView, timeItems, eventItems, rows, now, onToggle, onSave, onRemove }: {
  shown: ScheduleItem[] | undefined; error: string | undefined; activeView: SchedulesView;
  timeItems: ScheduleItem[]; eventItems: ScheduleItem[]; rows: Row[] | undefined; now: Date;
  onToggle: (s: ScheduleItem) => void; onSave: (id: string, input: ScheduleInput) => Promise<void>; onRemove: (e: Entry) => void;
}) {
  if (!shown) return error ? null : <p className="m-0 text-sm text-muted">Loading schedules…</p>;
  if (activeView === 'history') return <RunHistory items={shown} rows={rows} nowMs={+now} />;
  if (shown.length === 0) return <EmptyState title="No schedules yet." />;
  if (activeView === 'triggers') {
    return (
      <Suspense fallback={null}>
        <EventTriggersView items={eventItems} nowMs={+now} onToggle={onToggle} onSave={onSave} onDelete={(s) => onRemove({ s, title: s.id, time: '', repeat: false })} />
      </Suspense>
    );
  }
  return <UpcomingAgenda items={timeItems} rows={rows} now={now} onToggle={onToggle} onRemove={onRemove} />;
}

export function Schedules({ rows }: { rows: Row[] | undefined }) {
  const { data: items, error: loadError, reload } = useLoad<ScheduleItem[] | undefined>(listSchedules, [], undefined);
  const [removeError, setRemoveError] = useState('');
  const [creating, setCreating] = useState(false);
  const [view, setView] = useState<SchedulesView | undefined>(undefined);
  const [now] = useState(() => new Date());
  const { pending, hidden, remove, undo } = useUndoDelete(items, reload, setRemoveError);
  const error = removeError || loadErrorText(loadError);
  const { shown, timeItems, eventItems, activeView } = partitionSchedules(items, hidden, view);
  const toggleSchedule = (s: ScheduleItem) => {
    void patchSchedule(s.id, { enabled: s.enabled === false }).then(() => (setRemoveError(''), reload()), (err: Error) => setRemoveError(err.message));
  };
  const saveTrigger = async (id: string, input: ScheduleInput) => {
    await upsertSchedule(id, input);
    setRemoveError('');
    reload();
  };
  const addButton = !loadError && (
    <button type="button" aria-label="New schedule" title="New schedule" onClick={() => setCreating(true)} className="grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink text-on-ink hover:bg-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
    </button>
  );
  return (
    <div className={`mx-auto flex flex-col gap-4 px-4 py-4 lg:py-8 ${activeView === 'triggers' ? 'max-w-6xl' : 'max-w-3xl'}`}>
      <SchedulesToolbar showTabs={!loadError && shown !== undefined} activeView={activeView} timeCount={timeItems.length} eventCount={eventItems.length} onView={setView} addButton={addButton} />
      {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
      <SchedulesBody shown={shown} error={error} activeView={activeView} timeItems={timeItems} eventItems={eventItems} rows={rows} now={now} onToggle={toggleSchedule} onSave={saveTrigger} onRemove={remove} />
      {pending && <UndoBanner key={pending.s.id} message={`Deleted ${pending.title}`} onUndo={undo} />}
      {creating && <NewScheduleModal onClose={() => setCreating(false)} onCreated={() => (setCreating(false), reload())} />}
    </div>
  );
}
