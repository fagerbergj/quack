import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { listTargets, type AgentSummary, type WorkflowSummary } from '../../api.ts';
import { formatTargetName, lazyPick, SessionNamingContext, type SessionNaming } from '../../extension.ts';
import { Modal, useAction } from '../../Housekeeping.tsx';
import type { Row } from '../../sessions.ts';
import { ActionMenu, Badge, Button, EmptyState, FilterButton, FilterChip, ListCard, MenuItem, PageHeader, Section, TabBar, ToggleChip, UndoBanner } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { deleteAutomation, getTriggerCatalog, loadAutomations, patchAutomation, pauseAutomations, resumeAutomations, upsertAutomation, type AutomationInput, type AutomationItem, type AutomationsSnapshot, type TriggerCatalog } from './api.ts';
import { EventTriggerList, groupTriggers } from './EventTriggers.tsx';
import { RunHistory } from './RunHistory.tsx';
import { parseActionParams, parseMatchFilters, splitNamespace } from './trigger-graph.ts';

const TriggerPipelineView = lazyPick(() => import('./TriggerPipeline.tsx'), 'TriggerPipelineView');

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
const sessionOf = (s: AutomationItem) => (!s.sessionKey || s.sessionKey.includes('{time}') || s.sessionKey.includes('{{') ? undefined : s.sessionKey);

const targetOf = (s: AutomationItem) => s.action ?? s.workflow ?? s.agent ?? '';

function titleFor(s: AutomationItem, rows: Row[] | undefined, naming: SessionNaming): string {
  const key = sessionOf(s);
  const target = targetOf(s);
  if (!key) return target;
  return naming.titleOf(rows?.find((r) => r.key === key) ?? { key, agent: target, title: undefined });
}

type Entry = { s: AutomationItem; title: string; time: string; repeat: boolean };
type Group = { day: string; note?: string; entries: Entry[] };

function dayNote(d: Date, now: Date): string | undefined {
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  return d.toDateString() === now.toDateString() ? 'Today' : d.toDateString() === tomorrow.toDateString() ? 'Tomorrow' : undefined;
}

/** Schedules by local day of their next run, soonest first; a run in the same minute as the row above repeats no time. */
function agenda(items: AutomationItem[], rows: Row[] | undefined, now: Date, naming: SessionNaming): Group[] {
  const at = (s: AutomationItem) => (s.nextRun ? Date.parse(s.nextRun) : Infinity);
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

function Detail({ s }: { s: AutomationItem }) {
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
const prune = (h: ReadonlySet<string>, items: AutomationItem[]) => {
  const kept = [...h].filter((id) => items.some((s) => s.id === id));
  return kept.length === h.size ? h : new Set(kept);
};

// Deleting hides the row at once; the DELETE goes out once, when the Undo window lapses, another delete starts, the page unmounts or the tab closes.
function useUndoDelete(items: AutomationItem[] | undefined, reload: () => void, setError: (e: string) => void) {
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
    void deleteAutomation(p.e.s.id).then(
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

function targetPayload(args: ModalPayloadArgs): AutomationInput {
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

function buildAutomationPayload(args: ModalPayloadArgs): AutomationInput {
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

function NewAutomationModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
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
    await upsertAutomation(id, buildAutomationPayload({ mode, target, sessionKey, cron, tz, eventName, matchText, maxRounds, trust, input, paramsText }));
  }, onCreated);
  const submit = () => {
    if (!target) return setValidationError('Wait for targets to finish loading before creating an automation.');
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
    <Modal title="New automation" onClose={onClose} onSubmit={submit} action="Create" busy={busy} error={error}>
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

type AutomationsViewMode = 'automations' | 'pipeline' | 'history';
type TypeFilter = 'all' | 'cron' | 'event';
type StatusFilter = 'all' | 'active' | 'paused';

const TYPE_OPTIONS: ReadonlyArray<readonly [TypeFilter, string]> = [
  ['all', 'All'],
  ['cron', 'Cron'],
  ['event', 'Event triggers'],
];
const STATUS_OPTIONS: ReadonlyArray<readonly [StatusFilter, string]> = [
  ['all', 'All'],
  ['active', 'Active'],
  ['paused', 'Paused'],
];
const TYPE_LABELS: Record<Exclude<TypeFilter, 'all'>, string> = { cron: 'Cron', event: 'Event triggers' };
const STATUS_LABELS: Record<Exclude<StatusFilter, 'all'>, string> = { active: 'Active', paused: 'Paused' };

function buildViewTabs(totalCount: number, eventCount: number): ReadonlyArray<readonly [AutomationsViewMode, string]> {
  return [
    ['automations', totalCount > 0 ? `Automations (${totalCount})` : 'Automations'],
    ['pipeline', eventCount > 0 ? `Pipeline (${eventCount})` : 'Pipeline'],
    ['history', 'History'],
  ];
}

function AutomationsHeader({ showTabs, activeView, totalCount, eventCount, onView, addButton }: {
  showTabs: boolean; activeView: AutomationsViewMode; totalCount: number; eventCount: number;
  onView: (v: AutomationsViewMode) => void; addButton: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3">
      <PageHeader title="Automations" desktopOnlyTitle actions={addButton} />
      {showTabs && (
        <TabBar
          label="Automations view"
          value={activeView}
          options={buildViewTabs(totalCount, eventCount)}
          onChange={onView}
        />
      )}
    </div>
  );
}

function UpcomingAgenda({ items, rows, now, onToggle, onRemove }: {
  items: AutomationItem[]; rows: Row[] | undefined; now: Date; onToggle: (s: AutomationItem) => void; onRemove: (e: Entry) => void;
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

function matchesStatus(s: AutomationItem, status: StatusFilter): boolean {
  if (status === 'all') return true;
  return status === 'paused' ? s.enabled === false : s.enabled !== false;
}

function matchesAutomationQuery(s: AutomationItem, query: string, rows: Row[] | undefined, naming: SessionNaming): boolean {
  if (!query) return true;
  const hay = [s.id, s.title, titleFor(s, rows, naming), s.cron, s.on?.event, s.sessionKey, s.agent, s.workflow, s.action, s.input]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(query);
}

function AutomationsFilterPanel({
  typeFilter,
  statusFilter,
  groupFilter,
  groups,
  onType,
  onStatus,
  onGroup,
}: {
  typeFilter: TypeFilter;
  statusFilter: StatusFilter;
  groupFilter: string;
  groups: ReadonlyArray<{ key: string; label: string; items: AutomationItem[] }>;
  onType: (v: TypeFilter) => void;
  onStatus: (v: StatusFilter) => void;
  onGroup: (v: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3 shadow-card">
      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
        <span className="w-16 flex-none text-[11px] font-medium tracking-wider text-muted uppercase">Type</span>
        <div role="group" aria-label="Automation type" className="flex flex-wrap items-center gap-1.5">
          {TYPE_OPTIONS.map(([val, label]) => (
            <ToggleChip key={val} active={typeFilter === val} onToggle={() => onType(val)}>
              {label}
            </ToggleChip>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
        <span className="w-16 flex-none text-[11px] font-medium tracking-wider text-muted uppercase">Status</span>
        <div role="group" aria-label="Automation status" className="flex flex-wrap items-center gap-1.5">
          {STATUS_OPTIONS.map(([val, label]) => (
            <ToggleChip key={val} active={statusFilter === val} onToggle={() => onStatus(val)}>
              {label}
            </ToggleChip>
          ))}
        </div>
      </div>
      {typeFilter !== 'cron' && groups.length > 1 && (
        <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
          <span className="w-16 flex-none text-[11px] font-medium tracking-wider text-muted uppercase">Group</span>
          <div role="group" aria-label="Trigger groups" className="flex flex-wrap items-center gap-1.5">
            <ToggleChip active={groupFilter === 'all'} onToggle={() => onGroup('all')}>All</ToggleChip>
            {groups.map((g) => (
              <ToggleChip key={g.key} active={groupFilter === g.key} onToggle={() => onGroup(g.key)}>
                {`${g.label} (${g.items.length})`}
              </ToggleChip>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function AutomationsToolbar({
  search,
  filtersOpen,
  typeFilter,
  statusFilter,
  activeGroup,
  activeGroupLabel,
  groups,
  onSearch,
  onToggleFilters,
  onType,
  onStatus,
  onGroup,
}: {
  search: string;
  filtersOpen: boolean;
  typeFilter: TypeFilter;
  statusFilter: StatusFilter;
  activeGroup: string;
  activeGroupLabel?: string;
  groups: ReadonlyArray<{ key: string; label: string; items: AutomationItem[] }>;
  onSearch: (v: string) => void;
  onToggleFilters: () => void;
  onType: (v: TypeFilter) => void;
  onStatus: (v: StatusFilter) => void;
  onGroup: (v: string) => void;
}) {
  const activeFilterCount = Number(typeFilter !== 'all') + Number(statusFilter !== 'all') + Number(activeGroup !== 'all');
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <div className="focus-ring flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-xl border border-line bg-surface px-3 shadow-card sm:min-h-[36px]">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none text-muted">
            <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
          </svg>
          <input
            type="search"
            aria-label="Search automations"
            placeholder="Search schedules and triggers…"
            value={search}
            onChange={(e) => onSearch(e.target.value)}
            className="min-w-0 flex-1 border-0 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-muted [&::-webkit-search-cancel-button]:hidden"
          />
        </div>
        <FilterButton
          open={filtersOpen}
          activeCount={activeFilterCount}
          onToggle={onToggleFilters}
          label="Filter automations"
          className="h-10 w-10 sm:h-[36px] sm:w-[36px]"
        />
      </div>
      {filtersOpen && (
        <AutomationsFilterPanel
          typeFilter={typeFilter}
          statusFilter={statusFilter}
          groupFilter={activeGroup}
          groups={groups}
          onType={onType}
          onStatus={onStatus}
          onGroup={onGroup}
        />
      )}
      {!filtersOpen && activeFilterCount > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {typeFilter !== 'all' && <FilterChip label={`Type: ${TYPE_LABELS[typeFilter]}`} onRemove={() => onType('all')} />}
          {statusFilter !== 'all' && <FilterChip label={`Status: ${STATUS_LABELS[statusFilter]}`} onRemove={() => onStatus('all')} />}
          {activeGroup !== 'all' && activeGroupLabel && <FilterChip label={`Group: ${activeGroupLabel}`} onRemove={() => onGroup('all')} />}
        </div>
      )}
    </div>
  );
}

function filterAutomations(
  timeItems: AutomationItem[],
  eventItems: AutomationItem[],
  opts: { type: TypeFilter; status: StatusFilter; group: string; q: string },
  rows: Row[] | undefined,
  naming: SessionNaming,
) {
  const keep = (s: AutomationItem) => matchesStatus(s, opts.status) && matchesAutomationQuery(s, opts.q, rows, naming);
  const time = opts.type === 'event' ? [] : timeItems.filter(keep);
  const events = opts.type === 'cron'
    ? []
    : eventItems.filter((s) => (opts.group === 'all' || splitNamespace(s.id).groupKey === opts.group) && keep(s));
  return { time, events };
}

function AutomationsView({ timeItems, eventItems, rows, now, onToggle, onSave, onRemove }: {
  timeItems: AutomationItem[];
  eventItems: AutomationItem[];
  rows: Row[] | undefined;
  now: Date;
  onToggle: (s: AutomationItem) => void;
  onSave: (id: string, input: AutomationInput) => Promise<void>;
  onRemove: (e: Entry) => void;
}) {
  const naming = useContext(SessionNamingContext);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [groupFilter, setGroupFilter] = useState('all');
  const [filtersOpen, setFiltersOpen] = useState(false);

  const groups = useMemo(() => groupTriggers(eventItems), [eventItems]);
  const activeGroup = groupFilter !== 'all' && typeFilter !== 'cron' && groups.some((g) => g.key === groupFilter) ? groupFilter : 'all';
  const activeGroupLabel = groups.find((g) => g.key === activeGroup)?.label;
  const q = search.trim().toLowerCase();
  const { time: filteredTime, events: filteredEvents } = useMemo(
    () => filterAutomations(timeItems, eventItems, { type: typeFilter, status: statusFilter, group: activeGroup, q }, rows, naming),
    [timeItems, eventItems, typeFilter, statusFilter, activeGroup, q, rows, naming],
  );

  return (
    <div className="flex flex-col gap-4">
      <AutomationsToolbar
        search={search}
        filtersOpen={filtersOpen}
        typeFilter={typeFilter}
        statusFilter={statusFilter}
        activeGroup={activeGroup}
        activeGroupLabel={activeGroupLabel}
        groups={groups}
        onSearch={setSearch}
        onToggleFilters={() => setFiltersOpen((o) => !o)}
        onType={setTypeFilter}
        onStatus={setStatusFilter}
        onGroup={setGroupFilter}
      />
      {filteredTime.length === 0 && filteredEvents.length === 0 ? (
        <EmptyState title="No matching automations" detail="Clear or adjust filters to see all schedules and triggers." />
      ) : (
        <>
          {filteredTime.length > 0 && <UpcomingAgenda items={filteredTime} rows={rows} now={now} onToggle={onToggle} onRemove={onRemove} />}
          {filteredEvents.length > 0 && (
            <EventTriggerList
              items={filteredEvents}
              onToggle={onToggle}
              onSave={onSave}
              onDelete={(s) => onRemove({ s, title: s.id, time: '', repeat: false })}
            />
          )}
        </>
      )}
    </div>
  );
}

const loadErrorText = (err: string | undefined) =>
  err && (err === 'no such app' ? 'Automations is not connected.' : `Automations is unavailable: ${err}`);

function partitionAutomations(items: AutomationItem[] | undefined, hidden: ReadonlySet<string>) {
  const shown = items?.filter((s) => !hidden.has(s.id));
  const timeItems = shown?.filter((s) => !s.on) ?? [];
  const eventItems = shown?.filter((s) => Boolean(s.on)) ?? [];
  return { shown, timeItems, eventItems };
}

function AutomationsBody({ shown, error, activeView, timeItems, eventItems, rows, now, onToggle, onSave, onRemove }: {
  shown: AutomationItem[] | undefined; error: string | undefined; activeView: AutomationsViewMode;
  timeItems: AutomationItem[]; eventItems: AutomationItem[]; rows: Row[] | undefined; now: Date;
  onToggle: (s: AutomationItem) => void; onSave: (id: string, input: AutomationInput) => Promise<void>; onRemove: (e: Entry) => void;
}) {
  if (!shown) return error ? null : <p className="m-0 text-sm text-muted">Loading automations…</p>;
  if (activeView === 'history') return <RunHistory items={shown} rows={rows} nowMs={+now} />;
  if (activeView === 'pipeline') {
    return (
      <Suspense fallback={null}>
        <TriggerPipelineView items={eventItems} nowMs={+now} onToggle={onToggle} onSave={onSave} onDelete={(s) => onRemove({ s, title: s.id, time: '', repeat: false })} />
      </Suspense>
    );
  }
  if (shown.length === 0) return <EmptyState title="No automations yet." />;
  return <AutomationsView timeItems={timeItems} eventItems={eventItems} rows={rows} now={now} onToggle={onToggle} onSave={onSave} onRemove={onRemove} />;
}

function PauseToggleButton({ paused, busy, onClick }: { paused: boolean; busy: boolean; onClick: () => void }) {
  return (
    <Button variant="secondary" size="md" onClick={onClick} disabled={busy} className="whitespace-nowrap">
      {paused ? (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M7 5.5v13l11-6.5z" />
        </svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
          <path d="M9 5v14M15 5v14" />
        </svg>
      )}
      <span>{paused ? 'Resume automations' : 'Pause automations'}</span>
    </Button>
  );
}

function PausedBanner({ pausedAt, reason, busy, onResume }: {
  pausedAt: string | null; reason: string | null; busy: boolean; onResume: () => void;
}) {
  const since = pausedAt && !Number.isNaN(Date.parse(pausedAt)) ? WHEN.format(new Date(pausedAt)) : undefined;
  return (
    <div
      role="status"
      aria-label="Automations paused"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning-bg px-3.5 py-2.5 text-[13px] text-ink"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="mt-0.5 flex-none text-warning">
          <circle cx="12" cy="12" r="10" /><path d="M10 15V9M14 15V9" />
        </svg>
        <div className="min-w-0 flex-1">
          <p className="m-0 font-medium text-ink">
            Automations paused — scheduled runs and event triggers won&apos;t fire until resumed
          </p>
          {(since || reason) && (
            <p className="m-0 mt-0.5 text-[12px] text-muted">
              {since && `Paused ${since}`}{since && reason ? ' · ' : ''}{reason}
            </p>
          )}
        </div>
      </div>
      <Button variant="secondary" size="sm" onClick={onResume} disabled={busy} className="flex-none">
        {busy ? 'Resuming…' : 'Resume'}
      </Button>
    </div>
  );
}

export function Automations({ rows }: { rows: Row[] | undefined }) {
  const { data: snapshot, error: loadError, reload } = useLoad<AutomationsSnapshot | undefined>(loadAutomations, [], undefined);
  const items = snapshot?.items;
  const paused = snapshot?.paused ?? false;
  const [removeError, setRemoveError] = useState('');
  const [creating, setCreating] = useState(false);
  const [togglingPause, setTogglingPause] = useState(false);
  const [activeView, setActiveView] = useState<AutomationsViewMode>('automations');
  const [now] = useState(() => new Date());
  const { pending, hidden, remove, undo } = useUndoDelete(items, reload, setRemoveError);
  const error = removeError || loadErrorText(loadError);
  const { shown, timeItems, eventItems } = partitionAutomations(items, hidden);
  const toggleAutomation = (s: AutomationItem) => {
    void patchAutomation(s.id, { enabled: s.enabled === false }).then(() => (setRemoveError(''), reload()), (err: Error) => setRemoveError(err.message));
  };
  const toggleGlobalPause = () => {
    if (togglingPause) return;
    setTogglingPause(true);
    void (paused ? resumeAutomations() : pauseAutomations())
      .then(() => { setRemoveError(''); reload(); }, (err: Error) => setRemoveError(err.message))
      .finally(() => setTogglingPause(false));
  };
  const saveTrigger = async (id: string, input: AutomationInput) => {
    await upsertAutomation(id, input);
    setRemoveError('');
    reload();
  };
  const headerActions = !loadError && (
    <>
      {snapshot !== undefined && <PauseToggleButton paused={paused} busy={togglingPause} onClick={toggleGlobalPause} />}
      <button type="button" aria-label="New automation" title="New automation" onClick={() => setCreating(true)} className="grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink text-on-ink hover:bg-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
      </button>
    </>
  );
  return (
    <div className={`mx-auto flex flex-col gap-4 px-4 py-4 lg:py-8 ${activeView === 'pipeline' ? 'max-w-6xl' : 'max-w-3xl'}`}>
      <AutomationsHeader showTabs={!loadError && shown !== undefined} activeView={activeView} totalCount={shown?.length ?? 0} eventCount={eventItems.length} onView={setActiveView} addButton={headerActions} />
      {paused && <PausedBanner pausedAt={snapshot?.pausedAt ?? null} reason={snapshot?.reason ?? null} busy={togglingPause} onResume={toggleGlobalPause} />}
      {error && <p role="alert" className="m-0 text-sm text-danger">{error}</p>}
      <AutomationsBody shown={shown} error={error} activeView={activeView} timeItems={timeItems} eventItems={eventItems} rows={rows} now={now} onToggle={toggleAutomation} onSave={saveTrigger} onRemove={remove} />
      {pending && <UndoBanner key={pending.s.id} message={`Deleted ${pending.title}`} onUndo={undo} />}
      {creating && <NewAutomationModal onClose={() => setCreating(false)} onCreated={() => (setCreating(false), reload())} />}
    </div>
  );
}
