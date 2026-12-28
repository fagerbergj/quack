import { useState } from 'react';
import { errMsg } from '../format.ts';
import { Alert, Card, Section, Segmented } from '../ui/index.ts';
import { patchGeneral, type ConfigSnapshot } from './api.ts';

type Mode = 'auto' | 'ask';

const MODE_OPTIONS: ReadonlyArray<readonly [Mode, string]> = [
  ['auto', 'Auto'],
  ['ask', 'Ask'],
];

const MODE_HELP: Record<Mode, string> = {
  auto: 'Auto-approve routine actions; destructive changes and reviews still ask.',
  ask: 'Ask for approval before running external, destructive, or gated actions.',
};

export function PermissionsModePicker({ value, label, title = 'Approval mode', disabled = false, onChange }: {
  value: Mode; label: string; title?: string; disabled?: boolean; onChange: (next: Mode) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 flex-1">
        <p className="m-0 text-[14px] font-medium text-ink">{title}</p>
        <p className="m-0 mt-0.5 text-xs text-muted">{MODE_HELP[value]}</p>
      </div>
      <Segmented
        label={label}
        value={value}
        options={MODE_OPTIONS}
        onChange={(next) => { if (!disabled) onChange(next); }}
        className={disabled ? 'pointer-events-none opacity-60' : ''}
      />
    </div>
  );
}

export function PermissionsSection({ snapshot, highlightField, onSnapshot }: {
  snapshot: ConfigSnapshot; highlightField?: string; onSnapshot: (next: ConfigSnapshot) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current: Mode = snapshot.general.defaultPermissions ?? 'auto';

  const selectMode = async (next: Mode) => {
    if (next === current) return;
    setBusy(true);
    setError('');
    try {
      onSnapshot(await patchGeneral({ defaultPermissions: next }));
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const ring = highlightField === 'permissions.defaultPermissions' ? 'ring-2 ring-accent/60' : '';
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Section title="Default permissions" label="Default permissions">
        <Card data-field-key="permissions.defaultPermissions" className={`flex flex-col gap-2.5 ${ring}`.trim()}>
          <PermissionsModePicker value={current} title="New sessions" label="Default permissions mode" disabled={busy} onChange={(m) => void selectMode(m)} />
          {error && <Alert>{error}</Alert>}
        </Card>
      </Section>
    </div>
  );
}
