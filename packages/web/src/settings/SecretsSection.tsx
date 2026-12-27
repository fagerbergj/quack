import { useState } from 'react';
import { ConfirmDialog } from '../Dialog.tsx';
import { errMsg } from '../format.ts';
import { Alert, Badge, Button, Card, EmptyState, ListCard, Section } from '../ui/index.ts';
import { patchSecret, rotateMasterKey, type ConfigSnapshot, type SecretRegistryEntry, type SecretWrite } from './api.ts';
import { SecretInput, secretRefBadge } from './SecretInput.tsx';

const MASTER_KEY_LABEL: Record<ConfigSnapshot['masterKey']['source'], string> = {
  file: 'Key file',
  env: 'Environment variable',
  auto: 'Auto-generated',
};

export function SecretsSection({ snapshot, highlightField, onSnapshot }: {
  snapshot: ConfigSnapshot; highlightField?: string; onSnapshot: (next: ConfigSnapshot) => void;
}) {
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
    onSnapshot(await patchSecret(entry.scope, entry.key, write));
    setNotice(write === null ? `Cleared ${entry.label}.` : `Saved ${entry.label}.`);
  };

  const { masterKey, secrets } = snapshot;
  const canRotate = masterKey.source === 'auto';

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {error && <Alert>{error}</Alert>}
      {notice && <p role="status" className="m-0 rounded-xl bg-success-bg px-3.5 py-2.5 text-sm text-success">{notice}</p>}

      <Section title="Encryption key" label="Master encryption key">
        <Card data-field-key="secrets.masterKey" className={`flex flex-wrap items-center justify-between gap-3 ${highlightField === 'secrets.masterKey' ? 'ring-2 ring-accent/60' : ''}`}>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[14px] font-medium text-ink">{MASTER_KEY_LABEL[masterKey.source]}</span>
              <Badge tone="neutral" className="font-mono">v{masterKey.keyVersion}</Badge>
            </div>
            {!canRotate && <p className="m-0 mt-1 text-xs text-muted">Rotated externally (env or key file).</p>}
          </div>
          <Button size="sm" variant="secondary" disabled={rotating || !canRotate} onClick={() => setConfirmRotate(true)}>Rotate key</Button>
        </Card>
      </Section>

      <Section title="Configured secrets" label="Configured secrets">
        {secrets.length === 0 ? (
          <EmptyState title="No secrets configured" detail="Add an API key on a model provider or configure an extension to manage its credentials here." />
        ) : (
          <ListCard>
            {secrets.map((entry) => {
              const id = `${entry.scope}:${entry.key}`;
              const fieldKey = `secrets.${entry.scope}.${entry.key}`;
              const highlighted = highlightField === fieldKey;
              const expanded = expandedKey === id || highlighted;
              const summary = secretRefBadge(entry.ref);
              return (
                <li key={id} data-field-key={fieldKey} className={`flex flex-col gap-3 px-4 py-3 ${highlighted ? 'ring-2 ring-accent/60' : ''}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[14px] font-medium text-ink">{entry.label}</span>
                        <Badge tone="neutral">{entry.usedBy}</Badge>
                        <Badge tone={summary.tone} className="font-mono text-[11px]">{summary.text}</Badge>
                      </div>
                      <p className="m-0 mt-0.5 font-mono text-[11.5px] text-muted">{entry.scope}/{entry.key}</p>
                    </div>
                    <Button size="sm" variant="secondary" onClick={() => setExpandedKey((cur) => (cur === id ? null : id))}>
                      {expanded ? 'Close' : 'Update'}
                    </Button>
                  </div>
                  {expanded && (
                    <div className="border-t border-line pt-3">
                      <SecretInput label={entry.label} current={entry.ref} onSave={(w) => handleSaveSecret(entry, w)} />
                    </div>
                  )}
                </li>
              );
            })}
          </ListCard>
        )}
      </Section>

      {confirmRotate && (
        <ConfirmDialog
          title="Rotate master key?"
          message="Generates a new master key and re-encrypts all stored secrets. Environment variable and file references are unchanged."
          confirmLabel={rotating ? 'Rotating…' : 'Rotate key'}
          busy={rotating}
          onCancel={() => { if (!rotating) setConfirmRotate(false); }}
          onConfirm={() => void handleRotate()}
        />
      )}
    </div>
  );
}
