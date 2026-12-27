import { useId, useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { errMsg } from '../../format.ts';
import { ActionMenu, Alert, Button, Field, IconButton, IconTile, MenuItem, Textarea } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { getHomelabStack, pullHomelabStack, updateHomelabStack, type HomelabStackDetail } from './api.ts';
import { LayersIcon, stateTone } from './formatters.tsx';

function SwitchRow({ label, checked, onChange }: { label: string; checked: boolean; onChange: (next: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2.5">
      <span className="text-[14px] text-ink">{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
        className={`focus-ring relative inline-flex h-6 w-11 flex-none cursor-pointer items-center rounded-full border-0 p-0.5 transition-colors ${checked ? 'bg-accent' : 'bg-line-strong'}`}
      >
        <span className={`block size-5 rounded-full bg-surface shadow-sm transition-transform ${checked ? 'translate-x-5' : 'translate-x-0'}`} />
      </button>
    </div>
  );
}

function ServicesSection({ detail }: { detail: HomelabStackDetail }) {
  return (
    <section aria-label="Services">
      <h3 className="m-0 mb-1 text-[11px] font-semibold tracking-wider text-muted uppercase">Services</h3>
      <ul className="m-0 list-none divide-y divide-line p-0">
        {detail.services.map((svc) => (
          <li key={svc.service} className="flex items-center justify-between gap-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[14px] font-medium text-ink">{svc.service}</div>
              <div className="truncate font-mono text-xs text-muted">{svc.image}</div>
            </div>
            {svc.updateAvailable && <span className="flex-none text-xs font-medium text-info">Update</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function EnvironmentSection({ keys }: { keys: readonly string[] }) {
  if (!keys.length) return null;
  return (
    <section aria-label="Environment keys" className="border-t border-line pt-3.5">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="m-0 text-[11px] font-semibold tracking-wider text-muted uppercase">Environment keys</h3>
        <span className="text-[11px] text-muted">Values remain masked in Komodo</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {keys.map((key) => (
          <code key={key} className="rounded-lg bg-soft px-2 py-0.5 font-mono text-[11.5px] text-ink-2">{key}</code>
        ))}
      </div>
    </section>
  );
}

const parseSkipServices = (raw: string): string[] => raw.split(',').map((s) => s.trim()).filter(Boolean);

function StackDetailEditor({ initial, onSaved }: {
  initial: HomelabStackDetail;
  onSaved: (detail: HomelabStackDetail) => void;
}) {
  const [saved, setSaved] = useState(initial);
  const [fileContents, setFileContents] = useState(initial.fileContents);
  const [autoUpdate, setAutoUpdate] = useState(initial.autoUpdate);
  const [pollForUpdates, setPollForUpdates] = useState(initial.pollForUpdates);
  const [skipText, setSkipText] = useState(initial.autoUpdateSkipServices.join(', '));
  const [showCompose, setShowCompose] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const skipServices = parseSkipServices(skipText);
  const skipChanged = skipServices.join('\n') !== saved.autoUpdateSkipServices.join('\n');
  const dirty = fileContents !== saved.fileContents || autoUpdate !== saved.autoUpdate || pollForUpdates !== saved.pollForUpdates || skipChanged;

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      const updated = await updateHomelabStack(saved.id, { fileContents, autoUpdate, pollForUpdates, autoUpdateSkipServices: skipServices });
      setSaved(updated);
      setSkipText(updated.autoUpdateSkipServices.join(', '));
      onSaved(updated);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    setFileContents(saved.fileContents);
    setAutoUpdate(saved.autoUpdate);
    setPollForUpdates(saved.pollForUpdates);
    setSkipText(saved.autoUpdateSkipServices.join(', '));
    setError('');
  };

  return (
    <>
      <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        {error && <Alert tone="danger" onDismiss={() => setError('')}>{error}</Alert>}
        {saved.description && <p className="m-0 text-sm text-ink-2">{saved.description}</p>}
        <ServicesSection detail={saved} />

        <section aria-label="Updates" className="border-t border-line pt-3.5">
          <h3 className="m-0 mb-1 text-[11px] font-semibold tracking-wider text-muted uppercase">Updates</h3>
          <div className="divide-y divide-line">
            <SwitchRow label="Auto-update on new images" checked={autoUpdate} onChange={setAutoUpdate} />
            <SwitchRow label="Poll for updates" checked={pollForUpdates} onChange={setPollForUpdates} />
          </div>
          {(autoUpdate || skipText.trim().length > 0) && (
            <div className="mt-2.5">
              <Field
                label="Skip auto-update services"
                value={skipText}
                onChange={(e) => setSkipText(e.target.value)}
                placeholder="e.g. gluetun, postgres"
              />
            </div>
          )}
        </section>

        <EnvironmentSection keys={saved.environmentKeys} />

        <div className="border-t border-line pt-3.5">
          <button
            type="button"
            aria-expanded={showCompose}
            onClick={() => setShowCompose((v) => !v)}
            className="focus-ring flex w-full cursor-pointer items-center justify-between border-0 bg-transparent p-0 text-left"
          >
            <span className="text-[11px] font-semibold tracking-wider text-muted uppercase">Compose file</span>
            <span className="text-xs font-medium text-link">{showCompose ? 'Hide' : 'Edit'}</span>
          </button>
          {showCompose && (
            <div className="mt-2.5">
              <Textarea
                aria-label="Compose file"
                grow={false}
                rows={12}
                value={fileContents}
                onChange={(e) => setFileContents(e.target.value)}
                spellCheck={false}
                wrap="off"
                className="resize-none overflow-x-auto font-mono text-xs leading-relaxed whitespace-pre"
              />
            </div>
          )}
        </div>
      </div>

      {dirty && (
        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
          <Button size="sm" variant="ghost" disabled={saving} onClick={handleReset}>Reset</Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void handleSave()}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      )}
    </>
  );
}

export function StackDetailDialog({ stackId, stackName, onClose, onSaved, onActionDone }: {
  stackId: string;
  stackName: string;
  onClose: () => void;
  onSaved: (detail: HomelabStackDetail) => void;
  onActionDone: (message: string) => void;
}) {
  const headingId = useId();
  const { data: detail, error } = useLoad(() => getHomelabStack(stackId), [stackId], undefined);
  const [pullError, setPullError] = useState('');
  const [pulling, setPulling] = useState(false);

  const handlePull = async () => {
    if (!detail) return;
    setPulling(true);
    setPullError('');
    try {
      await pullHomelabStack(detail.id);
      onActionDone(`Pulled images for ${detail.name}.`);
    } catch (err) {
      setPullError(errMsg(err));
    } finally {
      setPulling(false);
    }
  };

  return (
    <Dialog
      labelledBy={headingId}
      onClose={onClose}
      className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-[24px] border-t border-line bg-surface text-ink shadow-lift outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[min(640px,calc(100vw-2rem))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[24px] sm:border"
    >
      <div className="flex items-center gap-3 border-b border-line px-5 py-3.5">
        <IconTile tone={detail ? stateTone(detail.state) : 'neutral'}><LayersIcon /></IconTile>
        <div className="min-w-0 flex-1">
          <h2 id={headingId} className="m-0 truncate text-[16px] font-semibold text-ink">{detail?.name ?? stackName}</h2>
          {detail && (
            <div title={detail.state} className="truncate text-xs text-muted">{detail.serverName || detail.state}</div>
          )}
        </div>
        <div className="flex flex-none items-center gap-1">
          {detail && (
            <ActionMenu label={`Actions for ${detail.name}`}>
              <MenuItem disabled={pulling} onSelect={() => void handlePull()}>
                {pulling ? 'Pulling images…' : 'Pull images'}
              </MenuItem>
            </ActionMenu>
          )}
          <IconButton label="Close stack details" size="sm" onClick={onClose}>×</IconButton>
        </div>
      </div>

      {pullError && <div className="px-5 pt-3"><Alert tone="danger" onDismiss={() => setPullError('')}>{pullError}</Alert></div>}

      {detail ? (
        <StackDetailEditor key={detail.id} initial={detail} onSaved={onSaved} />
      ) : (
        <div className="flex flex-1 flex-col gap-3 px-5 py-5">
          {error ? <Alert tone="danger">{error}</Alert> : <p className="m-0 text-sm text-muted">Loading stack details…</p>}
        </div>
      )}
    </Dialog>
  );
}
