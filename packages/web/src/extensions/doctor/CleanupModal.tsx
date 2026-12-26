import { useEffect, useId, useMemo, useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { Button, TriStateCheckbox } from '../../ui/index.ts';
import {
  confirmDoctorCleanup,
  DoctorApiError,
  formatBytes,
  previewDoctorCleanup,
  relativeTime,
  type CleanupPreview,
  type CleanupResult,
  type CleanupTarget,
} from './api.ts';

const MODAL_CLASS = 'fixed inset-x-0 bottom-0 z-50 flex max-h-[92dvh] w-full flex-col overflow-auto rounded-t-[22px] border border-line bg-surface p-5 shadow-float sm:inset-auto sm:top-1/2 sm:left-1/2 sm:w-[min(560px,calc(100vw-2rem))] sm:max-h-[88vh] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[22px]';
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

function groupTargets(targets: readonly CleanupTarget[]): TargetGroup[] {
  const byKind = new Map<TargetKind, CleanupTarget[]>();
  for (const t of targets) {
    const list = byKind.get(t.kind);
    if (list) list.push(t);
    else byKind.set(t.kind, [t]);
  }
  const out: TargetGroup[] = [];
  for (const kind of GROUP_KINDS) {
    const list = byKind.get(kind);
    if (!list?.length) continue;
    const bytes = list.reduce((sum, t) => sum + t.bytes, 0);
    out.push({ kind, ...GROUP_META[kind], targets: list, bytes });
  }
  return out;
}

function StepDots({ step }: { step: 1 | 2 }) {
  return (
    <div aria-hidden="true" className="mt-3.5 mb-1 flex gap-1.5">
      <span className={`h-[3px] w-[22px] rounded-full ${step === 1 ? 'bg-accent' : 'bg-line-strong'}`} />
      <span className={`h-[3px] w-[22px] rounded-full ${step === 2 ? 'bg-accent' : 'bg-line-strong'}`} />
    </div>
  );
}

function TargetRow({ target, checked, onToggle }: {
  target: CleanupTarget; checked: boolean; onToggle: () => void;
}) {
  return (
    <label className="flex cursor-pointer flex-wrap items-start gap-3 py-2.5">
      <input
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        className="mt-0.5 h-[18px] w-[18px] flex-none accent-accent"
      />
      <span className="min-w-0 flex-1">
        <span className="block break-all font-mono text-[13px] font-semibold text-ink">{target.path}</span>
        <span className="block text-[12.5px] text-muted">{target.reason}</span>
      </span>
      <span className="ml-auto text-right text-[13px] tabular-nums whitespace-nowrap text-ink-2">
        <span className="block font-medium">{formatBytes(target.bytes)}</span>
        {target.lastUsedAt && <span className="block text-xs text-muted">{`Last used ${relativeTime(target.lastUsedAt)}`}</span>}
      </span>
    </label>
  );
}

function GroupedTargetRow({ group, selected, onToggleMany, onToggleOne }: {
  group: TargetGroup;
  selected: ReadonlySet<string>;
  onToggleMany: (ids: readonly string[], allSelected: boolean) => void;
  onToggleOne: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const pickedCount = group.targets.filter((t) => selected.has(t.id)).length;
  const allSelected = pickedCount === group.targets.length;
  const mixed = pickedCount > 0 && pickedCount < group.targets.length;
  const pickedBytes = group.targets.reduce((sum, t) => (selected.has(t.id) ? sum + t.bytes : sum), 0);
  const visible = expanded ? group.targets.slice(0, MAX_EXPANDED_ROWS) : [];
  const hiddenCount = Math.max(0, group.targets.length - visible.length);

  return (
    <div className="py-3">
      <div className="flex items-start gap-3">
        <TriStateCheckbox
          checked={allSelected}
          mixed={mixed}
          label={group.label}
          className="mt-0.5 h-[18px] w-[18px]"
          onChange={() => onToggleMany(group.targets.map((t) => t.id), allSelected)}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-[14px] font-semibold text-ink">{group.label}</span>
            <span className="text-[13px] font-semibold tabular-nums whitespace-nowrap text-ink-2">
              {formatBytes(pickedBytes || group.bytes)}
            </span>
          </div>
          <p className="mt-0.5 mb-0 text-[12.5px] text-muted tabular-nums" title={group.detail}>
            {`${pickedCount.toLocaleString()} of ${group.targets.length.toLocaleString()} folder${group.targets.length === 1 ? '' : 's'}`}
          </p>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="focus-ring mt-1.5 cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-link hover:underline"
          >
            {expanded ? 'Hide folders' : 'Show largest folders'}
          </button>
        </div>
      </div>
      {expanded && (
        <div className="mt-2 ml-7 divide-y divide-line rounded-xl border border-line bg-soft/45 px-3">
          {visible.map((t) => (
            <TargetRow key={t.id} target={t} checked={selected.has(t.id)} onToggle={() => onToggleOne(t.id)} />
          ))}
          {hiddenCount > 0 && (
            <p className="m-0 py-2 text-xs text-muted tabular-nums">
              {`+${hiddenCount.toLocaleString()} more smaller folder${hiddenCount === 1 ? '' : 's'} included with this category`}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function ScanningState({ headingId, onClose }: { headingId: string; onClose: () => void }) {
  return (
    <div className="py-2">
      <h3 id={headingId} className="m-0 font-sans text-[19px] font-semibold text-ink">Clean up storage</h3>
      <div className="mt-3 flex items-center gap-2.5 text-sm text-ink-2">
        <span className="h-4 w-4 flex-none animate-spin rounded-full border-2 border-line-strong border-t-accent" aria-hidden="true" />
        <span>Scanning reclaimable storage targets…</span>
      </div>
      <p className="mt-2 mb-0 text-xs text-muted">
        Measuring completed eval runs and stale session workspaces. Large volumes can take a few seconds.
      </p>
      <div className="mt-4 flex justify-end">
        <Button variant="secondary" size="md" data-autofocus onClick={onClose}>Cancel</Button>
      </div>
    </div>
  );
}

function PreviewTargetList({ targets, selected, onToggleOne, onToggleMany }: {
  targets: readonly CleanupTarget[];
  selected: ReadonlySet<string>;
  onToggleOne: (id: string) => void;
  onToggleMany: (ids: readonly string[], allSelected: boolean) => void;
}) {
  if (targets.length === 0) {
    return <p className="mt-4 mb-0 text-sm text-muted">No reclaimable storage targets were found.</p>;
  }
  if (targets.length > GROUP_THRESHOLD) {
    const groups = groupTargets(targets);
    return (
      <div className="mt-2 divide-y divide-line">
        {groups.map((g) => (
          <GroupedTargetRow
            key={g.kind}
            group={g}
            selected={selected}
            onToggleMany={onToggleMany}
            onToggleOne={onToggleOne}
          />
        ))}
      </div>
    );
  }
  return (
    <div className="mt-2 divide-y divide-line">
      {targets.map((t) => (
        <TargetRow key={t.id} target={t} checked={selected.has(t.id)} onToggle={() => onToggleOne(t.id)} />
      ))}
    </div>
  );
}

function ConfirmSummaryList({ picked }: { picked: readonly CleanupTarget[] }) {
  if (picked.length > GROUP_THRESHOLD) {
    const groups = groupTargets(picked);
    return (
      <ul className="mt-3 mb-0 list-none divide-y divide-line p-0">
        {groups.map((g) => (
          <li key={g.kind} className="flex items-baseline justify-between gap-3 py-2 text-sm tabular-nums">
            <span className="font-medium text-ink">
              {`${g.label} (${g.targets.length.toLocaleString()} folder${g.targets.length === 1 ? '' : 's'})`}
            </span>
            <span className="whitespace-nowrap text-ink-2">{formatBytes(g.bytes)}</span>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <ul className="mt-3 mb-0 list-none divide-y divide-line p-0">
      {picked.map((t) => (
        <li key={t.id} className="flex items-baseline justify-between gap-3 py-2 text-sm tabular-nums">
          <span className="break-all font-mono text-[13px] text-ink">{t.path}</span>
          <span className="whitespace-nowrap text-ink-2">{formatBytes(t.bytes)}</span>
        </li>
      ))}
    </ul>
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

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleMany = (ids: readonly string[], allSelected: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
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
        <ScanningState headingId={headingId} onClose={onClose} />
      ) : step === 1 ? (
        <>
          <h3 id={headingId} className="m-0 font-sans text-[19px] font-semibold text-ink">Clean up storage</h3>
          <p className="mt-1.5 mb-0 text-sm text-ink-2">
            These are old files that are safe to remove. Removing them does not affect your current sessions.
          </p>
          <StepDots step={1} />
          {error && (
            <div role="alert" className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-xs text-danger">
              <span>{error}</span>
              <button type="button" onClick={() => void loadPreview()} className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-danger underline">
                Try again
              </button>
            </div>
          )}
          <PreviewTargetList
            targets={preview?.targets ?? []}
            selected={selected}
            onToggleOne={toggleOne}
            onToggleMany={toggleMany}
          />
          <div className="mt-4.5 flex flex-wrap items-center gap-2.5">
            <span className="mr-auto text-sm font-semibold tabular-nums text-ink">
              {`Reclaimable: ${formatBytes(totalBytes)}`}
            </span>
            <Button variant="secondary" size="md" data-autofocus onClick={onClose}>Cancel</Button>
            <Button variant="primary" size="md" disabled={picked.length === 0} onClick={() => setStep(2)}>
              Continue
            </Button>
          </div>
        </>
      ) : (
        <>
          <h3 id={headingId} className="m-0 font-sans text-[19px] font-semibold text-ink">
            {`Delete ${picked.length.toLocaleString()} item${picked.length === 1 ? '' : 's'}?`}
          </h3>
          <p className="mt-1.5 mb-0 text-sm text-ink-2">
            This frees <strong>{formatBytes(totalBytes)}</strong>. These files can be recreated if needed, but the deletion itself cannot be undone.
          </p>
          <StepDots step={2} />
          {error && (
            <div role="alert" className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-xs text-danger">
              <span>{error}</span>
              {stale && (
                <button type="button" onClick={() => void loadPreview()} className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-danger underline">
                  Refresh preview
                </button>
              )}
            </div>
          )}
          <ConfirmSummaryList picked={picked} />
          <div className="mt-4.5 flex flex-wrap items-center justify-end gap-2.5">
            <Button variant="secondary" size="md" data-autofocus disabled={deleting} onClick={() => setStep(1)}>
              Back
            </Button>
            <Button variant="danger" size="md" disabled={deleting} onClick={() => void onConfirm()}>
              {deleting ? 'Deleting…' : `Delete selected (${formatBytes(totalBytes)})`}
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
