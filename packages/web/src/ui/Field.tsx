import { useLayoutEffect, useRef, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';

const CONTROL = 'focus-ring rounded-[10px] border border-line bg-soft px-3 py-1.5 text-[14px] text-ink transition focus:border-accent focus:bg-surface sm:text-[13px]';
const CONTROL_SIZE = 'min-h-11 sm:min-h-[34px]';
const COMPACT_SIZE = 'h-8 rounded-lg px-2 text-xs';
const LABEL_WRAP = 'flex flex-col gap-1 text-xs font-medium text-ink-2';

function Labeled({ label, hint, className = '', children }: { label?: string; hint?: string; className?: string; children: ReactNode }) {
  if (!label) return <>{children}</>;
  return (
    <label className={`${LABEL_WRAP} ${className}`.trim()}>
      <span>{label}</span>
      {children}
      {hint && <span className="font-normal text-muted">{hint}</span>}
    </label>
  );
}

/** Single-line text or numeric input with optional label wrapper and Mallard focus styling. */
export function Field({ label, hint, wrapperClassName = '', className = '', ...rest }: {
  label?: string; hint?: string; wrapperClassName?: string;
} & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <Labeled label={label} hint={hint} className={wrapperClassName}>
      <input {...rest} className={`${CONTROL} ${CONTROL_SIZE} ${className}`.trim()} />
    </Labeled>
  );
}

/** Dropdown select with optional label wrapper and compact inline variant. */
export function Select({ label, hint, compact = false, wrapperClassName = '', className = '', ...rest }: {
  label?: string; hint?: string; compact?: boolean; wrapperClassName?: string;
} & SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <Labeled label={label} hint={hint} className={wrapperClassName}>
      <select {...rest} className={`${CONTROL} ${compact ? COMPACT_SIZE : CONTROL_SIZE} ${className}`.trim()} />
    </Labeled>
  );
}

/** Multi-line textarea that auto-grows via `.field-grow` and uses `.focus-ring`. */
export function Textarea({ label, hint, grow = true, wrapperClassName = '', className = '', ...rest }: {
  label?: string; hint?: string; grow?: boolean; wrapperClassName?: string;
} & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <Labeled label={label} hint={hint} className={wrapperClassName}>
      <textarea {...rest} className={`${CONTROL} ${grow ? 'field-grow' : ''} min-h-20 py-2 ${className}`.trim()} />
    </Labeled>
  );
}

/** Checkbox supporting checked, unchecked, and synchronous indeterminate (`mixed`) states. */
export function TriStateCheckbox({ id, checked, mixed = false, disabled, label, onChange, className = 'size-4' }: {
  id?: string;
  checked: boolean;
  mixed?: boolean;
  disabled?: boolean;
  label: string;
  onChange: () => void;
  className?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  // Set synchronously in commit so the DOM never paints unchecked before indeterminate or races MutationObserver.
  useLayoutEffect(() => {
    if (ref.current) ref.current.indeterminate = mixed;
  }, [mixed]);
  return (
    <input
      ref={ref}
      id={id}
      type="checkbox"
      checked={mixed ? false : checked}
      aria-checked={mixed ? 'mixed' : undefined}
      disabled={disabled}
      onChange={onChange}
      aria-label={label}
      className={`flex-none cursor-pointer accent-accent disabled:cursor-default disabled:opacity-40 ${className}`.trim()}
    />
  );
}
