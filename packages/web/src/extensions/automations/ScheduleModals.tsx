import { useState } from 'react';
import { listTargets, type AgentSummary, type WorkflowSummary } from '../../api.ts';
import { errMsg } from '../../format.ts';
import { Modal, useAction } from '../../Housekeeping.tsx';
import { Alert, Field, Segmented, Select, SwitchRow, Textarea } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import {
  ActionParamsEditor,
  paramsToDraft,
  paramsToLines,
  resolveEditorParams,
  type ActionParamDraft,
  type ActionParamMap,
} from './ActionParamsEditor.tsx';
import {
  getTriggerCatalog,
  runAutomationNow,
  upsertAutomation,
  type AutomationInput,
  type AutomationItem,
  type CatalogAction,
  type RunNowResult,
  type TriggerCatalog,
} from './api.ts';
import { parseMatchFilters, parseMaxRounds } from './trigger-graph.ts';

const DEFAULT_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const NO_TARGETS: { agents: AgentSummary[]; workflows: WorkflowSummary[]; targets: string[] } = { agents: [], workflows: [], targets: [] };
const NO_CATALOG: TriggerCatalog = { events: [], actions: [] };

const parseTrust = (v: string): 'public' | 'private' | undefined => (v === 'public' || v === 'private' ? v : undefined);
const parseWhenBusy = (v: string): 'queue' | 'steer' | 'drop' | undefined => (v === 'queue' || v === 'steer' || v === 'drop' ? v : undefined);
const targetValueOf = (s: AutomationItem): string => (s.action ? `action:${s.action}` : s.workflow ? `workflow:${s.workflow}` : s.agent ? `agent:${s.agent}` : '');

function useScheduleOptions() {
  const { data, error: loadError } = useLoad(listTargets, [], NO_TARGETS);
  const { data: catalog } = useLoad(getTriggerCatalog, [], NO_CATALOG);
  const [agents, workflows] = [data.agents.map((a) => a.name), data.workflows.map((w) => w.name)];
  const firstTarget = [agents[0] && `agent:${agents[0]}`, workflows[0] && `workflow:${workflows[0]}`, catalog.actions[0] && `action:${catalog.actions[0].id}`].find(Boolean) ?? '';
  return { agents, workflows, catalog, firstTarget, loadError };
}

type BasePayloadArgs = {
  mode: 'time' | 'event';
  target: string;
  sessionKey: string;
  title: string;
  trust: string;
  whenBusy: string;
  input: string;
  action?: CatalogAction;
  paramDraft: ActionParamDraft;
  paramFallback: string;
  priorParams?: ActionParamMap;
};

function buildTargetBase(args: BasePayloadArgs): AutomationInput {
  const name = args.target.slice(args.target.indexOf(':') + 1);
  const trust = parseTrust(args.trust);
  const title = args.title.trim() || undefined;
  if (args.target.startsWith('action:')) {
    const params = resolveEditorParams(args.action, args.paramDraft, args.paramFallback, args.priorParams);
    return { action: name, ...(params && { params }), ...(trust && { trust }), ...(title && { title }) };
  }
  const target = args.target.startsWith('workflow:') ? { workflow: name } : { agent: name };
  const fallbackKey = args.mode === 'event' ? 'event:{{eventId}}' : `schedule:${name.replace(/[^\w.-]+/g, '-')}-{time}`;
  const whenBusy = parseWhenBusy(args.whenBusy);
  return {
    ...target,
    ...(trust && { trust }),
    ...(title && { title }),
    ...(whenBusy && { whenBusy }),
    sessionKey: args.sessionKey.trim() || fallbackKey,
    input: args.input.trim(),
  };
}

function validateScheduleFields(mode: 'time' | 'event', target: string, isAction: boolean, cron: string, hasTimes: boolean, eventName: string, input: string): string {
  if (!target) return 'Wait for targets to finish loading before creating an automation.';
  if (mode === 'time' && !hasTimes && !cron.trim()) return 'Enter a cron expression.';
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
        <Field label="Cron expression" value={cron} onChange={(e) => onCron(e.target.value)} placeholder="0 8 * * *" />
        <Field label="Time zone" value={tz} onChange={(e) => onTz(e.target.value)} placeholder="UTC" />
      </div>
    );
  }
  const matchedEvent = catalog.events.find((e) => e.type === eventName.trim());
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div>
        <Field label="Event name" list="quack-event-catalog" value={eventName} onChange={(e) => onEventName(e.target.value)} placeholder="github.issue.labeled" />
        {catalog.events.length > 0 && <datalist id="quack-event-catalog">{catalog.events.map((ev) => <option key={ev.type} value={ev.type}>{ev.description}</option>)}</datalist>}
      </div>
      <Field label="Match filters (key=value, key!=value)" value={matchText} onChange={(e) => onMatchText(e.target.value)} placeholder="label=quack:implement" />
      <Field label="Max rounds (optional)" value={maxRounds} onChange={(e) => onMaxRounds(e.target.value)} placeholder="e.g. 3" />
      {matchedEvent && matchedEvent.fields.length > 0 && (
        <div className="flex flex-col justify-center gap-0.5 text-[12px] text-muted sm:col-span-2">
          <span>{matchedEvent.description}</span>
          <span className="font-mono text-[11.5px] text-ink-2 [overflow-wrap:anywhere]">Fields: {matchedEvent.fields.join(', ')}</span>
        </div>
      )}
    </div>
  );
}

function TargetSelect({ target, firstTarget, loadError, agents, workflows, actions, onChange, allowCurrent }: {
  target: string; firstTarget: string; loadError: string; agents: string[]; workflows: string[]; actions: TriggerCatalog['actions'];
  onChange: (v: string) => void; allowCurrent?: boolean;
}) {
  const known = new Set([
    ...agents.map((a) => `agent:${a}`),
    ...workflows.map((w) => `workflow:${w}`),
    ...actions.map((a) => `action:${a.id}`),
  ]);
  const missingCurrent = allowCurrent && target && !known.has(target);
  const disabled = !firstTarget && !missingCurrent;
  return (
    <Select label="Target" value={target} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
      {disabled && <option value="">{loadError ? 'Targets unavailable' : 'Loading targets…'}</option>}
      {missingCurrent && <option value={target}>{target.slice(target.indexOf(':') + 1)}</option>}
      {agents.length > 0 && <optgroup label="Agents">{agents.map((a) => <option key={`agent:${a}`} value={`agent:${a}`}>{a}</option>)}</optgroup>}
      {workflows.length > 0 && <optgroup label="Workflows">{workflows.map((w) => <option key={`workflow:${w}`} value={`workflow:${w}`}>{w}</option>)}</optgroup>}
      {actions.length > 0 && <optgroup label="Actions">{actions.map((a) => <option key={`action:${a.id}`} value={`action:${a.id}`}>{a.id}</option>)}</optgroup>}
    </Select>
  );
}

function TargetBodyFields({ isAction, selectedAction, paramDraft, paramFallback, onDraftChange, onFallbackChange, sessionKey, onSessionKey, sessionPlaceholder, whenBusy, onWhenBusy, input, onInput }: {
  isAction: boolean; selectedAction?: CatalogAction; paramDraft: ActionParamDraft; paramFallback: string;
  onDraftChange: (v: ActionParamDraft) => void; onFallbackChange: (v: string) => void;
  sessionKey: string; onSessionKey: (v: string) => void; sessionPlaceholder: string;
  whenBusy?: string; onWhenBusy?: (v: string) => void; input: string; onInput: (v: string) => void;
}) {
  if (isAction) {
    return <ActionParamsEditor action={selectedAction} draft={paramDraft} fallbackText={paramFallback} onDraftChange={onDraftChange} onFallbackChange={onFallbackChange} />;
  }
  return (
    <>
      {onWhenBusy ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Session key (optional)" value={sessionKey} onChange={(e) => onSessionKey(e.target.value)} placeholder={sessionPlaceholder} />
          <Select label="When busy" value={whenBusy ?? ''} onChange={(e) => onWhenBusy(e.target.value)}>
            <option value="">Default (queue)</option>
            <option value="queue">Queue</option>
            <option value="steer">Steer</option>
            <option value="drop">Drop</option>
          </Select>
        </div>
      ) : (
        <Field label="Session key (optional)" value={sessionKey} onChange={(e) => onSessionKey(e.target.value)} placeholder={sessionPlaceholder} />
      )}
      <Textarea label="Input" value={input} onChange={(e) => onInput(e.target.value)} rows={3} placeholder="Prompt or JSON input for each run" />
    </>
  );
}

export function NewAutomationModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const { agents, workflows, catalog, firstTarget, loadError } = useScheduleOptions();
  const [mode, setMode] = useState<'time' | 'event'>('time');
  const [pickedTarget, setPickedTarget] = useState('');
  const target = pickedTarget || firstTarget;
  const isAction = target.startsWith('action:');
  const selectedAction = isAction ? catalog.actions.find((a) => `action:${a.id}` === target) : undefined;
  const [cron, setCron] = useState('0 8 * * *');
  const [tz, setTz] = useState(DEFAULT_TZ);
  const [eventName, setEventName] = useState('github.issue.labeled');
  const [matchText, setMatchText] = useState('label=quack:implement');
  const [maxRounds, setMaxRounds] = useState('');
  const [trust, setTrust] = useState('');
  const [sessionKey, setSessionKey] = useState('');
  const [input, setInput] = useState('');
  const [paramDraft, setParamDraft] = useState<ActionParamDraft>({});
  const [paramFallback, setParamFallback] = useState('');
  const [validationError, setValidationError] = useState('');

  const { busy, error: submitError, go } = useAction(async () => {
    const base = buildTargetBase({ mode, target, sessionKey, title: '', trust, whenBusy: '', input, action: selectedAction, paramDraft, paramFallback });
    const payload: AutomationInput = mode === 'event'
      ? (() => {
        const { match, notMatch } = parseMatchFilters(matchText);
        const rounds = parseMaxRounds(maxRounds);
        return { ...base, on: { event: eventName.trim(), ...(match && { match }), ...(notMatch && { notMatch }), ...(rounds && { when: { maxRounds: rounds } }) } };
      })()
      : { ...base, cron: cron.trim(), ...(tz.trim() && { tz: tz.trim() }) };
    await upsertAutomation(`ui-${crypto.randomUUID().slice(0, 8)}`, payload);
  }, onCreated);

  const submit = () => {
    const msg = validateScheduleFields(mode, target, isAction, cron, false, eventName, input);
    setValidationError(msg);
    if (!msg) go();
  };
  const error = validationError || submitError || (loadError ? `Could not load targets: ${loadError}` : '');

  return (
    <Modal title="New automation" onClose={onClose} onSubmit={submit} action="Create" busy={busy} error={error}>
      <div className="flex max-h-[65vh] flex-col gap-3 overflow-y-auto pr-0.5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-ink-2">Trigger type</span>
            <Segmented label="Trigger type" value={mode} options={[['time', 'Time'], ['event', 'Event']]} onChange={setMode} />
          </div>
          <Select label="Trust tier" value={trust} onChange={(e) => setTrust(e.target.value)}>
            <option value="">Inherit event / default</option>
            <option value="public">Public (no personal MCPs)</option>
            <option value="private">Private (all MCPs)</option>
          </Select>
        </div>
        <TargetSelect target={target} firstTarget={firstTarget} loadError={loadError} agents={agents} workflows={workflows} actions={catalog.actions} onChange={setPickedTarget} />
        <TriggerScheduleFields mode={mode} cron={cron} tz={tz} eventName={eventName} matchText={matchText} maxRounds={maxRounds} catalog={catalog} onCron={setCron} onTz={setTz} onEventName={setEventName} onMatchText={setMatchText} onMaxRounds={setMaxRounds} />
        <TargetBodyFields
          isAction={isAction}
          selectedAction={selectedAction}
          paramDraft={paramDraft}
          paramFallback={paramFallback}
          onDraftChange={setParamDraft}
          onFallbackChange={setParamFallback}
          sessionKey={sessionKey}
          onSessionKey={setSessionKey}
          sessionPlaceholder={mode === 'event' ? 'impl:{{fullRepo}}#{{number}}' : 'Auto: new session each run'}
          input={input}
          onInput={setInput}
        />
      </div>
    </Modal>
  );
}

type ScheduleEditDraft = {
  target: string; cron: string; tz: string; title: string; trust: string; whenBusy: string;
  sessionKey: string; input: string; paramDraft: ActionParamDraft; paramFallback: string;
};

const initialEditDraft = (item: AutomationItem): ScheduleEditDraft => ({
  target: targetValueOf(item),
  cron: item.cron ?? '',
  tz: item.tz ?? '',
  title: item.title ?? '',
  trust: item.trust ?? '',
  whenBusy: item.whenBusy ?? '',
  sessionKey: item.sessionKey ?? '',
  input: item.input ?? '',
  paramDraft: paramsToDraft(item.params),
  paramFallback: paramsToLines(item.params),
});

function buildEditedSchedulePayload(item: AutomationItem, d: ScheduleEditDraft, selectedAction: CatalogAction | undefined, hasTimes: boolean): AutomationInput {
  const base = buildTargetBase({
    mode: 'time',
    target: d.target,
    sessionKey: d.sessionKey,
    title: d.title,
    trust: d.trust,
    whenBusy: d.whenBusy,
    input: d.input,
    action: selectedAction,
    paramDraft: d.paramDraft,
    paramFallback: d.paramFallback,
    priorParams: item.params,
  });
  const timing: Partial<AutomationInput> = hasTimes ? { times: item.times } : { cron: d.cron.trim(), ...(d.tz.trim() && { tz: d.tz.trim() }) };
  return { ...(item.enabled !== undefined && { enabled: item.enabled }), ...(item.deadline && { deadline: item.deadline }), ...base, ...timing };
}

export function ScheduleEditModal({ item, onClose, onSaved }: { item: AutomationItem; onClose: () => void; onSaved: () => void }) {
  const { agents, workflows, catalog, firstTarget, loadError } = useScheduleOptions();
  const hasTimes = !item.cron && Boolean(item.times?.length);
  const [draft, setDraft] = useState<ScheduleEditDraft>(() => initialEditDraft(item));
  const [validationError, setValidationError] = useState('');
  const set = <K extends keyof ScheduleEditDraft>(k: K, v: ScheduleEditDraft[K]) => setDraft((prev) => ({ ...prev, [k]: v }));

  const isAction = draft.target.startsWith('action:');
  const selectedAction = isAction ? catalog.actions.find((a) => `action:${a.id}` === draft.target) : undefined;
  const { busy, error: submitError, go } = useAction(
    async () => upsertAutomation(item.id, buildEditedSchedulePayload(item, draft, selectedAction, hasTimes)),
    onSaved,
  );

  const submit = () => {
    const msg = validateScheduleFields('time', draft.target, isAction, draft.cron, hasTimes, '', draft.input);
    setValidationError(msg);
    if (!msg) go();
  };
  const error = validationError || submitError || (loadError ? `Could not load targets: ${loadError}` : '');

  return (
    <Modal title="Edit schedule" onClose={onClose} onSubmit={submit} action={busy ? 'Saving…' : 'Save'} busy={busy} error={error}>
      <div className="flex max-h-[65vh] flex-col gap-3 overflow-y-auto pr-0.5">
        <p className="m-0 font-mono text-xs text-muted">{item.id}</p>
        <TargetSelect target={draft.target} firstTarget={firstTarget} loadError={loadError} agents={agents} workflows={workflows} actions={catalog.actions} onChange={(v) => set('target', v)} allowCurrent />
        {!hasTimes && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Cron expression" value={draft.cron} onChange={(e) => set('cron', e.target.value)} placeholder="0 8 * * *" />
            <Field label="Time zone" value={draft.tz} onChange={(e) => set('tz', e.target.value)} placeholder="UTC" />
          </div>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Title (optional)" value={draft.title} onChange={(e) => set('title', e.target.value)} placeholder="Display title" />
          <Select label="Trust tier" value={draft.trust} onChange={(e) => set('trust', e.target.value)}>
            <option value="">Default</option>
            <option value="public">Public (no personal MCPs)</option>
            <option value="private">Private (all MCPs)</option>
          </Select>
        </div>
        <TargetBodyFields
          isAction={isAction}
          selectedAction={selectedAction}
          paramDraft={draft.paramDraft}
          paramFallback={draft.paramFallback}
          onDraftChange={(v) => set('paramDraft', v)}
          onFallbackChange={(v) => set('paramFallback', v)}
          sessionKey={draft.sessionKey}
          onSessionKey={(v) => set('sessionKey', v)}
          sessionPlaceholder="Auto: new session each run"
          whenBusy={draft.whenBusy}
          onWhenBusy={(v) => set('whenBusy', v)}
          input={draft.input}
          onInput={(v) => set('input', v)}
        />
      </div>
    </Modal>
  );
}

export function RunNowModal({ item, onClose, onCompleted }: { item: AutomationItem; onClose: () => void; onCompleted: () => void }) {
  const isFanout = item.action === 'github.fanout_repos';
  const { data: catalog } = useLoad(() => (isFanout ? Promise.resolve(NO_CATALOG) : getTriggerCatalog()), [isFanout], NO_CATALOG);
  const catalogAction = catalog.actions.find((a) => a.id === item.action);

  const [repo, setRepo] = useState('');
  const [dryRun, setDryRun] = useState(false);
  const [paramDraft, setParamDraft] = useState<ActionParamDraft>(() => paramsToDraft(item.params));
  const [paramFallback, setParamFallback] = useState(() => paramsToLines(item.params));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<RunNowResult>();

  const submit = async () => {
    setError('');
    setResult(undefined);
    let overrides: ActionParamMap | undefined;
    try {
      overrides = isFanout
        ? { ...(repo.trim() && { repo: repo.trim() }), ...(dryRun && { dryRun: true }) }
        : resolveEditorParams(catalogAction, paramDraft, paramFallback, item.params);
    } catch (err) {
      return setError(errMsg(err));
    }
    setBusy(true);
    try {
      const res = await runAutomationNow(item.id, overrides);
      setResult(res);
      onCompleted();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Run now" onClose={onClose} onSubmit={() => void submit()} action={busy ? 'Running…' : 'Run now'} busy={busy} error={error}>
      <div className="flex max-h-[65vh] flex-col gap-3 overflow-y-auto pr-0.5">
        <div className="flex flex-col gap-0.5">
          <span className="text-[13.5px] font-semibold text-ink">{item.title || item.id}</span>
          <span className="font-mono text-xs text-muted">{item.action}</span>
        </div>
        {isFanout ? (
          <>
            <Field label="Repo (optional)" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/repo (or comma-separated)" className="font-mono" />
            <SwitchRow label="Dry run" hint="Evaluate filters without dispatching sessions" checked={dryRun} onChange={setDryRun} />
          </>
        ) : (
          <ActionParamsEditor action={catalogAction} draft={paramDraft} fallbackText={paramFallback} onDraftChange={setParamDraft} onFallbackChange={setParamFallback} />
        )}
        {result && (
          <Alert tone={result.ok ? 'success' : 'danger'}>
            {result.detail || (result.ok ? 'Action completed.' : 'Action failed.')}
          </Alert>
        )}
      </div>
    </Modal>
  );
}
