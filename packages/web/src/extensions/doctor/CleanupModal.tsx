import { useEffect, useId, useMemo, useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import {
  confirmDoctorCleanup,
  DoctorApiError,
  formatBytes,
  previewDoctorCleanup,
  relativeTime,
  type CleanupPreview,
  type CleanupResult,
} from './api.ts';

const MODAL_CLASS = 'fixed inset-x-0 bottom-0 z-50 flex max-h-[92dvh] w-full flex-col overflow-auto rounded-t-2xl border border-line bg-surface p-5 shadow-float sm:inset-auto sm:top-1/2 sm:left-1/2 sm:w-[min(560px,calc(100vw-2rem))] sm:max-h-[88vh] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[14px]';

function StepDots({ step }: { step: 1 | 2 }) {
  return (
    <div aria-hidden="true" className="mt-3.5 mb-1 flex gap-1.5">
      <span className={`h-[3px] w-[22px] rounded-full ${step === 1 ? 'bg-accent' : 'bg-line-strong'}`} />
      <span className={`h-[3px] w-[22px] rounded-full ${step === 2 ? 'bg-accent' : 'bg-line-strong'}`} />
    </div>
  );
}

/** Interactive 2-step storage cleanup modal (mobile bottom sheet / desktop dialog): preview targets -> confirm deletion. */
export function CleanupModal({ checkId, onComplete, onClose }: {
  checkId: string;
  onComplete: (result: CleanupResult) => void;
  onClose: () => void;
}) {
  const headingId = useId();
  const [preview, setPreview] = useState<CleanupPreview | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [step, setStep] = useState<1 | 2>(1);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);

  const loadPreview = async () => {
    setLoading(true);
    setError('');
    setStale(false);
    setStep(1);
    try {
      const next = await previewDoctorCleanup(checkId);
      setPreview(next);
      setSelected(new Set(next.targets.map((t) => t.id)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    void previewDoctorCleanup(checkId).then(
      (next) => {
        if (!active) return;
        setPreview(next);
        setSelected(new Set(next.targets.map((t) => t.id)));
        setLoading(false);
      },
      (err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
    return () => { active = false; };
  }, [checkId]);

  const picked = useMemo(
    () => (preview ? preview.targets.filter((t) => selected.has(t.id)) : []),
    [preview, selected],
  );
  const totalBytes = useMemo(() => picked.reduce((sum, t) => sum + t.bytes, 0), [picked]);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const onConfirm = async () => {
    if (!preview || picked.length === 0) return;
    setDeleting(true);
    setError('');
    try {
      const result = await confirmDoctorCleanup(preview.id, picked.map((t) => t.id));
      onComplete(result);
    } catch (err) {
      if (err instanceof DoctorApiError && err.status === 409) setStale(true);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Dialog labelledBy={headingId} onClose={onClose} className={MODAL_CLASS}>
      {loading ? (
        <div className="py-4">
          <h3 id={headingId} className="m-0 font-sans text-[19px] font-semibold text-ink">Clean up storage</h3>
          <p className="mt-2 mb-0 text-sm text-ink-2">Scanning reclaimable storage targets…</p>
        </div>
      ) : step === 1 ? (
        <>
          <h3 id={headingId} className="m-0 font-sans text-[19px] font-semibold text-ink">Clean up storage</h3>
          <p className="mt-1.5 mb-0 text-sm text-ink-2">
            These are old files that are safe to remove. Removing them does not affect your current sessions.
          </p>
          <StepDots step={1} />
          {error && <p role="alert" className="mt-3 mb-0 rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-xs text-danger">{error}</p>}
          {!preview || preview.targets.length === 0 ? (
            <p className="mt-4 mb-0 text-sm text-muted">No reclaimable storage targets were found.</p>
          ) : (
            <div className="mt-2 divide-y divide-line">
              {preview.targets.map((t) => (
                <label key={t.id} className="flex cursor-pointer flex-wrap items-start gap-3 py-3">
                  <input
                    type="checkbox"
                    checked={selected.has(t.id)}
                    onChange={() => toggle(t.id)}
                    className="mt-0.5 h-[18px] w-[18px] flex-none accent-accent"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block break-all font-mono text-[13.5px] font-semibold text-ink">{t.path}</span>
                    <span className="block text-[13px] text-muted">{t.reason}</span>
                  </span>
                  <span className="ml-auto text-right text-[13px] tabular-nums whitespace-nowrap text-ink-2">
                    <span className="block font-medium">{formatBytes(t.bytes)}</span>
                    {t.lastUsedAt && <span className="block text-xs text-muted">{`Last used ${relativeTime(t.lastUsedAt)}`}</span>}
                  </span>
                </label>
              ))}
            </div>
          )}
          <div className="mt-4.5 flex flex-wrap items-center gap-2.5">
            <span className="mr-auto text-sm font-semibold tabular-nums text-ink">
              {`Reclaimable · ${formatBytes(totalBytes)}`}
            </span>
            <button type="button" data-autofocus onClick={onClose} className="focus-ring cursor-pointer rounded-[9px] border border-line-strong bg-transparent px-3.5 py-2 text-sm font-semibold text-ink hover:bg-soft">
              Cancel
            </button>
            <button
              type="button"
              disabled={picked.length === 0}
              onClick={() => setStep(2)}
              className="focus-ring cursor-pointer rounded-[9px] bg-accent px-4 py-2 text-sm font-semibold text-on-ink hover:brightness-105 disabled:cursor-default disabled:opacity-50"
            >
              Continue
            </button>
          </div>
        </>
      ) : (
        <>
          <h3 id={headingId} className="m-0 font-sans text-[19px] font-semibold text-ink">
            {`Delete ${picked.length} item${picked.length === 1 ? '' : 's'}?`}
          </h3>
          <p className="mt-1.5 mb-0 text-sm text-ink-2">
            This frees <strong>{formatBytes(totalBytes)}</strong>. These files can be recreated if needed, but the deletion itself cannot be undone.
          </p>
          <StepDots step={2} />
          {error && (
            <div role="alert" className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-xs text-danger">
              <span>{error}</span>
              {stale && (
                <button type="button" onClick={() => void loadPreview()} className="cursor-pointer font-semibold underline">
                  Refresh preview
                </button>
              )}
            </div>
          )}
          <ul className="mt-3 mb-0 list-none divide-y divide-line p-0">
            {picked.map((t) => (
              <li key={t.id} className="flex items-baseline justify-between gap-3 py-2 text-sm tabular-nums">
                <span className="break-all font-mono text-[13px] text-ink">{t.path}</span>
                <span className="whitespace-nowrap text-ink-2">{formatBytes(t.bytes)}</span>
              </li>
            ))}
          </ul>
          <div className="mt-4.5 flex flex-wrap items-center justify-end gap-2.5">
            <button type="button" data-autofocus disabled={deleting} onClick={() => setStep(1)} className="focus-ring cursor-pointer rounded-[9px] border border-line-strong bg-transparent px-3.5 py-2 text-sm font-semibold text-ink hover:bg-soft disabled:opacity-50">
              Back
            </button>
            <button
              type="button"
              disabled={deleting}
              onClick={() => void onConfirm()}
              className="focus-ring cursor-pointer rounded-[9px] border border-danger bg-transparent px-4 py-2 text-sm font-semibold text-danger hover:bg-danger-bg disabled:cursor-default disabled:opacity-50"
            >
              {deleting ? 'Deleting…' : `Delete selected · ${formatBytes(totalBytes)}`}
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
