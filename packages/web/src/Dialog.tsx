import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
const SCRIM = 'fixed inset-0 z-40 bg-ink/25 backdrop-blur-[2px]';

type Props = {
  /** The accessible name, or the id of the heading that gives it. */
  label?: string;
  labelledBy?: string;
  onClose: () => void;
  /** The panel's own classes; it is the element with role="dialog". */
  className: string;
  /** The backdrop's classes; a click on it closes. */
  scrim?: string;
  children: ReactNode;
};

// The one modal: Escape or the backdrop closes it, Tab stays inside, and focus returns to whatever had it before it opened.
// Focus starts on an element marked data-autofocus, else one that autoFocus already focused, else the first control.
export function Dialog({ label, labelledBy, onClose, className, scrim = SCRIM, children }: Props) {
  const panel = useRef<HTMLElement>(null);
  // Read while rendering, before an autoFocus child takes focus on commit.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    const p = panel.current;
    if (p && !p.contains(document.activeElement)) (p.querySelector<HTMLElement>('[data-autofocus]') ?? p.querySelector<HTMLElement>(FOCUSABLE) ?? p).focus();
    return () => opener?.focus();
  }, [opener]);
  useEffect(() => {
    // When a focused control inside the dialog becomes disabled, browsers (and jsdom 31+) drop focus to body; catch Escape on the topmost modal.
    const onDocKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !panel.current || panel.current.contains(e.target as Node)) return;
      const open = document.querySelectorAll('[role="dialog"]');
      if (open[open.length - 1] === panel.current) onClose();
    };
    document.addEventListener('keydown', onDocKey);
    return () => document.removeEventListener('keydown', onDocKey);
  }, [onClose]);
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape') return (e.stopPropagation(), onClose());
    if (e.key !== 'Tab') return;
    const f = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled);
    const end = e.shiftKey ? f[0] : f.at(-1);
    if (!f.length || document.activeElement === end || !panel.current?.contains(document.activeElement)) {
      e.preventDefault();
      (e.shiftKey ? f.at(-1) : f[0])?.focus();
    }
  };
  // On body, so no fixed ancestor's stacking context can put the phone tab bar over it.
  return createPortal(
    <>
      <div aria-hidden="true" onClick={onClose} className={scrim} />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={label} aria-labelledby={labelledBy} tabIndex={-1} onKeyDown={keys} className={className}>
        {children}
      </section>
    </>,
    document.body,
  );
}

/** Reusable modal confirmation dialog backed by `Dialog`. */
export function ConfirmDialog({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false, busy = false, onConfirm, onCancel }: {
  title: string; message: ReactNode; confirmLabel?: string; cancelLabel?: string; danger?: boolean; busy?: boolean;
  onConfirm: () => void; onCancel: () => void;
}) {
  return (
    <Dialog label={title} onClose={onCancel} className="fixed top-1/2 left-1/2 z-50 w-[min(420px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-3xl border border-line bg-surface p-5 shadow-lift">
      <h2 className="m-0 text-base font-semibold text-ink">{title}</h2>
      <div className="mt-2 text-sm text-ink-2">{message}</div>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={busy} className="focus-ring min-h-10 cursor-pointer rounded-xl border border-line bg-surface px-3.5 text-[13px] font-medium text-ink-2 hover:bg-soft hover:text-ink disabled:opacity-50">
          {cancelLabel}
        </button>
        <button
          type="button"
          data-autofocus=""
          onClick={onConfirm}
          disabled={busy}
          className={`focus-ring min-h-10 cursor-pointer rounded-xl border px-3.5 text-[13px] font-semibold disabled:opacity-50 ${danger ? 'border-danger-line bg-danger-bg text-danger hover:bg-danger/15' : 'border-ink bg-ink text-on-ink hover:bg-ink-2'}`}
        >
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}
