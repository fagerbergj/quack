import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { listTargets, type AgentSummary, type WorkflowSummary } from '../../api.ts';
import { formatTargetName, lazyPick, SessionNamingContext, type SessionNaming } from '../../extension.ts';
import { errMsg, isAppMissing } from '../../format.ts';
import { Modal, useAction } from '../../Housekeeping.tsx';
import type { Row } from '../../sessions.ts';
import { ActionMenu, Alert, Badge, Button, EmptyState, FilterButton, FilterChip, ListCard, MenuItem, PageHeader, SearchBar, Section, TabBar, ToggleChip, UndoBanner } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { deleteAutomation, getTriggerCatalog, loadAutomations, patchAutomation, pauseAutomations, resumeAutomations, upsertAutomation, type AutomationInput, type AutomationItem, type AutomationsSnapshot, type TriggerCatalog } from './api.ts';
import { EventTriggerList, groupTriggers } from './EventTriggers.tsx';
import { RunHistory } from './RunHistory.tsx';
import { parseActionParams, parseMatchFilters, parseMaxRounds, splitNamespace } from './trigger-graph.ts';

const TriggerPipelineView = lazyPick(() => import('./TriggerPipeline.tsx'), 'TriggerPipelineView');

const WHEN = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const CLOCK = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const DAY = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const DEFAULT_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const UNDO_MS = 5000;
const REPEAT = 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3';
const FIELD = 'focus-ring min-h-11 rounded-xl border border-line bg-surface px-3 py-2 text-[14.5px] text-ink';
const NO_TARGETS: { agents: AgentSummary[]; workflows: WorkflowSummary[]; targets: string[] } = { agents: [], workflows: [], targets: [] };
const NO_CATALOG: TriggerCatalog = { events: [], actions: [] };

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
  const at = (s: AutomationItem) => (s.nextRun ? Date.parse(s.nextRun) : Infinity);
  const groups: Group[] = [];
  for (const s of items.toSorted((a, b) => (at(a) === at(b) ? 0 : at(a) < at(b) ? -1 : 1))) {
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
  const tip = [full, who, s.lastRun && `last ran ${WHEN.format(new Date(s.lastRun))}`].filter(Boolean).join(' — ');
  return (
    <span title={tip} className="truncate text-[12.5px] text-accent-ink">
      <svg width="12" height="12" className="mr-1 inline align-[-1px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={REPEAT} /></svg>
      {named ? <><span aria-hidden="true">{short}</span><span className="sr-only">{full}</span></> : <Reveal short={short} full={full} />}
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
          {href ? <a href={href} className="truncate text-[14.5px] font-semibold text-ink no-underline after:absolute after:inset-0">{title}</a> : <span className="truncate text-[14.5px] font-semibold">{title}</span>}
          {paused && <Badge tone="neutral">paused</Badge>}
        </span>
        <Detail s={s} />
      </span>
      {s.missedRuns.length > 0 && <Badge tone="warning">{s.missedRuns.length} missed</Badge>}
      <ActionMenu label={`More for ${title}`}>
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

type ModalPayloadArgs = {
  mode: 'time' | 'event'; target: string; sessionKey: string; cron: string; tz: string;
  eventName: string; matchText: string; maxRounds: string; trust: string; input: string; paramsText?: string;
};

function buildTargetBase(args: ModalPayloadArgs): AutomationInput {
  const name = args.target.slice(args.target.indexOf(':') + 1);
  const trust = args.trust === 'public' || args.trust === 'private' ? args.trust : undefined;
  if (args.target.startsWith('action:')) {
    const params = parseActionParams(args.paramsText ?? '');
    return { action: name, ...(params && { params }), ...(trust && { trust }) };
  }
  const target = args.target.startsWith('workflow:') ? { workflow: name } : { agent: name };
  const fallbackKey = args.mode === 'event' ? 'event:{{eventId}}' : `schedule:${name.replace(/[^\w.-]+/g, '-')}-{time}`;
  return { ...target, ...(trust && { trust }), sessionKey: args.sessionKey.trim() || fallbackKey, input: args.input.trim() };
}

function buildAutomationPayload(args: ModalPayloadArgs): AutomationInput {
  const base = buildTargetBase(args);
  if (args.mode === 'event') {
    const { match, notMatch } = parseMatchFilters(args.matchText);
    const rounds = parseMaxRounds(args.maxRounds);
    return { ...base, on: { event: args.eventName.trim(), ...(match && { match }), ...(notMatch && { notMatch }), ...(rounds && { when: { maxRounds: rounds } }) } };
  }
  return { ...base, cron: args.cron.trim(), ...(args.tz.trim() && { tz: args.tz.trim() }) };
}

function FormField({ label, children }: { label: string; children: ReactNode }) {
  return <label className="flex flex-col gap-1 text-[13px] text-muted">{label}{children}</label>;
}

function validateModal(mode: 'time' | 'event', target: string, isAction: boolean, cron: string, eventName: string, input: string): string {
  if (!target) return 'Wait for targets to finish loading before creating an automation.';
  if (mode === 'time' && !cron.trim()) return 'Enter a cron expression.';
  if (mode === 'event' && !eventName.trim()) return 'Enter an event name.';
  if (!isAction && !input.trim()) return 'Enter an input prompt for each run.';
  return '';
}

function TriggerScheduleFields({ mode, cron, tz, eventName, matchText, maxRounds, catalog, onCron, onTz, onEventName, onMatchText, onMaxRounds }: {
  mode: 'time' | 'event'; cron: string; tz: string; eventName: string; matchText: string; maxRounds: string; catalog: TriggerCatalog;
  onCron: (v: string) => void; onTz: (v: string) => void; onEventName: (v: string) => void; onMatchText: (v: string) => void; onMaxRounds: (v: string) => void;
}) {
  if (mode === 'time') {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <FormField label="Cron expression"><input value={cron} onChange={(e) => onCron(e.target.value)} placeholder="0 8 * * *" className={FIELD} /></FormField>
        <FormField label="Time zone"><input value={tz} onChange={(e) => onTz(e.target.value)} placeholder="UTC" className={FIELD} /></FormField>
      </div>
    );
  }
  const matchedEvent = catalog.events.find((e) => e.type === eventName.trim());
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <FormField label="Event name">
        <input list="quack-event-catalog" value={eventName} onChange={(e) => onEventName(e.target.value)} placeholder="github.issue.labeled" className={FIELD} />
        {catalog.events.length > 0 && <datalist id="quack-event-catalog">{catalog.events.map((ev) => <option key={ev.type} value={ev.type}>{ev.description}</option>)}</datalist>}
      </FormField>
      <FormField label="Match filters (key=value, key!=value)"><input value={matchText} onChange={(e) => onMatchText(e.target.value)} placeholder="label=quack:implement" className={FIELD} /></FormField>
      <FormField label="Max rounds (optional)"><input value={maxRounds} onChange={(e) => onMaxRounds(e.target.value)} placeholder="e.g. 3" className={FIELD} /></FormField>
      {matchedEvent && matchedEvent.fields.length > 0 && (
        <div className="flex flex-col justify-center gap-0.5 text-[12px] text-muted sm:col-span-2">
          <span>{matchedEvent.description}</span>
          <span className="font-mono text-[11.5px] text-ink-2 [overflow-wrap:anywhere]">Fields: {matchedEvent.fields.join(', ')}</span>
        </div>
      )}
    </div>
  );
}

function TargetSelect({ target, firstTarget, loadError, agents, workflows, actions, onChange }: {
  target: string; firstTarget: string; loadError: string; agents: string[]; workflows: string[]; actions: TriggerCatalog['actions']; onChange: (v: string) => void;
}) {
  return (
    <FormField label="Target">
      <select value={target} onChange={(e) => onChange(e.target.value)} disabled={!firstTarget} className={FIELD}>
        {!firstTarget && <option value="">{loadError ? 'Targets unavailable' : 'Loading targets…'}</option>}
        {agents.length > 0 && <optgroup label="Agents">{agents.map((a) => <option key={`agent:${a}`} value={`agent:${a}`}>{a}</option>)}</optgroup>}
        {workflows.length > 0 && <optgroup label="Workflows">{workflows.map((w) => <option key={`workflow:${w}`} value={`workflow:${w}`}>{w}</option>)}</optgroup>}
        {actions.length > 0 && <optgroup label="Actions">{actions.map((a) => <option key={`action:${a.id}`} value={`action:${a.id}`}>{a.id}</option>)}</optgroup>}
      </select>
    </FormField>
  );
}

function NewAutomationModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const { data, error: loadError } = useLoad(listTargets, [], NO_TARGETS);
  const { data: catalog } = useLoad(getTriggerCatalog, [], NO_CATALOG);
  const [agents, workflows] = [data.agents.map((a) => a.name), data.workflows.map((w) => w.name)];
  const firstTarget = [agents[0] && `agent:${agents[0]}`, workflows[0] && `workflow:${workflows[0]}`, catalog.actions[0] && `action:${catalog.actions[0].id}`].find(Boolean) ?? '';
  const [mode, setMode] = useState<'time' | 'event'>('time');
  const [pickedTarget, setPickedTarget] = useState('');
  const target = pickedTarget || firstTarget;
  const isAction = target.startsWith('action:');
  const [cron, setCron] = useState('0 8 * * *');
  const [tz, setTz] = useState(DEFAULT_TZ);
  const [eventName, setEventName] = useState('github.issue.labeled');
  const [matchText, setMatchText] = useState('label=quack:implement');
  const [maxRounds, setMaxRounds] = useState('');
  const [trust, setTrust] = useState('');
  const [sessionKey, setSessionKey] = useState('');
  const [input, setInput] = useState('');
  const [paramsText, setParamsText] = useState('');
  const [validationError, setValidationError] = useState('');
  const { busy, error: submitError, go } = useAction(async () => {
    await upsertAutomation(`ui-${crypto.randomUUID().slice(0, 8)}`, buildAutomationPayload({ mode, target, sessionKey, cron, tz, eventName, matchText, maxRounds, trust, input, paramsText }));
  }, onCreated);

  const submit = () => {
    const msg = validateModal(mode, target, isAction, cron, eventName, input);
    setValidationError(msg);
    if (!msg) go();
  };
  const error = validationError || submitError || (loadError ? `Could not load targets: ${loadError}` : '');
  const selectedAction = isAction ? catalog.actions.find((a) => `action:${a.id}` === target) : undefined;

  return (
    <Modal title="New automation" onClose={onClose} onSubmit={submit} action="Create" busy={busy} error={error}>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <FormField label="Trigger type">
            <select value={mode} onChange={(e) => setMode(e.target.value as 'time' | 'event')} className={FIELD}>
              <option value="time">Time (cron)</option><option value="event">Event</option>
            </select>
          </FormField>
          <FormField label="Trust tier">
            <select value={trust} onChange={(e) => setTrust(e.target.value)} className={FIELD}>
              <option value="">Inherit event / default</option>
              <option value="public">Public (no personal MCPs)</option>
              <option value="private">Private (all MCPs)</option>
            </select>
          </FormField>
        </div>
        <TargetSelect target={target} firstTarget={firstTarget} loadError={loadError} agents={agents} workflows={workflows} actions={catalog.actions} onChange={setPickedTarget} />
        <TriggerScheduleFields mode={mode} cron={cron} tz={tz} eventName={eventName} matchText={matchText} maxRounds={maxRounds} catalog={catalog} onCron={setCron} onTz={setTz} onEventName={setEventName} onMatchText={setMatchText} onMaxRounds={setMaxRounds} />
        {isAction ? (
          <FormField label="Parameters (key=value, ...)">
            <input value={paramsText} onChange={(e) => setParamsText(e.target.value)} placeholder={selectedAction?.params.map((k) => `${k}={{${k}}}`).join(', ') || 'key={{field}}'} className={`${FIELD} font-mono text-[13px]`} />
          </FormField>
        ) : (
          <>
            <FormField label="Session key (optional)"><input value={sessionKey} onChange={(e) => setSessionKey(e.target.value)} placeholder={mode === 'event' ? 'impl:{{fullRepo}}#{{number}}' : 'Auto: new session each run'} className={FIELD} /></FormField>
            <FormField label="Input"><textarea value={input} onChange={(e) => setInput(e.target.value)} rows={3} placeholder="Prompt or JSON input for each run" className="field-grow focus-ring min-h-[3lh] max-h-[10lh] rounded-xl border border-line bg-surface px-3 py-2 text-[14.5px] text-ink" /></FormField>
          </>
        )}
      </div>
    </Modal>
  );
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
      <div className="flex flex-col gap-2.5 rounded-[22px] border border-line bg-surface p-4 shadow-card">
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
      </div>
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

function AutomationsView({ timeItems, eventItems, rows, now, onToggle, onSave, onRemove }: {
  timeItems: AutomationItem[]; eventItems: AutomationItem[]; rows: Row[] | undefined; now: Date;
  onToggle: (s: AutomationItem) => void; onSave: (id: string, input: AutomationInput) => Promise<void>; onRemove: (e: Entry) => void;
}) {
  const naming = useContext(SessionNamingContext);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [groupFilter, setGroupFilter] = useState('all');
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
              <ListCard>{g.entries.map((e) => <Item key={e.s.id} e={e} onToggle={() => onToggle(e.s)} remove={() => onRemove(e)} />)}</ListCard>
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

function PausedBanner({ pausedAt, reason, busy, onResume }: { pausedAt: string | null; reason: string | null; busy: boolean; onResume: () => void }) {
  const since = pausedAt && !Number.isNaN(Date.parse(pausedAt)) ? WHEN.format(new Date(pausedAt)) : undefined;
  return (
    <div role="status" aria-label="Automations paused" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning-bg px-3.5 py-2.5 text-[13px] text-ink">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="mt-0.5 flex-none text-warning"><circle cx="12" cy="12" r="10" /><path d="M10 15V9M14 15V9" /></svg>
        <div className="min-w-0 flex-1">
          <p className="m-0 font-medium text-ink">Automations paused — scheduled runs and event triggers won&apos;t fire until resumed</p>
          {(since || reason) && <p className="m-0 mt-0.5 text-[12px] text-muted" title={since ? `Paused ${since}` : undefined}>{reason || (since ? `Paused ${since}` : '')}</p>}
        </div>
      </div>
      <Button variant="secondary" size="sm" onClick={onResume} disabled={busy} className="flex-none">{busy ? 'Resuming…' : 'Resume'}</Button>
    </div>
  );
}

function AutomationsHeaderActions({ hasSnapshot, paused, togglingPause, onTogglePause, onCreate }: {
  hasSnapshot: boolean; paused: boolean; togglingPause: boolean; onTogglePause: () => void; onCreate: () => void;
}) {
  return (
    <>
      {hasSnapshot && (
        <Button variant="secondary" size="md" onClick={onTogglePause} disabled={togglingPause} className="whitespace-nowrap">
          {paused
            ? <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 5.5v13l11-6.5z" /></svg>
            : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M9 5v14M15 5v14" /></svg>}
          <span>{paused ? 'Resume automations' : 'Pause automations'}</span>
        </Button>
      )}
      <button type="button" aria-label="New automation" title="New automation" onClick={onCreate} className="grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink text-on-ink hover:bg-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
      </button>
    </>
  );
}

function AutomationsContent({ shown, error, activeView, timeItems, eventItems, rows, now, onToggle, onSave, onRemove }: {
  shown: AutomationItem[] | undefined; error: string; activeView: AutomationsViewMode;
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
  if (!shown.length) return <EmptyState title="No automations yet." />;
  return <AutomationsView timeItems={timeItems} eventItems={eventItems} rows={rows} now={now} onToggle={onToggle} onSave={onSave} onRemove={onRemove} />;
}

function useAutomationMutations(paused: boolean, reload: () => void, setError: (e: string) => void) {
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
  return { togglingPause, toggleAutomation, toggleGlobalPause, saveTrigger };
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
  const [creating, setCreating] = useState(false);
  const [activeView, setActiveView] = useState<AutomationsViewMode>('automations');
  const [now] = useState(() => new Date());
  const { pending, hidden, remove, undo } = useUndoDelete(snapshot?.items, reload, setRemoveError);
  const { togglingPause, toggleAutomation, toggleGlobalPause, saveTrigger } = useAutomationMutations(paused, reload, setRemoveError);

  const error = removeError || formatAutomationsLoadError(loadError);
  const shown = snapshot?.items.filter((s) => !hidden.has(s.id));
  const timeItems = shown?.filter((s) => !s.on) ?? [];
  const eventItems = shown?.filter((s) => Boolean(s.on)) ?? [];

  return (
    <div className={`mx-auto flex flex-col gap-4 px-4 py-4 lg:py-8 ${activeView === 'pipeline' ? 'max-w-6xl' : 'max-w-3xl'}`}>
      <div className="flex flex-col gap-3">
        <PageHeader title="Automations" desktopOnlyTitle actions={!loadError && <AutomationsHeaderActions hasSnapshot={snapshot !== undefined} paused={paused} togglingPause={togglingPause} onTogglePause={toggleGlobalPause} onCreate={() => setCreating(true)} />} />
        {!loadError && shown !== undefined && <TabBar label="Automations view" value={activeView} options={automationsTabs(shown.length, eventItems.length)} onChange={setActiveView} />}
      </div>
      {paused && <PausedBanner pausedAt={snapshot?.pausedAt ?? null} reason={snapshot?.reason ?? null} busy={togglingPause} onResume={toggleGlobalPause} />}
      {error && <Alert>{error}</Alert>}
      <AutomationsContent shown={shown} error={error} activeView={activeView} timeItems={timeItems} eventItems={eventItems} rows={rows} now={now} onToggle={toggleAutomation} onSave={saveTrigger} onRemove={remove} />
      {pending && <UndoBanner key={pending.s.id} message={`Deleted ${pending.title}`} onUndo={undo} />}
      {creating && <NewAutomationModal onClose={() => setCreating(false)} onCreated={() => { setCreating(false); reload(); }} />}
    </div>
  );
}
