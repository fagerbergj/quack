import { useId, useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { errMsg } from '../../format.ts';
import { Alert, Badge, Button, Field, IconButton, Textarea } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { getHomelabStack, pullHomelabStack, updateHomelabStack, type HomelabStackDetail } from './api.ts';
import { stateTone } from './formatters.tsx';

function ServicesList({ detail }: { detail: HomelabStackDetail }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="m-0 text-xs font-semibold tracking-wider text-muted uppercase">Services</h3>
      <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-2xl border border-line bg-soft/50 p-0">
        {detail.services.map((svc) => (
          <li key={svc.service} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
            <span className="font-semibold text-ink">{svc.service}</span>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <code className="max-w-full truncate font-mono text-[11.5px] text-ink-2">{svc.image}</code>
              {svc.updateAvailable && <Badge tone="info">Update</Badge>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function EnvironmentKeys({ keys }: { keys: readonly string[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-xs font-semibold tracking-wider text-muted uppercase">Environment keys</h3>
        <span className="text-xs text-muted">Values remain masked in Komodo</span>
      </div>
      {keys.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {keys.map((key) => (
            <Badge key={key} tone="neutral" shape="tag" className="font-mono normal-case">{key}</Badge>
          ))}
        </div>
      ) : (
        <p className="m-0 text-xs text-muted">No environment variables configured.</p>
      )}
    </div>
  );
}

function parseSkipServices(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function StackDetailEditor({ initial, onClose, onSaved, onActionDone }: {
  initial: HomelabStackDetail;
  onClose: () => void;
  onSaved: (detail: HomelabStackDetail) => void;
  onActionDone: (message: string) => void;
}) {
  const [saved, setSaved] = useState(initial);
  const [fileContents, setFileContents] = useState(initial.fileContents);
  const [autoUpdate, setAutoUpdate] = useState(initial.autoUpdate);
  const [pollForUpdates, setPollForUpdates] = useState(initial.pollForUpdates);
  const [skipText, setSkipText] = useState(initial.autoUpdateSkipServices.join(', '));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [pulling, setPulling] = useState(false);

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

  const handlePull = async () => {
    setPulling(true);
    setError('');
    try {
      await pullHomelabStack(saved.id);
      onActionDone(`Pulled images for ${saved.name}.`);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setPulling(false);
    }
  };

  return (
    <>
      <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        {error && <Alert tone="danger" onDismiss={() => setError('')}>{error}</Alert>}
        {saved.description && <p className="m-0 text-sm text-ink-2">{saved.description}</p>}
        <ServicesList detail={saved} />
        <EnvironmentKeys keys={saved.environmentKeys} />
        <div className="flex flex-wrap gap-4">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-ink">
            <input
              type="checkbox"
              checked={autoUpdate}
              onChange={(e) => setAutoUpdate(e.target.checked)}
              className="size-4 cursor-pointer accent-accent"
            />
            <span>Auto-update on new images</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-ink">
            <input
              type="checkbox"
              checked={pollForUpdates}
              onChange={(e) => setPollForUpdates(e.target.checked)}
              className="size-4 cursor-pointer accent-accent"
            />
            <span>Poll for updates</span>
          </label>
        </div>
        <Field
          label="Skip auto-update services"
          value={skipText}
          onChange={(e) => setSkipText(e.target.value)}
          placeholder="e.g. gluetun, postgres"
        />
        <Textarea
          label="Compose file"
          grow={false}
          rows={11}
          value={fileContents}
          onChange={(e) => setFileContents(e.target.value)}
          spellCheck={false}
          className="font-mono text-xs leading-relaxed"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-3">
        <Button size="sm" variant="secondary" disabled={pulling || saving} onClick={() => void handlePull()}>
          {pulling ? 'Pulling…' : 'Pull images'}
        </Button>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={onClose}>Close</Button>
          <Button size="sm" variant="primary" disabled={saving || !dirty} onClick={() => void handleSave()}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>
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

  return (
    <Dialog
      labelledBy={headingId}
      onClose={onClose}
      className="fixed inset-x-0 bottom-0 z-50 flex max-h-[90dvh] flex-col rounded-t-3xl border-t border-line bg-surface text-ink shadow-lift outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[min(700px,calc(100vw-2rem))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-3xl sm:border"
    >
      <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 id={headingId} className="m-0 truncate text-base font-semibold text-ink">{detail?.name ?? stackName}</h2>
          {detail && <Badge tone={stateTone(detail.state)}>{detail.state}</Badge>}
          {detail?.serverName && <Badge tone="neutral">{detail.serverName}</Badge>}
        </div>
        <IconButton label="Close stack details" size="sm" onClick={onClose}>×</IconButton>
      </div>

      {detail ? (
        <StackDetailEditor key={detail.id} initial={detail} onClose={onClose} onSaved={onSaved} onActionDone={onActionDone} />
      ) : (
        <>
          <div className="flex flex-1 flex-col gap-3 px-5 py-4">
            {error ? <Alert tone="danger">{error}</Alert> : <p className="m-0 text-sm text-muted">Loading stack details…</p>}
          </div>
          <div className="flex justify-end border-t border-line px-5 py-3">
            <Button size="sm" variant="secondary" onClick={onClose}>Close</Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
