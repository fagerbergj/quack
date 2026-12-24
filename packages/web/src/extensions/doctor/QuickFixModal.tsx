import { useEffect, useId, useMemo, useState, type SubmitEvent } from 'react';
import {
  validateConfigValue,
  validateSecretWrite,
  type ConfigFieldDef,
  type ConfigSnapshot,
  type ExtensionConfigView,
  type SecretRef,
  type SecretRegistryEntry,
  type SecretSource,
  type SecretWrite,
} from '@quack/sdk/config-schema';
import { Dialog } from '../../Dialog.tsx';
import { Button, Field, Select } from '../../ui/index.ts';
import { getDoctorConfig, patchDoctorExtensionConfig, patchDoctorSecret } from './api.ts';

export type QuickFixTarget =
  | { kind: 'extension'; extName: string; fieldKey: string; label: string; href: string; title: string }
  | { kind: 'secret'; label: string; href: string; title: string; hintText: string };

const EXT_FIELD_RE = /^#\/settings\/extensions\/([^/?#]+)\?field=([^&#]+)$/;
const SECRET_SOURCES: ReadonlyArray<readonly [SecretSource, string]> = [
  ['stored', 'Stored'],
  ['env', 'Env var'],
  ['file', 'File'],
];

const toErr = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Maps a Doctor settings CTA to an inline quick-fix target when backed by a single schema field or secret. */
export function parseQuickFixTarget(action: { label: string; href: string }, title: string, hintText = ''): QuickFixTarget | undefined {
  const m = EXT_FIELD_RE.exec(action.href);
  if (m) {
    return {
      kind: 'extension',
      extName: decodeURIComponent(m[1]!),
      fieldKey: decodeURIComponent(m[2]!),
      label: action.label,
      href: action.href,
      title,
    };
  }
  if (action.href === '#/settings/secrets') {
    return { kind: 'secret', label: action.label, href: action.href, title, hintText };
  }
  return undefined;
}

function initialTextValue(ext: ExtensionConfigView, def: ConfigFieldDef): string | boolean {
  const raw = ext.values[def.key] ?? def.default;
  if (def.kind === 'boolean') return Boolean(raw);
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw;
  return typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : JSON.stringify(raw);
}

function parseSimpleValue(def: ConfigFieldDef, raw: string | boolean): { value: unknown; error?: string } {
  if (def.kind === 'boolean') return { value: Boolean(raw) };
  const text = typeof raw === 'string' ? raw : '';
  if (!text.trim()) return { value: undefined };
  if (def.kind === 'number') {
    const num = Number(text);
    return Number.isFinite(num) ? { value: num } : { value: raw, error: `${def.label} must be a valid number` };
  }
  return { value: text };
}

function pickBestSecret(entries: readonly SecretRegistryEntry[], hintText: string): SecretRegistryEntry | undefined {
  if (entries.length === 0) return undefined;
  const words = hintText.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  let best = entries[0]!;
  let bestScore = -1;
  for (const entry of entries) {
    const hay = `${entry.scope} ${entry.key} ${entry.label} ${entry.usedBy}`.toLowerCase();
    const score = words.reduce((sum, w) => sum + (hay.includes(w) ? 1 : 0), 0);
    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}

function secretPlaceholder(source: SecretSource, current?: SecretRef): string {
  if (source === 'env') return 'ENV_VAR_NAME';
  if (source === 'file') return '/run/secrets/key';
  return current?.source === 'stored' ? `${current.hint} (enter new value to replace)` : 'Enter secret';
}

function buildSecretWrite(source: SecretSource, text: string): SecretWrite | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return source === 'stored' ? { source: 'stored', value: text } : { source, key: trimmed };
}

function QuickFixSecretInput({ label, description, required, current, disabled, onChange }: {
  label: string;
  description?: string;
  required?: boolean;
  current?: SecretRef;
  disabled: boolean;
  onChange: (write: SecretWrite | undefined) => void;
}) {
  const inputId = useId();
  const [source, setSource] = useState<SecretSource>(() => current?.source ?? 'stored');
  const [text, setText] = useState(() => (current && current.source !== 'stored' ? current.key : ''));
  const isStored = source === 'stored';

  const updateSource = (next: SecretSource) => {
    const nextText = next === current?.source && current.source !== 'stored' ? current.key : '';
    setSource(next);
    setText(nextText);
    onChange(buildSecretWrite(next, nextText));
  };

  const updateText = (next: string) => {
    setText(next);
    onChange(buildSecretWrite(source, next));
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={inputId} className="text-xs font-medium text-ink-2">
        {label}
        {required && <span className="ml-1 text-danger" aria-hidden="true">*</span>}
      </label>
      <div className="flex min-w-0 items-center overflow-hidden rounded-[10px] border border-line bg-soft transition focus-within:border-accent focus-within:bg-surface">
        <select
          aria-label={`${label} source`}
          value={source}
          disabled={disabled}
          onChange={(e) => updateSource(e.target.value as SecretSource)}
          className="min-h-10 shrink-0 cursor-pointer border-0 border-r border-line bg-transparent px-2.5 text-xs font-medium text-ink-2 focus:outline-none disabled:opacity-50 sm:min-h-[34px]"
        >
          {SECRET_SOURCES.map(([val, lbl]) => <option key={val} value={val}>{lbl}</option>)}
        </select>
        <input
          key={source}
          id={inputId}
          type={isStored ? 'password' : 'text'}
          autoComplete={isStored ? 'new-password' : 'off'}
          spellCheck={false}
          value={text}
          disabled={disabled}
          placeholder={secretPlaceholder(source, current)}
          onChange={(e) => updateText(e.target.value)}
          className={`min-h-10 min-w-0 flex-1 border-0 bg-transparent px-2.5 text-[14px] text-ink placeholder:text-muted focus:outline-none disabled:opacity-50 sm:min-h-[34px] sm:text-[13px] ${isStored ? '' : 'font-mono'}`}
        />
      </div>
      {description && <p className="m-0 text-xs text-muted">{description}</p>}
    </div>
  );
}

function QuickFixFieldInput({ def, value, onChange }: {
  def: ConfigFieldDef;
  value: string | boolean;
  onChange: (next: string | boolean) => void;
}) {
  const hint = [def.description, def.envVar].filter(Boolean).join(' · ') || undefined;
  const heading = def.required ? `${def.label} *` : def.label;
  if (def.kind === 'boolean') {
    return (
      <label className="flex min-h-9 cursor-pointer items-center gap-2 text-xs text-ink">
        <input type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} className="size-4 accent-accent" />
        <span className="font-medium">{heading}</span>
      </label>
    );
  }
  const strVal = typeof value === 'string' ? value : '';
  if (def.kind === 'select') {
    const opts = def.options ?? [];
    return (
      <Select label={heading} hint={hint} value={strVal} onChange={(e) => onChange(e.target.value)} className="w-full">
        {!def.required && <option value="">Default</option>}
        {opts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </Select>
    );
  }
  return (
    <Field
      label={heading}
      hint={hint}
      type={def.kind === 'url' ? 'url' : def.kind === 'number' ? 'number' : 'text'}
      value={strVal}
      placeholder={def.placeholder}
      onChange={(e) => onChange(e.target.value)}
      className={def.kind === 'url' ? 'w-full font-mono' : 'w-full'}
    />
  );
}

function useQuickFixConfig() {
  const [snapshot, setSnapshot] = useState<ConfigSnapshot>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    let active = true;
    void getDoctorConfig().then(
      (cfg) => { if (active) { setSnapshot(cfg); setLoadError(''); } },
      (err) => { if (active) setLoadError(toErr(err)); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  return { snapshot, loading, loadError };
}

function ModalFooter({ href, showSave, canSave, saving, onClose }: {
  href: string;
  showSave: boolean;
  canSave: boolean;
  saving: boolean;
  onClose: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
      <a href={href} onClick={onClose} className="focus-ring text-xs font-medium text-link no-underline hover:underline">
        Open full Settings →
      </a>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
        {showSave && (
          <Button type="submit" size="sm" variant="primary" disabled={saving || !canSave}>
            {saving ? 'Saving…' : 'Save & re-check'}
          </Button>
        )}
      </div>
    </div>
  );
}

function validateExtensionInput(def: ConfigFieldDef, isSecret: boolean, secretWrite: SecretWrite | undefined, fieldVal: string | boolean): {
  patch?: { values?: Record<string, unknown>; secrets?: Record<string, SecretWrite> };
  error?: string;
} {
  if (isSecret) {
    if (secretWrite === undefined) return { error: `Enter a value for ${def.label}.` };
    const err = validateSecretWrite(secretWrite);
    return err ? { error: err } : { patch: { secrets: { [def.key]: secretWrite } } };
  }
  const parsed = parseSimpleValue(def, fieldVal);
  if (parsed.error) return { error: parsed.error };
  const valErr = validateConfigValue(def, parsed.value);
  return valErr ? { error: valErr } : { patch: { values: { [def.key]: parsed.value ?? null } } };
}

function ExtensionQuickFixForm({ ext, def, href, onRecheck, onClose }: {
  ext: ExtensionConfigView;
  def: ConfigFieldDef;
  href: string;
  onRecheck: () => Promise<void>;
  onClose: () => void;
}) {
  const [secretWrite, setSecretWrite] = useState<SecretWrite | undefined>(undefined);
  const [fieldVal, setFieldVal] = useState<string | boolean>(() => initialTextValue(ext, def));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const isSecret = def.kind === 'secret';

  const onSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    const res = validateExtensionInput(def, isSecret, secretWrite, fieldVal);
    if (res.error || !res.patch) return setError(res.error ?? 'Invalid value');
    setError('');
    setSaving(true);
    try {
      await patchDoctorExtensionConfig(ext.name, res.patch);
      await onRecheck();
      onClose();
    } catch (err) {
      setError(toErr(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="flex flex-col gap-3">
      {isSecret ? (
        <QuickFixSecretInput label={def.label} description={def.description} required={def.required} current={ext.secrets[def.key]} disabled={saving} onChange={(w) => { setSecretWrite(w); setError(''); }} />
      ) : (
        <QuickFixFieldInput def={def} value={fieldVal} onChange={(next) => { setFieldVal(next); setError(''); }} />
      )}
      {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
      <ModalFooter href={href} showSave canSave={!isSecret || secretWrite !== undefined} saving={saving} onClose={onClose} />
    </form>
  );
}

function SecretQuickFixForm({ secrets, hintText, href, onRecheck, onClose }: {
  secrets: readonly SecretRegistryEntry[];
  hintText: string;
  href: string;
  onRecheck: () => Promise<void>;
  onClose: () => void;
}) {
  const defaultEntry = useMemo(() => pickBestSecret(secrets, hintText), [secrets, hintText]);
  const [selectedId, setSelectedId] = useState(() => (defaultEntry ? `${defaultEntry.scope}:${defaultEntry.key}` : ''));
  const [secretWrite, setSecretWrite] = useState<SecretWrite | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const entry = secrets.find((s) => `${s.scope}:${s.key}` === selectedId) ?? defaultEntry;
  if (!entry) {
    return (
      <div className="flex flex-col gap-3">
        <p className="m-0 text-xs text-muted">No secrets are configured yet. Add one in Settings.</p>
        <ModalFooter href={href} showSave={false} canSave={false} saving={false} onClose={onClose} />
      </div>
    );
  }

  const onSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    setError('');
    if (secretWrite === undefined) return setError(`Enter a value for ${entry.label}.`);
    const err = validateSecretWrite(secretWrite);
    if (err) return setError(err);
    setSaving(true);
    try {
      await patchDoctorSecret(entry.scope, entry.key, secretWrite);
      await onRecheck();
      onClose();
    } catch (err) {
      setError(toErr(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="flex flex-col gap-3">
      {secrets.length > 1 && (
        <Select
          label="Secret"
          value={`${entry.scope}:${entry.key}`}
          disabled={saving}
          onChange={(e) => { setSelectedId(e.target.value); setSecretWrite(undefined); setError(''); }}
          className="w-full"
        >
          {secrets.map((s) => (
            <option key={`${s.scope}:${s.key}`} value={`${s.scope}:${s.key}`}>
              {`${s.label} (${s.usedBy})`}
            </option>
          ))}
        </Select>
      )}
      <QuickFixSecretInput key={`${entry.scope}:${entry.key}`} label={entry.label} current={entry.ref} disabled={saving} onChange={(w) => { setSecretWrite(w); setError(''); }} />
      {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
      <ModalFooter href={href} showSave canSave={secretWrite !== undefined} saving={saving} onClose={onClose} />
    </form>
  );
}

function QuickFixBody({ target, snapshot, loading, loadError, onRecheck, onClose }: {
  target: QuickFixTarget;
  snapshot?: ConfigSnapshot;
  loading: boolean;
  loadError: string;
  onRecheck: () => Promise<void>;
  onClose: () => void;
}) {
  if (loading) return <p className="m-0 py-2 text-xs text-muted">Loading settings…</p>;
  if (loadError) {
    return (
      <div className="flex flex-col gap-3">
        <p role="alert" className="m-0 text-xs text-danger">{loadError}</p>
        <ModalFooter href={target.href} showSave={false} canSave={false} saving={false} onClose={onClose} />
      </div>
    );
  }
  if (target.kind === 'secret' && snapshot) {
    return <SecretQuickFixForm secrets={snapshot.secrets ?? []} hintText={target.hintText} href={target.href} onRecheck={onRecheck} onClose={onClose} />;
  }
  const ext = target.kind === 'extension' ? (snapshot?.extensions ?? []).find((e) => e.name === target.extName) : undefined;
  const field = target.kind === 'extension' ? ext?.schema.find((f) => f.key === target.fieldKey) : undefined;
  if (ext && field && field.kind !== 'string_list' && field.kind !== 'json') {
    return <ExtensionQuickFixForm ext={ext} def={field} href={target.href} onRecheck={onRecheck} onClose={onClose} />;
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-xs text-muted">This setting is best edited in full Settings.</p>
      <ModalFooter href={target.href} showSave={false} canSave={false} saving={false} onClose={onClose} />
    </div>
  );
}

/** Inline quick-fix dialog for updating a Doctor-flagged extension field or secret and re-running live probes. */
export function QuickFixModal({ target, onRecheck, onClose }: {
  target: QuickFixTarget;
  onRecheck: () => Promise<void>;
  onClose: () => void;
}) {
  const headingId = useId();
  const { snapshot, loading, loadError } = useQuickFixConfig();
  return (
    <Dialog
      labelledBy={headingId}
      onClose={onClose}
      className="fixed top-1/2 left-1/2 z-50 flex w-[calc(100vw-1.5rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-float"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id={headingId} className="m-0 font-sans text-[15px] font-semibold text-ink">{target.label}</h2>
        <p className="m-0 text-xs text-muted">{target.title}</p>
      </div>
      <QuickFixBody target={target} snapshot={snapshot} loading={loading} loadError={loadError} onRecheck={onRecheck} onClose={onClose} />
    </Dialog>
  );
}
