import { useState } from 'react';
import { Button, IconButton, Meter } from '../../ui/index.ts';
import {
  cancelBaselineRefreshJob,
  startBaselineRefresh,
  type BaselineRefreshJob,
  type Dataset,
  type DeploymentModelRow,
  type EvalRun,
  type EvalSuite,
} from './api.ts';

function isCandidateModel(m: DeploymentModelRow): boolean {
  return m.provider !== 'clef' && m.api !== 'systemone' && !/^(clef\b|.*(embed|asr|diariz|whisper|transcrib))/i.test(m.modelId);
}

function suiteLatestVersion(suite: EvalSuite, datasets: Dataset[]): number {
  const ds = datasets.find((d) => d.id === suite.datasetId);
  return Math.max(1, ds?.latestVersion ?? (typeof suite.datasetVersion === 'number' ? suite.datasetVersion : 1));
}

function isCellCurrent(modelKey: string, suite: EvalSuite, latestVer: number, runs: EvalRun[]): boolean {
  return runs.some((r) => {
    if (r.status !== 'completed') return false;
    if (r.suiteId ? r.suiteId !== suite.id : r.datasetId !== suite.datasetId) return false;
    const subj = r.subject as { model?: { provider?: string; modelId?: string }; judgeModel?: { provider?: string; modelId?: string } };
    const ref = subj.model ?? subj.judgeModel;
    const rk = ref?.provider && ref?.modelId ? `${ref.provider}/${ref.modelId}` : '';
    return rk === modelKey && r.datasetVersion >= latestVer;
  });
}

export function BaselineProgressBar({ job, onUpdated, onError }: {
  job: BaselineRefreshJob;
  onUpdated: (job: BaselineRefreshJob) => void;
  onError: (msg: string) => void;
}) {
  const [cancelling, setCancelling] = useState(false);
  const done = job.progress.completedRuns + job.progress.failedRuns;
  const total = Math.max(1, job.progress.totalRuns);
  const active = job.status === 'queued' || job.status === 'running';

  const onCancel = async () => {
    setCancelling(true);
    try {
      onUpdated(await cancelBaselineRefreshJob(job.jobId));
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setCancelling(false);
    }
  };

  return (
    <div role="status" aria-label="Baseline refresh progress" className="flex flex-wrap items-center gap-3 rounded-xl border border-accent/40 bg-surface px-3.5 py-2.5 text-xs">
      <div className="min-w-48 flex-1">
        <div className="flex items-center justify-between gap-2 font-semibold text-ink">
          <span title={job.skippedCount > 0 ? `${job.skippedCount} up to date skipped` : undefined}>
            Baseline refresh ({job.plannedCount} planned)
          </span>
          <span className="tabular-nums text-muted">{done} / {job.progress.totalRuns}</span>
        </div>
        <div className="mt-1.5">
          <Meter value={done} max={total} label="Baseline refresh progress" tone={job.status === 'failed' ? 'danger' : 'accent'} />
        </div>
      </div>
      {active && (
        <Button size="sm" disabled={cancelling} onClick={onCancel}>
          {cancelling ? 'Cancelling…' : 'Cancel'}
        </Button>
      )}
    </div>
  );
}

function countBaselinePlan(
  activeModels: string[],
  activeSuites: EvalSuite[],
  datasets: Dataset[],
  runs: EvalRun[],
  mode: 'stale_and_missing' | 'force_all',
): { planned: number; skipped: number } {
  let planned = 0;
  let skipped = 0;
  for (const mk of activeModels) {
    for (const s of activeSuites) {
      const current = isCellCurrent(mk, s, suiteLatestVersion(s, datasets), runs);
      if (mode === 'stale_and_missing' && current) skipped++;
      else planned++;
    }
  }
  return { planned, skipped };
}

export function BaselineRefreshModal({ open, initialSuiteId, models, suites, datasets, runs, onStarted, onClose, onError }: {
  open: boolean;
  initialSuiteId?: string;
  models: DeploymentModelRow[];
  suites: EvalSuite[];
  datasets: Dataset[];
  runs: EvalRun[];
  onStarted: (job: BaselineRefreshJob) => void;
  onClose: () => void;
  onError: (msg: string) => void;
}) {
  const candidates = models.filter(isCandidateModel).map((m) => `${m.provider}/${m.modelId}`);
  const [mode, setMode] = useState<'stale_and_missing' | 'force_all'>('stale_and_missing');
  const [selectedModels, setSelectedModels] = useState<string[]>(() => candidates);
  const [selectedSuites, setSelectedSuites] = useState<string[]>(() => (initialSuiteId ? [initialSuiteId] : suites.map((s) => s.id)));
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const activeModels = selectedModels.length ? selectedModels : candidates;
  const activeSuites = suites.filter((s) => (selectedSuites.length ? selectedSuites.includes(s.id) : true));
  const { planned, skipped } = countBaselinePlan(activeModels, activeSuites, datasets, runs, mode);

  const toggleModel = (mk: string) =>
    setSelectedModels((cur) => (cur.includes(mk) ? cur.filter((x) => x !== mk) : [...cur, mk]));
  const toggleSuite = (sid: string) =>
    setSelectedSuites((cur) => (cur.includes(sid) ? cur.filter((x) => x !== sid) : [...cur, sid]));

  const onSubmit = async () => {
    setBusy(true);
    try {
      const job = await startBaselineRefresh({
        mode,
        ...(selectedModels.length > 0 && { modelKeys: selectedModels }),
        ...(selectedSuites.length > 0 && { suiteIds: selectedSuites }),
      });
      onStarted(job);
      onClose();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" role="presentation">
      <div role="dialog" aria-modal="true" aria-labelledby="baseline-modal-title" className="max-h-[90vh] w-full max-w-[540px] overflow-auto rounded-2xl border border-line bg-surface p-5 shadow-card">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 id="baseline-modal-title" className="m-0 text-[17px] font-semibold text-ink">Re-run baseline</h2>
          </div>
          <IconButton label="Close modal" size="sm" onClick={onClose}>✕</IconButton>
        </div>

        <fieldset className="mt-4 border-0 p-0">
          <legend className="text-xs font-semibold text-ink">Mode</legend>
          <label className={`mt-2 flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 text-xs ${mode === 'stale_and_missing' ? 'border-accent bg-soft' : 'border-line'}`}>
            <input type="radio" name="baseline-mode" value="stale_and_missing" checked={mode === 'stale_and_missing'} onChange={() => setMode('stale_and_missing')} className="mt-0.5" />
            <span>
              <strong className="text-ink">Stale &amp; missing only</strong>
              <span className="mt-0.5 block text-muted">Skip up-to-date runs.</span>
            </span>
          </label>
          <label className={`mt-2 flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 text-xs ${mode === 'force_all' ? 'border-accent bg-soft' : 'border-line'}`}>
            <input type="radio" name="baseline-mode" value="force_all" checked={mode === 'force_all'} onChange={() => setMode('force_all')} className="mt-0.5" />
            <span>
              <strong className="text-ink">Force re-run all</strong>
              <span className="mt-0.5 block text-muted">Include up-to-date runs.</span>
            </span>
          </label>
        </fieldset>

        {candidates.length > 0 && (
          <div className="mt-4">
            <p className="m-0 text-xs font-semibold text-ink">Candidate models</p>
            <div className="mt-1.5 max-h-36 overflow-auto rounded-xl border border-line px-3 py-1.5">
              {candidates.map((mk) => (
                <label key={mk} className="flex cursor-pointer items-center gap-2 py-1 text-xs text-ink-2">
                  <input type="checkbox" checked={selectedModels.includes(mk)} onChange={() => toggleModel(mk)} />
                  <span className="font-mono">{mk}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        {suites.length > 0 && (
          <div className="mt-4">
            <p className="m-0 text-xs font-semibold text-ink">Suites</p>
            <div className="mt-1.5 max-h-36 overflow-auto rounded-xl border border-line px-3 py-1.5">
              {suites.map((s) => (
                <label key={s.id} className="flex cursor-pointer items-center justify-between gap-2 py-1 text-xs text-ink-2">
                  <span className="flex items-center gap-2">
                    <input type="checkbox" checked={selectedSuites.includes(s.id)} onChange={() => toggleSuite(s.id)} />
                    <span>{s.name}</span>
                  </span>
                  <span className="font-mono text-muted">v{suiteLatestVersion(s, datasets)}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <p className="m-0 mt-4 text-xs font-medium text-ink tabular-nums">
          {`${planned} run${planned === 1 ? '' : 's'} to start`}
        </p>
        <p className="m-0 mt-1 text-[11px] text-muted tabular-nums">
          {mode === 'force_all'
            ? 'All selected model × suite combinations will re-run. Historical runs are preserved.'
            : skipped > 0
              ? `${skipped} up to date skipped. Historical runs are preserved.`
              : 'Historical runs are preserved; new runs appear as they finish.'}
        </p>

        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy || planned === 0} onClick={onSubmit}>
            {busy ? 'Starting…' : 'Start baseline run'}
          </Button>
        </div>
      </div>
    </div>
  );
}
