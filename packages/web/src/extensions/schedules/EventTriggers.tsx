import { useMemo, useState } from 'react';
import { ActionMenu, Badge, Button, ListCard, MenuItem, Section, Segmented } from '../../ui/index.ts';
import { schedulePayload, type EventTriggerDef, type ScheduleInput, type ScheduleItem } from './api.ts';
import { formatActionParams, formatMatchFilters, matchChips, parseActionParams, parseMatchFilters, splitNamespace } from './trigger-graph.ts';
import { TriggerGraph } from './TriggerGraph.tsx';

const WHEN_FMT = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const FIELD = 'focus-ring min-h-10 rounded-xl border border-line bg-surface px-2.5 py-1.5 text-[13.5px] text-ink';

function formatLastRun(raw: string): string {
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? raw : WHEN_FMT.format(new Date(ms));
}

function matchVal(match: EventTriggerDef['match'], key: string): string | undefined {
  const raw = match?.[key];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw.join(' | ') : String(raw);
}

type TriggerSummary = { when: string; chip?: string; destination: string };

function formatChecksEvent(m: EventTriggerDef['match']): { when: string; chip?: string } {
  const c = matchVal(m, 'conclusion');
  const author = matchVal(m, 'author');
  if (c === 'failure') return { when: 'CI checks fail', chip: author };
  if (c === 'success') return { when: 'CI checks pass', chip: author };
  return { when: 'CI checks complete', chip: author ?? c };
}

function formatGithubEvent(on: EventTriggerDef): { when: string; chip?: string } | undefined {
  const m = on.match;
  if (on.event === 'github.issue.labeled') return { when: 'Issue labeled', chip: matchVal(m, 'label') };
  if (on.event === 'github.pr.labeled') return { when: 'PR labeled', chip: matchVal(m, 'label') };
  if (on.event === 'github.pr.synchronize') return { when: 'PR commits pushed', chip: matchVal(m, 'labels') };
  if (on.event === 'github.pr.review_submitted') {
    const state = matchVal(m, 'state');
    if (state === 'changes_requested') return { when: 'Review requests changes' };
    if (state === 'approved') return { when: 'Review approved' };
    return { when: 'PR review submitted', chip: state };
  }
  if (on.event === 'github.pr.checks_completed') return formatChecksEvent(m);
  if (on.event === 'github.issue_comment') {
    const target = m?.isPr === true ? 'on PR' : m?.isPr === false ? 'on issue' : '';
    return { when: `Comment ${target}`.trim(), chip: matchVal(m, 'command') };
  }
  return undefined;
}

function formatEventCondition(on: EventTriggerDef): { when: string; chip?: string } {
  const gh = formatGithubEvent(on);
  if (gh) return gh;
  if (on.event === 'artifact.approved') return { when: 'Artifact approved', chip: matchVal(on.match, 'kind') };
  if (on.event === 'artifact.delivered') return { when: 'Artifact delivered', chip: matchVal(on.match, 'kind') };
  if (on.event === 'remarkable.document.changed') return { when: 'Notebook changed' };
  const firstEntry = on.match ? Object.entries(on.match)[0] : undefined;
  const chip = firstEntry ? `${firstEntry[0]}=${Array.isArray(firstEntry[1]) ? firstEntry[1].join('|') : String(firstEntry[1])}` : undefined;
  return { when: on.event.replaceAll('.', ' '), chip };
}

function formatDestination(s: ScheduleItem): string {
  if (s.action) return s.action;
  if (s.workflow) return s.workflow;
  const key = s.sessionKey ?? '';
  if (key === '{{linkedSession}}') return 'linked session';
  if (key === '{{session}}') return 'same session';
  return key;
}

function summarizeTrigger(s: ScheduleItem): TriggerSummary {
  const { when, chip } = formatEventCondition(s.on!);
  return { when, chip, destination: formatDestination(s) };
}

function groupTriggers(items: ScheduleItem[]): Array<{ key: string; label: string; items: ScheduleItem[] }> {
  const buckets = new Map<string, { label: string; items: ScheduleItem[] }>();
  for (const s of items) {
    const { groupKey, groupLabel } = splitNamespace(s.id);
    const bucket = buckets.get(groupKey) ?? { label: groupLabel, items: [] };
    bucket.items.push(s);
    buckets.set(groupKey, bucket);
  }
  const order = (k: string) => (k === 'other' ? 1 : 0);
  return [...buckets.entries()]
    .toSorted(([a], [b]) => order(a) - order(b) || a.localeCompare(b))
    .map(([key, b]) => ({ key, label: b.label, items: b.items.toSorted((a, b) => a.id.localeCompare(b.id)) }));
}

function MatchChips({ match, notMatch }: { match: EventTriggerDef['match']; notMatch?: EventTriggerDef['notMatch'] }) {
  const chips = matchChips(match, notMatch);
  if (!chips.length) return <span className="text-ink-2">Any payload</span>;
  return (
    <span className="flex flex-wrap gap-1.5">
      {chips.map((c) => (
        <code key={c.key} className="rounded-md border border-line bg-surface px-1.5 py-0.5 font-mono text-[12px] text-ink">
          {c.text}
        </code>
      ))}
    </span>
  );
}

type EditDraft = {
  event: string; sessionKey: string; filters: string; maxRounds: string;
  sessionExists: boolean; whenBusy: string; trust: string; input: string; params: string;
};

function parseRoundsField(raw: string): number | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isInteger(n) || n < 1) throw new Error('Max rounds must be a positive whole number');
  return n;
}

function buildEditedWhen(s: ScheduleItem, d: EditDraft): EventTriggerDef['when'] | undefined {
  const maxRounds = parseRoundsField(d.maxRounds);
  const roundKey = maxRounds ? s.on?.when?.roundKey : undefined;
  const when = { ...(d.sessionExists && { sessionExists: true }), ...(maxRounds && { maxRounds }), ...(roundKey && { roundKey }) };
  return Object.keys(when).length > 0 ? when : undefined;
}

const parseWhenBusy = (v: string): ScheduleInput['whenBusy'] => (v === 'queue' || v === 'steer' || v === 'drop' ? v : undefined);
const parseTrust = (v: string): ScheduleInput['trust'] => (v === 'public' || v === 'private' ? v : undefined);

function buildEditedTrigger(s: ScheduleItem, d: EditDraft): ScheduleInput {
  const event = d.event.trim();
  const sessionKey = d.sessionKey.trim();
  const input = d.input.trim();
  if (!event || (!s.action && (!sessionKey || !input))) throw new Error('Event, session target, and input are required');
  const { match, notMatch } = parseMatchFilters(d.filters, s.on);
  const when = buildEditedWhen(s, d);
  const params = s.action ? parseActionParams(d.params) : undefined;
  const base = schedulePayload(s, {
    ...(!s.action && { sessionKey, input }),
    on: { event, ...(match && { match }), ...(notMatch && { notMatch }), ...(when && { when }) },
  });
  if (s.action) {
    if (params) base.params = params;
    else delete base.params;
  }
  const trust = parseTrust(d.trust);
  const whenBusy = s.action ? undefined : parseWhenBusy(d.whenBusy);
  if (trust) base.trust = trust;
  else delete base.trust;
  if (whenBusy) base.whenBusy = whenBusy;
  else delete base.whenBusy;
  return base;
}

const targetLabel = (s: ScheduleItem) => (s.action ? `Action · ${s.action}` : s.workflow ? `Workflow · ${s.workflow}` : `Agent · ${s.agent ?? 'quack'}`);
const targetBadge = (s: ScheduleItem) => (s.action ? 'action' : s.workflow ? 'workflow' : s.agent && s.agent !== 'quack' ? s.agent : undefined);

function TriggerPayloadBlock({ s }: { s: ScheduleItem }) {
  if (s.action) {
    if (!s.params || !Object.keys(s.params).length) return null;
    return (
      <div className="flex flex-col gap-0.5 sm:col-span-2">
        <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Params</dt>
        <dd className="m-0 max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-line bg-surface px-2.5 py-2 font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{JSON.stringify(s.params, null, 2)}</dd>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-0.5 sm:col-span-2">
      <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Input</dt>
      <dd className="m-0 max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-line bg-surface px-2.5 py-2 text-[12.5px] text-ink [overflow-wrap:anywhere]">{s.input}</dd>
    </div>
  );
}
type TriggerActions = {
  onToggle: () => void;
  onSave: (id: string, input: ScheduleInput) => Promise<void>;
  onDelete: () => void;
};

function EditorTargetFields({ isAction, draft, set }: { isAction: boolean; draft: EditDraft; set: <K extends keyof EditDraft>(k: K, v: EditDraft[K]) => void }) {
  if (isAction) {
    return (
      <label className="flex flex-col gap-1 text-[11.5px] font-semibold tracking-wider text-ink-2 uppercase sm:col-span-2">
        Params (key=value, ...)
        <input value={draft.params} onChange={(e) => set('params', e.target.value)} className={`${FIELD} font-mono font-normal normal-case`} />
      </label>
    );
  }
  return (
    <>
      <label className="flex flex-col gap-1 text-[11.5px] font-semibold tracking-wider text-ink-2 uppercase">
        When busy
        <select value={draft.whenBusy} onChange={(e) => set('whenBusy', e.target.value)} className={`${FIELD} font-normal normal-case`}>
          <option value="">Default (queue)</option>
          <option value="queue">Queue</option>
          <option value="steer">Steer</option>
          <option value="drop">Drop</option>
        </select>
      </label>
      <label className="flex items-center gap-2 self-end pb-2 text-[13px] font-medium text-ink">
        <input type="checkbox" checked={draft.sessionExists} onChange={(e) => set('sessionExists', e.target.checked)} />
        Existing session only
      </label>
      <label className="flex flex-col gap-1 text-[11.5px] font-semibold tracking-wider text-ink-2 uppercase sm:col-span-2">
        Input
        <textarea value={draft.input} onChange={(e) => set('input', e.target.value)} rows={3} className={`${FIELD} font-normal normal-case`} />
      </label>
    </>
  );
}

function TriggerEditor({ s, onSave, onCancel }: {
  s: ScheduleItem; onSave: (id: string, input: ScheduleInput) => Promise<void>; onCancel: () => void;
}) {
  const on = s.on!;
  const isAction = Boolean(s.action);
  const [draft, setDraft] = useState<EditDraft>(() => ({
    event: on.event,
    sessionKey: s.sessionKey ?? '',
    filters: formatMatchFilters(on.match, on.notMatch),
    maxRounds: on.when?.maxRounds ? String(on.when.maxRounds) : '',
    sessionExists: Boolean(on.when?.sessionExists),
    whenBusy: s.whenBusy ?? '',
    trust: s.trust ?? '',
    input: s.input ?? '',
    params: formatActionParams(s.params),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof EditDraft>(k: K, v: EditDraft[K]) => setDraft((prev) => ({ ...prev, [k]: v }));

  const submit = async () => {
    setError('');
    let payload: ScheduleInput;
    try {
      payload = buildEditedTrigger(s, draft);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    setBusy(true);
    try {
      await onSave(s.id, payload);
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 border-t border-line bg-soft px-3.5 py-3 text-[13px] text-ink-2">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className={`flex flex-col gap-1 text-[11.5px] font-semibold tracking-wider text-ink-2 uppercase ${isAction ? 'sm:col-span-2' : ''}`}>
          Event
          <input value={draft.event} onChange={(e) => set('event', e.target.value)} className={`${FIELD} font-mono font-normal normal-case`} />
        </label>
        {!isAction && (
          <label className="flex flex-col gap-1 text-[11.5px] font-semibold tracking-wider text-ink-2 uppercase">
            Session target
            <input value={draft.sessionKey} onChange={(e) => set('sessionKey', e.target.value)} className={`${FIELD} font-mono font-normal normal-case`} />
          </label>
        )}
        <label className="flex flex-col gap-1 text-[11.5px] font-semibold tracking-wider text-ink-2 uppercase sm:col-span-2">
          Match filters (key=value, key!=value, a|b)
          <input value={draft.filters} onChange={(e) => set('filters', e.target.value)} className={`${FIELD} font-mono font-normal normal-case`} />
        </label>
        <label className="flex flex-col gap-1 text-[11.5px] font-semibold tracking-wider text-ink-2 uppercase">
          Trust tier
          <select value={draft.trust} onChange={(e) => set('trust', e.target.value)} className={`${FIELD} font-normal normal-case`}>
            <option value="">Inherit event</option>
            <option value="public">Public</option>
            <option value="private">Private</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[11.5px] font-semibold tracking-wider text-ink-2 uppercase">
          Max rounds
          <input value={draft.maxRounds} onChange={(e) => set('maxRounds', e.target.value)} placeholder="Unlimited" className={`${FIELD} font-normal normal-case`} />
        </label>
        <EditorTargetFields isAction={isAction} draft={draft} set={set} />
      </div>
      {error && <p role="alert" className="m-0 text-[12.5px] text-danger">{error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onCancel} disabled={busy}>Cancel</Button>
        <Button variant="primary" size="sm" onClick={() => void submit()} disabled={busy}>{busy ? 'Saving…' : 'Save trigger'}</Button>
      </div>
    </div>
  );
}

function TriggerDetails({ s, onToggle, onSave, onDelete }: { s: ScheduleItem } & TriggerActions) {
  const [editing, setEditing] = useState(false);
  if (editing) return <TriggerEditor key={s.id} s={s} onSave={onSave} onCancel={() => setEditing(false)} />;
  const on = s.on!;
  const rules = [
    ...(on.when?.maxRounds ? [`max ${on.when.maxRounds} rounds`] : []),
    ...(on.when?.sessionExists ? ['existing session only'] : []),
    ...(s.whenBusy ? [`when busy: ${s.whenBusy}`] : []),
  ];
  const activeRounds = (s.rounds ?? []).filter((r) => r.count > 0);
  return (
    <div className="flex flex-col gap-3 border-t border-line bg-soft px-3.5 py-3 text-[13px] text-ink-2">
      <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Event</dt>
          <dd className="m-0 font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{on.event}</dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Session target</dt>
          <dd className="m-0 font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{s.sessionKey}</dd>
        </div>
        <div className="flex flex-col gap-1 sm:col-span-2">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Match</dt>
          <dd className="m-0"><MatchChips match={on.match} notMatch={on.notMatch} /></dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Target</dt>
          <dd className="m-0 text-ink">{targetLabel(s)}</dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Trigger ID</dt>
          <dd className="m-0 font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{s.id}</dd>
        </div>
        {rules.length > 0 && (
          <div className="flex flex-col gap-0.5 sm:col-span-2">
            <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Rules</dt>
            <dd className="m-0 text-ink">{rules.join(' · ')}</dd>
          </div>
        )}
        {activeRounds.length > 0 && (
          <div className="flex flex-col gap-1 sm:col-span-2">
            <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Active rounds</dt>
            <dd className="m-0 flex flex-wrap gap-1.5">
              {activeRounds.map((r) => (
                <code key={r.roundKey} className="rounded-md border border-line bg-surface px-1.5 py-0.5 font-mono text-[12px] text-ink">
                  {r.roundKey} ({r.count}{on.when?.maxRounds ? `/${on.when.maxRounds}` : ''})
                </code>
              ))}
            </dd>
          </div>
        )}
        {s.lastRun && (
          <div className="flex flex-col gap-0.5 sm:col-span-2">
            <dt className="text-[11px] font-semibold tracking-wider text-ink-2 uppercase">Last ran</dt>
            <dd className="m-0 text-ink">{formatLastRun(s.lastRun)}</dd>
          </div>
        )}
        <TriggerPayloadBlock s={s} />
      </dl>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={() => setEditing(true)}>Edit trigger</Button>
        <Button variant="secondary" size="sm" onClick={onToggle}>{s.enabled === false ? 'Resume trigger' : 'Pause trigger'}</Button>
        <ActionMenu label={`More for ${s.id}`} widthClass="min-w-40">
          <MenuItem tone="danger" onSelect={onDelete}>Delete trigger</MenuItem>
        </ActionMenu>
      </div>
    </div>
  );
}

function TriggerRow({ s, onToggle, onSave, onDelete }: { s: ScheduleItem } & TriggerActions) {
  const [open, setOpen] = useState(false);
  const { title } = splitNamespace(s.id);
  const { when, chip, destination } = summarizeTrigger(s);
  const paused = s.enabled === false;
  const badge = targetBadge(s);
  return (
    <li className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`focus-ring flex w-full cursor-pointer items-start gap-3 border-0 bg-transparent px-3.5 py-3 text-left transition hover:bg-soft ${paused ? 'opacity-65' : ''}`}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="text-[14.5px] font-semibold text-ink">{title}</span>
            {paused && <Badge tone="neutral">paused</Badge>}
            {s.trust && <Badge tone={s.trust === 'public' ? 'warning' : 'neutral'}>{s.trust}</Badge>}
            {badge && <Badge tone="accent">{badge}</Badge>}
            {s.on?.when?.maxRounds && <Badge tone="neutral">max {s.on.when.maxRounds}×</Badge>}
          </span>
          <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-muted">
            <span>{when}</span>
            {chip && (
              <code className="rounded-md bg-soft px-1.5 py-0.5 font-mono text-[12px] font-medium text-ink-2">{chip}</code>
            )}
            <span aria-hidden="true">→</span>
            <span className="text-ink-2">{destination}</span>
          </span>
        </span>
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={`mt-1 flex-none text-muted transition-transform ${open ? 'rotate-180' : ''}`}
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {open && <TriggerDetails key={s.id} s={s} onToggle={onToggle} onSave={onSave} onDelete={onDelete} />}
    </li>
  );
}

function EventTriggerList({ items, onToggle, onSave, onDelete }: {
  items: ScheduleItem[];
  onToggle: (s: ScheduleItem) => void;
  onSave: (id: string, input: ScheduleInput) => Promise<void>;
  onDelete: (s: ScheduleItem) => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      {groupTriggers(items).map((g) => (
        <Section key={g.key} title={g.label} label={`${g.label} triggers`}>
          <ListCard>
            {g.items.map((s) => (
              <TriggerRow key={s.id} s={s} onToggle={() => onToggle(s)} onSave={onSave} onDelete={() => onDelete(s)} />
            ))}
          </ListCard>
        </Section>
      ))}
    </div>
  );
}

/** Interactive graph + list view for configured event triggers, with dynamic namespace filtering. */
export function EventTriggersView({ items, nowMs, onToggle, onSave, onDelete }: {
  items: ScheduleItem[];
  nowMs: number;
  onToggle: (s: ScheduleItem) => void;
  onSave: (id: string, input: ScheduleInput) => Promise<void>;
  onDelete: (s: ScheduleItem) => void;
}) {
  const [display, setDisplay] = useState<'graph' | 'list'>('graph');
  const groups = useMemo(() => groupTriggers(items), [items]);
  const [groupFilter, setGroupFilter] = useState('all');
  const activeFilter = groupFilter !== 'all' && groups.some((g) => g.key === groupFilter) ? groupFilter : 'all';
  const filtered = useMemo(
    () => (activeFilter === 'all' ? items : groups.find((g) => g.key === activeFilter)?.items ?? items),
    [activeFilter, groups, items],
  );
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="Trigger groups" className="flex flex-wrap items-center gap-1.5">
          {groups.length > 1 && (
            <>
              <button
                type="button"
                aria-pressed={activeFilter === 'all'}
                onClick={() => setGroupFilter('all')}
                className={`focus-ring cursor-pointer rounded-full border px-3 py-1 text-[12.5px] font-medium transition ${activeFilter === 'all' ? 'border-ink bg-ink text-on-ink' : 'border-line bg-surface text-ink-2 hover:bg-soft'}`}
              >
                All ({items.length})
              </button>
              {groups.map((g) => (
                <button
                  key={g.key}
                  type="button"
                  aria-pressed={activeFilter === g.key}
                  onClick={() => setGroupFilter(g.key)}
                  className={`focus-ring cursor-pointer rounded-full border px-3 py-1 text-[12.5px] font-medium transition ${activeFilter === g.key ? 'border-ink bg-ink text-on-ink' : 'border-line bg-surface text-ink-2 hover:bg-soft'}`}
                >
                  {g.label} ({g.items.length})
                </button>
              ))}
            </>
          )}
        </div>
        <Segmented
          label="Trigger layout"
          value={display}
          options={[['graph', 'Graph'], ['list', 'List']]}
          onChange={setDisplay}
        />
      </div>
      {display === 'graph' ? (
        <TriggerGraph
          items={filtered}
          nowMs={nowMs}
          renderInspector={(s) => <TriggerDetails key={s.id} s={s} onToggle={() => onToggle(s)} onSave={onSave} onDelete={() => onDelete(s)} />}
        />
      ) : (
        <EventTriggerList items={filtered} onToggle={onToggle} onSave={onSave} onDelete={onDelete} />
      )}
    </div>
  );
}
