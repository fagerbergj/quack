import { isDecisionApi } from '@quack/sdk/config-schema';
import { useState } from 'react';
import { Dialog } from '../../Dialog.tsx';
import { errMsg, plural } from '../../format.ts';
import { Button, IconButton, Meter, Segmented, ToggleChip } from '../../ui/index.ts';
import {
  cancelBaselineRefreshJob, startBaselineRefresh,
  type BaselineRefreshJob, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite, type EvalTrack,
} from './api.ts';

const NON_EVAL_MODEL_RE = /(embed|asr|diariz|whisper|transcrib)/i;

const isCandidateForTrack = (m: DeploymentModelRow, track?: EvalTrack) => {
  if (NON_EVAL_MODEL_RE.test(m.modelId)) return false;
  if (track === 'judge') return true;
  return m.provider !== 'clef' && !(m.api && isDecisionApi(m.api)) && !/^clef\b/i.test(m.modelId);
};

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

function countPlannedCells(
  activeModels: string[],
  activeSuites: EvalSuite[],
  mode: 'stale_and_missing' | 'force_all',
  datasets: Dataset[],
  runs: EvalRun[],
) {
  let planned = 0;
  let skipped = 0;
  for (const mk of activeModels) {
    for (const s of activeSuites) {
      if (mode === 'stale_and_missing' && isCellCurrent(mk, s, suiteLatestVersion(s, datasets), runs)) skipped++;
      else planned++;
    }
  }
  return { planned, skipped };
}

function SelectionHeader({ label, count, total, onSelectAll, onSelectTopTwo, onClear }: {
  label: string; count: number; total: number;
  onSelectAll?: () => void; onSelectTopTwo?: () => void; onClear?: () => void;
}) {
  return (
    <div className="mb-2 flex items-center justify-between gap-2">
      <div className="text-[11px] font-semibold tracking-wider text-muted uppercase">{`${label} (${count}/${total})`}</div>
      <div className="flex items-center gap-2.5 text-xs">
        {onSelectTopTwo && (
          <button type="button" onClick={onSelectTopTwo} className="focus-ring cursor-pointer border-0 bg-transparent p-0 font-medium text-link hover:underline">
            Top 2
          </button>
        )}
        {onSelectAll && count < total && (
          <button type="button" onClick={onSelectAll} className="focus-ring cursor-pointer border-0 bg-transparent p-0 font-medium text-link hover:underline">
            All
          </button>
        )}
        {onClear && count > 0 && (
          <button type="button" onClick={onClear} className="focus-ring cursor-pointer border-0 bg-transparent p-0 font-medium text-muted hover:text-ink">
            Clear
          </button>
        )}
      </div>
    </div>
  );
}

export function BaselineProgressBar({ job, onUpdated, onDismiss, onError }: {
  job: BaselineRefreshJob; onUpdated: (job: BaselineRefreshJob) => void; onDismiss?: () => void; onError: (msg: string) => void;
}) {
  const [cancelling, setCancelling] = useState(false);
  const done = job.progress.completedRuns + job.progress.failedRuns;
  const active = job.status === 'queued' || job.status === 'running';
  const heading = `${job.mode === 'force_all' ? 'Model bake-off' : 'Baseline refresh'} (${job.plannedCount} planned)`;
  const rightStatus = active
    ? `${done} / ${job.progress.totalRuns}`
    : job.status === 'completed'
      ? `Complete (${done}/${job.progress.totalRuns})`
      : job.status === 'cancelled'
        ? 'Cancelled'
        : 'Failed';

  const onCancel = async () => {
    setCancelling(true);
    try { onUpdated(await cancelBaselineRefreshJob(job.jobId)); } catch (err) { onError(errMsg(err)); } finally { setCancelling(false); }
  };

  return (
    <div role="status" aria-label="Baseline refresh progress" className="flex flex-wrap items-center gap-3 rounded-[22px] border border-line bg-surface px-4 py-3 text-xs shadow-card">
      <div className="min-w-48 flex-1">
        <div className="flex items-center justify-between gap-2 font-semibold text-ink">
          <span title={job.skippedCount > 0 ? `${job.skippedCount} up to date skipped` : undefined}>{heading}</span>
          <span className="tabular-nums text-muted">{rightStatus}</span>
        </div>
        <div className="mt-1.5">
          <Meter
            value={done}
            max={Math.max(1, job.progress.totalRuns)}
            label="Baseline refresh progress"
            tone={job.status === 'failed' ? 'danger' : job.status === 'completed' ? 'success' : 'accent'}
          />
        </div>
      </div>
      {active ? (
        <Button size="sm" disabled={cancelling} onClick={onCancel}>{cancelling ? 'Cancelling…' : 'Cancel'}</Button>
      ) : onDismiss ? (
        <IconButton label="Dismiss progress" size="sm" onClick={onDismiss}>×</IconButton>
      ) : null}
    </div>
  );
}

function modalCopy(mode: 'stale_and_missing' | 'force_all', track: EvalTrack | undefined, busy: boolean, modelCount: number, suiteCount: number, skipped: number) {
  const title = mode === 'force_all'
    ? (track === 'judge' ? 'Judge model bake-off' : 'Model bake-off')
    : 'Re-run baseline';
  const submitLabel = busy ? 'Starting…' : mode === 'force_all' ? 'Start bake-off' : 'Start baseline run';
  const summarySub = skipped > 0
    ? `${skipped} up to date skipped`
    : modelCount === 0 || suiteCount === 0
      ? 'Select models and suites'
      : `${plural(modelCount, 'model')}, ${plural(suiteCount, 'suite')}`;
  return { title, submitLabel, summarySub };
}

function ModelPickerSection({ candidates, selected, onToggle, onSet }: {
  candidates: string[]; selected: string[]; onToggle: (mk: string) => void; onSet: (next: string[]) => void;
}) {
  if (!candidates.length) return null;
  return (
    <div>
      <SelectionHeader
        label="Models"
        count={selected.length}
        total={candidates.length}
        onSelectTopTwo={candidates.length > 2 ? () => onSet(candidates.slice(0, 2)) : undefined}
        onSelectAll={candidates.length > 1 ? () => onSet(candidates) : undefined}
        onClear={candidates.length > 1 ? () => onSet([]) : undefined}
      />
      <div className="flex flex-wrap gap-1.5">
        {candidates.map((mk) => (
          <ToggleChip key={mk} active={selected.includes(mk)} onToggle={() => onToggle(mk)}>
            <span className="font-mono">{mk}</span>
          </ToggleChip>
        ))}
      </div>
    </div>
  );
}

function SuitePickerSection({ suites, selected, datasets, onToggle, onSet }: {
  suites: EvalSuite[]; selected: string[]; datasets: Dataset[]; onToggle: (id: string) => void; onSet: (next: string[]) => void;
}) {
  if (!suites.length) return null;
  return (
    <div className="border-t border-line pt-3.5">
      <SelectionHeader
        label="Suites"
        count={selected.length}
        total={suites.length}
        onSelectAll={suites.length > 1 ? () => onSet(suites.map((s) => s.id)) : undefined}
        onClear={suites.length > 1 ? () => onSet([]) : undefined}
      />
      <div className="flex flex-wrap gap-1.5">
        {suites.map((s) => {
          const ver = suiteLatestVersion(s, datasets);
          return (
            <ToggleChip key={s.id} active={selected.includes(s.id)} onToggle={() => onToggle(s.id)}>
              <span>{s.name}</span>
              {ver > 0 && <span className="ml-1.5 text-[11px] opacity-70 tabular-nums">v{ver}</span>}
            </ToggleChip>
          );
        })}
      </div>
    </div>
  );
}

export function BaselineRefreshModal({ open, initialSuiteId, initialTrack, initialMode = 'stale_and_missing', models, suites, datasets, runs, onStarted, onClose, onError }: {
  open: boolean; initialSuiteId?: string; initialTrack?: EvalTrack; initialMode?: 'stale_and_missing' | 'force_all';
  models: DeploymentModelRow[]; suites: EvalSuite[]; datasets: Dataset[]; runs: EvalRun[];
  onStarted: (job: BaselineRefreshJob) => void; onClose: () => void; onError: (msg: string) => void;
}) {
  const inferredTrack = initialTrack ?? (initialSuiteId ? suites.find((s) => s.id === initialSuiteId)?.track : undefined);
  const visibleSuites = inferredTrack ? suites.filter((s) => s.track === inferredTrack) : suites;
  const candidates = models.filter((m) => isCandidateForTrack(m, inferredTrack)).map((m) => `${m.provider}/${m.modelId}`);
  const [mode, setMode] = useState<'stale_and_missing' | 'force_all'>(initialMode);
  const [selectedModels, setSelectedModels] = useState<string[]>(() => candidates);
  const [selectedSuites, setSelectedSuites] = useState<string[]>(() => (initialSuiteId ? [initialSuiteId] : visibleSuites.map((s) => s.id)));
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const activeSuites = visibleSuites.filter((s) => selectedSuites.includes(s.id));
  const { planned, skipped } = countPlannedCells(selectedModels, activeSuites, mode, datasets, runs);
  const toggle = (set: typeof setSelectedModels, id: string) => set((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  const { title, submitLabel, summarySub } = modalCopy(mode, inferredTrack, busy, selectedModels.length, activeSuites.length, skipped);

  const onSubmit = async () => {
    setBusy(true);
    try {
      const allTrackSuites = Boolean(inferredTrack) && selectedSuites.length === visibleSuites.length;
      const job = await startBaselineRefresh({
        mode,
        ...(inferredTrack && { track: inferredTrack }),
        modelKeys: selectedModels,
        ...(!allTrackSuites && { suiteIds: selectedSuites }),
      });
      onStarted(job);
      onClose();
    } catch (err) {
      onError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      labelledBy="baseline-modal-title"
      onClose={onClose}
      className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-[24px] border-t border-line bg-surface text-ink shadow-lift outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[min(540px,calc(100vw-2rem))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[24px] sm:border"
    >
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
        <h2 id="baseline-modal-title" className="m-0 text-[16px] font-semibold text-ink">{title}</h2>
        <IconButton label="Close modal" size="sm" onClick={onClose}>×</IconButton>
      </div>

      <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <Segmented
          label="Refresh mode"
          value={mode}
          options={[['stale_and_missing', 'Fill missing'], ['force_all', 'Fresh bake-off']]}
          onChange={setMode}
        />
        <ModelPickerSection candidates={candidates} selected={selectedModels} onToggle={(mk) => toggle(setSelectedModels, mk)} onSet={setSelectedModels} />
        <SuitePickerSection suites={visibleSuites} selected={activeSuites.map((s) => s.id)} datasets={datasets} onToggle={(id) => toggle(setSelectedSuites, id)} onSet={setSelectedSuites} />
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-line px-5 py-3">
        <div className="min-w-0 text-xs tabular-nums">
          <div className="font-medium text-ink">{plural(planned, 'run')} to start</div>
          <div className="text-muted">{summarySub}</div>
        </div>
        <Button size="sm" variant="primary" disabled={busy || planned === 0} onClick={onSubmit}>
          {submitLabel}
        </Button>
      </div>
    </Dialog>
  );
}
