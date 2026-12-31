import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import { getSessionModel, listModels, onSessionModelChange, setSessionModel, type ModelInfo, type SessionModel } from './api.ts';
import { errMsg } from './format.ts';
import { useLoad } from './useLoad.ts';

const NONE: { models: ModelInfo[]; defaultModel?: string } = { models: [] };
const shortName = (name: string) => name.slice(name.lastIndexOf('/') + 1);

/** The model's full name and context, for a tooltip and screen readers. */
export function modelDetail(name: string | undefined, models: ModelInfo[]) {
  if (!name) return 'none';
  const window = models.find((m) => m.name === name)?.contextWindow;
  return `${name}, ${window ? `${Math.round(window / 1024)}k` : 'unknown'} context`;
}

/** The select's options: each model by its short name, or its full name where two short names match; `current` is kept when the list lost it, so the select never shows another. */
export function modelOptions(models: ModelInfo[], current: string | undefined) {
  const names = models.map((m) => m.name);
  if (current && !names.includes(current)) names.unshift(current);
  const counts = Map.groupBy(names, shortName);
  return names.map((name) => ({ name, label: counts.get(shortName(name))!.length > 1 ? name : shortName(name) }));
}

// Where the shown model comes from: a pick that is still available, the Settings model, or the session's agent.
function sourceOf(now: SessionModel, runs: string, settingsModel: string | undefined) {
  if (now.model === runs) return 'this session\'s pick';
  return runs === settingsModel ? 'from Settings' : 'from its agent';
}

// The picker sits in the composer's form, where Enter on a focused control would send the draft.
export const keepDraft = (e: KeyboardEvent) => { if (e.key === 'Enter') e.preventDefault(); };

function mergeSessionModel(prev: SessionModel, next: SessionModel): SessionModel {
  const m = next.model !== undefined || next.resolvedModel !== undefined ? next : prev;
  const p = next.permissions !== undefined || next.resolvedPermissions !== undefined ? next : prev;
  return { model: m.model, resolvedModel: m.resolvedModel, permissions: p.permissions, resolvedPermissions: p.resolvedPermissions };
}

/** Shared session-row load + PATCH state for composer pickers (model and permissions). */
export function useSessionPick(sessionKey: string) {
  const { data: loaded } = useLoad(() => getSessionModel(sessionKey), [sessionKey], {});
  const [saved, setSaved] = useState<{ key: string; value: SessionModel } | null>(null);
  const [busy, setBusy] = useState<{ key: string; saving: boolean; error: string } | null>(null);
  useEffect(() => onSessionModelChange((key, value) => {
    if (key === sessionKey) setSaved((prev) => ({ key, value: prev?.key === key ? mergeSessionModel(prev.value, value) : value }));
  }), [sessionKey]);
  const save = (run: () => Promise<SessionModel>) => {
    setBusy({ key: sessionKey, saving: true, error: '' });
    run().then(
      (value) => {
        setSaved((prev) => ({ key: sessionKey, value: prev?.key === sessionKey ? mergeSessionModel(prev.value, value) : value }));
        setBusy((b) => (b?.key === sessionKey ? { key: sessionKey, saving: false, error: '' } : b));
      },
      (e) => setBusy((b) => (b?.key === sessionKey ? { key: sessionKey, saving: false, error: errMsg(e) } : b)),
    );
  };
  const same = busy?.key === sessionKey;
  const now = saved?.key === sessionKey ? mergeSessionModel(loaded, saved.value) : loaded;
  return { now, saving: same ? busy.saving : false, error: same ? busy.error : '', save };
}

function ModelSelect({ models, value, defaultModel, tip, saving, error, onChange }: {
  models: ModelInfo[]; value: string; defaultModel?: string; tip: string;
  saving?: boolean; error?: string; onChange: (next: string) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 items-center gap-1 text-[12px] leading-4 text-muted">
      <label htmlFor={id} className="flex-none">Model:</label>
      <span id={`${id}-detail`} className="sr-only">{tip}</span>
      <select id={id} value={value} disabled={saving} aria-busy={saving || undefined} onChange={(e) => onChange(e.target.value)} onKeyDown={keepDraft}
        title={tip} aria-describedby={`${id}-detail`} aria-invalid={error ? true : undefined}
        className={`focus-ring h-8 max-w-[11rem] min-w-0 cursor-pointer truncate rounded border-0 bg-transparent py-0 text-[12px] text-muted transition hover:text-ink disabled:cursor-default disabled:opacity-50 lg:h-7 ${error ? 'text-danger' : ''}`}>
        {modelOptions(models, value).map((o) => <option key={o.name} value={o.name} title={o.name === defaultModel ? 'Settings model; choosing it follows Settings again' : undefined}>{o.label}</option>)}
      </select>
    </div>
  );
}

/** Pre-session model selector for composers whose session does not exist yet; follows Settings until changed. */
export function DraftModelPicker({ value, onChange }: { value: string | null; onChange: (next: string | null) => void }) {
  const { data: list, error: loadError } = useLoad(listModels, [], NONE);
  const runs = value ?? list.defaultModel ?? list.models[0]?.name;
  if (loadError || !list.models.length || !runs) return null;
  const source = value && value !== list.defaultModel ? 'this session\'s pick' : 'from Settings';
  const detail = `Model for the next run: ${modelDetail(runs, list.models)}, ${source}`;
  return (
    <ModelSelect
      models={list.models}
      value={runs}
      defaultModel={list.defaultModel}
      tip={detail}
      onChange={(next) => onChange(next === list.defaultModel ? null : next)}
    />
  );
}

/** The session's model for its next run, in the composer; hidden until the model list and the session's model have loaded. */
export function ModelPicker({ sessionKey }: { sessionKey: string }) {
  const { data: list, error: loadError } = useLoad(listModels, [], NONE);
  const { now, saving, error, save } = useSessionPick(sessionKey);
  const runs = now.resolvedModel ?? now.model;
  // Until the session's model loads, the select would name its first option instead.
  if (loadError || !list.models.length || !runs) return null;
  const detail = `Model for the next run: ${modelDetail(runs, list.models)}, ${sourceOf(now, runs, list.defaultModel)}`;
  // Choosing the Settings model clears the pick, so the session follows Settings again.
  // shortcut: a session whose agent names its own model then runs that one; no shipped agent names one.
  const change = (next: string) => save(() => setSessionModel(sessionKey, next === list.defaultModel ? null : next));
  return <ModelSelect models={list.models} value={runs} defaultModel={list.defaultModel} tip={error || detail} saving={saving} error={error} onChange={change} />;
}
