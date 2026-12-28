import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { errMsg, plural } from '../../format.ts';
import { Alert, Button, DisclosureCard, EmptyState, IconButton, PageHeader, StatusMark, StatusStrip } from '../../ui/index.ts';
import {
  createDoctorCheckup, createDoctorRun, dismissDoctorSignal, formatBytes, getDoctorCheckup, getDoctorCleanupJob,
  getDoctorRun, getDoctorStatus, GROUP_LABELS, GROUP_ORDER, listDoctorSignals, relativeTime, retestDoctorCheck,
  type Action, type ActiveCleanup, type CheckItem, type Checkup, type CleanupJob, type Diagnosis, type HealthSnapshot, type OverallStatus, type Signal,
} from './api.ts';
import { CheckAttentionCard, SignalAttentionCard } from './AttentionCard.tsx';
import { CheckupDrawer, type CheckupDrawerData } from './CheckupDrawer.tsx';
import { CleanupModal } from './CleanupModal.tsx';

type ToastItem = { id: number; title: string; body?: string };

const MAX_INIT_RETRIES = 5;
const INIT_RETRY_BASE_MS = 1000;

const STATUS_STYLE: Record<OverallStatus, { label: string; text: string; dot: string }> = {
  unhealthy: { label: 'Unhealthy', text: 'text-danger', dot: 'bg-danger' },
  degraded: { label: 'Degraded', text: 'text-warning', dot: 'bg-warning' },
  healthy: { label: 'Healthy', text: 'text-success', dot: 'bg-success' },
};

function StatusLead({ snapshot, initializing }: { snapshot: HealthSnapshot | null; initializing: boolean }) {
  if (!snapshot) {
    return <span className="inline-flex items-center gap-2"><span className="h-2 w-2 flex-none rounded-full bg-muted" aria-hidden="true" /><span>{initializing ? 'Checking…' : 'Not checked'}</span></span>;
  }
  const c = snapshot.counts;
  const meta = STATUS_STYLE[snapshot.overallStatus];
  const breakdown = `${c.failing} failing, ${plural(c.warning, 'warning')}, ${plural(c.activeSignals, 'active signal')}, ${c.passing} passing — checked ${relativeTime(snapshot.checkedAt)}`;
  const primary = c.failing + c.warning + c.activeSignals === 0 ? `All ${c.passing} checks passing`
    : c.failing > 0 ? `${c.failing} failing` : c.warning > 0 ? plural(c.warning, 'warning') : plural(c.activeSignals, 'active signal');
  return (
    <span title={breakdown} className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
      <span className={`inline-flex items-center gap-1.5 font-semibold ${meta.text}`}><span className={`h-2 w-2 flex-none rounded-full ${meta.dot}`} aria-hidden="true" /><span>{meta.label}</span></span>
      <span className="text-muted">{primary}</span>
    </span>
  );
}

function CleanupProgressStrip({ cleanup }: { cleanup: ActiveCleanup }) {
  const pct = cleanup.totalTargets > 0 ? Math.round((cleanup.completedTargets / cleanup.totalTargets) * 100) : 0;
  return (
    <StatusStrip
      tone="info"
      className="mt-3"
      message={`Cleaning up storage — ${formatBytes(cleanup.reclaimedBytes)} of ${formatBytes(cleanup.totalBytes)} freed (${pct}%)`}
    />
  );
}

function PassingChecksDisclosure({ checks, retestingId, onRetest }: {
  checks: readonly CheckItem[]; retestingId: string | null; onRetest: (checkId: string) => void;
}) {
  const passingCount = checks.filter((c) => c.status === 'passing').length;
  const skippedCount = checks.filter((c) => c.status === 'skipped').length;
  const groups = GROUP_ORDER
    .map((group) => ({ group, rows: checks.filter((c) => c.group === group && (c.status === 'passing' || c.status === 'skipped')) }))
    .filter((g) => g.rows.length > 0);
  return (
    <DisclosureCard
      className="mt-6"
      title={<span>{plural(passingCount, 'check')} passing</span>}
      subtitle={skippedCount > 0 ? `${skippedCount} skipped` : undefined}
      meta={<span className="text-muted">{plural(groups.length, 'group')}</span>}
    >
      <div className="flex flex-col gap-3">
        {groups.map(({ group, rows }) => (
          <div key={group}>
            <p className="mt-1 mb-1 text-[11.5px] font-bold tracking-[0.07em] text-muted uppercase">{GROUP_LABELS[group]}</p>
            <div className="divide-y divide-line">
              {rows.map((c) => (
                <div key={c.id} className="flex flex-wrap items-center gap-2.5 py-2 sm:flex-nowrap">
                  <StatusMark mark={c.status === 'skipped' ? 'draft' : 'ok'} label={c.status === 'skipped' ? 'Skipped' : 'Passing'} />
                  <span className="font-semibold whitespace-nowrap text-ink">{c.name}</span>
                  <span className="order-3 basis-full pl-6 text-[13.5px] text-muted sm:order-none sm:min-w-0 sm:basis-auto sm:truncate sm:pl-0">{c.passingDetail ?? c.title}</span>
                  <span className="ml-auto text-[13.5px] tabular-nums whitespace-nowrap text-ink-2">{c.status === 'skipped' || c.durationMs === undefined ? '—' : `${c.durationMs} ms`}</span>
                  <IconButton size="sm" disabled={retestingId === c.id} onClick={() => onRetest(c.id)} label={`Retest ${c.name}`} title="Retest">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={retestingId === c.id ? 'animate-spin' : ''}><path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" /></svg>
                  </IconButton>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </DisclosureCard>
  );
}

function SignalHistoryBody({ items, loading, hasMore, onMount, onLoadMore }: {
  items: readonly Signal[]; loading: boolean; hasMore: boolean; onMount: () => void; onLoadMore: () => void;
}) {
  useEffect(() => { onMount(); }, [onMount]);
  if (loading && !items.length) return <p className="m-0 py-1 text-sm text-muted">Loading signal history…</p>;
  if (!items.length) return <p className="m-0 py-1 text-sm text-muted">No dismissed or resolved signals yet.</p>;
  return (
    <>
      <div className="divide-y divide-line">
        {items.map((h) => (
          <div key={h.id} className="flex flex-wrap items-center justify-between gap-2.5 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="truncate font-semibold text-ink">{h.title}</div>
              <div className="text-xs text-muted">{h.source}</div>
            </div>
            <div className="flex flex-none items-center gap-2.5">
              <span title={`Seen ${plural(h.occurrenceCount, 'time')}`} className="text-[13px] tabular-nums whitespace-nowrap text-muted">{relativeTime(h.lastSeenAt)}</span>
              <StatusMark mark={h.state === 'resolved' ? 'ok' : 'draft'} label={h.state === 'resolved' ? 'Resolved' : 'Dismissed'} />
            </div>
          </div>
        ))}
      </div>
      {hasMore && (
        <div className="pt-2">
          <Button variant="ghost" size="sm" disabled={loading} onClick={onLoadMore}>{loading ? 'Loading…' : 'Load more'}</Button>
        </div>
      )}
    </>
  );
}

function SignalHistoryDisclosure({ items, loading, hasMore, onOpen, onLoadMore }: {
  items: readonly Signal[]; loading: boolean; hasMore: boolean; onOpen: () => void; onLoadMore: () => void;
}) {
  return (
    <DisclosureCard className="mt-4" title="Signal history" meta={items.length > 0 ? <span className="text-muted">{items.length}</span> : undefined}>
      <SignalHistoryBody items={items} loading={loading} hasMore={hasMore} onMount={onOpen} onLoadMore={onLoadMore} />
    </DisclosureCard>
  );
}

function useAsyncPoll<T extends { status: string; error?: string }>(opts: {
  id: string | null; intervalMs: number; fetchItem: (id: string) => Promise<T>; fallbackError: string;
  onProgress?: (item: T) => void; onComplete: (item: T) => Promise<void>; onClear: () => void; onError: (msg: string) => void;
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
        if (item.status === 'completed') { onClear(); await onComplete(item); }
        else if (item.status === 'failed') { onClear(); onError(item.error ?? fallbackError); }
        else { onProgress?.(item); timer = window.setTimeout(() => void step(), intervalMs); }
      } catch (err) {
        if (active) { onClear(); onError(errMsg(err)); }
      }
    };
    timer = window.setTimeout(() => void step(), intervalMs);
    return () => { active = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [id, intervalMs, fetchItem, fallbackError, onProgress, onComplete, onClear, onError]);
}

function AttentionSection({ attentionChecks, activeSignals, retestingId, dismissingId, onRetest, onCleanup, onDismiss, onFixPr, onViewCheckup }: {
  attentionChecks: CheckItem[]; activeSignals: Signal[]; retestingId: string | null; dismissingId: string | null;
  onRetest: (id: string) => void; onCleanup: (id: string) => void; onDismiss: (s: Signal) => void;
  onFixPr: (a: Action) => void; onViewCheckup: (d: Diagnosis, name: string) => void;
}) {
  const totalAttention = attentionChecks.length + activeSignals.length;
  return (
    <section aria-label="Needs attention" className="mt-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="m-0 flex items-center gap-2 font-display text-[17px] text-ink">
          <span>Needs attention</span>
          {totalAttention > 0 && <span className="font-sans text-sm font-medium tabular-nums text-muted">{totalAttention}</span>}
        </h2>
      </div>
      {totalAttention === 0 ? (
        <EmptyState title="All healthy" detail="No issues found." />
      ) : (
        <div className="flex flex-col gap-3">
          {attentionChecks.map((check) => <CheckAttentionCard key={check.id} check={check} busy={retestingId === check.id} onRetest={onRetest} onCleanup={onCleanup} onFixPr={onFixPr} onViewCheckup={onViewCheckup} />)}
          {activeSignals.map((sig) => <SignalAttentionCard key={sig.id} signal={sig} busy={dismissingId === sig.id} onDismiss={onDismiss} onFixPr={onFixPr} onViewCheckup={onViewCheckup} />)}
        </div>
      )}
    </section>
  );
}

function ToastStack({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  if (!toasts.length) return null;
  return (
    <div aria-live="polite" className="fixed bottom-5 left-1/2 z-50 flex w-[min(480px,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-2">
      {toasts.map((t) => (
        <div key={t.id} className="flex items-start justify-between gap-3 rounded-[11px] bg-ink px-3.5 py-3 text-on-ink shadow-float">
          <div className="min-w-0">
            <div className="text-sm font-semibold">{t.title}</div>
            {t.body && <div className="mt-0.5 text-[13px] opacity-85">{t.body}</div>}
          </div>
          <button type="button" aria-label="Dismiss notification" onClick={() => onDismiss(t.id)} className="focus-ring grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-on-ink opacity-75 hover:opacity-100 sm:h-8 sm:w-8">×</button>
        </div>
      ))}
    </div>
  );
}

/** Doctor v2 health console: single canonical status bar, attention cards, quiet passing accordion, cleanup modal, and checkup drawer. */
export function DoctorPage() {
  const [snapshot, setSnapshot] = useState<HealthSnapshot | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [initRetry, setInitRetry] = useState(0);
  const initAttemptsRef = useRef(0);
  const hasSnapshotRef = useRef(false);
  const [error, setError] = useState('');
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeCheckupId, setActiveCheckupId] = useState<string | null>(null);
  const [activeCleanup, setActiveCleanup] = useState<ActiveCleanup | null>(null);
  const [lastCheckup, setLastCheckup] = useState<Checkup | null>(null);
  const [retestingId, setRetestingId] = useState<string | null>(null);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [historyItems, setHistoryItems] = useState<Signal[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const historyRequestedRef = useRef(false);
  const [cleanupCheckId, setCleanupCheckId] = useState<string | null>(null);
  const [drawerData, setDrawerData] = useState<CheckupDrawerData | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeq = useRef(0);
  const mountedRef = useRef(true);

  const pushToast = useCallback((title: string, body?: string) => {
    const id = ++toastSeq.current;
    setToasts((prev) => [...prev.slice(-2), { id, title, body }]);
    window.setTimeout(() => { if (mountedRef.current) setToasts((prev) => prev.filter((t) => t.id !== id)); }, 5000);
  }, []);

  const applyStatusLoad = useCallback((res: Awaited<ReturnType<typeof getDoctorStatus>>) => {
    if (res.state === 'ok') {
      hasSnapshotRef.current = true;
      initAttemptsRef.current = 0;
      setInitRetry(0);
      setSnapshot(res.snapshot); setInitializing(false);
      setActiveRunId(res.snapshot.activeRun?.id ?? null);
      setActiveCheckupId(res.snapshot.activeCheckup?.id ?? null);
      setActiveCleanup(res.snapshot.activeCleanup ?? null);
      setError('');
      return;
    }
    if (hasSnapshotRef.current) return;
    initAttemptsRef.current += 1;
    if (initAttemptsRef.current <= MAX_INIT_RETRIES) {
      setInitializing(true);
      setInitRetry(initAttemptsRef.current);
      setError('');
    } else {
      setInitializing(false);
      setInitRetry(0);
      setError('Doctor is still starting up. Try running checks again shortly.');
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try { const res = await getDoctorStatus(); if (mountedRef.current) applyStatusLoad(res); }
    catch (err) { if (mountedRef.current) { setInitializing(false); setInitRetry(0); setError(errMsg(err)); } }
  }, [applyStatusLoad]);

  useEffect(() => {
    mountedRef.current = true;
    initAttemptsRef.current = 0;
    void getDoctorStatus().then(
      (res) => { if (mountedRef.current) applyStatusLoad(res); },
      (err) => { if (mountedRef.current) { setInitializing(false); setInitRetry(0); setError(errMsg(err)); } },
    );
    return () => { mountedRef.current = false; };
  }, [applyStatusLoad]);

  useEffect(() => {
    if (!initializing || snapshot || initRetry === 0) return;
    const timer = window.setTimeout(() => void refreshStatus(), INIT_RETRY_BASE_MS * initRetry);
    return () => window.clearTimeout(timer);
  }, [initializing, snapshot, initRetry, refreshStatus]);

  const clearRun = useCallback(() => setActiveRunId(null), []);
  const clearCheckup = useCallback(() => setActiveCheckupId(null), []);
  const clearCleanup = useCallback(() => setActiveCleanup(null), []);
  const onRunComplete = useCallback(async () => { await refreshStatus(); if (mountedRef.current) pushToast('Checks finished', 'Health snapshot updated.'); }, [pushToast, refreshStatus]);
  const onCheckupComplete = useCallback(async (chk: Checkup) => { setLastCheckup(chk); await refreshStatus(); if (mountedRef.current) pushToast('Checkup finished', chk.summary ?? 'Diagnoses updated.'); }, [pushToast, refreshStatus]);
  const onCleanupProgress = useCallback((job: CleanupJob) => {
    setActiveCleanup({ id: job.id, previewId: job.previewId, checkId: job.checkId, status: job.status === 'queued' ? 'queued' : 'running', totalTargets: job.totalTargets, completedTargets: job.completedTargets, totalBytes: job.totalBytes, reclaimedBytes: job.reclaimedBytes, startedAt: job.startedAt });
  }, []);
  const onCleanupJobComplete = useCallback(async (job: CleanupJob) => {
    if (job.check && job.overallStatus && job.counts) {
      setSnapshot((prev) => prev && ({ ...prev, checks: prev.checks.map((c) => (c.id === job.check!.id ? job.check! : c)), overallStatus: job.overallStatus!, counts: job.counts!, activeCleanup: undefined, ...(job.checkedAt && { checkedAt: job.checkedAt }), ...(job.snapshotId && { snapshotId: job.snapshotId }) }));
    } else await refreshStatus();
    if (mountedRef.current) {
      const failedCount = job.failed?.length ?? 0;
      pushToast(`Freed ${formatBytes(job.reclaimedBytes)}`, failedCount > 0 ? `${plural(failedCount, 'item')} skipped.` : `${job.check?.name ?? 'Disk usage'} updated.`);
    }
  }, [pushToast, refreshStatus]);

  useAsyncPoll({ id: activeRunId, intervalMs: 400, fetchItem: getDoctorRun, fallbackError: 'Check run failed.', onComplete: onRunComplete, onClear: clearRun, onError: setError });
  useAsyncPoll({ id: activeCheckupId, intervalMs: 600, fetchItem: getDoctorCheckup, fallbackError: 'Checkup failed.', onComplete: onCheckupComplete, onClear: clearCheckup, onError: setError });
  useAsyncPoll({ id: activeCleanup?.id ?? null, intervalMs: 400, fetchItem: getDoctorCleanupJob, fallbackError: 'Storage cleanup failed.', onProgress: onCleanupProgress, onComplete: onCleanupJobComplete, onClear: clearCleanup, onError: setError });

  const onRunChecks = async () => {
    if (activeRunId) return;
    setError('');
    try { setActiveRunId((await createDoctorRun()).id); } catch (err) { setError(errMsg(err)); }
  };
  const onStartCheckup = async () => {
    if (activeCheckupId) return;
    const c = snapshot?.counts;
    if (c && c.failing + c.warning + c.activeSignals === 0) return pushToast('All healthy', 'Nothing to investigate — every check is passing.');
    setError('');
    try {
      const chk = await createDoctorCheckup();
      setActiveCheckupId(chk.id);
      setSnapshot((prev) => prev && ({ ...prev, activeCheckup: { id: chk.id, status: 'running', trigger: chk.trigger, startedAt: chk.startedAt, sessionKey: chk.sessionKey } }));
    } catch (err) { setError(errMsg(err)); }
  };
  const onRetest = async (checkId: string) => {
    if (retestingId) return;
    setRetestingId(checkId); setError('');
    try {
      const res = await retestDoctorCheck(checkId);
      setSnapshot((prev) => prev && ({
        ...prev, checks: prev.checks.map((c) => (c.id === res.check.id ? res.check : c)),
        activeSignals: res.check.status === 'passing' ? prev.activeSignals.filter((s) => !(s.subjectType === 'check' && s.subjectId === res.check.id)) : prev.activeSignals,
        overallStatus: res.overallStatus, counts: res.counts, checkedAt: res.checkedAt, ...(res.snapshotId && { snapshotId: res.snapshotId }),
      }));
      pushToast(res.check.status === 'passing' ? `${res.check.name} is passing` : `Retested ${res.check.name}`, res.check.status === 'passing' ? (res.check.passingDetail ?? 'Check passed.') : res.check.title);
    } catch (err) { setError(errMsg(err)); } finally { setRetestingId(null); }
  };
  const onDismissSignal = async (signal: Signal) => {
    if (dismissingId) return;
    setDismissingId(signal.id); setError('');
    try {
      const res = await dismissDoctorSignal(signal.id);
      setSnapshot((prev) => prev && ({ ...prev, activeSignals: prev.activeSignals.filter((s) => s.id !== signal.id), overallStatus: res.overallStatus, counts: res.counts }));
      setHistoryItems((prev) => [res.signal, ...prev.filter((x) => x.id !== res.signal.id)]);
      pushToast('Signal dismissed', signal.title);
    } catch (err) { setError(errMsg(err)); } finally { setDismissingId(null); }
  };
  const loadHistory = useCallback(async (cursor?: string) => {
    setHistoryLoading(true);
    try {
      const res = await listDoctorSignals({ state: 'all', cursor, limit: 25 });
      const closed = res.items.filter((s) => s.state !== 'active');
      setHistoryItems((prev) => (cursor ? [...prev, ...closed] : closed));
      setHistoryCursor(res.nextCursor);
    } catch (err) { setError(errMsg(err)); } finally { setHistoryLoading(false); }
  }, []);

  const ensureHistoryLoaded = useCallback(() => {
    if (historyRequestedRef.current) return;
    historyRequestedRef.current = true;
    void loadHistory();
  }, [loadHistory]);

  const attentionChecks = useMemo(() => (snapshot?.checks ?? [])
    .filter((c) => c.status === 'failing' || c.status === 'warning')
    .sort((a, b) => (a.status === 'failing' ? 0 : 1) - (b.status === 'failing' ? 0 : 1)), [snapshot]);
  const openDiagnosisDrawer = (diagnosis: Diagnosis, subjectName: string) => setDrawerData({
    title: `Checkup — ${subjectName}`, sessionKey: lastCheckup?.sessionKey ?? diagnosis.checkupId, checkup: lastCheckup ?? undefined, focusDiagnosis: { subjectName, diagnosis },
  });
  const onFixPr = (a: Action) => pushToast(a.label, 'Start a session from Quack to open a fix PR.');

  return (
    <main className="mx-auto max-w-[920px] px-4 pt-3 pb-16 sm:px-6 lg:pt-8">
      <PageHeader
        title="Doctor" desktopOnlyTitle lead={<StatusLead snapshot={snapshot} initializing={initializing} />}
        actions={
          <>
            <IconButton label="Run checks" title="Run checks" size="sm" disabled={Boolean(activeRunId)} onClick={() => void onRunChecks()}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={activeRunId ? 'animate-spin' : ''}><path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" /></svg>
            </IconButton>
            <Button variant="secondary" size="sm" disabled={Boolean(activeCheckupId) || !snapshot} onClick={() => void onStartCheckup()}>Checkup</Button>
          </>
        }
      />
      {(activeRunId || activeCheckupId) && (
        <StatusStrip
          tone="info" className="mt-3"
          message={activeRunId ? 'Running checks…' : 'Checkup in progress — investigating current issues.'}
          actionLabel={activeCheckupId ? 'View transcript' : undefined}
          onAction={activeCheckupId ? () => setDrawerData({ title: 'Checkup in progress', active: snapshot?.activeCheckup, sessionKey: snapshot?.activeCheckup?.sessionKey }) : undefined}
        />
      )}
      {activeCleanup && <CleanupProgressStrip cleanup={activeCleanup} />}
      {error && <Alert className="mt-3">{error}</Alert>}

      {snapshot && (
        <>
          <AttentionSection
            attentionChecks={attentionChecks} activeSignals={snapshot.activeSignals} retestingId={retestingId} dismissingId={dismissingId}
            onRetest={(id) => void onRetest(id)} onCleanup={setCleanupCheckId} onDismiss={(s) => void onDismissSignal(s)} onFixPr={onFixPr} onViewCheckup={openDiagnosisDrawer}
          />
          <PassingChecksDisclosure checks={snapshot.checks} retestingId={retestingId} onRetest={(id) => void onRetest(id)} />
        </>
      )}

      <SignalHistoryDisclosure
        items={historyItems} loading={historyLoading} hasMore={Boolean(historyCursor)}
        onOpen={ensureHistoryLoaded}
        onLoadMore={() => { if (historyCursor) void loadHistory(historyCursor); }}
      />

      {cleanupCheckId && <CleanupModal checkId={cleanupCheckId} onStarted={(job) => { setCleanupCheckId(null); if (job.status === 'completed') void onCleanupJobComplete(job); else onCleanupProgress(job); }} onClose={() => setCleanupCheckId(null)} />}
      {drawerData && <CheckupDrawer data={drawerData} onClose={() => setDrawerData(null)} />}
      <ToastStack toasts={toasts} onDismiss={(id) => setToasts((prev) => prev.filter((x) => x.id !== id))} />
    </main>
  );
}
