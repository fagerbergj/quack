import { useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { errMsg, plural } from '../../format.ts';
import { Button, IconButton, Meter, Segmented, ToggleChip } from '../../ui/index.ts';
import {
  cancelBaselineRefreshJob, startBaselineRefresh,
  type BaselineRefreshJob, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite,
} from './api.ts';

const DECISION_APIS = new Set(['systemone', 'openai-decisions', 'llama-cpp-classify', 'pi-decision']);

const isCandidateModel = (m: DeploymentModelRow) =>
  m.provider !== 'clef' && !(m.api && DECISION_APIS.has(m.api)) && !/^(clef\b|.*(embed|asr|diariz|whisper|transcrib))/i.test(m.modelId);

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
    <div role="status" aria-label="Baseline refresh progress" className="flex flex-wrap items-center gap-3 rounded-[22px] border border-line bg-surface px-4 py-3 text-xs shadow-card">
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
    <Dialog
      labelledBy="baseline-modal-title"
      onClose={onClose}
      className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-[24px] border-t border-line bg-surface text-ink shadow-lift outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[min(540px,calc(100vw-2rem))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[24px] sm:border"
    >
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
        <h2 id="baseline-modal-title" className="m-0 text-[16px] font-semibold text-ink">Re-run baseline</h2>
        <IconButton label="Close modal" size="sm" onClick={onClose}>×</IconButton>
      </div>

      <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <Segmented
          label="Refresh mode"
          value={mode}
          options={[['stale_and_missing', 'Stale & missing'], ['force_all', 'Re-run all']]}
          onChange={setMode}
        />

        {candidates.length > 0 && (
          <div>
            <div className="mb-2 text-[11px] font-semibold tracking-wider text-muted uppercase">Models</div>
            <div className="flex flex-wrap gap-1.5">
              {candidates.map((mk) => (
                <ToggleChip key={mk} active={selectedModels.includes(mk)} onToggle={() => toggle(setSelectedModels, mk)}>
                  <span className="font-mono">{mk}</span>
                </ToggleChip>
              ))}
            </div>
          </div>
        )}

        {suites.length > 0 && (
          <div className="border-t border-line pt-3.5">
            <div className="mb-2 text-[11px] font-semibold tracking-wider text-muted uppercase">Suites</div>
            <div className="flex flex-wrap gap-1.5">
              {suites.map((s) => {
                const ver = suiteLatestVersion(s, datasets);
                return (
                  <ToggleChip key={s.id} active={selectedSuites.includes(s.id)} onToggle={() => toggle(setSelectedSuites, s.id)}>
                    <span>{s.name}</span>
                    {ver > 0 && <span className="ml-1.5 text-[11px] opacity-70 tabular-nums">v{ver}</span>}
                  </ToggleChip>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-line px-5 py-3">
        <div className="min-w-0 text-xs tabular-nums">
          <div className="font-medium text-ink">{plural(planned, 'run')} to start</div>
          {skipped > 0 && <div className="text-muted">{skipped} up to date skipped</div>}
        </div>
        <Button size="sm" variant="primary" disabled={busy || planned === 0} onClick={onSubmit}>
          {busy ? 'Starting…' : 'Start baseline run'}
        </Button>
      </div>
    </Dialog>
  );
}
