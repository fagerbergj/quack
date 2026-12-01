import { useEffect, useState, type FormEvent } from 'react';
import { probeSignIn } from '../../auth.ts';
import { MoreIcon } from '../../MoreIcon.tsx';
import { StatusMark } from '../../StatusIcon.tsx';
import { useMenu } from '../../useMenu.ts';
import { cancelEvalRun, compareEvalRuns, setRunBaseline, splitModel, startEvalRun, type ComparisonReport, type Dataset, type DeploymentModelRow, type EvalRun, type EvalTrack } from './api.ts';
import { ComparisonView } from './ComparisonView.tsx';
import { BTN_PRIMARY, BTN_SECONDARY, CARD, FIELD, fmtCost, fmtDuration, fmtPct, LIST, LIST_ROW, passRateOf, plural, runDayLabel, SECTION_HEAD, trackLabel } from './format.ts';
import { pickPinnedDataset, Segmented, ToggleChip, TrackDatasetFields } from './ui.tsx';

const REOPEN_MS = 2_000;
const ICON_BTN = 'relative z-10 grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted hover:bg-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-link';
const MENU_ITEM = 'flex min-h-11 w-full cursor-pointer items-center border-0 bg-transparent px-3 text-left text-[13.5px] hover:bg-soft focus-visible:bg-soft focus-visible:outline-none';

type LaunchFields = { agent: string; model: string; promptOverride: string; artifactKind: string; judgeModel: string; decisionModel: string };

function buildAgentSubject(fields: LaunchFields) {
  const m = fields.model.trim() ? splitModel(fields.model) : undefined;
  if (fields.model.trim() && !m) return { error: 'Model override must be provider/model, e.g. local/qwen.' };
  return { subject: { track: 'agent', agent: fields.agent, ...(m && { model: m }), ...(fields.promptOverride.trim() && { promptOverride: fields.promptOverride }) } };
}

function buildJudgeSubject(fields: LaunchFields) {
  const jm = splitModel(fields.judgeModel);
  if (!jm) return { error: 'Judge model must be provider/model, e.g. local/qwen.' };
  const dm = fields.decisionModel.trim() ? splitModel(fields.decisionModel) : null;
  if (fields.decisionModel.trim() && !dm) return { error: 'Decision model must be provider/model, e.g. clef/clef.' };
  return { subject: { track: 'judge', artifactKind: fields.artifactKind, judgeModel: jm, decisionModel: dm } };
}

const buildSubject = (track: EvalTrack, fields: LaunchFields) => (track === 'agent' ? buildAgentSubject(fields) : buildJudgeSubject(fields));

function LaunchForm({ datasets, models, onStarted, onCancel, onError }: {
  datasets: Dataset[]; models: DeploymentModelRow[]; onStarted: () => void; onCancel: () => void; onError: (m: string) => void;
}) {
  const [track, setTrack] = useState<EvalTrack>('judge');
  const [datasetId, setDatasetId] = useState('');
  const [name, setName] = useState('');
  const [agent, setAgent] = useState('reviewer');
  const [model, setModel] = useState('');
  const [promptOverride, setPromptOverride] = useState('');
  const [artifactKind, setArtifactKind] = useState('github.review');
  const [judgeModel, setJudgeModel] = useState('');
  const [decisionModel, setDecisionModel] = useState('');
  const [repeat, setRepeat] = useState('1');
  const [busy, setBusy] = useState(false);

  const { matching, chosenId } = pickPinnedDataset(datasets, track, datasetId);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosenId) return onError('Pin at least one dataset version before starting a run.');
    const built = buildSubject(track, { agent, model, promptOverride, artifactKind, judgeModel, decisionModel });
    if ('error' in built) return onError(built.error!);
    setBusy(true);
    try {
      await startEvalRun({ track, datasetId: chosenId, name: name || `${track}-run`, subject: built.subject, repeat: Number(repeat) || 1 });
      onError('');
      onStarted();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className={`${CARD} grid gap-3 sm:grid-cols-2`}>
      <TrackDatasetFields track={track} onTrack={setTrack} datasetId={chosenId} onDataset={setDatasetId} matching={matching} />
      <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
        Run name
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={`${track}-candidate`} className={FIELD} />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
        Repeats
        <input type="number" min={1} value={repeat} onChange={(e) => setRepeat(e.target.value)} className={FIELD} />
      </label>
      {track === 'agent' ? (
        <>
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
            Agent
            <input value={agent} onChange={(e) => setAgent(e.target.value)} className={FIELD} />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
            Model override (provider/model)
            <input list="eval-model-list" value={model} onChange={(e) => setModel(e.target.value)} placeholder="optional" className={FIELD} />
          </label>
          <details className="rounded-xl border border-line bg-soft px-3 py-2 text-xs sm:col-span-2">
            <summary className="cursor-pointer font-medium text-ink-2">Prompt override (A/B)</summary>
            <label className="mt-2 flex flex-col gap-1 text-ink-2">
              Prompt override (Markdown)
              <textarea rows={3} value={promptOverride} onChange={(e) => setPromptOverride(e.target.value)} placeholder="Optional full system prompt override" className="rounded-[10px] border border-line bg-surface px-2.5 py-2 font-mono text-xs text-ink outline-none focus:border-accent" />
            </label>
          </details>
        </>
      ) : (
        <>
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
            Artifact kind
            <input value={artifactKind} onChange={(e) => setArtifactKind(e.target.value)} className={FIELD} />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
            Judge model (provider/model)
            <input list="eval-model-list" value={judgeModel} onChange={(e) => setJudgeModel(e.target.value)} placeholder="local/qwen3.8-flash-next" required className={FIELD} />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2 sm:col-span-2">
            Decision model (optional provider/model)
            <input list="eval-model-list" value={decisionModel} onChange={(e) => setDecisionModel(e.target.value)} placeholder="clef/clef" className={FIELD} />
          </label>
        </>
      )}
      <datalist id="eval-model-list">
        {models.map((m) => <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`} />)}
      </datalist>
      <div className="flex justify-end gap-2 sm:col-span-2">
        <button type="button" onClick={onCancel} className={BTN_SECONDARY}>Cancel</button>
        <button type="submit" disabled={busy} className={BTN_PRIMARY}>{busy ? 'Starting…' : 'Start run'}</button>
      </div>
    </form>
  );
}

function RunStatus({ run }: { run: EvalRun }) {
  if (run.status === 'running') {
    return (
      <span role="img" aria-label="Running" title="Running" className="grid h-4 w-4 flex-none place-items-center">
        <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-info" />
      </span>
    );
  }
  if (run.status === 'queued') return <StatusMark mark="draft" label="Queued" />;
  if (run.status === 'cancelled') return <StatusMark mark="draft" label="Cancelled" />;
  if (run.status === 'failed' || !run.summary) return <StatusMark mark="bad" label="Failed" />;
  const rate = passRateOf(run.summary);
  if (rate >= 1 && run.summary.failedTrials === 0) return <StatusMark mark="ok" label="All passed" />;
  if (run.summary.passedTrials === 0) return <StatusMark mark="bad" label="All failed" />;
  return <StatusMark mark="need" label="Partial pass" />;
}

function RunMenu({ run, base, onCompare, onToggleBaseline }: {
  run: EvalRun; base?: EvalRun; onCompare: () => void; onToggleBaseline: () => void;
}) {
  const menu = useMenu();
  return (
    <div ref={menu.root} onKeyDown={menu.keys} className="relative flex-none">
      <button ref={menu.button} type="button" aria-label={`More for ${run.name}`} aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle} className={ICON_BTN}>
        <MoreIcon />
      </button>
      {menu.open && (
        <div role="menu" aria-label={`More for ${run.name}`} className="absolute right-0 z-20 mt-1 min-w-48 rounded-xl border border-line-strong bg-surface py-1 shadow-float">
          {base && (
            <button type="button" role="menuitem" onClick={() => (menu.close(false), onCompare())} className={`${MENU_ITEM} text-ink`}>
              Compare with baseline
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => (menu.close(false), onToggleBaseline())} className={`${MENU_ITEM} text-ink`}>
            {run.isBaseline ? 'Unset baseline' : 'Set baseline'}
          </button>
          <div className="mt-1 border-t border-line px-3 py-1.5 font-mono text-[11px] text-muted">
            v{run.datasetVersion} · {run.gitSha.slice(0, 8)}
          </div>
        </div>
      )}
    </div>
  );
}

function runSubline(r: EvalRun): string {
  const head = trackLabel(r.track);
  if (!r.summary) return `${head} · ${r.status} · v${r.datasetVersion}`;
  const s = r.summary;
  const counts = `${s.passedTrials}/${s.totalTrials} passed${s.failedTrials ? `, ${s.failedTrials} failed` : ''}`;
  return `${head} · ${counts} · ${fmtDuration(s.medianActiveMs)} · ${fmtCost(s.totalCostUsd)}`;
}

function RunRow({ run, base, onCompare, onToggleBaseline, onCancel }: {
  run: EvalRun; base?: EvalRun; onCompare: () => void; onToggleBaseline: () => void; onCancel: () => void;
}) {
  const active = run.status === 'queued' || run.status === 'running';
  const rate = run.summary ? passRateOf(run.summary) : undefined;
  const rateTone = rate === undefined ? '' : rate >= 1 && !run.summary?.failedTrials ? 'text-success' : rate === 0 ? 'text-danger' : 'text-ink';
  const canCompare = Boolean(base && run.status === 'completed');

  return (
    <li className={`relative flex min-h-14 items-center gap-3 py-2.5 pr-1.5 pl-4 hover:bg-soft/70 ${LIST_ROW}`}>
      <RunStatus run={run} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          {canCompare ? (
            <button type="button" onClick={onCompare} title={run.name} className="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-[14.5px] font-semibold text-ink outline-none after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:outline-link">
              {run.name}
            </button>
          ) : (
            <span title={run.name} className="min-w-0 truncate text-[14.5px] font-semibold text-ink">{run.name}</span>
          )}
          {run.isBaseline && (
            <span className="flex-none rounded-md bg-soft px-1.5 py-0.5 text-[11px] font-semibold text-accent-ink">
              {run.baselineTag ?? 'Baseline'}
            </span>
          )}
        </div>
        <span title={runSubline(run)} className="truncate text-[12.5px] text-muted tabular-nums">
          {runSubline(run)}
        </span>
      </div>
      {rate !== undefined && (
        <span className={`flex-none text-[14px] font-semibold tabular-nums ${rateTone}`}>{fmtPct(rate)}</span>
      )}
      {active ? (
        <button type="button" onClick={onCancel} className="relative z-10 mr-2 min-h-9 cursor-pointer rounded-[10px] border border-line bg-surface px-3 text-xs font-medium text-danger hover:bg-danger-bg">
          Cancel
        </button>
      ) : (
        run.status === 'completed' && <RunMenu run={run} base={base} onCompare={onCompare} onToggleBaseline={onToggleBaseline} />
      )}
    </li>
  );
}

export function RunsTab({ runs, datasets, models, reload, setError }: {
  runs: EvalRun[]; datasets: Dataset[]; models: DeploymentModelRow[]; reload: () => void; setError: (m: string) => void;
}) {
  const [filter, setFilter] = useState<'all' | EvalTrack>('all');
  const [baselinesOnly, setBaselinesOnly] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [report, setReport] = useState<ComparisonReport>();
  const [compareFrom, setCompareFrom] = useState<string>('');
  const [now] = useState(Date.now);

  const activeId = runs.find((r) => r.status === 'queued' || r.status === 'running')?.id;
  useEffect(() => {
    if (!activeId || typeof EventSource === 'undefined') return;
    let es: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const open = () => {
      if (!live) return;
      es = new EventSource(`apps/eval/runs/${encodeURIComponent(activeId)}/watch`);
      es.addEventListener('update', () => reload());
      es.onerror = () => {
        if (es?.readyState === EventSource.CLOSED && live) {
          void probeSignIn();
          retry = setTimeout(open, REOPEN_MS);
        }
      };
    };
    open();
    return () => {
      live = false;
      clearTimeout(retry);
      es?.close();
    };
  }, [activeId, reload]);

  const visible = runs.filter((r) => (filter === 'all' || r.track === filter) && (!baselinesOnly || r.isBaseline));
  const completed = runs.filter((r) => r.status === 'completed');
  const baselineCount = runs.filter((r) => r.isBaseline).length;
  const days = Map.groupBy(visible, (r) => runDayLabel(r.createdAt, now));

  const baselineFor = (r: EvalRun) =>
    (compareFrom && compareFrom !== r.id ? runs.find((b) => b.id === compareFrom && b.track === r.track && b.datasetId === r.datasetId) : undefined)
    ?? runs.find((b) => b.isBaseline && b.id !== r.id && b.track === r.track && b.datasetId === r.datasetId);

  const toggleBaseline = async (r: EvalRun) => {
    try {
      await setRunBaseline(r.id, !r.isBaseline);
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const compare = async (base: EvalRun, cand: EvalRun) => {
    try {
      setReport(await compareEvalRuns(base.id, cand.id));
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const cancel = async (r: EvalRun) => {
    try {
      await cancelEvalRun(r.id);
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented label="Filter by track" value={filter} options={[['all', 'All'], ['judge', 'Judge'], ['agent', 'Agent']]} onChange={setFilter} />
          <ToggleChip active={baselinesOnly} onToggle={() => setBaselinesOnly((b) => !b)}>Baselines</ToggleChip>
        </div>
        <button type="button" onClick={() => setLaunching((v) => !v)} className={launching ? BTN_SECONDARY : BTN_PRIMARY}>
          {launching ? 'Close' : 'New run'}
        </button>
      </div>

      {launching && <LaunchForm datasets={datasets} models={models} onStarted={() => (setLaunching(false), reload())} onCancel={() => setLaunching(false)} onError={setError} />}
      {report && <ComparisonView report={report} datasetId={runs.find((r) => r.id === report.candidateRunId)?.datasetId ?? ''} onClose={() => setReport(undefined)} onError={setError} />}

      {visible.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[13px] text-ink-2">
          <span>
            {plural(visible.length, 'run')}
            {baselineCount > 0 && !baselinesOnly ? ` · ${plural(baselineCount, 'baseline')}` : ''}
          </span>
          {completed.length > 1 && (
            <label className="inline-flex items-center gap-2 text-xs text-muted">
              <span className="whitespace-nowrap">Compare vs</span>
              <select value={compareFrom} onChange={(e) => setCompareFrom(e.target.value)} className="h-8 max-w-48 rounded-lg border border-line bg-surface px-2 text-xs text-ink outline-none focus:border-accent">
                <option value="">Marked baseline</option>
                {completed.map((r) => <option key={r.id} value={r.id}>{r.name} ({r.id.slice(0, 8)})</option>)}
              </select>
            </label>
          )}
        </div>
      )}

      {visible.length === 0 ? (
        <p className="m-0 px-1 text-sm text-muted">No eval runs yet.</p>
      ) : (
        <div className="flex flex-col gap-5">
          {[...days].map(([day, list]) => (
            <section key={day} aria-label={day}>
              <h2 className={SECTION_HEAD}>{day}</h2>
              <ul className={LIST}>
                {list.map((r) => {
                  const base = baselineFor(r);
                  return (
                    <RunRow
                      key={r.id}
                      run={r}
                      base={base}
                      onCompare={() => base && compare(base, r)}
                      onToggleBaseline={() => toggleBaseline(r)}
                      onCancel={() => cancel(r)}
                    />
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
