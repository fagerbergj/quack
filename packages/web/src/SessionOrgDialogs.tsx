import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import {
  getTriageSettings,
  updateTriageSettings,
  type SessionDeliverable,
  type SessionTicket,
} from './api.ts';
import { Dialog } from './Dialog.tsx';
import { errMsg } from './format.ts';
import { Modal, useAction } from './Housekeeping.tsx';
import { titleOf } from './kinds.ts';
import { age, type Row } from './sessions.ts';
import { isDeliverableResolved } from './sessionTree.ts';
import { Alert, Badge, Button, Field, Switch, TriStateCheckbox } from './ui/index.ts';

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
      {items.map((item, i) => {
        const done = isDeliverableResolved(item);
        return (
          <li key={`${item.kind}-${item.ref ?? i}`} className="flex items-center gap-2 rounded-lg border border-line bg-soft px-2.5 py-1.5 text-xs">
            <DeliverableStatusDot delivered={done} />
            <span className="min-w-0 flex-1 truncate font-mono text-ink">{item.ref ?? item.kind}</span>
            <span className="text-[11px] text-muted">{item.status ?? (done ? 'Delivered' : 'Pending')}</span>
            <button
              type="button"
              aria-label={`Remove ${item.ref ?? item.kind}`}
              onClick={() => onRemove(i)}
              className="focus-ring grid h-6 w-6 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-surface hover:text-ink"
            >
              ×
            </button>
          </li>
        );
      })}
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

function OrganizeRowsSection({ rows, now, onApply, onClose }: {
  rows: Row[];
  now: number;
  onApply: (keys: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(rows.map((r) => r.key)));
  const toggle = (key: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const keys = rows.map((r) => r.key).filter((k) => selected.has(k));
  const { busy, error, go } = useAction(() => (keys.length ? onApply(keys) : Promise.resolve()), onClose);

  return (
    <section className="flex flex-col gap-2.5 border-t border-line pt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="m-0 font-sans text-sm font-semibold text-ink">Organize now</h3>
        {rows.length > 0 && (
          <button
            type="button"
            onClick={() => setSelected(keys.length === rows.length ? new Set() : new Set(rows.map((r) => r.key)))}
            className="focus-ring flex-none cursor-pointer rounded border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-accent-ink hover:bg-soft"
          >
            {keys.length === rows.length ? 'Select none' : 'Select all'}
          </button>
        )}
      </div>
      <p className="m-0 text-xs text-muted">
        {rows.length > 0
          ? 'Archive finished uncategorized or stale threads in place (pinned and routine threads are protected).'
          : 'No uncategorized or stale threads need cleanup right now.'}
      </p>
      {rows.length > 0 && (
        <>
          <ul className="m-0 flex max-h-48 list-none flex-col gap-1 overflow-y-auto p-0">
            {rows.map((r) => {
              const title = titleOf(r);
              return (
                <li key={r.key}>
                  <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-line bg-soft/60 px-2.5 py-1.5 text-[13px] hover:bg-soft">
                    <TriStateCheckbox checked={selected.has(r.key)} label={title} onChange={() => toggle(r.key)} className="size-4 flex-none" />
                    <span className="min-w-0 flex-1 truncate font-medium text-ink">{title}</span>
                    <time dateTime={r.lastActivity} className="flex-none text-xs tabular-nums text-muted">{age(r.lastActivity, now)}</time>
                  </label>
                </li>
              );
            })}
          </ul>
          {error && <Alert>{error}</Alert>}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" size="sm" onClick={onClose}>Close</Button>
            <Button variant="primary" size="sm" disabled={busy || keys.length === 0} onClick={go}>
              {keys.length ? `Archive ${keys.length}` : 'Organize now'}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

/** In-place Inbox Triage modal: deterministic rules status, opt-in AI triage switch, and manual Organize now cleanup. */
export function TriageDialog({ rows, now, aiTriage, onAiTriageChange, onApply, onClose }: {
  rows: Row[];
  now: number;
  aiTriage: boolean;
  onAiTriageChange: (enabled: boolean) => void;
  onApply: (keys: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const titleId = useId();
  const [checked, setChecked] = useState(aiTriage);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [triageErr, setTriageErr] = useState('');

  useEffect(() => {
    let alive = true;
    void getTriageSettings().then(
      (res) => {
        if (!alive) return;
        setChecked(res.aiTriage);
        onAiTriageChange(res.aiTriage);
        setLoading(false);
      },
      () => {
        if (alive) setLoading(false);
      },
    );
    return () => { alive = false; };
  }, [onAiTriageChange]);

  const toggleAi = (next: boolean) => {
    setSaving(true);
    setTriageErr('');
    void updateTriageSettings({ aiTriage: next }).then(
      (res) => {
        setChecked(res.aiTriage);
        onAiTriageChange(res.aiTriage);
        setSaving(false);
      },
      (err) => {
        setTriageErr(errMsg(err));
        setSaving(false);
      },
    );
  };

  return (
    <Dialog
      labelledBy={titleId}
      onClose={onClose}
      className="fixed inset-x-3 top-1/2 z-50 mx-auto max-h-[85dvh] max-w-lg -translate-y-1/2 overflow-y-auto rounded-[24px] border border-line bg-surface p-5 shadow-lift"
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id={titleId} className="wordmark m-0 text-[19px] leading-tight text-ink">Organize and triage</h2>
            <p className="m-0 mt-1 text-xs text-muted">Labels apply in place. Your chat stays open.</p>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="focus-ring grid h-8 w-8 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-lg leading-none text-muted hover:bg-soft hover:text-ink"
          >
            ×
          </button>
        </div>

        <section className="flex flex-col gap-1.5 border-t border-line pt-4">
          <div className="flex items-center gap-2">
            <h3 className="m-0 font-sans text-sm font-semibold text-ink">Deterministic rules</h3>
            <Badge tone="accent">Always on</Badge>
          </div>
          <p className="m-0 text-xs leading-relaxed text-muted">
            Automatically labels sessions from keys, GitHub webhooks, PR tools, and delivered artifacts with no model involved.
          </p>
        </section>

        <section className="flex flex-col gap-2 border-t border-line pt-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h3 className="m-0 font-sans text-sm font-semibold text-ink">AI triage suggestions</h3>
              <p className="m-0 mt-1 text-xs leading-relaxed text-muted">
                Suggests labels for chats after deterministic rules run. Off by default.
              </p>
            </div>
            <Switch
              label="AI triage suggestions"
              checked={checked}
              disabled={loading || saving}
              onChange={toggleAi}
            />
          </div>
          <p className="m-0 text-xs text-muted">
            {checked ? 'On. Suggestions appear as a dashed strip in the session header.' : 'Currently off. No AI label suggestions are shown.'}
          </p>
          {triageErr && <Alert>{triageErr}</Alert>}
        </section>

        <OrganizeRowsSection rows={rows} now={now} onApply={onApply} onClose={onClose} />
      </div>
    </Dialog>
  );
}
