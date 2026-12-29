import { useEffect, useId, useMemo, useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { errMsg } from '../../format.ts';
import { Alert, Button, TriStateCheckbox } from '../../ui/index.ts';
import { confirmDoctorCleanup, DoctorApiError, formatBytes, previewDoctorCleanup, relativeTime, type CleanupJob, type CleanupPreview, type CleanupTarget } from './api.ts';

const MODAL_CLASS = 'fixed inset-x-0 bottom-0 z-50 flex max-h-[92dvh] w-full flex-col overflow-auto rounded-t-[24px] border border-line bg-surface p-5 shadow-float sm:inset-auto sm:top-1/2 sm:left-1/2 sm:w-[min(560px,calc(100vw-2rem))] sm:max-h-[88vh] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[24px]';
const GROUP_THRESHOLD = 8;
const MAX_EXPANDED_ROWS = 40;

type TargetKind = CleanupTarget['kind'];
type TargetGroup = { kind: TargetKind; label: string; detail: string; targets: CleanupTarget[]; bytes: number };
const GROUP_META: Record<TargetKind, { label: string; detail: string }> = {
  'eval-sessions': { label: 'Completed eval sessions', detail: 'Finished evaluation session workspaces and logs' },
  'session-workdir': { label: 'Stale session workspaces', detail: 'Unused repo and tmp directories from older sessions' },
  other: { label: 'Temporary caches & logs', detail: 'Old temporary cache or log archives' },
};
const GROUP_KINDS: readonly TargetKind[] = ['eval-sessions', 'session-workdir', 'other'];

const basenameOf = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;

function groupTargets(targets: readonly CleanupTarget[]): TargetGroup[] {
  const byKind = new Map<TargetKind, CleanupTarget[]>();
  for (const t of targets) (byKind.get(t.kind) ?? (byKind.set(t.kind, []), byKind.get(t.kind)!)).push(t);
  return GROUP_KINDS.flatMap((kind) => {
    const list = byKind.get(kind);
    return list?.length ? [{ kind, ...GROUP_META[kind], targets: list, bytes: list.reduce((s, t) => s + t.bytes, 0) }] : [];
  });
}

function TargetRow({ target, checked, onToggle }: { target: CleanupTarget; checked: boolean; onToggle: () => void }) {
  const id = useId();
  return (
    <div className="flex items-start gap-3 py-2.5">
      <TriStateCheckbox id={id} checked={checked} onChange={onToggle} label={target.path} className="mt-0.5 h-[18px] w-[18px]" />
      <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
        <span title={target.path} className="block truncate font-mono text-[13px] font-semibold text-ink">{basenameOf(target.path)}</span>
        <span className="block truncate text-[12.5px] text-muted">{target.reason}</span>
      </label>
      <span className="ml-auto flex-none text-right text-[13px] tabular-nums whitespace-nowrap text-ink-2">
        <span className="block font-medium">{formatBytes(target.bytes)}</span>
        {target.lastUsedAt && <span className="block text-xs text-muted">{relativeTime(target.lastUsedAt)}</span>}
      </span>
    </div>
  );
}

function GroupedTargetRow({ group, selected, onToggleMany, onToggleOne }: {
  group: TargetGroup; selected: ReadonlySet<string>; onToggleMany: (ids: readonly string[], allSelected: boolean) => void; onToggleOne: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const pickedCount = group.targets.filter((t) => selected.has(t.id)).length;
  const allSelected = pickedCount === group.targets.length;
  const pickedBytes = group.targets.reduce((sum, t) => (selected.has(t.id) ? sum + t.bytes : sum), 0);
  const visible = expanded ? group.targets.slice(0, MAX_EXPANDED_ROWS) : [];
  const hiddenCount = Math.max(0, group.targets.length - visible.length);

  return (
    <div className="py-3">
      <div className="flex items-start gap-3">
        <TriStateCheckbox checked={allSelected} mixed={pickedCount > 0 && !allSelected} label={group.label} className="mt-0.5 h-[18px] w-[18px]" onChange={() => onToggleMany(group.targets.map((t) => t.id), allSelected)} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-[14px] font-semibold text-ink">{group.label}</span>
            <span className={`text-[13px] font-semibold tabular-nums whitespace-nowrap ${pickedCount > 0 ? 'text-ink-2' : 'text-muted'}`}>
              {pickedCount > 0 ? formatBytes(pickedBytes) : 'None selected'}
            </span>
          </div>
          <p className="mt-0.5 mb-0 text-[12.5px] text-muted tabular-nums" title={group.detail}>
            {`${pickedCount.toLocaleString()} of ${group.targets.length.toLocaleString()} folder${group.targets.length === 1 ? '' : 's'}`}
          </p>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="focus-ring mt-1 inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent p-0 text-xs font-semibold text-link hover:underline sm:min-h-[30px]"
          >
            {expanded ? 'Hide folders' : 'Show largest folders'}
          </button>
        </div>
      </div>
      {expanded && (
        <div className="mt-2 ml-7 divide-y divide-line border-t border-line pl-1">
          {visible.map((t) => <TargetRow key={t.id} target={t} checked={selected.has(t.id)} onToggle={() => onToggleOne(t.id)} />)}
          {hiddenCount > 0 && <p className="m-0 py-2 text-xs text-muted tabular-nums">{`+${hiddenCount.toLocaleString()} more smaller folder${hiddenCount === 1 ? '' : 's'} included with this category`}</p>}
        </div>
      )}
    </div>
  );
}

/** Interactive 2-step storage cleanup modal (mobile bottom sheet / desktop dialog): preview targets -> start durable async deletion. */
export function CleanupModal({ checkId, onStarted, onClose }: { checkId: string; onStarted: (job: CleanupJob) => void; onClose: () => void }) {
  const headingId = useId();
  const [preview, setPreview] = useState<CleanupPreview | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [step, setStep] = useState<1 | 2>(1);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let active = true;
    void previewDoctorCleanup(checkId).then(
      (next) => { if (active) { setPreview(next); setSelected(new Set(next.targets.map((t) => t.id))); setLoading(false); } },
      (err) => { if (active) { setError(errMsg(err)); setLoading(false); } },
    );
    return () => { active = false; };
  }, [checkId, reloadTick]);

  const reloadPreview = () => { setLoading(true); setError(''); setStale(false); setStep(1); setReloadTick((n) => n + 1); };
  const picked = useMemo(() => (preview ? preview.targets.filter((t) => selected.has(t.id)) : []), [preview, selected]);
  const totalBytes = useMemo(() => picked.reduce((sum, t) => sum + t.bytes, 0), [picked]);
  const targets = preview?.targets ?? [];

  const toggleMany = (ids: readonly string[], remove: boolean) => setSelected((prev) => {
    const next = new Set(prev);
    for (const id of ids) if (remove) next.delete(id); else next.add(id);
    return next;
  });

  const onConfirm = async () => {
    if (!preview || !picked.length) return;
    setDeleting(true); setError('');
    try {
      onStarted(await confirmDoctorCleanup(preview.id, picked.map((t) => t.id)));
    } catch (err) {
      if (err instanceof DoctorApiError && err.status === 409 && err.code !== 'cleanup_in_progress') setStale(true);
      setError(errMsg(err));
    } finally { setDeleting(false); }
  };

  return (
    <Dialog labelledBy={headingId} onClose={onClose} className={MODAL_CLASS}>
      {loading ? (
        <div className="py-2">
          <h3 id={headingId} className="m-0 font-sans text-[19px] font-semibold text-ink">Clean up storage</h3>
          <p className="mt-1 mb-0 text-xs text-muted">Old files safe to remove — active sessions are untouched.</p>
          <div className="mt-3 flex items-center gap-2.5 text-sm text-ink-2">
            <span className="h-4 w-4 flex-none animate-spin rounded-full border-2 border-line-strong border-t-accent" aria-hidden="true" />
            <span>Scanning storage…</span>
          </div>
          <div className="mt-4 flex justify-end"><Button variant="secondary" size="md" data-autofocus onClick={onClose}>Cancel</Button></div>
        </div>
      ) : step === 1 ? (
        <>
          <h3 id={headingId} className="m-0 font-sans text-[19px] font-semibold text-ink">Clean up storage</h3>
          <p className="mt-1 mb-0 text-xs text-muted">Old files safe to remove — active sessions are untouched.</p>
          {error && (
            <Alert
              className="mt-3 text-xs"
              action={<button type="button" onClick={reloadPreview} className="focus-ring cursor-pointer rounded border-0 bg-transparent px-1 py-1 font-semibold text-danger underline">Try again</button>}
            >
              {error}
            </Alert>
          )}
          {targets.length === 0 ? <p className="mt-4 mb-0 text-sm text-muted">Nothing to clean up.</p>
            : targets.length > GROUP_THRESHOLD ? (
              <div className="mt-3 divide-y divide-line">
                {groupTargets(targets).map((g) => <GroupedTargetRow key={g.kind} group={g} selected={selected} onToggleMany={toggleMany} onToggleOne={(id) => toggleMany([id], selected.has(id))} />)}
              </div>
            ) : (
              <div className="mt-3 divide-y divide-line">
                {targets.map((t) => <TargetRow key={t.id} target={t} checked={selected.has(t.id)} onToggle={() => toggleMany([t.id], selected.has(t.id))} />)}
              </div>
            )}
          <div className="mt-4.5 flex flex-wrap items-center gap-2.5">
            <span className="mr-auto text-sm font-semibold tabular-nums text-ink">Reclaimable: {formatBytes(totalBytes)}</span>
            <Button variant="secondary" size="md" data-autofocus onClick={onClose}>Cancel</Button>
            <Button variant="primary" size="md" disabled={picked.length === 0} onClick={() => setStep(2)}>Continue</Button>
          </div>
        </>
      ) : (
        <>
          <h3 id={headingId} className="m-0 font-sans text-[19px] font-semibold text-ink">{`Delete ${picked.length.toLocaleString()} item${picked.length === 1 ? '' : 's'}?`}</h3>
          <p className="mt-1.5 mb-0 text-sm text-ink-2">Frees <strong>{formatBytes(totalBytes)}</strong>. Deletion cannot be undone.</p>
          {error && (
            <Alert
              className="mt-3 text-xs"
              action={stale ? <button type="button" onClick={reloadPreview} className="focus-ring cursor-pointer rounded border-0 bg-transparent px-1 py-1 font-semibold text-danger underline">Refresh preview</button> : undefined}
            >
              {error}
            </Alert>
          )}
          <ul className="mt-3 mb-0 list-none divide-y divide-line p-0">
            {picked.length > GROUP_THRESHOLD
              ? groupTargets(picked).map((g) => (
                <li key={g.kind} className="flex items-baseline justify-between gap-3 py-2 text-sm tabular-nums">
                  <span className="font-medium text-ink">{`${g.label} (${g.targets.length.toLocaleString()} folder${g.targets.length === 1 ? '' : 's'})`}</span>
                  <span className="whitespace-nowrap text-ink-2">{formatBytes(g.bytes)}</span>
                </li>
              ))
              : picked.map((t) => (
                <li key={t.id} className="flex items-baseline justify-between gap-3 py-2 text-sm tabular-nums">
                  <span title={t.path} className="min-w-0 truncate font-mono text-[13px] text-ink">{basenameOf(t.path)}</span>
                  <span className="flex-none whitespace-nowrap text-ink-2">{formatBytes(t.bytes)}</span>
                </li>
              ))}
          </ul>
          <div className="mt-4.5 flex flex-wrap items-center justify-end gap-2.5">
            <Button variant="secondary" size="md" data-autofocus disabled={deleting} onClick={() => setStep(1)}>Back</Button>
            <Button variant="danger" size="md" disabled={deleting} onClick={() => void onConfirm()}>{deleting ? 'Deleting…' : `Delete selected (${formatBytes(totalBytes)})`}</Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
