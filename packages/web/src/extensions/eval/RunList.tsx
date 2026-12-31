import { useEffect, useState, type SubmitEvent } from 'react';
import { probeSignIn } from '../../auth.ts';
import { ConfirmDialog } from '../../Dialog.tsx';
import { errMsg } from '../../format.ts';
import { ActionMenu, Button, Card, Field, ListCard, MenuDivider, MenuItem, StatusMark, Textarea, type Mark } from '../../ui/index.ts';
import { cancelEvalRun, compareEvalRuns, deleteEvalRun, regradeEvalRun, setRunBaseline, splitModel, startEvalRun, type ComparisonReport, type Dataset, type DeploymentModelRow, type EvalRun, type EvalTrack } from './api.ts';
import { ComparisonView } from './ComparisonView.tsx';
import { fmtCost, fmtDuration, fmtPct, passRateOf, plural, trackLabel } from './format.ts';
import { RunDetail } from './RunDetail.tsx';
import { AgentEnvFields, JudgeOptionFields, pickPinnedDataset, TrackDatasetFields } from './ui.tsx';

const REOPEN_MS = 2_000;

type LaunchFields = {
  agent: string; model: string; promptOverride: string;
  artifactKind: string; rubricName: string; judgeModel: string; decisionModel: string; reuse: boolean; decisionOnly: boolean;
};

function buildSubject(track: EvalTrack, fields: LaunchFields) {
  if (track === 'agent') {
    const m = fields.model.trim() ? splitModel(fields.model) : undefined;
    if (fields.model.trim() && !m) return { error: 'Model override must be in provider/model format.' };
    return { subject: { track: 'agent', agent: fields.agent, ...(m && { model: m }), ...(fields.promptOverride.trim() && { promptOverride: fields.promptOverride }) } };
  }
  const jm = splitModel(fields.judgeModel);
  if (!jm) return { error: 'Judge model must be in provider/model format.' };
  const dm = fields.decisionModel.trim() ? splitModel(fields.decisionModel) : null;
  if (fields.decisionModel.trim() && !dm) return { error: 'Decision model must be in provider/model format.' };
  const rubric = fields.rubricName.trim();
  return { subject: { track: 'judge', artifactKind: fields.artifactKind, ...(rubric && { rubricName: rubric }), judgeModel: jm, decisionModel: dm, reuse: fields.reuse, decisionOnly: fields.decisionOnly } };
}

export function useWatchActiveRun(runs: EvalRun[], reload: () => void) {
  const activeKey = runs.filter((r) => r.status === 'queued' || r.status === 'running').map((r) => r.id).sort().join(',');
  useEffect(() => {
    if (!activeKey || typeof EventSource === 'undefined') return;
    const sources: EventSource[] = [];
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let live = true;
    const open = (id: string) => {
      if (!live) return;
      const es = new EventSource(`apps/eval/runs/${encodeURIComponent(id)}/watch`);
      sources.push(es);
      es.addEventListener('update', () => reload());
      es.onerror = () => {
        if (es.readyState === EventSource.CLOSED && live) {
          void probeSignIn();
          timers.push(setTimeout(() => open(id), REOPEN_MS));
        }
      };
    };
    for (const id of activeKey.split(',')) open(id);
    return () => { live = false; timers.forEach(clearTimeout); sources.forEach((es) => es.close()); };
  }, [activeKey, reload]);
}

const sameCompareScope = (a: EvalRun, b: EvalRun) =>
  a.suiteId ? b.suiteId === a.suiteId : !b.suiteId && b.track === a.track && b.datasetId === a.datasetId;

const baselineFor = (runs: EvalRun[], r: EvalRun) =>
  runs.find((b) => b.isBaseline && b.id !== r.id && sameCompareScope(r, b))
  ?? runs.find((b) => b.status === 'completed' && b.id !== r.id && sameCompareScope(r, b));

export function useRunActions(runs: EvalRun[], reload: () => void, setError: (m: string) => void) {
  const [report, setReport] = useState<ComparisonReport>();
  const [inspected, setInspected] = useState<EvalRun>();
  const [pendingDelete, setPendingDelete] = useState<EvalRun>();
  const [deleting, setDeleting] = useState(false);

  const runAction = async (fn: () => Promise<unknown>, refresh = true) => {
    try { await fn(); if (refresh) reload(); } catch (err) { setError(errMsg(err)); }
  };

  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    const target = pendingDelete;
    setDeleting(true);
    try {
      await deleteEvalRun(target.id);
      setPendingDelete(undefined);
      setInspected((cur) => (cur?.id === target.id ? undefined : cur));
      setReport((cur) => (cur && (cur.baselineRunId === target.id || cur.candidateRunId === target.id) ? undefined : cur));
      reload();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setDeleting(false);
    }
  };

  const reportCand = report ? runs.find((r) => r.id === report.candidateRunId) : undefined;
  const reportBaselines = reportCand ? runs.filter((b) => b.status === 'completed' && b.id !== reportCand.id && sameCompareScope(reportCand, b)) : [];

  return {
    report, setReport, inspected, setInspected, reportCand, reportBaselines,
    pendingDelete, deleting,
    requestDelete: (r: EvalRun) => setPendingDelete(r),
    cancelDelete: () => { if (!deleting) setPendingDelete(undefined); },
    confirmDelete,
    toggleBaseline: (r: EvalRun) => runAction(() => setRunBaseline(r.id, !r.isBaseline)),
    compare: (baseId: string, candId: string) => runAction(async () => { setInspected(undefined); setReport(await compareEvalRuns(baseId, candId)); }, false),
    inspect: (r: EvalRun) => { setReport(undefined); setInspected(r); },
    regrade: (r: EvalRun) => runAction(() => regradeEvalRun(r.id)),
    cancel: (r: EvalRun) => runAction(() => cancelEvalRun(r.id)),
  };
}

export function LaunchForm({ datasets, models, onStarted, onCancel, onError }: {
  datasets: Dataset[]; models: DeploymentModelRow[]; onStarted: () => void; onCancel: () => void; onError: (m: string) => void;
}) {
  const [track, setTrack] = useState<EvalTrack>('judge');
  const [datasetId, setDatasetId] = useState('');
  const [name, setName] = useState('');
  const [agent, setAgent] = useState('quack');
  const [model, setModel] = useState('');
  const [networkMode, setNetworkMode] = useState('strict-offline');
  const [sleeperMode, setSleeperMode] = useState('');
  const [promptOverride, setPromptOverride] = useState('');
  const [promptOpen, setPromptOpen] = useState(false);
  const [artifactKind, setArtifactKind] = useState('github.review');
  const [rubricName, setRubricName] = useState('');
  const [judgeModel, setJudgeModel] = useState('');
  const [decisionModel, setDecisionModel] = useState('');
  const [reuse, setReuse] = useState(false);
  const [decisionOnly, setDecisionOnly] = useState(false);
  const [repeat, setRepeat] = useState('1');
  const [busy, setBusy] = useState(false);

  const { matching, chosenId } = pickPinnedDataset(datasets, track, datasetId);

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!chosenId) return onError('Pin at least one dataset version before starting a run.');
    const built = buildSubject(track, { agent, model, promptOverride, artifactKind, rubricName, judgeModel, decisionModel, reuse, decisionOnly });
    if ('error' in built) return onError(built.error!);
    const environment = track === 'agent' ? { networkMode, ...(sleeperMode && { sleeperMode }) } : undefined;
    setBusy(true);
    try {
      await startEvalRun({ track, datasetId: chosenId, name: name || `${track}-run`, subject: built.subject, ...(environment && { environment }), repeat: Number(repeat) || 1 });
      onError(''); onStarted();
    } catch (err) { onError(errMsg(err)); } finally { setBusy(false); }
  };

  return (
    <Card>
      <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
        <TrackDatasetFields track={track} onTrack={setTrack} datasetId={chosenId} onDataset={setDatasetId} matching={matching} />
        <Field label="Run name" value={name} onChange={(e) => setName(e.target.value)} placeholder={`${track}-candidate`} />
        <Field label="Repeats" type="number" min={1} value={repeat} onChange={(e) => setRepeat(e.target.value)} />
        {track === 'agent' ? (
          <>
            <Field label="Agent" list="eval-target-list" value={agent} onChange={(e) => setAgent(e.target.value)} />
            <Field label="Model override (provider/model)" list="eval-model-list" value={model} onChange={(e) => setModel(e.target.value)} placeholder="optional" />
            <AgentEnvFields networkMode={networkMode} onNetworkMode={setNetworkMode} sleeperMode={sleeperMode} onSleeperMode={setSleeperMode} />
            <div className="border-t border-line pt-2.5 sm:col-span-2">
              <button
                type="button"
                aria-expanded={promptOpen}
                onClick={() => setPromptOpen((v) => !v)}
                className="focus-ring flex w-full cursor-pointer items-center justify-between rounded-md border-0 bg-transparent py-1 text-left text-xs font-medium text-ink-2 hover:text-ink"
              >
                <span>Prompt override (A/B)</span>
                <span aria-hidden="true" className={`text-base leading-none text-muted transition-transform ${promptOpen ? 'rotate-90' : ''}`}>›</span>
              </button>
              {promptOpen && (
                <Textarea label="Prompt override (Markdown)" wrapperClassName="mt-2" rows={3} value={promptOverride} onChange={(e) => setPromptOverride(e.target.value)} placeholder="Optional full system prompt override" className="bg-surface font-mono text-xs" />
              )}
            </div>
          </>
        ) : (
          <>
            <Field label="Artifact kind" value={artifactKind} onChange={(e) => setArtifactKind(e.target.value)} />
            <Field label="Judge model (provider/model)" list="eval-model-list" value={judgeModel} onChange={(e) => setJudgeModel(e.target.value)} placeholder="provider/model" required />
            <Field label="Decision model (optional provider/model)" wrapperClassName="sm:col-span-2" list="eval-model-list" value={decisionModel} onChange={(e) => setDecisionModel(e.target.value)} placeholder="clef/clef" />
            <JudgeOptionFields rubricName={rubricName} onRubricName={setRubricName} reuse={reuse} onReuse={setReuse} decisionOnly={decisionOnly} onDecisionOnly={setDecisionOnly} />
          </>
        )}
        <datalist id="eval-model-list">{models.map((m) => <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`} />)}</datalist>
        <div className="flex justify-end gap-2 sm:col-span-2">
          <Button onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>{busy ? 'Starting…' : 'Start run'}</Button>
        </div>
      </form>
    </Card>
  );
}

function statusMarkFor(run?: EvalRun): [Mark, string] {
  if (!run) return ['draft', 'No runs yet'];
  if (run.status === 'queued') return ['draft', 'Queued'];
  if (run.status === 'cancelled') return ['draft', 'Cancelled'];
  if (run.status === 'failed' || !run.summary) return ['bad', 'Failed'];
  const rate = passRateOf(run.summary);
  if (rate >= 1 && run.summary.failedTrials === 0) return ['ok', 'All passed'];
  return run.summary.passedTrials === 0 ? ['bad', 'All failed'] : ['need', 'Partial pass'];
}

export function RunStatus({ run }: { run?: EvalRun }) {
  if (run?.status === 'running') {
    return (
      <span role="img" aria-label="Running" title="Running" className="mt-0.5 grid h-4 w-4 flex-none place-items-center">
        <span className="h-2.5 w-2.5 motion-safe:animate-pulse rounded-full bg-info" />
      </span>
    );
  }
  const [mark, label] = statusMarkFor(run);
  return <span className="mt-0.5 flex-none"><StatusMark mark={mark} label={label} /></span>;
}

export function ScoreColumn({ run }: { run?: EvalRun }) {
  if (!run) return null;
  if (run.status === 'running' || run.status === 'queued') {
    const p = run.progress;
    const done = p ? p.completedTrials + p.failedTrials : 0;
    if (done <= 0 || !p) return null;
    return (
      <div className="flex flex-none flex-col items-end tabular-nums">
        <span className="text-[12px] font-medium text-muted">{p.passedTrials}/{done} passed</span>
        {p.failedTrials > 0 && <span className="text-[11px] text-warning">{plural(p.failedTrials, 'error')}</span>}
      </div>
    );
  }
  if (!run.summary) return null;
  const rate = passRateOf(run.summary);
  const tone = rate >= 1 && !run.summary.failedTrials ? 'text-success' : rate === 0 ? 'text-danger' : 'text-ink';
  return (
    <div className="flex flex-none flex-col items-end tabular-nums">
      <span className={`text-[14.5px] leading-tight font-semibold ${tone}`}>{fmtPct(rate)}</span>
      <span className="text-[11.5px] text-muted">{run.summary.passedTrials}/{run.summary.totalTrials}</span>
      {run.summary.failedTrials > 0 && <span className="text-[11px] text-warning">{plural(run.summary.failedTrials, 'error')}</span>}
    </div>
  );
}

function ActiveRunSubtitle({ run }: { run: EvalRun }) {
  const p = run.progress ?? run.summary;
  const total = p?.totalTrials ?? 0;
  const failed = p?.failedTrials ?? 0;
  const passed = p?.passedTrials ?? 0;
  const done = p ? p.completedTrials + failed : 0;
  const running = run.status === 'running';
  const text = total > 0
    ? `${running ? 'Running' : 'Queued'} — ${done}/${total} trials (${Math.round((done / total) * 100)}%)`
    : running ? 'Starting trials…' : 'Waiting in queue';
  const title = done > 0 ? `${passed}/${done} passed${failed > 0 ? `, ${plural(failed, 'error')}` : ''}` : undefined;
  return <span title={title} className="truncate text-[12.5px] text-muted tabular-nums">{text}</span>;
}

function RunDetails({ run }: { run: EvalRun }) {
  if (run.status === 'running' || run.status === 'queued') return <ActiveRunSubtitle run={run} />;
  if (!run.summary) return <span className="text-[12.5px] text-muted">{run.status === 'cancelled' ? 'Cancelled' : 'Failed'}</span>;
  const s = run.summary;
  const detailTitle = [
    run.isBaseline && (run.baselineTag ?? 'Baseline'),
    `Total cost ${fmtCost(s.totalCostUsd)}`,
    `${trackLabel(run.track)} v${run.datasetVersion}`,
    run.gitSha.slice(0, 8),
  ].filter(Boolean).join(', ');
  return (
    <span title={detailTitle} className="truncate text-[12.5px] text-muted tabular-nums">
      {fmtDuration(s.medianActiveMs)} median
    </span>
  );
}

function RunRow({ run, base, onCompare, onInspect, onRegrade, onToggleBaseline, onCancel, onDelete }: {
  run: EvalRun; base?: EvalRun; onCompare: () => void; onInspect: () => void; onRegrade: () => void; onToggleBaseline: () => void; onCancel: () => void; onDelete: () => void;
}) {
  const active = run.status === 'queued' || run.status === 'running';
  const canCompare = Boolean(base && run.status === 'completed');
  return (
    <li className="relative flex items-start gap-3 py-3 pr-1.5 pl-4 hover:bg-soft/70">
      <RunStatus run={run} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {canCompare || !active ? (
          <button type="button" onClick={canCompare ? onCompare : onInspect} title={run.name} className="line-clamp-2 cursor-pointer border-0 bg-transparent p-0 text-left text-[14.5px] leading-snug font-semibold text-ink outline-none [overflow-wrap:anywhere] after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:outline-accent-ink">
            {run.name}
          </button>
        ) : (
          <span title={run.name} className="line-clamp-2 text-[14.5px] leading-snug font-semibold text-ink [overflow-wrap:anywhere]">{run.name}</span>
        )}
        <RunDetails run={run} />
      </div>
      <div className="flex flex-none items-center gap-1">
        <ScoreColumn run={run} />
        {active ? (
          <Button variant="danger" size="sm" onClick={onCancel} className="relative z-10 mr-2">Cancel</Button>
        ) : (
          <ActionMenu label={`More for ${run.name}`} widthClass="min-w-48">
            {canCompare && <MenuItem onSelect={onCompare}>Compare with baseline</MenuItem>}
            <MenuItem onSelect={onInspect}>Inspect trials</MenuItem>
            {run.status === 'completed' && run.track === 'judge' && <MenuItem onSelect={onRegrade}>Regrade</MenuItem>}
            {run.status === 'completed' && <MenuItem onSelect={onToggleBaseline}>{run.isBaseline ? 'Unset baseline' : 'Set baseline'}</MenuItem>}
            <MenuDivider />
            <MenuItem tone="danger" onSelect={onDelete}>Delete</MenuItem>
          </ActionMenu>
        )}
      </div>
    </li>
  );
}

type RunActions = ReturnType<typeof useRunActions>;

export function ActiveComparison({ actions, datasetId, models = [], onError }: { actions: RunActions; datasetId?: string; models?: DeploymentModelRow[]; onError: (m: string) => void }) {
  if (actions.inspected) return <RunDetail key={actions.inspected.id} run={actions.inspected} onClose={() => actions.setInspected(undefined)} />;
  if (!actions.report) return null;
  return (
    <ComparisonView
      key={actions.report.id} report={actions.report} datasetId={datasetId ?? actions.reportCand?.datasetId ?? ''}
      baselines={actions.reportBaselines} models={models}
      onSwitchBaseline={(baseId) => actions.compare(baseId, actions.report!.candidateRunId)}
      onRefresh={() => actions.compare(actions.report!.baselineRunId, actions.report!.candidateRunId)}
      onClose={() => actions.setReport(undefined)} onError={onError}
    />
  );
}

export function RunListCard({ items, allRuns, actions }: { items: EvalRun[]; allRuns: EvalRun[]; actions: RunActions }) {
  const deleteTarget = actions.pendingDelete && items.some((r) => r.id === actions.pendingDelete!.id) ? actions.pendingDelete : undefined;
  return (
    <>
      <ListCard>
        {items.map((r) => {
          const base = baselineFor(allRuns, r);
          return (
            <RunRow
              key={r.id} run={r} base={base}
              onCompare={() => base && actions.compare(base.id, r.id)} onInspect={() => actions.inspect(r)}
              onRegrade={() => actions.regrade(r)} onToggleBaseline={() => actions.toggleBaseline(r)} onCancel={() => actions.cancel(r)}
              onDelete={() => actions.requestDelete(r)}
            />
          );
        })}
      </ListCard>
      {deleteTarget && (
        <ConfirmDialog
          title="Delete run?"
          message={<>Delete <strong>{deleteTarget.name}</strong> and its trials? This cannot be undone.</>}
          confirmLabel="Delete"
          danger
          busy={actions.deleting}
          onConfirm={() => void actions.confirmDelete()}
          onCancel={actions.cancelDelete}
        />
      )}
    </>
  );
}
