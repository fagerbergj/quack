import { useId, type ReactNode } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { IconButton } from '../../ui/index.ts';

/** A bottom sheet on a phone, a centred panel on a wider screen; `actions` sit in its footer. */
export function Sheet({ title, onClose, children, actions }: { title: string; onClose: () => void; children: ReactNode; actions?: ReactNode }) {
  const id = useId();
  return (
    <Dialog labelledBy={id} onClose={onClose} className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-[24px] border-t border-line bg-surface text-ink shadow-lift outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[min(600px,92vw)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[24px] sm:border">
      <header className="flex items-center gap-2 py-2 pr-2 pl-4">
        <h2 id={id} className="m-0 min-w-0 flex-1 text-[17px] font-semibold [overflow-wrap:anywhere]">{title}</h2>
        <IconButton label="Close" onClick={onClose}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </IconButton>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4 text-[14px] leading-relaxed">{children}</div>
      {actions && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-4 pt-3 pb-[max(0.75rem,var(--safe-b))]">{actions}</div>}
    </Dialog>
  );
}
