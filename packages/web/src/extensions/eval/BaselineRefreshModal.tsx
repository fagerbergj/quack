import { useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { errMsg, plural } from '../../format.ts';
import { Button, IconButton, Meter } from '../../ui/index.ts';
import {
  cancelBaselineRefreshJob, startBaselineRefresh,
  type BaselineRefreshJob, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite,
} from './api.ts';

const isCandidateModel = (m: DeploymentModelRow) =>
  m.provider !== 'clef' && m.api !== 'systemone' && !/^(clef\b|.*(embed|asr|diariz|whisper|transcrib))/i.test(m.modelId);

const suiteLatestVersion = (suite: EvalSuite, datasets: Dataset[]) =>
  Math.max(1, datasets.find((d) => d.id === suite.datasetId)?.latestVersion ?? (typeof suite.datasetVersion === 'number' ? suite.datasetVersion : 1));

function isCellCurrent(modelKey: string, suite: EvalSuite, latestVer: number, runs: EvalRun[]): boolean {
  return runs.some((r) => {
    if (r.status !== 'completed' || (r.suiteId ? r.suiteId !== suite.id : r.datasetId !== suite.datasetId)) return false;
    const subj = r.subject as { model?: { provider?: string; modelId?: string }; judgeModel?: { provider?: string; modelId?: string } };
    const ref = subj.model ?? subj.judgeModel;
    return ref?.provider && ref?.modelId && `${ref.provider}/${ref.modelId}` === modelKey && r.datasetVersion >= latestVer;
  });
}

export function BaselineProgressBar({ job, onUpdated, onError }: { job: BaselineRefreshJob; onUpdated: (job: BaselineRefreshJob) => void; onError: (msg: string) => void }) {
  const [cancelling, setCancelling] = useState(false);
  const done = job.progress.completedRuns + job.progress.failedRuns;
  const active = job.status === 'queued' || job.status === 'running';

  const onCancel = async () => {
    setCancelling(true);
    try { onUpdated(await cancelBaselineRefreshJob(job.jobId)); } catch (err) { onError(errMsg(err)); } finally { setCancelling(false); }
  };

  return (
    <div role="status" aria-label="Baseline refresh progress" className="flex flex-wrap items-center gap-3 rounded-xl border border-accent/40 bg-surface px-3.5 py-2.5 text-xs">
      <div className="min-w-48 flex-1">
        <div className="flex items-center justify-between gap-2 font-semibold text-ink">
          <span title={job.skippedCount > 0 ? `${job.skippedCount} up to date skipped` : undefined}>Baseline refresh ({job.plannedCount} planned)</span>
          <span className="tabular-nums text-muted">{done} / {job.progress.totalRuns}</span>
        </div>
        <div className="mt-1.5"><Meter value={done} max={Math.max(1, job.progress.totalRuns)} label="Baseline refresh progress" tone={job.status === 'failed' ? 'danger' : 'accent'} /></div>
      </div>
      {active && <Button size="sm" disabled={cancelling} onClick={onCancel}>{cancelling ? 'Cancelling…' : 'Cancel'}</Button>}
    </div>
  );
}

const MODES = [
  ['stale_and_missing', 'Stale & missing only', 'Skip up-to-date runs.'],
  ['force_all', 'Force re-run all', 'Include up-to-date runs.'],
] as const;

export function BaselineRefreshModal({ open, initialSuiteId, models, suites, datasets, runs, onStarted, onClose, onError }: {
  open: boolean; initialSuiteId?: string; models: DeploymentModelRow[]; suites: EvalSuite[]; datasets: Dataset[]; runs: EvalRun[];
  onStarted: (job: BaselineRefreshJob) => void; onClose: () => void; onError: (msg: string) => void;
}) {
  const candidates = models.filter(isCandidateModel).map((m) => `${m.provider}/${m.modelId}`);
  const [mode, setMode] = useState<'stale_and_missing' | 'force_all'>('stale_and_missing');
  const [selectedModels, setSelectedModels] = useState<string[]>(() => candidates);
  const [selectedSuites, setSelectedSuites] = useState<string[]>(() => (initialSuiteId ? [initialSuiteId] : suites.map((s) => s.id)));
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const activeModels = selectedModels.length ? selectedModels : candidates;
  const activeSuites = suites.filter((s) => !selectedSuites.length || selectedSuites.includes(s.id));
  let planned = 0;
  let skipped = 0;
  for (const mk of activeModels) {
    for (const s of activeSuites) {
      if (mode === 'stale_and_missing' && isCellCurrent(mk, s, suiteLatestVersion(s, datasets), runs)) skipped++;
      else planned++;
    }
  }

  const toggle = (set: typeof setSelectedModels, id: string) => set((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));

  const onSubmit = async () => {
    setBusy(true);
    try {
      const job = await startBaselineRefresh({ mode, ...(selectedModels.length > 0 && { modelKeys: selectedModels }), ...(selectedSuites.length > 0 && { suiteIds: selectedSuites }) });
      onStarted(job); onClose();
    } catch (err) { onError(errMsg(err)); } finally { setBusy(false); }
  };

  return (
    <Dialog labelledBy="baseline-modal-title" onClose={onClose} className="fixed top-1/2 left-1/2 z-50 max-h-[90vh] w-[min(540px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-2xl border border-line bg-surface p-5 shadow-card">
      <div className="flex items-start justify-between gap-2">
        <h2 id="baseline-modal-title" className="m-0 text-[17px] font-semibold text-ink">Re-run baseline</h2>
        <IconButton label="Close modal" size="sm" onClick={onClose}>✕</IconButton>
      </div>

      <fieldset className="mt-4 border-0 p-0">
        <legend className="text-xs font-semibold text-ink">Mode</legend>
        {MODES.map(([val, title, desc]) => (
          <label key={val} className={`mt-2 flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 text-xs ${mode === val ? 'border-accent bg-soft' : 'border-line'}`}>
            <input type="radio" name="baseline-mode" value={val} checked={mode === val} onChange={() => setMode(val)} className="mt-0.5" />
            <span><strong className="text-ink">{title}</strong><span className="mt-0.5 block text-muted">{desc}</span></span>
          </label>
        ))}
      </fieldset>

      {candidates.length > 0 && (
        <div className="mt-4">
          <p className="m-0 text-xs font-semibold text-ink">Candidate models</p>
          <div className="mt-1.5 max-h-36 overflow-auto rounded-xl border border-line px-3 py-1.5">
            {candidates.map((mk) => (
              <label key={mk} className="flex cursor-pointer items-center gap-2 py-1 text-xs text-ink-2">
                <input type="checkbox" checked={selectedModels.includes(mk)} onChange={() => toggle(setSelectedModels, mk)} />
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
                  <input type="checkbox" checked={selectedSuites.includes(s.id)} onChange={() => toggle(setSelectedSuites, s.id)} />
                  <span>{s.name}</span>
                </span>
                <span className="font-mono text-muted">v{suiteLatestVersion(s, datasets)}</span>
              </label>
            ))}
          </div>
        </div>
      )}

      <p className="m-0 mt-4 text-xs font-medium text-ink tabular-nums">{plural(planned, 'run')} to start</p>
      <p className="m-0 mt-1 text-[11px] text-muted tabular-nums">
        {mode === 'force_all' ? 'All selected model × suite combinations will re-run. Historical runs are preserved.'
          : skipped > 0 ? `${skipped} up to date skipped. Historical runs are preserved.`
          : 'Historical runs are preserved; new runs appear as they finish.'}
      </p>

      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={busy || planned === 0} onClick={onSubmit}>{busy ? 'Starting…' : 'Start baseline run'}</Button>
      </div>
    </Dialog>
  );
}
