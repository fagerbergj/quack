import { useId, useState } from 'react';
import { validateSecretWrite, type SecretRef, type SecretSource, type SecretWrite } from '@quack/sdk/config-schema';
import { Button } from '../ui/index.ts';
import { errMsg } from './api.ts';

type Props = {
  label: string;
  description?: string;
  required?: boolean;
  current?: SecretRef;
  disabled?: boolean;
  hideLabel?: boolean;
  /** Standalone save callback: shows an explicit Save button only when edited. */
  onSave?: (write: SecretWrite) => Promise<void>;
  /** Controlled draft callback used inside creation forms before persistence. */
  onChange?: (write: SecretWrite | undefined) => void;
};

const SOURCE_OPTIONS: ReadonlyArray<readonly [SecretSource, string]> = [
  ['stored', 'Stored'],
  ['env', 'Env var'],
  ['file', 'File'],
];

function initialText(current?: SecretRef): string {
  if (!current || current.source === 'stored') return '';
  return current.key;
}

function buildWrite(source: SecretSource, text: string): SecretWrite | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return source === 'stored' ? { source: 'stored', value: text } : { source, key: trimmed };
}

function placeholderFor(source: SecretSource, current?: SecretRef): string {
  if (source === 'env') return 'ENV_VAR_NAME';
  if (source === 'file') return '/run/secrets/key';
  if (current?.source === 'stored') return `${current.hint} (enter new value to replace)`;
  return 'Enter secret';
}

function isSecretDirty(source: SecretSource, text: string, current?: SecretRef): boolean {
  if (!current || source !== current.source || current.source === 'stored') return text.trim().length > 0;
  return text.trim() !== current.key;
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

function SecretPairedRow({
  id,
  label,
  hideLabel,
  source,
  text,
  current,
  disabled,
  busy,
  isDirty,
  onSourceChange,
  onTextChange,
  onClear,
}: {
  id: string;
  label: string;
  hideLabel: boolean;
  source: SecretSource;
  text: string;
  current?: SecretRef;
  disabled: boolean;
  busy: boolean;
  isDirty: boolean;
  onSourceChange: (next: SecretSource) => void;
  onTextChange: (next: string) => void;
  onClear: () => void;
}) {
  const isStored = source === 'stored';
  const showDot = Boolean(current && !isDirty && source === current.source && current.source !== 'stored');
  const locked = disabled || busy;
  return (
    <div className="flex min-w-0 flex-1 items-center overflow-hidden rounded-[10px] border border-line bg-soft transition focus-within:border-accent focus-within:bg-surface">
      <select
        aria-label={`${label} source`}
        value={source}
        disabled={locked}
        onChange={(e) => onSourceChange(e.target.value as SecretSource)}
        className="min-h-10 shrink-0 cursor-pointer border-0 border-r border-line bg-transparent px-2.5 text-xs font-medium text-ink-2 focus:outline-none disabled:cursor-default disabled:opacity-50 sm:min-h-[34px]"
      >
        {SOURCE_OPTIONS.map(([val, textLabel]) => (
          <option key={val} value={val}>{textLabel}</option>
        ))}
      </select>
      <input
        key={source}
        id={id}
        type={isStored ? 'password' : 'text'}
        aria-label={hideLabel ? label : undefined}
        autoComplete={isStored ? 'new-password' : 'off'}
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore
        data-lpignore="true"
        data-bwignore="true"
        value={text}
        disabled={locked}
        placeholder={placeholderFor(source, current)}
        onChange={(e) => onTextChange(e.target.value)}
        className={`min-h-10 min-w-0 flex-1 border-0 bg-transparent px-2.5 text-[14px] text-ink placeholder:text-muted focus:outline-none disabled:opacity-50 sm:min-h-[34px] sm:text-[13px] ${isStored ? '' : 'font-mono'}`}
      />
      {showDot && current && <SavedStatusDot current={current} />}
      {current && !disabled && (
        <button
          type="button"
          aria-label={`Clear ${label}`}
          title={`Clear ${label}`}
          disabled={busy}
          onClick={onClear}
          className="focus-ring grid size-8 flex-none cursor-pointer place-items-center border-0 bg-transparent text-sm text-muted hover:text-ink disabled:opacity-40"
        >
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

  const handleSourceChange = (next: SecretSource) => {
    const nextText = next === current?.source ? initialText(current) : '';
    setSource(next);
    setText(nextText);
    setError('');
    onChange?.(buildWrite(next, nextText));
  };

  const handleTextChange = (nextText: string) => {
    setText(nextText);
    setError('');
    onChange?.(buildWrite(source, nextText));
  };

  const handleSave = async () => {
    const payload = buildWrite(source, text);
    if (!onSave || !payload) return;
    const validationErr = validateSecretWrite(payload);
    if (validationErr) return setError(validationErr);
    setBusy(true);
    setError('');
    try {
      await onSave(payload);
      if (source === 'stored') setText('');
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async () => {
    setError('');
    if (!onSave) {
      setText('');
      onChange?.(null);
      return;
    }
    setBusy(true);
    try {
      await onSave(null);
      setText('');
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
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
        <SecretPairedRow
          id={id}
          label={label}
          hideLabel={hideLabel}
          source={source}
          text={text}
          current={current}
          disabled={disabled}
          busy={busy}
          isDirty={isDirty}
          onSourceChange={handleSourceChange}
          onTextChange={handleTextChange}
          onClear={() => void handleClear()}
        />
        {onSave && isDirty && (
          <Button size="sm" variant="primary" disabled={busy || disabled} onClick={() => void handleSave()}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        )}
      </div>
      {description && <p className="m-0 text-xs text-muted">{description}</p>}
      {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
    </div>
  );
}
