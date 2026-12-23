import { useId, type ReactNode } from 'react';
import { Dialog } from '../../Dialog.tsx';

const btn = 'min-h-11 cursor-pointer rounded-full px-4 text-[14px] font-semibold disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink';
export const prim = `${btn} border-0 bg-ink text-on-ink hover:bg-ink-2`;
export const sec = `${btn} border border-line bg-surface text-ink hover:bg-soft`;

const close = 'grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-ink-2 hover:bg-soft focus-visible:outline-2 focus-visible:outline-accent-ink';

/** A bottom sheet on a phone, a centred panel on a wider screen; `actions` sit in its footer. */
export function Sheet({ title, onClose, children, actions }: { title: string; onClose: () => void; children: ReactNode; actions?: ReactNode }) {
  const id = useId();
  return (
    <Dialog labelledBy={id} onClose={onClose} className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-[20px] border-t border-line bg-canvas text-ink shadow-lift outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[min(600px,92vw)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[20px] sm:border">
      <header className="flex items-center gap-2 py-2 pr-2 pl-4">
        <h2 id={id} className="m-0 min-w-0 flex-1 text-[17px] font-semibold [overflow-wrap:anywhere]">{title}</h2>
        <button type="button" aria-label="Close" onClick={onClose} className={close}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4 text-[14px] leading-relaxed">{children}</div>
      {actions && <div className="flex justify-end gap-2 border-t border-line px-4 pt-3 pb-[max(0.75rem,var(--safe-b))]">{actions}</div>}
    </Dialog>
  );
}
