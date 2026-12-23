import { useId, type KeyboardEvent, type ReactNode } from 'react';

const SEG_WRAP = 'inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-[10px] border border-line bg-soft/80 p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden';

/** Exclusive option switcher for compact inline form settings. */
export function Segmented<T extends string>({ label, value, options, onChange, className = '' }: {
  label: string; value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void; className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={`${SEG_WRAP} ${className}`.trim()}>
      {options.map(([v, text]) => {
        const active = value === v;
        return (
          <button
            key={v}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(v)}
            className={`focus-ring min-h-8 flex-none cursor-pointer rounded-[7px] border-0 px-2.5 py-1 text-[13px] transition focus-visible:outline-offset-[-2px] sm:min-h-[28px] ${active ? 'bg-surface font-semibold text-ink shadow-thumb' : 'bg-transparent font-medium text-ink-2 hover:text-ink'}`}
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

/** Standard icon-only funnel button for toggling a collapsible filter panel without crowding mobile toolbars. */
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
      className={`focus-ring relative inline-flex h-9 w-9 flex-none cursor-pointer items-center justify-center rounded-[10px] border transition sm:h-[34px] sm:w-[34px] ${highlighted ? 'border-accent bg-soft text-accent-ink' : 'border-line bg-surface text-ink-2 hover:bg-soft hover:text-ink'} ${className}`.trim()}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 5h18l-7 8.5V19l-4 2v-7.5L3 5z" />
      </svg>
      {activeCount > 0 && (
        <span className="absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold tabular-nums text-white">
          {activeCount}
        </span>
      )}
    </button>
  );
}
