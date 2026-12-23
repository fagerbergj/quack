import { useState } from 'react';
import { Dialog } from '../Dialog.tsx';
import { Badge, Button, Card, EmptyState, ListCard, Section } from '../ui/index.ts';
import { errMsg, patchSecret, rotateMasterKey, type ConfigSnapshot, type SecretRef, type SecretRegistryEntry, type SecretWrite } from './api.ts';
import { SecretInput } from './SecretInput.tsx';

function formatSourceSummary(ref: SecretRef): { text: string; tone: 'neutral' | 'success' | 'warning' } {
  if (ref.source === 'stored') return { text: `Stored · ${ref.hint}`, tone: 'neutral' };
  if (ref.source === 'env') return { text: `Env · ${ref.key}`, tone: ref.resolved ? 'success' : 'warning' };
  return { text: `File · ${ref.key}`, tone: ref.resolved ? 'success' : 'warning' };
}

function sourceLabel(source: ConfigSnapshot['masterKey']['source']): string {
  if (source === 'file') return 'Key file';
  if (source === 'env') return 'Environment variable';
  return 'Auto-generated';
}

function SecretRegistryRow({
  entry,
  expanded,
  highlighted,
  onToggle,
  onSave,
}: {
  entry: SecretRegistryEntry;
  expanded: boolean;
  highlighted: boolean;
  onToggle: () => void;
  onSave: (write: SecretWrite) => Promise<void>;
}) {
  const summary = formatSourceSummary(entry.ref);
  const fieldKey = `secrets.${entry.scope}.${entry.key}`;
  return (
    <li data-field-key={fieldKey} className={`flex flex-col gap-3 px-4 py-3 ${highlighted ? 'ring-2 ring-accent/60' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[14px] font-medium text-ink">{entry.label}</span>
            <Badge tone="neutral">{entry.usedBy}</Badge>
            <Badge tone={summary.tone} className="font-mono text-[11px]">{summary.text}</Badge>
          </div>
          <p className="m-0 mt-0.5 font-mono text-[11.5px] text-muted">{entry.scope}/{entry.key}</p>
        </div>
        <Button size="sm" variant="secondary" onClick={onToggle}>
          {expanded ? 'Close' : 'Update'}
        </Button>
      </div>
      {expanded && (
        <div className="border-t border-line pt-3">
          <SecretInput label={entry.label} current={entry.ref} onSave={onSave} />
        </div>
      )}
    </li>
  );
}

type Props = {
  snapshot: ConfigSnapshot;
  highlightField?: string;
  onSnapshot: (next: ConfigSnapshot) => void;
};

export function SecretsSection({ snapshot, highlightField, onSnapshot }: Props) {
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const handleRotate = async () => {
    setRotating(true);
    setError('');
    setNotice('');
    try {
      const next = await rotateMasterKey();
      onSnapshot(next);
      setConfirmRotate(false);
      setNotice(`Master key rotated to version ${next.masterKey.keyVersion}.`);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setRotating(false);
    }
  };

  const handleSaveSecret = async (entry: SecretRegistryEntry, write: SecretWrite) => {
    setError('');
    setNotice('');
    const next = await patchSecret(entry.scope, entry.key, write);
    onSnapshot(next);
    setNotice(write === null ? `Cleared ${entry.label}.` : `Saved ${entry.label}.`);
  };

  const { masterKey, secrets } = snapshot;
  const canRotate = masterKey.source === 'auto';

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-sm text-danger">{error}</p>}
      {notice && <p role="status" className="m-0 rounded-xl bg-success-bg px-3.5 py-2.5 text-sm text-success">{notice}</p>}

      <Section title="Encryption key" label="Master encryption key">
        <Card
          data-field-key="secrets.masterKey"
          className={`flex flex-wrap items-center justify-between gap-3 ${highlightField === 'secrets.masterKey' ? 'ring-2 ring-accent/60' : ''}`}
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[14px] font-medium text-ink">{sourceLabel(masterKey.source)}</span>
              <Badge tone="neutral" className="font-mono">v{masterKey.keyVersion}</Badge>
            </div>
            <p className="m-0 mt-1 text-xs text-ink-2">
              Stored secrets are encrypted at rest and never returned in plaintext.
            </p>
            {!canRotate && (
              <p className="m-0 mt-1 text-xs text-muted">
                Keys supplied by an environment variable or key file are rotated externally.
              </p>
            )}
          </div>
          <Button size="sm" variant="secondary" disabled={rotating || !canRotate} onClick={() => setConfirmRotate(true)}>
            Rotate key
          </Button>
        </Card>
      </Section>

      <Section title="Configured secrets" label="Configured secrets">
        {secrets.length === 0 ? (
          <EmptyState
            title="No secrets configured"
            detail="Add an API key on a model provider or configure an extension to manage its credentials here."
          />
        ) : (
          <ListCard>
            {secrets.map((entry) => {
              const id = `${entry.scope}:${entry.key}`;
              const fieldKey = `secrets.${entry.scope}.${entry.key}`;
              const highlighted = highlightField === fieldKey;
              return (
                <SecretRegistryRow
                  key={id}
                  entry={entry}
                  expanded={expandedKey === id || highlighted}
                  highlighted={highlighted}
                  onToggle={() => setExpandedKey((cur) => (cur === id ? null : id))}
                  onSave={(write) => handleSaveSecret(entry, write)}
                />
              );
            })}
          </ListCard>
        )}
      </Section>

      {confirmRotate && (
        <Dialog
          labelledBy="rotate-key-title"
          onClose={() => { if (!rotating) setConfirmRotate(false); }}
          className="fixed top-1/2 left-1/2 z-50 flex w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-float"
        >
          <h3 id="rotate-key-title" className="m-0 text-[15px] font-semibold text-ink">Rotate master key?</h3>
          <p className="m-0 text-[13px] leading-relaxed text-ink-2">
            Generates a new master key and re-encrypts all stored secrets. Environment variable and file references are unchanged.
          </p>
          <div className="flex justify-end gap-2 pt-1">
            <Button size="sm" data-autofocus disabled={rotating} onClick={() => setConfirmRotate(false)}>Cancel</Button>
            <Button size="sm" variant="primary" disabled={rotating} onClick={() => void handleRotate()}>
              {rotating ? 'Rotating…' : 'Rotate key'}
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
