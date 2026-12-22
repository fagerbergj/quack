import type { ReactNode } from 'react';

const SEG_WRAP = 'inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-[11px] border border-line bg-soft p-[3px]';

/** Exclusive option switcher using a pressed button group. */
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
            className={`focus-ring min-h-9 flex-none cursor-pointer rounded-[8px] border-0 px-3 py-1.5 text-[13px] transition sm:min-h-[28px] ${active ? 'bg-surface font-semibold text-ink shadow-thumb' : 'bg-transparent font-medium text-ink-2 hover:text-ink'}`}
          >
            {text}
          </button>
        );
      })}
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
      className={`focus-ring min-h-11 cursor-pointer rounded-[10px] border px-3 text-[13px] font-medium transition sm:min-h-[34px] ${active ? 'border-accent bg-soft font-semibold text-accent-ink' : 'border-line bg-surface text-ink-2 hover:bg-soft hover:text-ink'} ${className}`.trim()}
    >
      {children}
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
        <span className="absolute -top-1 -right-1 grid min-w-4 h-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold tabular-nums text-white">
          {activeCount}
        </span>
      )}
    </button>
  );
}
