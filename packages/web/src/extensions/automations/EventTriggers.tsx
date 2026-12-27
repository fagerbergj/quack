import { useState, type ReactNode } from 'react';
import { errMsg } from '../../format.ts';
import { ActionMenu, Badge, Button, ListCard, MenuItem, Section } from '../../ui/index.ts';
import { automationPayload, type AutomationInput, type AutomationItem, type EventTriggerDef } from './api.ts';
import { formatActionParams, formatMatchFilters, matchChips, parseActionParams, parseMatchFilters, parseMaxRounds, splitNamespace } from './trigger-graph.ts';

const WHEN_FMT = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const FIELD = 'focus-ring min-h-10 rounded-xl border border-line bg-surface px-2.5 py-1.5 text-[13.5px] text-ink';
const EDIT_LBL = 'flex flex-col gap-1 text-[11.5px] font-semibold tracking-wider text-ink-2 uppercase';
const DT_CLS = 'text-[11px] font-semibold tracking-wider text-ink-2 uppercase';

const formatLastRun = (raw: string) => (Number.isNaN(Date.parse(raw)) ? raw : WHEN_FMT.format(new Date(Date.parse(raw))));
const matchVal = (match: EventTriggerDef['match'], key: string) => {
  const raw = match?.[key];
  return raw === undefined ? undefined : Array.isArray(raw) ? raw.join(' | ') : String(raw);
};

const SIMPLE_EVENTS: Record<string, readonly [string, string?]> = {
  'github.issue.labeled': ['Issue labeled', 'label'],
  'github.pr.labeled': ['PR labeled', 'label'],
  'github.pr.synchronize': ['PR commits pushed', 'labels'],
  'artifact.approved': ['Artifact approved', 'kind'],
  'artifact.delivered': ['Artifact delivered', 'kind'],
  'remarkable.document.changed': ['Notebook changed'],
};

function formatDynamicEvent(event: string, m: EventTriggerDef['match']): { when: string; chip?: string } | undefined {
  if (event === 'github.pr.review_submitted') {
    const state = matchVal(m, 'state');
    return state === 'changes_requested' ? { when: 'Review requests changes' } : state === 'approved' ? { when: 'Review approved' } : { when: 'PR review submitted', chip: state };
  }
  if (event === 'github.pr.checks_completed') {
    const [c, author] = [matchVal(m, 'conclusion'), matchVal(m, 'author')];
    return { when: c === 'failure' ? 'CI checks fail' : c === 'success' ? 'CI checks pass' : 'CI checks complete', chip: c === 'failure' || c === 'success' ? author : (author ?? c) };
  }
  if (event === 'github.issue_comment') {
    return { when: `Comment ${m?.isPr === true ? 'on PR' : m?.isPr === false ? 'on issue' : ''}`.trim(), chip: matchVal(m, 'command') };
  }
  return undefined;
}

function formatEventCondition(on: EventTriggerDef): { when: string; chip?: string } {
  const m = on.match;
  const simple = SIMPLE_EVENTS[on.event];
  if (simple) return { when: simple[0], chip: simple[1] ? matchVal(m, simple[1]) : undefined };
  const dynamic = formatDynamicEvent(on.event, m);
  if (dynamic) return dynamic;
  const first = m ? Object.entries(m)[0] : undefined;
  return { when: on.event.replaceAll('.', ' '), chip: first ? `${first[0]}=${Array.isArray(first[1]) ? first[1].join('|') : String(first[1])}` : undefined };
}

function formatDestination(s: AutomationItem): string {
  if (s.action) return s.action;
  if (s.workflow) return s.workflow;
  const key = s.sessionKey ?? '';
  return key === '{{linkedSession}}' ? 'linked session' : key === '{{session}}' ? 'same session' : key;
}

export function groupTriggers(items: AutomationItem[]): Array<{ key: string; label: string; items: AutomationItem[] }> {
  const buckets = new Map<string, { label: string; items: AutomationItem[] }>();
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

type EditDraft = {
  event: string; sessionKey: string; filters: string; maxRounds: string;
  sessionExists: boolean; whenBusy: string; trust: string; input: string; params: string;
};
type TriggerActions = { onToggle: () => void; onSave: (id: string, input: AutomationInput) => Promise<void>; onDelete: () => void };

const parseTrust = (v: string) => (v === 'public' || v === 'private' ? v : undefined);
const parseWhenBusy = (v: string) => (v === 'queue' || v === 'steer' || v === 'drop' ? v : undefined);

function buildWhenGuard(d: EditDraft, prev?: EventTriggerDef['when']) {
  const maxRounds = parseMaxRounds(d.maxRounds);
  const roundKey = maxRounds ? prev?.roundKey : undefined;
  const when = { ...(d.sessionExists && { sessionExists: true }), ...(maxRounds && { maxRounds }), ...(roundKey && { roundKey }) };
  return Object.keys(when).length ? when : undefined;
}

function buildEditedTrigger(s: AutomationItem, d: EditDraft): AutomationInput {
  const [event, sessionKey, input] = [d.event.trim(), d.sessionKey.trim(), d.input.trim()];
  if (!event || (!s.action && (!sessionKey || !input))) throw new Error('Event, session target, and input are required');
  const { match, notMatch } = parseMatchFilters(d.filters, s.on);
  const when = buildWhenGuard(d, s.on?.when);
  const base = automationPayload(s, {
    ...(!s.action && { sessionKey, input }),
    on: { event, ...(match && { match }), ...(notMatch && { notMatch }), ...(when && { when }) },
  });
  const setOrDel = <K extends keyof AutomationInput>(k: K, v: AutomationInput[K] | undefined) => { if (v) base[k] = v; else delete base[k]; };
  if (s.action) setOrDel('params', parseActionParams(d.params));
  setOrDel('trust', parseTrust(d.trust));
  setOrDel('whenBusy', s.action ? undefined : parseWhenBusy(d.whenBusy));
  return base;
}

const targetLabel = (s: AutomationItem) => (s.action ? `Action: ${s.action}` : s.workflow ? `Workflow: ${s.workflow}` : `Agent: ${s.agent ?? 'quack'}`);
const targetBadge = (s: AutomationItem) => (s.action ? 'action' : s.workflow ? 'workflow' : s.agent && s.agent !== 'quack' ? s.agent : undefined);

function EditField({ label, span2, children }: { label: string; span2?: boolean; children: ReactNode }) {
  return <label className={`${EDIT_LBL} ${span2 ? 'sm:col-span-2' : ''}`}>{label}{children}</label>;
}

function MetaRow({ label, span2, gap = 'gap-0.5', children }: { label: string; span2?: boolean; gap?: string; children: ReactNode }) {
  return (
    <div className={`flex flex-col ${gap} ${span2 ? 'sm:col-span-2' : ''}`}>
      <dt className={DT_CLS}>{label}</dt>
      <dd className="m-0">{children}</dd>
    </div>
  );
}

function TriggerEditor({ s, onSave, onCancel }: { s: AutomationItem; onSave: (id: string, input: AutomationInput) => Promise<void>; onCancel: () => void }) {
  const on = s.on!;
  const isAction = Boolean(s.action);
  const [draft, setDraft] = useState<EditDraft>(() => ({
    event: on.event, sessionKey: s.sessionKey ?? '', filters: formatMatchFilters(on.match, on.notMatch),
    maxRounds: on.when?.maxRounds ? String(on.when.maxRounds) : '', sessionExists: Boolean(on.when?.sessionExists),
    whenBusy: s.whenBusy ?? '', trust: s.trust ?? '', input: s.input ?? '', params: formatActionParams(s.params),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof EditDraft>(k: K, v: EditDraft[K]) => setDraft((prev) => ({ ...prev, [k]: v }));

  const submit = async () => {
    setError('');
    let payload: AutomationInput;
    try { payload = buildEditedTrigger(s, draft); } catch (err) { return setError(errMsg(err)); }
    setBusy(true);
    try { await onSave(s.id, payload); onCancel(); } catch (err) { setError(errMsg(err)); } finally { setBusy(false); }
  };

  return (
    <div className="flex flex-col gap-3 border-t border-line bg-soft px-3.5 py-3 text-[13px] text-ink-2">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <EditField label="Event" span2={isAction}><input value={draft.event} onChange={(e) => set('event', e.target.value)} className={`${FIELD} font-mono font-normal normal-case`} /></EditField>
        {!isAction && <EditField label="Session target"><input value={draft.sessionKey} onChange={(e) => set('sessionKey', e.target.value)} className={`${FIELD} font-mono font-normal normal-case`} /></EditField>}
        <EditField label="Match filters (key=value, key!=value, a|b)" span2><input value={draft.filters} onChange={(e) => set('filters', e.target.value)} className={`${FIELD} font-mono font-normal normal-case`} /></EditField>
        <EditField label="Trust tier">
          <select value={draft.trust} onChange={(e) => set('trust', e.target.value)} className={`${FIELD} font-normal normal-case`}>
            <option value="">Inherit event</option><option value="public">Public</option><option value="private">Private</option>
          </select>
        </EditField>
        <EditField label="Max rounds"><input value={draft.maxRounds} onChange={(e) => set('maxRounds', e.target.value)} placeholder="Unlimited" className={`${FIELD} font-normal normal-case`} /></EditField>
        {isAction ? (
          <EditField label="Params (key=value, ...)" span2><input value={draft.params} onChange={(e) => set('params', e.target.value)} className={`${FIELD} font-mono font-normal normal-case`} /></EditField>
        ) : (
          <>
            <EditField label="When busy">
              <select value={draft.whenBusy} onChange={(e) => set('whenBusy', e.target.value)} className={`${FIELD} font-normal normal-case`}>
                <option value="">Default (queue)</option><option value="queue">Queue</option><option value="steer">Steer</option><option value="drop">Drop</option>
              </select>
            </EditField>
            <label className="flex items-center gap-2 self-end pb-2 text-[13px] font-medium text-ink">
              <input type="checkbox" checked={draft.sessionExists} onChange={(e) => set('sessionExists', e.target.checked)} />
              Existing session only
            </label>
            <EditField label="Input" span2><textarea value={draft.input} onChange={(e) => set('input', e.target.value)} rows={3} className={`${FIELD} font-normal normal-case`} /></EditField>
          </>
        )}
      </div>
      {error && <p role="alert" className="m-0 text-[12.5px] text-danger">{error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onCancel} disabled={busy}>Cancel</Button>
        <Button variant="primary" size="sm" onClick={() => void submit()} disabled={busy}>{busy ? 'Saving…' : 'Save trigger'}</Button>
      </div>
    </div>
  );
}

export function TriggerDetails({ s, onToggle, onSave, onDelete }: { s: AutomationItem } & TriggerActions) {
  const [editing, setEditing] = useState(false);
  if (editing) return <TriggerEditor key={s.id} s={s} onSave={onSave} onCancel={() => setEditing(false)} />;
  const on = s.on!;
  const chips = matchChips(on.match, on.notMatch);
  const rules = [
    on.when?.maxRounds && `max ${on.when.maxRounds} rounds`,
    on.when?.sessionExists && 'existing session only',
    s.whenBusy && `when busy: ${s.whenBusy}`,
  ].filter(Boolean) as string[];
  const activeRounds = (s.rounds ?? []).filter((r) => r.count > 0);
  const hasParams = Boolean(s.action && s.params && Object.keys(s.params).length);
  return (
    <div className="flex flex-col gap-3 border-t border-line bg-soft px-3.5 py-3 text-[13px] text-ink-2">
      <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
        <MetaRow label="Event"><span className="font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{on.event}</span></MetaRow>
        <MetaRow label="Session target"><span className="font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{s.sessionKey}</span></MetaRow>
        <MetaRow label="Match" span2 gap="gap-1">
          {chips.length ? (
            <span className="flex flex-wrap gap-1.5">
              {chips.map((c) => <code key={c.key} className="rounded-md border border-line bg-surface px-1.5 py-0.5 font-mono text-[12px] text-ink">{c.text}</code>)}
            </span>
          ) : <span className="text-ink-2">Any payload</span>}
        </MetaRow>
        <MetaRow label="Target"><span className="text-ink">{targetLabel(s)}</span></MetaRow>
        <MetaRow label="Trigger ID"><span className="font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{s.id}</span></MetaRow>
        {rules.length > 0 && (
          <MetaRow label="Rules" span2 gap="gap-1">
            <span className="flex flex-wrap gap-1.5">{rules.map((r) => <span key={r} className="rounded-md border border-line bg-surface px-1.5 py-0.5 text-[12px] text-ink">{r}</span>)}</span>
          </MetaRow>
        )}
        {activeRounds.length > 0 && (
          <MetaRow label="Active rounds" span2 gap="gap-1">
            <span className="flex flex-wrap gap-1.5">
              {activeRounds.map((r) => <code key={r.roundKey} className="rounded-md border border-line bg-surface px-1.5 py-0.5 font-mono text-[12px] text-ink">{r.roundKey} ({r.count}{on.when?.maxRounds ? `/${on.when.maxRounds}` : ''})</code>)}
            </span>
          </MetaRow>
        )}
        {s.lastRun && <MetaRow label="Last ran" span2><span className="text-ink">{formatLastRun(s.lastRun)}</span></MetaRow>}
        {hasParams && (
          <MetaRow label="Params" span2>
            <div className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-line bg-surface px-2.5 py-2 font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{JSON.stringify(s.params, null, 2)}</div>
          </MetaRow>
        )}
        {!s.action && (
          <MetaRow label="Input" span2>
            <div className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-line bg-surface px-2.5 py-2 text-[12.5px] text-ink [overflow-wrap:anywhere]">{s.input}</div>
          </MetaRow>
        )}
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

function TriggerRow({ s, onToggle, onSave, onDelete }: { s: AutomationItem } & TriggerActions) {
  const [open, setOpen] = useState(false);
  const { title } = splitNamespace(s.id);
  const { when, chip } = formatEventCondition(s.on!);
  const paused = s.enabled === false;
  const badge = targetBadge(s);
  return (
    <li className="flex flex-col">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={`focus-ring flex w-full cursor-pointer items-start gap-3 border-0 bg-transparent px-3.5 py-3 text-left transition hover:bg-soft ${paused ? 'opacity-65' : ''}`}>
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
            {chip && <code className="rounded-md bg-soft px-1.5 py-0.5 font-mono text-[12px] font-medium text-ink-2">{chip}</code>}
            <span aria-hidden="true">→</span>
            <span className="text-ink-2">{formatDestination(s)}</span>
          </span>
        </span>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`mt-1 flex-none text-muted transition-transform ${open ? 'rotate-180' : ''}`}><path d="M6 9l6 6 6-6" /></svg>
      </button>
      {open && <TriggerDetails key={s.id} s={s} onToggle={onToggle} onSave={onSave} onDelete={onDelete} />}
    </li>
  );
}

export function EventTriggerList({ items, onToggle, onSave, onDelete }: {
  items: AutomationItem[]; onToggle: (s: AutomationItem) => void; onSave: (id: string, input: AutomationInput) => Promise<void>; onDelete: (s: AutomationItem) => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      {groupTriggers(items).map((g) => (
        <Section key={g.key} title={g.label} label={`${g.label} triggers`}>
          <ListCard>
            {g.items.map((s) => <TriggerRow key={s.id} s={s} onToggle={() => onToggle(s)} onSave={onSave} onDelete={() => onDelete(s)} />)}
          </ListCard>
        </Section>
      ))}
    </div>
  );
}
