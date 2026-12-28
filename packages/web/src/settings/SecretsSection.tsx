import { useState } from 'react';
import { ConfirmDialog } from '../Dialog.tsx';
import { errMsg } from '../format.ts';
import { Alert, Button, Card, EmptyState, IconTile, ListCard, Section, StatusMark, StatusStrip } from '../ui/index.ts';
import { patchSecret, rotateMasterKey, type ConfigSnapshot, type SecretRegistryEntry, type SecretWrite } from './api.ts';
import { SecretInput, secretRefBadge } from './SecretInput.tsx';

const MASTER_KEY_LABEL: Record<ConfigSnapshot['masterKey']['source'], string> = {
  file: 'Key file',
  env: 'Environment variable',
  auto: 'Auto-generated',
};

function KeyIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="15" r="4" />
      <path d="M10.85 12.15L19 4m-2 2l2 2m-4 0l2 2" />
    </svg>
  );
}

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
      {notice && <StatusStrip tone="success" message={notice} />}

      <Section title="Encryption key" label="Master encryption key">
        <Card data-field-key="secrets.masterKey" className={`flex flex-wrap items-center justify-between gap-3 ${highlightField === 'secrets.masterKey' ? 'ring-2 ring-accent/60' : ''}`}>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <span className="text-[14px] font-medium text-ink">{MASTER_KEY_LABEL[masterKey.source]}</span>
              <span className="font-mono text-xs text-muted tabular-nums">v{masterKey.keyVersion}</span>
            </div>
            {!canRotate && <p className="m-0 mt-0.5 text-xs text-muted">Rotated externally (env or key file).</p>}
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
              const missingRef = entry.ref.source !== 'stored' && !entry.ref.resolved;
              return (
                <li key={id} data-field-key={fieldKey} className={highlighted ? 'ring-2 ring-accent/60' : undefined}>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setExpandedKey((cur) => (cur === id ? null : id))}
                    className="focus-ring flex min-h-11 w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-4 py-3 text-left transition hover:bg-soft/60"
                  >
                    <IconTile tone={missingRef ? 'warning' : 'neutral'}><KeyIcon /></IconTile>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-[14px] font-semibold text-ink" title={`${entry.scope}/${entry.key}`}>{entry.label}</span>
                      <span className="truncate text-xs text-muted">{entry.usedBy}</span>
                    </span>
                    <span className="flex flex-none items-center gap-2">
                      <span className="hidden font-mono text-xs text-muted sm:inline">{summary.text}</span>
                      {missingRef && <StatusMark mark="need" label={summary.text} />}
                      <span aria-hidden="true" className={`text-[18px] leading-none text-muted transition-transform ${expanded ? 'rotate-90' : ''}`}>›</span>
                    </span>
                  </button>
                  {expanded && (
                    <div className="border-t border-line px-4 pt-3 pb-4">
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
