import { useId, useState } from 'react';
import { ConfirmDialog, Dialog } from '../../Dialog.tsx';
import { errMsg } from '../../format.ts';
import { ActionMenu, Alert, Button, Field, IconButton, IconTile, MenuItem, StatusStrip, SwitchRow, Textarea } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { deployHomelabStack, getHomelabStack, pullHomelabStack, updateHomelabStack, type HomelabStackDetail, type HomelabStackService } from './api.ts';
import { LayersIcon, stateTone } from './formatters.tsx';

function ServicesSection({ services, busyService, onUpdateService }: {
  services: readonly HomelabStackService[];
  busyService: string | null;
  onUpdateService: (service: string) => void;
}) {
  return (
    <section aria-label="Services">
      <h3 className="m-0 mb-1 text-[11px] font-semibold tracking-wider text-muted uppercase">Services</h3>
      <ul className="m-0 list-none divide-y divide-line p-0">
        {services.map((svc) => (
          <li key={svc.service} className="flex items-center justify-between gap-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[14px] font-medium text-ink">{svc.service}</div>
              <div className="truncate font-mono text-xs text-muted">{svc.image}</div>
            </div>
            {svc.updateAvailable && (
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Update ${svc.service}`}
                disabled={busyService !== null}
                onClick={() => onUpdateService(svc.service)}
                className="flex-none text-link"
              >
                {busyService === svc.service ? 'Updating…' : 'Update'}
              </Button>
            )}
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

function StackDetailEditor({ initial, services, busyService, onUpdateService, onSaved }: {
  initial: HomelabStackDetail;
  services: readonly HomelabStackService[];
  busyService: string | null;
  onUpdateService: (service: string) => void;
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
        <ServicesSection services={services} busyService={busyService} onUpdateService={onUpdateService} />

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
  const { data: detail, error, reload } = useLoad(() => getHomelabStack(stackId), [stackId], undefined);
  const [pullError, setPullError] = useState('');
  const [pulling, setPulling] = useState(false);
  const [confirmService, setConfirmService] = useState<string | null>(null);
  const [updatingService, setUpdatingService] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState('');
  const [actionNotice, setActionNotice] = useState('');

  const handlePull = async () => {
    if (!detail) return;
    setPulling(true);
    setPullError('');
    setActionNotice('');
    try {
      await pullHomelabStack(detail.id);
      const msg = `Pulled images for ${detail.name}.`;
      setActionNotice(msg);
      onActionDone(msg);
    } catch (err) {
      setPullError(errMsg(err));
    } finally {
      setPulling(false);
    }
  };

  const handleConfirmUpdate = async () => {
    if (!detail || !confirmService) return;
    const svc = confirmService;
    setUpdatingService(svc);
    setUpdateError('');
    setActionNotice('');
    try {
      await deployHomelabStack(detail.id, [svc]);
      setConfirmService(null);
      const msg = `Updated ${svc} in ${detail.name}.`;
      setActionNotice(msg);
      reload();
      onActionDone(msg);
    } catch (err) {
      setUpdateError(errMsg(err));
    } finally {
      setUpdatingService(null);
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
      {actionNotice && <div className="px-5 pt-3"><StatusStrip tone="success" message={actionNotice} /></div>}

      {detail ? (
        <StackDetailEditor
          key={detail.id}
          initial={detail}
          services={detail.services}
          busyService={updatingService}
          onUpdateService={(svc) => { setUpdateError(''); setConfirmService(svc); }}
          onSaved={(updated) => { reload(); onSaved(updated); }}
        />
      ) : (
        <div className="flex flex-1 flex-col gap-3 px-5 py-5">
          {error ? <Alert tone="danger">{error}</Alert> : <p className="m-0 text-sm text-muted">Loading stack details…</p>}
        </div>
      )}

      {confirmService && detail && (
        <ConfirmDialog
          title={`Update ${confirmService}?`}
          confirmLabel={updatingService ? 'Updating…' : 'Update service'}
          busy={Boolean(updatingService)}
          message={(
            <div className="flex flex-col gap-2">
              <p className="m-0 leading-relaxed">
                Pull the latest image and redeploy <span className="font-mono text-ink">{confirmService}</span> in{' '}
                <span className="font-mono text-ink">{detail.name}</span>.
              </p>
              {updateError && <Alert tone="danger">{updateError}</Alert>}
            </div>
          )}
          onCancel={() => { if (!updatingService) { setUpdateError(''); setConfirmService(null); } }}
          onConfirm={() => void handleConfirmUpdate()}
        />
      )}
    </Dialog>
  );
}
