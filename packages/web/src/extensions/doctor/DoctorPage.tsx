import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Card, IconButton, Meter, PageHeader, StatusStrip } from '../../ui/index.ts';
import {
  createDoctorCheckup,
  createDoctorRun,
  dismissDoctorSignal,
  formatBytes,
  getDoctorCheckup,
  getDoctorCleanupJob,
  getDoctorRun,
  getDoctorStatus,
  GROUP_LABELS,
  GROUP_ORDER,
  listDoctorSignals,
  relativeTime,
  retestDoctorCheck,
  type Action,
  type ActiveCleanup,
  type CheckItem,
  type Checkup,
  type CleanupJob,
  type Diagnosis,
  type HealthSnapshot,
  type OverallStatus,
  type Signal,
} from './api.ts';
import { CheckAttentionCard, SignalAttentionCard } from './AttentionCard.tsx';
import { CheckupDrawer, type CheckupDrawerData } from './CheckupDrawer.tsx';
import { CleanupModal } from './CleanupModal.tsx';

type ToastItem = { id: number; title: string; body?: string };

const STATUS_STYLE: Record<OverallStatus, { label: string; text: string; dot: string }> = {
  unhealthy: { label: 'Unhealthy', text: 'text-danger', dot: 'bg-danger' },
  degraded: { label: 'Degraded', text: 'text-warning', dot: 'bg-warning' },
  healthy: { label: 'Healthy', text: 'text-success', dot: 'bg-success' },
};

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`flex-none text-muted transition-transform ${open ? 'rotate-180' : ''}`}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function StatusLead({ snapshot, initializing }: { snapshot: HealthSnapshot | null; initializing: boolean }) {
  if (!snapshot) {
    return (
      <span className="inline-flex items-center gap-2">
        <span className="h-2 w-2 flex-none rounded-full bg-muted" aria-hidden="true" />
        <span>{initializing ? 'Checking…' : 'Not checked'}</span>
      </span>
    );
  }
  const c = snapshot.counts;
  const statusMeta = STATUS_STYLE[snapshot.overallStatus];
  const breakdown = `${c.failing} failing, ${c.warning} warning${c.warning === 1 ? '' : 's'}, ${c.activeSignals} active signal${c.activeSignals === 1 ? '' : 's'}, ${c.passing} passing — checked ${relativeTime(snapshot.checkedAt)}`;
  const primary = c.failing + c.warning + c.activeSignals === 0
    ? `All ${c.passing} checks passing`
    : c.failing > 0
      ? `${c.failing} failing`
      : c.warning > 0
        ? `${c.warning} warning${c.warning === 1 ? '' : 's'}`
        : `${c.activeSignals} active signal${c.activeSignals === 1 ? '' : 's'}`;
  return (
    <span title={breakdown} className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
      <span className={`inline-flex items-center gap-1.5 font-semibold ${statusMeta.text}`}>
        <span className={`h-2 w-2 flex-none rounded-full ${statusMeta.dot}`} aria-hidden="true" />
        <span>{statusMeta.label}</span>
      </span>
      <span className="text-muted">{primary}</span>
    </span>
  );
}

function CleanupProgressCard({ cleanup }: { cleanup: ActiveCleanup }) {
  const pct = cleanup.totalTargets > 0 ? Math.round((cleanup.completedTargets / cleanup.totalTargets) * 100) : 0;
  const detail = `${cleanup.completedTargets.toLocaleString()}/${cleanup.totalTargets.toLocaleString()} (${pct}%)`;
  return (
    <Card padding="sm" className="mt-3 flex flex-col gap-1.5" role="status" aria-label="Storage cleanup progress">
      <Meter
        value={cleanup.completedTargets}
        max={Math.max(1, cleanup.totalTargets)}
        label="Cleaning up storage"
        tone="info"
        detail={detail}
      />
      <div className="flex items-center justify-between text-xs tabular-nums text-muted">
        <span>{`${formatBytes(cleanup.reclaimedBytes)} of ${formatBytes(cleanup.totalBytes)} freed`}</span>
        <span>Runs in background</span>
      </div>
    </Card>
  );
}

function DoctorHeader({ snapshot, initializing, runningChecks, runningCheckup, activeCleanup, onRunChecks, onStartCheckup, onViewTranscript }: {
  snapshot: HealthSnapshot | null;
  initializing: boolean;
  runningChecks: boolean;
  runningCheckup: boolean;
  activeCleanup: ActiveCleanup | null;
  onRunChecks: () => void;
  onStartCheckup: () => void;
  onViewTranscript: () => void;
}) {
  return (
    <>
      <PageHeader
        title="Doctor"
        desktopOnlyTitle
        lead={<StatusLead snapshot={snapshot} initializing={initializing} />}
        actions={(
          <>
            <IconButton label="Run checks" title="Run checks" size="sm" disabled={runningChecks} onClick={onRunChecks}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={runningChecks ? 'animate-spin' : ''}>
                <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
              </svg>
            </IconButton>
            <Button variant="secondary" size="sm" disabled={runningCheckup || !snapshot} onClick={onStartCheckup}>
              Checkup
            </Button>
          </>
        )}
      />
      {(runningChecks || runningCheckup) && (
        <StatusStrip
          tone="info"
          className="mt-3"
          message={runningChecks ? 'Running checks…' : 'Checkup in progress — investigating current issues.'}
          actionLabel={runningCheckup ? 'View transcript' : undefined}
          onAction={runningCheckup ? onViewTranscript : undefined}
        />
      )}
      {activeCleanup && <CleanupProgressCard cleanup={activeCleanup} />}
    </>
  );
}

function NeedsAttentionSection({ checks, signals, retestingId, dismissingId, onRetest, onCleanup, onDismiss, onFixPr, onViewCheckup }: {
  checks: readonly CheckItem[];
  signals: readonly Signal[];
  retestingId: string | null;
  dismissingId: string | null;
  onRetest: (checkId: string) => void;
  onCleanup: (checkId: string) => void;
  onDismiss: (signal: Signal) => void;
  onFixPr: (action: Action) => void;
  onViewCheckup: (diagnosis: Diagnosis, subjectName: string) => void;
}) {
  const total = checks.length + signals.length;
  return (
    <section aria-label="Needs attention" className="mt-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="m-0 flex items-center gap-2 font-display text-[17px] text-ink">
          <span>Needs attention</span>
          {total > 0 && <span className="font-sans text-sm font-medium tabular-nums text-muted">{total}</span>}
        </h2>
      </div>
      {total === 0 ? (
        <div className="rounded-[22px] border border-line bg-surface px-6 py-9 text-center shadow-card">
          <span className="mb-3 inline-flex h-11 w-11 items-center justify-center rounded-full bg-success-bg text-success">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 12.5 9.5 18 20 6.5" />
            </svg>
          </span>
          <h3 className="mt-0 mb-1.5 font-display text-[19px] text-ink">All healthy</h3>
          <p className="mx-auto my-0 max-w-[420px] text-sm text-ink-2">No issues found.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {checks.map((check) => (
            <CheckAttentionCard key={check.id} check={check} busy={retestingId === check.id} onRetest={onRetest} onCleanup={onCleanup} onFixPr={onFixPr} onViewCheckup={onViewCheckup} />
          ))}
          {signals.map((signal) => (
            <SignalAttentionCard key={signal.id} signal={signal} busy={dismissingId === signal.id} onDismiss={onDismiss} onFixPr={onFixPr} onViewCheckup={onViewCheckup} />
          ))}
        </div>
      )}
    </section>
  );
}

function PassingChecksAccordion({ checks, expanded, retestingId, onToggle, onRetest }: {
  checks: readonly CheckItem[];
  expanded: boolean;
  retestingId: string | null;
  onToggle: () => void;
  onRetest: (checkId: string) => void;
}) {
  const passingCount = checks.filter((c) => c.status === 'passing').length;
  const skippedCount = checks.filter((c) => c.status === 'skipped').length;
  return (
    <section aria-label="Healthy checks" className="mt-7">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls="doctor-healthy-groups"
        onClick={onToggle}
        className="focus-ring flex w-full cursor-pointer items-center gap-2.5 rounded-[22px] border border-line bg-surface px-4.5 py-3.5 text-left text-[15px] font-semibold tabular-nums text-ink shadow-card transition hover:bg-soft"
      >
        <Chevron open={expanded} />
        <span>{`${passingCount} check${passingCount === 1 ? '' : 's'} passing`}</span>
        {skippedCount > 0 && (
          <span className="rounded-full bg-soft px-2 py-0.5 text-xs font-medium text-muted">
            {`${skippedCount} skipped`}
          </span>
        )}
        <span className="ml-auto text-[13.5px] font-medium whitespace-nowrap text-muted">4 groups</span>
      </button>
      {expanded && (
        <div id="doctor-healthy-groups" className="mt-3 rounded-[22px] border border-line bg-surface px-4.5 pt-1.5 pb-3 shadow-card">
          {GROUP_ORDER.map((group) => {
            const rows = checks.filter((c) => c.group === group && (c.status === 'passing' || c.status === 'skipped'));
            if (rows.length === 0) return null;
            return (
              <div key={group}>
                <p className="mt-4 mb-0.5 text-[11.5px] font-bold tracking-[0.07em] text-muted uppercase">{GROUP_LABELS[group]}</p>
                <div className="divide-y divide-line">
                  {rows.map((c) => (
                    <div key={c.id} className="flex flex-wrap items-center gap-2.5 py-2.5 sm:flex-nowrap">
                      <span className={`h-2 w-2 flex-none rounded-full ${c.status === 'skipped' ? 'bg-muted' : 'bg-success'}`} aria-hidden="true" />
                      <span className="font-semibold whitespace-nowrap text-ink">{c.name}</span>
                      <span className="order-3 basis-full pl-4.5 text-[13.5px] text-muted sm:order-none sm:min-w-0 sm:basis-auto sm:truncate sm:pl-0">
                        {c.passingDetail ?? c.title}
                      </span>
                      <span className="ml-auto text-[13.5px] tabular-nums whitespace-nowrap text-ink-2">
                        {c.status === 'skipped' || c.durationMs === undefined ? '—' : `${c.durationMs} ms`}
                      </span>
                      <button
                        type="button"
                        disabled={retestingId === c.id}
                        onClick={() => onRetest(c.id)}
                        aria-label={`Retest ${c.name}`}
                        title="Retest"
                        className="focus-ring inline-flex h-[34px] w-[34px] flex-none cursor-pointer items-center justify-center rounded-[9px] border border-line bg-surface text-ink-2 hover:bg-soft disabled:opacity-55"
                      >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={retestingId === c.id ? 'animate-spin' : ''}>
                          <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
                        </svg>
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function SignalHistoryAccordion({ expanded, items, loading, hasMore, onToggle, onLoadMore }: {
  expanded: boolean;
  items: readonly Signal[];
  loading: boolean;
  hasMore: boolean;
  onToggle: () => void;
  onLoadMore: () => void;
}) {
  return (
    <section aria-label="Signal history" className="mt-7">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls="doctor-signal-history"
        onClick={onToggle}
        className="focus-ring flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent px-1 py-2.5 text-left text-sm font-semibold text-ink-2 hover:text-ink"
      >
        <Chevron open={expanded} />
        <span>Signal history</span>
        {items.length > 0 && <span className="font-medium tabular-nums text-muted">{items.length}</span>}
      </button>
      {expanded && (
        <div id="doctor-signal-history" className="mt-1 rounded-[22px] border border-line bg-surface px-4.5 py-2 shadow-card">
          {loading && items.length === 0 ? (
            <p className="py-2 text-sm text-muted">Loading signal history…</p>
          ) : items.length === 0 ? (
            <p className="py-2 text-sm text-muted">No dismissed or resolved signals yet.</p>
          ) : (
            <>
              <div className="divide-y divide-line">
                {items.map((h) => (
                  <div key={h.id} className="flex flex-wrap items-center justify-between gap-2.5 py-2.5">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <span className="font-semibold text-ink">{h.title}</span>
                      <span className="rounded-full bg-soft px-2 py-0.5 text-[11px] font-medium text-muted">{h.source}</span>
                    </div>
                    <div className="flex flex-none items-center gap-3">
                      <span
                        title={`Seen ${h.occurrenceCount} time${h.occurrenceCount === 1 ? '' : 's'}`}
                        className="text-[13px] tabular-nums whitespace-nowrap text-muted"
                      >
                        {relativeTime(h.lastSeenAt)}
                      </span>
                      <span className={`text-[13px] font-semibold whitespace-nowrap capitalize ${h.state === 'resolved' ? 'text-success' : 'text-muted'}`}>
                        {h.state}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
              {hasMore && (
                <div className="pt-2 pb-1">
                  <button type="button" disabled={loading} onClick={onLoadMore} className="focus-ring cursor-pointer border-0 bg-transparent p-0 text-sm font-semibold text-link hover:underline disabled:opacity-50">
                    {loading ? 'Loading…' : 'Load more'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function ToastStack({ toasts, onDismiss }: { toasts: readonly ToastItem[]; onDismiss: (id: number) => void }) {
  if (toasts.length === 0) return null;
  return (
    <div aria-live="polite" className="fixed bottom-5 left-1/2 z-50 flex w-[min(480px,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-2">
      {toasts.map((t) => (
        <div key={t.id} className="flex items-start justify-between gap-3 rounded-[11px] bg-ink px-3.5 py-3 text-on-ink shadow-float">
          <div className="min-w-0">
            <div className="text-sm font-semibold">{t.title}</div>
            {t.body && <div className="mt-0.5 text-[13px] opacity-85">{t.body}</div>}
          </div>
          <button type="button" aria-label="Dismiss notification" onClick={() => onDismiss(t.id)} className="cursor-pointer border-0 bg-transparent p-0.5 text-on-ink opacity-70 hover:opacity-100">
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

function useAsyncPoll<T extends { status: string; error?: string }>(opts: {
  id: string | null;
  intervalMs: number;
  fetchItem: (id: string) => Promise<T>;
  fallbackError: string;
  onProgress?: (item: T) => void;
  onComplete: (item: T) => Promise<void>;
  onClear: () => void;
  onError: (msg: string) => void;
}) {
  const { id, intervalMs, fetchItem, fallbackError, onProgress, onComplete, onClear, onError } = opts;
  useEffect(() => {
    if (!id) return;
    let active = true;
    let timer: number | undefined;
    const step = async () => {
      try {
        const item = await fetchItem(id);
        if (!active) return;
        if (item.status === 'completed') {
          onClear();
          await onComplete(item);
        } else if (item.status === 'failed') {
          onClear();
          onError(item.error ?? fallbackError);
        } else {
          onProgress?.(item);
          timer = window.setTimeout(() => void step(), intervalMs);
        }
      } catch (err) {
        if (!active) return;
        onClear();
        onError(errMsg(err));
      }
    };
    timer = window.setTimeout(() => void step(), intervalMs);
    return () => { active = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [id, intervalMs, fetchItem, fallbackError, onProgress, onComplete, onClear, onError]);
}

/** Doctor v2 health console: single canonical status bar, attention cards, quiet passing accordion, cleanup modal, and checkup drawer. */
export function DoctorPage() {
  const [snapshot, setSnapshot] = useState<HealthSnapshot | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [error, setError] = useState('');
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeCheckupId, setActiveCheckupId] = useState<string | null>(null);
  const [activeCleanup, setActiveCleanup] = useState<ActiveCleanup | null>(null);
  const [lastCheckup, setLastCheckup] = useState<Checkup | null>(null);
  const [retestingId, setRetestingId] = useState<string | null>(null);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [healthyExpanded, setHealthyExpanded] = useState(false);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [historyItems, setHistoryItems] = useState<Signal[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [cleanupCheckId, setCleanupCheckId] = useState<string | null>(null);
  const [drawerData, setDrawerData] = useState<CheckupDrawerData | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeq = useRef(0);
  const mountedRef = useRef(true);

  const runningChecks = Boolean(activeRunId);
  const runningCheckup = Boolean(activeCheckupId);

  const pushToast = useCallback((title: string, body?: string) => {
    const id = ++toastSeq.current;
    setToasts((prev) => [...prev.slice(-2), { id, title, body }]);
    window.setTimeout(() => {
      if (mountedRef.current) setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5000);
  }, []);

  const applyStatusLoad = useCallback((res: Awaited<ReturnType<typeof getDoctorStatus>>) => {
    if (res.state === 'ok') {
      setSnapshot(res.snapshot);
      setInitializing(false);
      setActiveRunId(res.snapshot.activeRun?.id ?? null);
      setActiveCheckupId(res.snapshot.activeCheckup?.id ?? null);
      setActiveCleanup(res.snapshot.activeCleanup ?? null);
    } else {
      setInitializing(true);
    }
    setError('');
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await getDoctorStatus();
      if (mountedRef.current) applyStatusLoad(res);
    } catch (err) {
      if (mountedRef.current) { setInitializing(false); setError(errMsg(err)); }
    }
  }, [applyStatusLoad]);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    void getDoctorStatus().then(
      (res) => { if (active) applyStatusLoad(res); },
      (err) => { if (active) { setInitializing(false); setError(errMsg(err)); } },
    );
    return () => { active = false; mountedRef.current = false; };
  }, [applyStatusLoad]);

  // Retry status briefly while waiting for the automatic post-startup snapshot (503).
  useEffect(() => {
    if (!initializing || snapshot) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void getDoctorStatus().then(
        (res) => { if (active) applyStatusLoad(res); },
        (err) => { if (active) { setInitializing(false); setError(errMsg(err)); } },
      );
    }, 1500);
    return () => { active = false; window.clearTimeout(timer); };
  }, [initializing, snapshot, applyStatusLoad]);

  const clearRun = useCallback(() => setActiveRunId(null), []);
  const clearCheckup = useCallback(() => setActiveCheckupId(null), []);
  const clearCleanup = useCallback(() => setActiveCleanup(null), []);
  const onRunComplete = useCallback(async () => {
    await refreshStatus();
    if (mountedRef.current) pushToast('Checks finished', 'Health snapshot updated.');
  }, [pushToast, refreshStatus]);
  const onCheckupComplete = useCallback(async (chk: Checkup) => {
    setLastCheckup(chk);
    await refreshStatus();
    if (mountedRef.current) pushToast('Checkup finished', chk.summary ?? 'Diagnoses updated.');
  }, [pushToast, refreshStatus]);
  const onCleanupProgress = useCallback((job: CleanupJob) => {
    setActiveCleanup({
      id: job.id,
      previewId: job.previewId,
      checkId: job.checkId,
      status: job.status === 'queued' ? 'queued' : 'running',
      totalTargets: job.totalTargets,
      completedTargets: job.completedTargets,
      totalBytes: job.totalBytes,
      reclaimedBytes: job.reclaimedBytes,
      startedAt: job.startedAt,
    });
  }, []);
  const onCleanupJobComplete = useCallback(async (job: CleanupJob) => {
    if (job.check && job.overallStatus && job.counts) {
      setSnapshot((prev) => {
        if (!prev) return prev;
        const checks = prev.checks.map((c) => (c.id === job.check!.id ? job.check! : c));
        return {
          ...prev,
          checks,
          overallStatus: job.overallStatus!,
          counts: job.counts!,
          activeCleanup: undefined,
          ...(job.checkedAt && { checkedAt: job.checkedAt }),
          ...(job.snapshotId && { snapshotId: job.snapshotId }),
        };
      });
    } else {
      await refreshStatus();
    }
    if (mountedRef.current) {
      const failedCount = job.failed?.length ?? 0;
      const note = failedCount > 0 ? `${failedCount} item${failedCount === 1 ? '' : 's'} skipped.` : `${job.check?.name ?? 'Disk usage'} updated.`;
      pushToast(`Freed ${formatBytes(job.reclaimedBytes)}`, note);
    }
  }, [pushToast, refreshStatus]);

  useAsyncPoll({ id: activeRunId, intervalMs: 400, fetchItem: getDoctorRun, fallbackError: 'Check run failed.', onComplete: onRunComplete, onClear: clearRun, onError: setError });
  useAsyncPoll({ id: activeCheckupId, intervalMs: 600, fetchItem: getDoctorCheckup, fallbackError: 'Checkup failed.', onComplete: onCheckupComplete, onClear: clearCheckup, onError: setError });
  useAsyncPoll({ id: activeCleanup?.id ?? null, intervalMs: 400, fetchItem: getDoctorCleanupJob, fallbackError: 'Storage cleanup failed.', onProgress: onCleanupProgress, onComplete: onCleanupJobComplete, onClear: clearCleanup, onError: setError });

  const onRunChecks = async () => {
    if (runningChecks) return;
    setError('');
    try {
      const run = await createDoctorRun();
      setActiveRunId(run.id);
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const onStartCheckup = async () => {
    if (runningCheckup) return;
    const c = snapshot?.counts;
    if (c && c.failing + c.warning + c.activeSignals === 0) {
      pushToast('All healthy', 'Nothing to investigate — every check is passing.');
      return;
    }
    setError('');
    try {
      const chk = await createDoctorCheckup();
      setActiveCheckupId(chk.id);
      setSnapshot((prev) => (prev ? { ...prev, activeCheckup: { id: chk.id, status: 'running', trigger: chk.trigger, startedAt: chk.startedAt, sessionKey: chk.sessionKey } } : prev));
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const onRetest = async (checkId: string) => {
    if (retestingId) return;
    setRetestingId(checkId);
    setError('');
    try {
      const res = await retestDoctorCheck(checkId);
      setSnapshot((prev) => {
        if (!prev) return prev;
        const checks = prev.checks.map((c) => (c.id === res.check.id ? res.check : c));
        const activeSignals = res.check.status === 'passing'
          ? prev.activeSignals.filter((s) => !(s.subjectType === 'check' && s.subjectId === res.check.id))
          : prev.activeSignals;
        return { ...prev, checks, activeSignals, overallStatus: res.overallStatus, counts: res.counts, checkedAt: res.checkedAt, ...(res.snapshotId && { snapshotId: res.snapshotId }) };
      });
      pushToast(
        res.check.status === 'passing' ? `${res.check.name} is passing` : `Retested ${res.check.name}`,
        res.check.status === 'passing' ? (res.check.passingDetail ?? 'Check passed.') : res.check.title,
      );
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setRetestingId(null);
    }
  };

  const onDismissSignal = async (signal: Signal) => {
    if (dismissingId) return;
    setDismissingId(signal.id);
    setError('');
    try {
      const res = await dismissDoctorSignal(signal.id);
      setSnapshot((prev) => (prev ? {
        ...prev,
        activeSignals: prev.activeSignals.filter((s) => s.id !== signal.id),
        overallStatus: res.overallStatus,
        counts: res.counts,
      } : prev));
      setHistoryItems((prev) => [res.signal, ...prev.filter((x) => x.id !== res.signal.id)]);
      pushToast('Signal dismissed', signal.title);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setDismissingId(null);
    }
  };

  const onCleanupStarted = (job: CleanupJob) => {
    setCleanupCheckId(null);
    if (job.status === 'completed') {
      void onCleanupJobComplete(job);
      return;
    }
    onCleanupProgress(job);
  };

  const loadHistory = useCallback(async (cursor?: string) => {
    setHistoryLoading(true);
    try {
      const res = await listDoctorSignals({ state: 'all', cursor, limit: 25 });
      const closed = res.items.filter((s) => s.state !== 'active');
      setHistoryItems((prev) => (cursor ? [...prev, ...closed] : closed));
      setHistoryCursor(res.nextCursor);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const attentionChecks = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.checks
      .filter((c) => c.status === 'failing' || c.status === 'warning')
      .sort((a, b) => (a.status === 'failing' ? 0 : 1) - (b.status === 'failing' ? 0 : 1));
  }, [snapshot]);

  const openDiagnosisDrawer = (diagnosis: Diagnosis, subjectName: string) => setDrawerData({
    title: `Checkup — ${subjectName}`,
    sessionKey: lastCheckup?.sessionKey ?? diagnosis.checkupId,
    checkup: lastCheckup ?? undefined,
    focusDiagnosis: { subjectName, diagnosis },
  });

  return (
    <main className="mx-auto max-w-[920px] px-4 pt-3 pb-16 sm:px-6 lg:pt-8">
      <DoctorHeader
        snapshot={snapshot}
        initializing={initializing}
        runningChecks={runningChecks}
        runningCheckup={runningCheckup}
        activeCleanup={activeCleanup}
        onRunChecks={() => void onRunChecks()}
        onStartCheckup={() => void onStartCheckup()}
        onViewTranscript={() => setDrawerData({ title: 'Checkup in progress', active: snapshot?.activeCheckup, sessionKey: snapshot?.activeCheckup?.sessionKey })}
      />

      {error && (
        <p role="alert" className="mt-3 mb-0 rounded-xl border border-danger-line bg-danger-bg px-4 py-2.5 text-sm text-danger">
          {error}
        </p>
      )}

      {snapshot && (
        <>
          <NeedsAttentionSection
            checks={attentionChecks}
            signals={snapshot.activeSignals}
            retestingId={retestingId}
            dismissingId={dismissingId}
            onRetest={(id) => void onRetest(id)}
            onCleanup={setCleanupCheckId}
            onDismiss={(sig) => void onDismissSignal(sig)}
            onFixPr={(action: Action) => pushToast(action.label, 'Start a session from Quack to open a fix PR.')}
            onViewCheckup={openDiagnosisDrawer}
          />
          <PassingChecksAccordion
            checks={snapshot.checks}
            expanded={healthyExpanded}
            retestingId={retestingId}
            onToggle={() => setHealthyExpanded((v) => !v)}
            onRetest={(id) => void onRetest(id)}
          />
        </>
      )}

      <SignalHistoryAccordion
        expanded={historyExpanded}
        items={historyItems}
        loading={historyLoading}
        hasMore={Boolean(historyCursor)}
        onToggle={() => {
          const next = !historyExpanded;
          setHistoryExpanded(next);
          if (next && historyItems.length === 0) void loadHistory();
        }}
        onLoadMore={() => { if (historyCursor) void loadHistory(historyCursor); }}
      />

      {cleanupCheckId && <CleanupModal checkId={cleanupCheckId} onStarted={onCleanupStarted} onClose={() => setCleanupCheckId(null)} />}
      {drawerData && <CheckupDrawer data={drawerData} onClose={() => setDrawerData(null)} />}
      <ToastStack toasts={toasts} onDismiss={(id) => setToasts((prev) => prev.filter((x) => x.id !== id))} />
    </main>
  );
}
