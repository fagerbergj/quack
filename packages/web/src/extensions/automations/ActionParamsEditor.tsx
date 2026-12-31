import { useState } from 'react';
import { Button, Field, Select, Textarea } from '../../ui/index.ts';
import type { CatalogAction } from './api.ts';

export type ActionParamMap = Record<string, string | number | boolean>;
export type ActionParamDraft = Record<string, string>;

const BOOLEAN_PARAMS = new Set(['dryRun']);
const NUMERIC_PARAMS = new Set(['maxActiveDays', 'number']);
const WIDE_PARAMS = new Set(['prompt', 'excludeRepos', 'repo']);
const NUM_RE = /^-?\d+(?:\.\d+)?$/;

const PARAM_PLACEHOLDERS: Record<string, string> = {
  skill: 'test-audit',
  sessionPrefix: 'test-audit',
  branchPrefix: 'quack/test-audit',
  titlePrefix: 'Test Audit',
  prompt: 'Optional extra instructions',
  repo: 'owner/repo, owner/other',
  excludeRepos: 'owner/repo1, owner/repo2',
  maxActiveDays: '30',
  agent: 'quack',
};

/** Converts an existing typed params map into string form values without comma-splitting. */
export function paramsToDraft(params?: ActionParamMap): ActionParamDraft {
  const out: ActionParamDraft = {};
  for (const [k, v] of Object.entries(params ?? {})) out[k] = String(v);
  return out;
}

/** Formats params as newline-delimited `key=value` lines so commas inside values stay intact. */
export const paramsToLines = (params?: ActionParamMap): string =>
  params ? Object.entries(params).map(([k, v]) => `${k}=${String(v)}`).join('\n') : '';

function coerceParamValue(key: string, raw: string, prior?: string | number | boolean): string | number | boolean {
  if (BOOLEAN_PARAMS.has(key) || typeof prior === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  }
  if ((NUMERIC_PARAMS.has(key) || typeof prior === 'number') && NUM_RE.test(raw)) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

/** Serializes structured param fields, omitting blanks and coercing known boolean/numeric fields. */
export function serializeActionParams(draft: ActionParamDraft, prior?: ActionParamMap): ActionParamMap | undefined {
  const out: ActionParamMap = {};
  for (const [k, raw] of Object.entries(draft)) {
    const key = k.trim();
    const val = raw.trim();
    if (!key || !val) continue;
    out[key] = coerceParamValue(key, val, prior?.[key]);
  }
  return Object.keys(out).length ? out : undefined;
}

/** Parses newline-delimited `key=value` lines while preserving commas in parameter values. */
export function parseParamLines(raw: string, prior?: ActionParamMap): ActionParamMap | undefined {
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return undefined;
  const out: ActionParamMap = {};
  for (const line of lines) {
    const eq = line.indexOf('=');
    const [k, v] = eq > 0 ? [line.slice(0, eq).trim(), line.slice(eq + 1).trim()] : ['', ''];
    if (!k || !v) throw new Error(`Invalid param "${line}"; expected key=value`);
    out[k] = coerceParamValue(k, v, prior?.[k]);
  }
  return out;
}

/** Resolves editor state into a typed ActionParamMap using structured fields when catalog params exist. */
export const resolveEditorParams = (
  action: CatalogAction | undefined,
  draft: ActionParamDraft,
  fallbackText: string,
  prior?: ActionParamMap,
): ActionParamMap | undefined => (action?.params.length ? serializeActionParams(draft, prior) : parseParamLines(fallbackText, prior));

function ParamField({ name, value, onChange }: { name: string; value: string; onChange: (v: string) => void }) {
  if (BOOLEAN_PARAMS.has(name)) {
    return (
      <Select label={name} value={value} onChange={(e) => onChange(e.target.value)} className="font-mono">
        <option value="">Default (false)</option>
        <option value="true">true</option>
        <option value="false">false</option>
      </Select>
    );
  }
  return (
    <Field
      label={name}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={PARAM_PLACEHOLDERS[name] ?? ''}
      wrapperClassName={WIDE_PARAMS.has(name) ? 'sm:col-span-2' : ''}
      className="font-mono"
    />
  );
}

function CustomParamAdder({ onAdd }: { onAdd: (key: string, value: string) => void }) {
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState('');
  const [val, setVal] = useState('');
  if (!open) {
    return (
      <div>
        <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>+ Custom parameter</Button>
      </div>
    );
  }
  const add = () => {
    const k = key.trim();
    if (!k) return;
    onAdd(k, val);
    setKey('');
    setVal('');
    setOpen(false);
  };
  return (
    <div className="grid grid-cols-1 gap-2 rounded-xl border border-line bg-soft/60 p-2.5 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
      <Field label="Parameter name" value={key} onChange={(e) => setKey(e.target.value)} placeholder="key" className="font-mono" />
      <Field label="Value" value={val} onChange={(e) => setVal(e.target.value)} placeholder="value" className="font-mono" />
      <div className="flex gap-1.5">
        <Button variant="secondary" size="sm" onClick={add} disabled={!key.trim()}>Add</Button>
        <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </div>
  );
}

/** Structured per-parameter editor for catalog actions with a newline-delimited fallback for unknown actions. */
export function ActionParamsEditor({ action, draft, fallbackText, onDraftChange, onFallbackChange }: {
  action?: CatalogAction;
  draft: ActionParamDraft;
  fallbackText: string;
  onDraftChange: (next: ActionParamDraft) => void;
  onFallbackChange: (next: string) => void;
}) {
  if (!action?.params.length) {
    return (
      <Textarea
        label="Parameters (one key=value per line)"
        value={fallbackText}
        onChange={(e) => onFallbackChange(e.target.value)}
        rows={3}
        placeholder="key=value"
        className="font-mono"
      />
    );
  }
  const keys = [...action.params, ...Object.keys(draft).filter((k) => !action.params.includes(k))];
  const setParam = (k: string, v: string) => onDraftChange({ ...draft, [k]: v });
  return (
    <div className="flex flex-col gap-2.5">
      {action.description && <p className="m-0 text-xs text-muted">{action.description}</p>}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {keys.map((k) => <ParamField key={k} name={k} value={draft[k] ?? ''} onChange={(v) => setParam(k, v)} />)}
      </div>
      <CustomParamAdder onAdd={setParam} />
    </div>
  );
}
