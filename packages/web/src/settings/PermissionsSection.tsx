import { useState } from 'react';
import { errMsg } from '../format.ts';
import { Alert, Badge, Card, Section } from '../ui/index.ts';
import { patchGeneral, type ConfigSnapshot } from './api.ts';

type Mode = 'auto' | 'ask';

const OPTIONS: ReadonlyArray<{ value: Mode; label: string; isDefault?: boolean; help: string }> = [
  { value: 'auto', label: 'Auto', isDefault: true, help: 'Auto-approve routine actions; destructive changes and reviews still ask.' },
  { value: 'ask', label: 'Ask', help: 'Ask for your approval before running external, destructive, or gated actions.' },
];

export function PermissionsRadioGroup({ value, name, label, disabled = false, onChange }: {
  value: Mode; name: string; label: string; disabled?: boolean; onChange: (next: Mode) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="mt-1 flex flex-col gap-1.5">
      {OPTIONS.map((o) => {
        const checked = value === o.value;
        return (
          <label key={o.value} className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border px-3 py-2.5 transition ${checked ? 'border-accent bg-soft/75' : 'border-line bg-surface hover:bg-soft/50'}`}>
            <input type="radio" name={name} value={o.value} checked={checked} disabled={disabled} onChange={() => onChange(o.value)} className="mt-0.5 size-4 flex-none accent-accent" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="flex items-center gap-2 text-[14px] font-medium text-ink">
                {o.label}
                {o.isDefault && <Badge tone="accent">Default</Badge>}
              </span>
              <span className="text-xs leading-relaxed text-ink-2">{o.help}</span>
            </span>
          </label>
        );
      })}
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
        <Card data-field-key="permissions.defaultPermissions" className={`flex flex-col gap-2 ${ring}`.trim()}>
          <p className="m-0 text-[13px] text-ink-2">Default for new sessions; overridable per session.</p>
          <PermissionsRadioGroup value={current} name="default-permissions" label="Default permissions mode" disabled={busy} onChange={(m) => void selectMode(m)} />
          {error && <Alert>{error}</Alert>}
        </Card>
      </Section>
    </div>
  );
}
