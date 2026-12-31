import { useState, type KeyboardEvent } from 'react';
import type { SessionDeliverable, SessionTicket } from './api.ts';
import { Modal, useAction } from './Housekeeping.tsx';
import { Button, Field } from './ui/index.ts';

const DELIVERABLES_MAX = 20;

export function GroupDialog({ current, existing, save, onClose }: {
  current?: string;
  existing: string[];
  save: (group: string | null) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(current ?? '');
  const { busy, error, go } = useAction(() => save(name.trim() || null), onClose);
  const clear = useAction(() => save(null), onClose);
  const disabled = busy || clear.busy;

  return (
    <Modal title="Move to group" onClose={onClose} onSubmit={go} action="Save" busy={disabled} error={error || clear.error}>
      <Field
        label="Group name"
        autoFocus
        value={name}
        maxLength={60}
        placeholder="e.g. Web UI"
        hint="Leave blank to remove from its group."
        onChange={(e) => setName(e.target.value)}
      />
      {existing.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-ink-2">Existing groups</span>
          <div className="flex flex-wrap gap-1.5">
            {existing.map((g) => (
              <button
                key={g}
                type="button"
                aria-pressed={name.trim() === g}
                onClick={() => setName(g)}
                className={`focus-ring cursor-pointer rounded-full border px-2.5 py-1 text-xs transition ${
                  name.trim() === g
                    ? 'border-link bg-link-bg font-semibold text-link'
                    : 'border-line bg-soft text-ink-2 hover:bg-canvas hover:text-ink'
                }`}
              >
                {g}
              </button>
            ))}
          </div>
        </div>
      )}
      {current && (
        <div>
          <Button variant="ghost" size="sm" disabled={disabled} onClick={clear.go}>
            Ungroup
          </Button>
        </div>
      )}
    </Modal>
  );
}

export function DeliverableStatusDot({ delivered }: { delivered: boolean }) {
  return (
    <span
      aria-label={delivered ? 'Delivered' : 'Pending'}
      className={`grid h-4 w-4 flex-none place-items-center rounded-full ${delivered ? 'bg-success-bg text-success' : 'border border-line-strong text-muted'}`}
    >
      {delivered && (
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
      )}
    </span>
  );
}

function DeliverableRows({ items, onRemove }: { items: SessionDeliverable[]; onRemove: (index: number) => void }) {
  if (!items.length) return null;
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {items.map((item, i) => (
        <li key={`${item.kind}-${i}`} className="flex items-center gap-2 rounded-lg border border-line bg-soft px-2.5 py-1.5 text-xs">
          <DeliverableStatusDot delivered={Boolean(item.deliveredAt)} />
          <span className="min-w-0 flex-1 truncate font-mono text-ink">{item.kind}</span>
          <span className="text-[11px] text-muted">{item.deliveredAt ? 'Delivered' : 'Pending'}</span>
          <button
            type="button"
            aria-label={`Remove ${item.kind}`}
            onClick={() => onRemove(i)}
            className="focus-ring grid h-6 w-6 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-surface hover:text-ink"
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}

function buildTicketPayload(ref: string, url: string): SessionTicket | null {
  const cleanRef = ref.trim();
  if (!cleanRef) return null;
  const cleanUrl = url.trim();
  return cleanUrl ? { ref: cleanRef, url: cleanUrl } : { ref: cleanRef };
}

export function TicketDeliverablesDialog({ ticket, expectedDeliverables, save, onClose }: {
  ticket?: SessionTicket;
  expectedDeliverables?: SessionDeliverable[];
  save: (patch: { ticket: SessionTicket | null; expectedDeliverables: SessionDeliverable[] | null }) => Promise<unknown>;
  onClose: () => void;
}) {
  const [ref, setRef] = useState(ticket?.ref ?? '');
  const [url, setUrl] = useState(ticket?.url ?? '');
  const [items, setItems] = useState<SessionDeliverable[]>(() => expectedDeliverables ?? []);
  const [draft, setDraft] = useState('');

  const addDraft = () => {
    const clean = draft.trim();
    if (!clean || items.length >= DELIVERABLES_MAX) return;
    setItems((prev) => [...prev, { kind: clean }]);
    setDraft('');
  };

  const onDraftKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && draft.trim()) {
      e.preventDefault();
      addDraft();
    }
  };

  const { busy, error, go } = useAction(() => {
    const cleanDraft = draft.trim();
    const finalItems = cleanDraft && items.length < DELIVERABLES_MAX ? [...items, { kind: cleanDraft }] : items;
    return save({
      ticket: buildTicketPayload(ref, url),
      expectedDeliverables: finalItems.length ? finalItems : null,
    });
  }, onClose);

  return (
    <Modal title="Ticket & deliverables" onClose={onClose} onSubmit={go} action="Save" busy={busy} error={error}>
      <Field
        label="Ticket reference"
        autoFocus
        value={ref}
        maxLength={160}
        placeholder="e.g. quack#2841"
        hint="Leave blank to unlink ticket."
        onChange={(e) => setRef(e.target.value)}
      />
      <Field
        label="Ticket URL (optional)"
        type="url"
        value={url}
        maxLength={500}
        placeholder="https://github.com/owner/repo/issues/123"
        onChange={(e) => setUrl(e.target.value)}
      />
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-ink-2">Expected deliverables</span>
        <DeliverableRows items={items} onRemove={(idx) => setItems((prev) => prev.filter((_, i) => i !== idx))} />
        <div className="flex items-end gap-2">
          <Field
            label="Add deliverable kind"
            wrapperClassName="min-w-0 flex-1"
            value={draft}
            maxLength={80}
            placeholder="e.g. github.pr"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onDraftKeyDown}
          />
          <Button
            variant="secondary"
            size="md"
            disabled={!draft.trim() || items.length >= DELIVERABLES_MAX}
            onClick={addDraft}
          >
            Add
          </Button>
        </div>
      </div>
    </Modal>
  );
}
