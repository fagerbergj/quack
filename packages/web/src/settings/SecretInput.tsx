import { useId, useState } from 'react';
import { validateSecretWrite, type SecretRef, type SecretSource, type SecretWrite } from '@quack/sdk/config-schema';
import { errMsg } from '../format.ts';
import { Button } from '../ui/index.ts';

type Props = {
  label: string; description?: string; required?: boolean; current?: SecretRef;
  disabled?: boolean; hideLabel?: boolean;
  onSave?: (write: SecretWrite) => Promise<void>;
  onChange?: (write: SecretWrite | undefined) => void;
};

const SOURCE_OPTIONS: ReadonlyArray<readonly [SecretSource, string]> = [['stored', 'Stored'], ['env', 'Env var'], ['file', 'File']];
const initialText = (current?: SecretRef) => (!current || current.source === 'stored' ? '' : current.key);
const buildWrite = (source: SecretSource, text: string): SecretWrite | undefined => {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return source === 'stored' ? { source: 'stored', value: text } : { source, key: trimmed };
};
const placeholderFor = (source: SecretSource, current?: SecretRef) =>
  source === 'env' ? 'ENV_VAR_NAME'
    : source === 'file' ? '/run/secrets/key'
      : current?.source === 'stored' ? `${current.hint} (enter new value to replace)` : 'Enter secret';
const isSecretDirty = (source: SecretSource, text: string, current?: SecretRef) =>
  (!current || source !== current.source || current.source === 'stored') ? text.trim().length > 0 : text.trim() !== current.key;

/** Formats a SecretRef badge label and tone (shared by SecretsSection and ProvidersSection). */
export function secretRefBadge(ref?: SecretRef, emptyLabel = 'No secret'): { text: string; tone: 'neutral' | 'success' | 'warning' } {
  if (!ref) return { text: emptyLabel, tone: 'neutral' };
  if (ref.source === 'stored') return { text: `Stored ${ref.hint}`, tone: 'neutral' };
  const prefix = ref.source === 'env' ? 'Env' : 'File';
  return { text: `${prefix}: ${ref.key}`, tone: ref.resolved ? 'success' : 'warning' };
}

function SavedStatusDot({ current }: { current: SecretRef }) {
  if (current.source === 'stored') return null;
  const ok = current.resolved;
  const text = current.source === 'env' ? (ok ? 'Set' : 'Missing') : (ok ? 'Found' : 'Missing');
  return (
    <span className="inline-flex flex-none items-center gap-1.5 pr-2.5 text-[11.5px] font-medium text-ink-2">
      <span className={`inline-block size-2 rounded-full ${ok ? 'bg-success' : 'bg-warning'}`} aria-hidden="true" />
      <span>{text}</span>
    </span>
  );
}

function SecretPairedBox({ id, label, hideLabel, source, text, current, disabled, busy, isDirty, onSourceChange, onTextChange, onClear }: {
  id: string; label: string; hideLabel: boolean; source: SecretSource; text: string; current?: SecretRef;
  disabled: boolean; busy: boolean; isDirty: boolean;
  onSourceChange: (next: SecretSource) => void; onTextChange: (next: string) => void; onClear: () => void;
}) {
  const isStored = source === 'stored';
  const showDot = Boolean(current && !isDirty && source === current.source && current.source !== 'stored');
  const locked = disabled || busy;
  return (
    <div className="focus-ring flex min-h-11 min-w-0 flex-1 items-center overflow-hidden rounded-[10px] border border-line bg-soft transition focus-within:border-accent focus-within:bg-surface sm:min-h-[34px]">
      <select aria-label={`${label} source`} value={source} disabled={locked} onChange={(e) => onSourceChange(e.target.value as SecretSource)} className="focus-ring min-h-11 shrink-0 cursor-pointer border-0 border-r border-line bg-transparent px-2.5 text-xs font-medium text-ink-2 focus-visible:outline-offset-[-2px] disabled:cursor-default disabled:opacity-50 sm:min-h-[34px]">
        {SOURCE_OPTIONS.map(([val, textLabel]) => <option key={val} value={val}>{textLabel}</option>)}
      </select>
      <input
        key={source} id={id} type={isStored ? 'password' : 'text'} aria-label={hideLabel ? label : undefined}
        autoComplete={isStored ? 'new-password' : 'off'} autoCorrect="off" autoCapitalize="off" spellCheck={false}
        data-1p-ignore data-lpignore="true" data-bwignore="true" value={text} disabled={locked}
        placeholder={placeholderFor(source, current)} onChange={(e) => onTextChange(e.target.value)}
        className={`min-h-11 min-w-0 flex-1 border-0 bg-transparent px-2.5 text-[14px] text-ink placeholder:text-muted focus:outline-none disabled:opacity-50 sm:min-h-[34px] sm:text-[13px] ${isStored ? '' : 'font-mono'}`}
      />
      {showDot && current && <SavedStatusDot current={current} />}
      {current && !disabled && (
        <button type="button" aria-label={`Clear ${label}`} title={`Clear ${label}`} disabled={busy} onClick={onClear} className="focus-ring grid h-11 w-11 flex-none cursor-pointer place-items-center border-0 bg-transparent text-sm text-muted hover:text-ink focus-visible:outline-offset-[-2px] disabled:opacity-40 sm:h-8 sm:w-8">
          ×
        </button>
      )}
    </div>
  );
}

/** Write-only paired secret row: `[ Source ▾ | Value / key ]` with explicit Save only on edit. */
export function SecretInput({ label, description, required, current, disabled = false, hideLabel = false, onSave, onChange }: Props) {
  const id = useId();
  const [source, setSource] = useState<SecretSource>(() => current?.source ?? 'stored');
  const [text, setText] = useState<string>(() => initialText(current));
  const [prevRef, setPrevRef] = useState<SecretRef | undefined>(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (current !== prevRef) {
    setPrevRef(current);
    setSource(current?.source ?? 'stored');
    setText(initialText(current));
    setError('');
  }

  const isDirty = isSecretDirty(source, text, current);

  const setField = (nextSource: SecretSource, nextText: string) => {
    setSource(nextSource);
    setText(nextText);
    setError('');
    onChange?.(buildWrite(nextSource, nextText));
  };

  const runPersist = async (payload: SecretWrite, clearAfter: boolean) => {
    if (!onSave) return;
    setBusy(true);
    setError('');
    try {
      await onSave(payload);
      if (clearAfter) setText('');
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSave = () => {
    const payload = buildWrite(source, text);
    if (!onSave || !payload) return;
    const validationErr = validateSecretWrite(payload);
    if (validationErr) return setError(validationErr);
    void runPersist(payload, source === 'stored');
  };

  const handleClear = () => {
    setError('');
    if (!onSave) { setText(''); onChange?.(null); return; }
    void runPersist(null, true);
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      {!hideLabel && (
        <label htmlFor={id} className="text-xs font-medium text-ink-2">
          {label}
          {required && <span className="ml-1 text-danger" aria-hidden="true">*</span>}
        </label>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
        <SecretPairedBox
          id={id} label={label} hideLabel={hideLabel} source={source} text={text} current={current}
          disabled={disabled} busy={busy} isDirty={isDirty}
          onSourceChange={(next) => setField(next, next === current?.source ? initialText(current) : '')}
          onTextChange={(next) => setField(source, next)} onClear={handleClear}
        />
        {onSave && isDirty && (
          <Button size="sm" variant="primary" disabled={disabled || busy} onClick={handleSave}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        )}
      </div>
      {description && <p className="m-0 text-xs text-muted">{description}</p>}
      {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
    </div>
  );
}
