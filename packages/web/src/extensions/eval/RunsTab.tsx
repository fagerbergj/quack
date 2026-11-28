import { useEffect, useState, type FormEvent } from 'react';
import { probeSignIn } from '../../auth.ts';
import { cancelEvalRun, compareEvalRuns, setRunBaseline, splitModel, startEvalRun, type ComparisonReport, type Dataset, type DeploymentModelRow, type EvalRun, type EvalTrack } from './api.ts';
import { ComparisonView } from './ComparisonView.tsx';

const pct = (v: number) => `${(v * 100).toFixed(0)}%`;
const REOPEN_MS = 2_000;

type LaunchFields = { agent: string; model: string; promptOverride: string; temperature: string; thinkingLevel: string; artifactKind: string; judgeModel: string; decisionModel: string };

function buildAgentSubject(fields: LaunchFields) {
  const m = fields.model.trim() ? splitModel(fields.model) : undefined;
  if (fields.model.trim() && !m) return { error: 'Model override must be provider/model, e.g. local/qwen.' };
  const temp = fields.temperature.trim() ? Number(fields.temperature) : undefined;
  const params = { ...(temp !== undefined && Number.isFinite(temp) && { temperature: temp }), ...(fields.thinkingLevel.trim() && { thinkingLevel: fields.thinkingLevel.trim() }) };
  const model = m ? { ...m, ...(Object.keys(params).length > 0 && { params }) } : undefined;
  return { subject: { track: 'agent', agent: fields.agent, ...(model && { model }), ...(fields.promptOverride.trim() && { promptOverride: fields.promptOverride }) } };
}

function buildJudgeSubject(fields: LaunchFields) {
  const jm = splitModel(fields.judgeModel);
  if (!jm) return { error: 'Judge model must be provider/model, e.g. local/qwen.' };
  const dm = fields.decisionModel.trim() ? splitModel(fields.decisionModel) : null;
  if (fields.decisionModel.trim() && !dm) return { error: 'Decision model must be provider/model, e.g. clef/clef.' };
  return { subject: { track: 'judge', artifactKind: fields.artifactKind, judgeModel: jm, decisionModel: dm } };
}

const buildSubject = (track: EvalTrack, fields: LaunchFields) => (track === 'agent' ? buildAgentSubject(fields) : buildJudgeSubject(fields));

function LaunchForm({ datasets, models, onStarted, onError }: { datasets: Dataset[]; models: DeploymentModelRow[]; onStarted: () => void; onError: (m: string) => void }) {
  const [track, setTrack] = useState<EvalTrack>('judge');
  const [datasetId, setDatasetId] = useState('');
  const [name, setName] = useState('');
  const [agent, setAgent] = useState('reviewer');
  const [model, setModel] = useState('');
  const [promptOverride, setPromptOverride] = useState('');
  const [temperature, setTemperature] = useState('');
  const [thinkingLevel, setThinkingLevel] = useState('');
  const [artifactKind, setArtifactKind] = useState('github.review');
  const [judgeModel, setJudgeModel] = useState('');
  const [decisionModel, setDecisionModel] = useState('');
  const [repeat, setRepeat] = useState('1');
  const [busy, setBusy] = useState(false);

  const matching = datasets.filter((d) => d.track === track && d.latestVersion > 0);
  const chosenId = datasetId && matching.some((d) => d.id === datasetId) ? datasetId : (matching[0]?.id ?? '');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosenId) return onError('Pin at least one dataset version before starting a run.');
    const built = buildSubject(track, { agent, model, promptOverride, temperature, thinkingLevel, artifactKind, judgeModel, decisionModel });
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
    <form onSubmit={submit} className="mb-4 grid gap-2.5 rounded-[18px] border border-line bg-surface p-4 shadow-card sm:grid-cols-2">
      <label className="flex flex-col gap-1 text-xs text-muted">
        Track
        <select value={track} onChange={(e) => setTrack(e.target.value as EvalTrack)} className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-sm text-ink">
          <option value="judge">Judge</option>
          <option value="agent">Agent</option>
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted">
        Dataset
        <select value={chosenId} onChange={(e) => setDatasetId(e.target.value)} className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-sm text-ink">
          {matching.length === 0 && <option value="">No pinned datasets</option>}
          {matching.map((d) => <option key={d.id} value={d.id}>{d.name} (v{d.latestVersion})</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted">
        Run name
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={`${track}-candidate`} className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-sm text-ink" />
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted">
        Repeats
        <input type="number" min={1} value={repeat} onChange={(e) => setRepeat(e.target.value)} className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-sm text-ink" />
      </label>
      {track === 'agent' ? (
        <>
          <label className="flex flex-col gap-1 text-xs text-muted">
            Agent
            <input value={agent} onChange={(e) => setAgent(e.target.value)} className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-sm text-ink" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted">
            Model override (provider/model)
            <input list="eval-model-list" value={model} onChange={(e) => setModel(e.target.value)} placeholder="optional" className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-sm text-ink" />
          </label>
          <details className="sm:col-span-2 rounded-lg border border-line bg-canvas px-3 py-2 text-xs">
            <summary className="cursor-pointer font-medium text-muted">Prompt &amp; parameter overrides (A/B)</summary>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-muted">
                Temperature
                <input type="number" step="0.1" value={temperature} onChange={(e) => setTemperature(e.target.value)} placeholder="default" className="rounded-lg border border-line bg-surface px-2.5 py-1 text-ink" />
              </label>
              <label className="flex flex-col gap-1 text-muted">
                Thinking level
                <input value={thinkingLevel} onChange={(e) => setThinkingLevel(e.target.value)} placeholder="e.g. medium / high" className="rounded-lg border border-line bg-surface px-2.5 py-1 text-ink" />
              </label>
              <label className="flex flex-col gap-1 text-muted sm:col-span-2">
                Prompt override (Markdown)
                <textarea rows={3} value={promptOverride} onChange={(e) => setPromptOverride(e.target.value)} placeholder="Optional full system prompt override for prompt A/B testing" className="rounded-lg border border-line bg-surface px-2.5 py-1.5 font-mono text-xs text-ink" />
              </label>
            </div>
          </details>
        </>
      ) : (
        <>
          <label className="flex flex-col gap-1 text-xs text-muted">
            Artifact kind
            <input value={artifactKind} onChange={(e) => setArtifactKind(e.target.value)} className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-sm text-ink" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted">
            Judge model (provider/model)
            <input list="eval-model-list" value={judgeModel} onChange={(e) => setJudgeModel(e.target.value)} placeholder="local/qwen3.8-flash-next" required className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-sm text-ink" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted sm:col-span-2">
            Decision model (optional provider/model)
            <input list="eval-model-list" value={decisionModel} onChange={(e) => setDecisionModel(e.target.value)} placeholder="clef/clef" className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-sm text-ink" />
          </label>
        </>
      )}
      <datalist id="eval-model-list">
        {models.map((m) => <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`} />)}
      </datalist>
      <div className="sm:col-span-2 flex justify-end">
        <button type="submit" disabled={busy} className="cursor-pointer rounded-lg border-0 bg-ink px-4 py-2 text-xs font-semibold text-canvas disabled:opacity-50">{busy ? 'Starting…' : 'Start run'}</button>
      </div>
    </form>
  );
}

export function RunsTab({ runs, datasets, models, reload, setError }: { runs: EvalRun[]; datasets: Dataset[]; models: DeploymentModelRow[]; reload: () => void; setError: (m: string) => void }) {
  const [filter, setFilter] = useState<'all' | EvalTrack>('all');
  const [baselinesOnly, setBaselinesOnly] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [report, setReport] = useState<ComparisonReport>();
  const [compareFrom, setCompareFrom] = useState<string>('');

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
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {(['all', 'judge', 'agent'] as const).map((t) => (
            <button key={t} type="button" onClick={() => setFilter(t)} className={`cursor-pointer rounded-full border px-3 py-1 text-xs font-medium ${filter === t ? 'border-ink bg-ink text-canvas' : 'border-line bg-surface text-muted hover:text-ink'}`}>
              {t === 'all' ? 'All tracks' : t === 'judge' ? 'Judge' : 'Agent'}
            </button>
          ))}
          <label className="ml-1 flex items-center gap-1.5 text-xs text-muted">
            <input type="checkbox" checked={baselinesOnly} onChange={(e) => setBaselinesOnly(e.target.checked)} />
            Baselines only
          </label>
        </div>
        <button type="button" onClick={() => setLaunching(!launching)} className="cursor-pointer rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-soft">
          {launching ? 'Close launcher' : 'New run'}
        </button>
      </div>

      {launching && <LaunchForm datasets={datasets} models={models} onStarted={() => (setLaunching(false), reload())} onError={setError} />}
      {report && <ComparisonView report={report} datasetId={runs.find((r) => r.id === report.candidateRunId)?.datasetId ?? ''} onClose={() => setReport(undefined)} onError={setError} />}

      {runs.filter((r) => r.status === 'completed').length > 1 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted">
          <label className="flex items-center gap-1.5">
            Compare against
            <select value={compareFrom} onChange={(e) => setCompareFrom(e.target.value)} className="rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-ink">
              <option value="">Marked baseline</option>
              {runs.filter((r) => r.status === 'completed').map((r) => <option key={r.id} value={r.id}>{r.name} ({r.id.slice(0, 10)})</option>)}
            </select>
          </label>
        </div>
      )}

      {visible.length === 0 ? (
        <p className="text-sm text-muted">No eval runs yet.</p>
      ) : (
        <ul className="m-0 list-none divide-y divide-line rounded-[18px] border border-line bg-surface p-0 shadow-card">
          {visible.map((r) => {
            const base = baselineFor(r);
            return (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-[14px] font-semibold text-ink">{r.name}</span>
                    <span className="rounded-full bg-soft px-2 py-0.5 text-[11px] font-medium text-muted">{r.track}</span>
                    <span className="rounded-full bg-soft px-2 py-0.5 text-[11px] text-muted">{r.status}</span>
                    {r.isBaseline && <span className="rounded-full bg-link-bg px-2 py-0.5 text-[11px] font-semibold text-link">{r.baselineTag ?? 'baseline'}</span>}
                  </div>
                  <div className="mt-0.5 text-xs tabular-nums text-muted">
                    v{r.datasetVersion} · {r.gitSha.slice(0, 8)}
                    {r.summary && ` · pass ${pct(r.summary.passRate)} (${r.summary.passedTrials}/${r.summary.totalTrials}${r.summary.failedTrials ? `, ${r.summary.failedTrials} failed` : ''}) · $${r.summary.totalCostUsd.toFixed(4)} · p50 ${r.summary.medianActiveMs}ms`}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {base && r.status === 'completed' && (
                    <button type="button" onClick={() => compare(base, r)} className="cursor-pointer rounded-lg border border-line bg-canvas px-2.5 py-1 text-xs font-medium text-ink hover:bg-soft">Compare</button>
                  )}
                  {r.status === 'completed' && (
                    <button type="button" onClick={() => toggleBaseline(r)} className="cursor-pointer rounded-lg border border-line bg-canvas px-2.5 py-1 text-xs text-muted hover:bg-soft hover:text-ink">
                      {r.isBaseline ? 'Unset baseline' : 'Set baseline'}
                    </button>
                  )}
                  {(r.status === 'queued' || r.status === 'running') && (
                    <button type="button" onClick={() => cancel(r)} className="cursor-pointer rounded-lg border border-line bg-canvas px-2.5 py-1 text-xs text-danger hover:bg-soft">Cancel</button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
