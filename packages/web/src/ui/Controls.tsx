import { useId, type KeyboardEvent, type ReactNode } from 'react';

const SEG_WRAP = 'inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-[10px] border border-line bg-soft/80 p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden';

/** Exclusive option switcher for compact inline form settings. */
export function Segmented<T extends string>({ label, value, options, onChange, disabled = false, className = '' }: {
  label: string; value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void; disabled?: boolean; className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={`${SEG_WRAP} ${disabled ? 'opacity-60' : ''} ${className}`.trim()}>
      {options.map(([v, text]) => {
        const active = value === v;
        return (
          <button
            key={v}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onChange(v)}
            className={`focus-ring min-h-8 flex-none cursor-pointer rounded-[7px] border-0 px-2.5 py-1 text-[13px] transition focus-visible:outline-offset-[-2px] disabled:cursor-default sm:min-h-[28px] ${active ? 'bg-surface font-semibold text-ink shadow-thumb' : 'bg-transparent font-medium text-ink-2 hover:text-ink disabled:hover:text-ink-2'}`}
          >
            {text}
          </button>
        );
      })}
    </div>
  );
}

/** Crisp Mallard underline tab strip with keyboard navigation and optional right-aligned trailing action. */
export function TabBar<T extends string>({ label, value, options, onChange, trailing, className = '' }: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, ReactNode]>;
  onChange: (v: T) => void;
  trailing?: ReactNode;
  className?: string;
}) {
  const baseId = useId();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = options.findIndex(([v]) => v === value);
    if (idx < 0 || options.length < 2) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % options.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + options.length) % options.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = options.length - 1;
    if (nextIdx < 0) return;
    e.preventDefault();
    onChange(options[nextIdx]![0]);
    document.getElementById(`${baseId}-${nextIdx}`)?.focus();
  };

  return (
    <div className={`flex items-end justify-between gap-2 border-b border-line ${className}`.trim()}>
      <div
        role="tablist"
        aria-label={label}
        onKeyDown={onKeyDown}
        className="-mb-px flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {options.map(([v, text], i) => {
          const active = value === v;
          return (
            <button
              key={v}
              id={`${baseId}-${i}`}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => onChange(v)}
              className={`focus-ring inline-flex min-h-10 flex-none cursor-pointer items-center gap-1.5 whitespace-nowrap border-0 border-b-2 bg-transparent px-3 py-2 text-[13.5px] transition focus-visible:outline-offset-[-2px] sm:min-h-9 sm:text-[13px] ${active ? 'border-accent font-semibold text-ink' : 'border-transparent font-medium text-muted hover:text-ink'}`}
            >
              {text}
            </button>
          );
        })}
      </div>
      {trailing && <div className="flex flex-none items-center gap-1.5 pb-1.5">{trailing}</div>}
    </div>
  );
}

/** Pressable filter or option toggle chip with Mallard active accent styling. */
export function ToggleChip({ active, onToggle, className = '', children }: {
  active: boolean; onToggle: () => void; className?: string; children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onToggle}
      className={`focus-ring min-h-10 cursor-pointer rounded-[10px] border px-3 text-[13px] font-medium transition sm:min-h-[32px] ${active ? 'border-accent bg-soft font-semibold text-accent-ink' : 'border-line bg-surface text-ink-2 hover:bg-soft hover:text-ink'} ${className}`.trim()}
    >
      {children}
    </button>
  );
}

/** Removable pill summarizing an active non-default filter when the filter panel is collapsed. */
export function FilterChip({ label, onRemove, className = '' }: {
  label: string; onRemove: () => void; className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={`Remove filter: ${label}`}
      onClick={onRemove}
      className={`focus-ring inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-full border border-accent/40 bg-soft px-2.5 text-xs font-medium text-accent-ink transition hover:border-accent sm:min-h-7 ${className}`.trim()}
    >
      <span>{label}</span>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
        <path d="M6 6l12 12M18 6L6 18" />
      </svg>
    </button>
  );
}

/** Standard circular icon-only funnel button matching SearchFilter for toggling a collapsible filter panel. */
export function FilterButton({ open, activeCount = 0, onToggle, label = 'Filter', className = '' }: {
  open: boolean; activeCount?: number; onToggle: () => void; label?: string; className?: string;
}) {
  const highlighted = open || activeCount > 0;
  return (
    <button
      type="button"
      aria-label={activeCount > 0 ? `${label} (${activeCount} active)` : label}
      aria-expanded={open}
      title={label}
      onClick={onToggle}
      className={`focus-ring relative inline-flex h-10 w-10 flex-none cursor-pointer items-center justify-center rounded-full border transition sm:h-[36px] sm:w-[36px] ${highlighted ? 'border-accent/50 bg-soft text-accent-ink' : 'border-transparent bg-transparent text-ink-2 hover:bg-soft hover:text-ink'} ${className}`.trim()}
    >
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 5h18l-7 8.5V19l-4 2v-7.5L3 5z" />
      </svg>
      {activeCount > 0 && (
        <span className="absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold tabular-nums text-surface">
          {activeCount}
        </span>
      )}
    </button>
  );
}

/** Pill search bar matching Artifacts/Sessions SearchFilter; uses an icon-only submit button when explicit submit is enabled. */
export function SearchBar({
  label,
  placeholder,
  value,
  onChange,
  onClear,
  showClear = Boolean(value),
  submitMode = false,
  submitting = false,
  submitDisabled = false,
  submitLabel = 'Search',
  className = '',
}: {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  onClear?: () => void;
  showClear?: boolean;
  submitMode?: boolean;
  submitting?: boolean;
  submitDisabled?: boolean;
  submitLabel?: string;
  className?: string;
}) {
  return (
    <div className={`focus-ring flex h-10 min-w-0 flex-1 items-center gap-2 rounded-full bg-soft px-3.5 text-sm text-muted focus-within:bg-surface sm:h-[36px] ${className}`.trim()}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none">
        <circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" />
      </svg>
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder ?? label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-0 flex-1 border-0 bg-transparent text-[14px] text-ink outline-none placeholder:text-muted sm:text-[13.5px] [&::-webkit-search-cancel-button]:hidden"
      />
      {showClear && onClear && (
        <button
          type="button"
          aria-label="Clear search"
          title="Clear search"
          onClick={onClear}
          className="focus-ring grid size-7 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-surface hover:text-ink"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      )}
      {submitMode && value.trim() && (
        <button
          type="submit"
          aria-label={submitting ? 'Searching…' : submitLabel}
          title={submitting ? 'Searching…' : submitLabel}
          disabled={submitting || submitDisabled}
          className="focus-ring -mr-1.5 grid size-7 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink text-on-ink transition hover:bg-ink-2 disabled:opacity-50"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </button>
      )}
    </div>
  );
}

/** Accessible Mallard toggle switch (`role="switch"`) replacing raw native checkboxes for on/off settings. */
export function Switch({ checked, onChange, label, id, disabled = false, className = '' }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  id?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`focus-ring relative inline-flex h-6 w-10 flex-none cursor-pointer items-center rounded-full border-0 p-0.5 transition after:absolute after:-inset-2.5 after:content-[''] disabled:cursor-default disabled:opacity-50 sm:after:inset-0 ${checked ? 'bg-accent' : 'bg-line-strong'} ${className}`.trim()}
    >
      <span
        aria-hidden="true"
        className={`block h-5 w-5 rounded-full bg-surface shadow-thumb transition-transform ${checked ? 'translate-x-4' : 'translate-x-0'}`}
      />
    </button>
  );
}

/** Standard setting row pairing a label (and optional short hint) with a right-aligned Mallard Switch. */
export function SwitchRow({ label, hint, checked, onChange, disabled = false, className = '' }: {
  label: ReactNode;
  hint?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  return (
    <div className={`flex min-h-11 items-center justify-between gap-3 py-1.5 ${className}`.trim()}>
      <label htmlFor={id} className={`min-w-0 flex-1 ${disabled ? 'cursor-default opacity-60' : 'cursor-pointer'}`}>
        <span className="block text-[13.5px] font-medium text-ink">{label}</span>
        {hint && <span className="block text-xs text-muted">{hint}</span>}
      </label>
      <Switch id={id} checked={checked} onChange={onChange} disabled={disabled} />
    </div>
  );
}
