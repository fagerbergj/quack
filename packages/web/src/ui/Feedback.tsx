import { useEffect, useRef, type ReactNode } from 'react';

const ALERT_TONE = {
  danger: 'border-danger-line bg-danger-bg text-danger',
  warning: 'border-warning/30 bg-warning-bg text-warning',
  info: 'border-info/25 bg-info-bg text-info',
  success: 'border-success/25 bg-success-bg text-success',
} as const;

/** Inline status/error banner with Mallard tone tokens and optional trailing action or dismiss control. */
export function Alert({ tone = 'danger', action, onDismiss, className = '', children }: {
  tone?: keyof typeof ALERT_TONE; action?: ReactNode; onDismiss?: () => void; className?: string; children: ReactNode;
}) {
  return (
    <div role="alert" className={`flex items-start justify-between gap-2 rounded-2xl border px-3.5 py-2.5 text-[13px] ${ALERT_TONE[tone]} ${className}`.trim()}>
      <div className="min-w-0 flex-1">{children}</div>
      {(action || onDismiss) && (
        <div className="flex flex-none items-center gap-1.5">
          {action}
          {onDismiss && (
            <button type="button" aria-label="Dismiss" onClick={onDismiss} className="focus-ring grid h-11 w-11 cursor-pointer place-items-center rounded-lg border-0 bg-transparent text-current opacity-80 hover:opacity-100 sm:h-7 sm:w-7">
              ×
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Calm empty-state message; upgrades to a bordered card when detail copy or an action is provided. */
export function EmptyState({ title, detail, action, className = '' }: {
  title: string; detail?: string; action?: ReactNode; className?: string;
}) {
  if (!detail && !action) return <p className={`m-0 px-1 text-sm text-muted ${className}`.trim()}>{title}</p>;
  return (
    <div className={`flex flex-col items-start gap-2 rounded-[22px] border border-line bg-surface px-4 py-5 shadow-card ${className}`.trim()}>
      <p className="m-0 text-[14.5px] font-semibold text-ink">{title}</p>
      {detail && <p className="m-0 text-[13px] text-muted">{detail}</p>}
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}

const FIXED_POS = 'fixed bottom-[calc(64px+var(--safe-b))] left-1/2 z-40 max-w-[calc(100vw-2rem)] -translate-x-1/2 lg:bottom-8 lg:left-[calc(50%+9rem)]';

/** Status toast with an Undo action; focuses Undo on mount by default so deleted-row focus is never lost. */
export function UndoBanner({ message, actionLabel = 'Undo', onUndo, onDismiss, autoDismissMs = 8_000, autoFocus = true, inline = false, className = '' }: {
  message: string; actionLabel?: string; onUndo: () => void; onDismiss?: () => void; autoDismissMs?: number; autoFocus?: boolean; inline?: boolean; className?: string;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const dismissRef = useRef(onDismiss);
  useEffect(() => {
    dismissRef.current = onDismiss;
  }, [onDismiss]);
  useEffect(() => {
    if (autoFocus) button.current?.focus();
  }, [autoFocus]);
  const hasDismiss = Boolean(onDismiss);
  useEffect(() => {
    if (!hasDismiss || autoDismissMs <= 0) return;
    const id = setTimeout(() => dismissRef.current?.(), autoDismissMs);
    return () => clearTimeout(id);
  }, [hasDismiss, autoDismissMs]);
  const pos = inline ? 'w-fit max-w-full' : FIXED_POS;
  return (
    <div role="status" className={`${pos} flex items-center gap-2 rounded-2xl border border-line-strong bg-surface py-1 pr-1.5 pl-4 text-[13.5px] text-ink shadow-lift ${className}`.trim()}>
      <span className="truncate">{message}</span>
      <button
        ref={button}
        type="button"
        onClick={onUndo}
        className="focus-ring min-h-11 flex-none cursor-pointer rounded-lg border-0 bg-transparent px-3 font-semibold text-accent-ink hover:bg-soft"
      >
        {actionLabel}
      </button>
      {onDismiss && (
        <button
          type="button"
          aria-label="Dismiss"
          onClick={onDismiss}
          className="focus-ring grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-lg border-0 bg-transparent text-muted hover:bg-soft hover:text-ink sm:h-9 sm:w-9"
        >
          ×
        </button>
      )}
    </div>
  );
}
