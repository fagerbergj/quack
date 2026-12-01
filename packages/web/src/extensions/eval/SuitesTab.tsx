import { useState, type FormEvent } from 'react';
import { createSuite, splitModel, startMatrix, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite, type EvalTrack } from './api.ts';
import { BTN_PRIMARY, BTN_SECONDARY, CARD, FIELD, fmtCost, fmtDuration, LIST, LIST_ROW, subjectModel, trackLabel } from './format.ts';
import { RunStatus, ScoreColumn } from './RunList.tsx';
import { pickPinnedDataset, TrackDatasetFields } from './ui.tsx';

export function MatrixLauncher({ suites, defaultSuiteId, models, agent = 'reviewer', artifactKind = 'research.report', onLaunched, onCancel, setError }: {
  suites: EvalSuite[]; defaultSuiteId?: string; models: DeploymentModelRow[]; agent?: string; artifactKind?: string;
  onLaunched: () => void; onCancel: () => void; setError: (m: string) => void;
}) {
  const [suiteId, setSuiteId] = useState(defaultSuiteId ?? suites[0]?.id ?? '');
  const [picked, setPicked] = useState<string[]>(() => models.filter((m) => (m.contextWindow ?? 0) >= 262144).map((m) => `${m.provider}/${m.modelId}`));
  const [promptB, setPromptB] = useState('');
  const [busy, setBusy] = useState(false);

  const suite = suites.find((s) => s.id === suiteId) ?? suites[0];
  if (!suite) return null;

  const toggle = (key: string) => setPicked((cur) => (cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key]));
  const armCount = picked.length * (suite.track === 'agent' && promptB.trim() ? 2 : 1);

  const launch = async (e: FormEvent) => {
    e.preventDefault();
    if (!picked.length) return setError('Select at least one model for the matrix run.');
    setBusy(true);
    try {
      const arms = picked.flatMap((key): Array<{ label: string; subject: Record<string, unknown> }> => {
        const m = splitModel(key)!;
        if (suite.track === 'judge') {
          return [{ label: m.modelId, subject: { track: 'judge', artifactKind, judgeModel: m, decisionModel: null } }];
        }
        const base = { label: m.modelId, subject: { track: 'agent', agent, model: m } };
        return promptB.trim()
          ? [base, { label: `${m.modelId} (prompt B)`, subject: { track: 'agent', agent, model: m, promptOverride: promptB } }]
          : [base];
      });
      await startMatrix({ suiteId: suite.id, namePrefix: suite.name, arms });
      onLaunched();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={launch} className={`${CARD} flex flex-col gap-3`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[14.5px] font-semibold text-ink">Model / Prompt A/B Matrix</span>
        {!defaultSuiteId && (
          <select value={suite.id} onChange={(e) => setSuiteId(e.target.value)} aria-label="Matrix suite" className={FIELD}>
            {suites.map((s) => <option key={s.id} value={s.id}>{s.name} ({trackLabel(s.track)})</option>)}
          </select>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        {models.map((m) => {
          const key = `${m.provider}/${m.modelId}`;
          const active = picked.includes(key);
          return (
            <label key={key} className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[10px] border px-2.5 py-1.5 text-xs transition ${active ? 'border-accent bg-soft font-medium text-ink' : 'border-line bg-surface text-ink-2 hover:bg-soft'}`}>
              <input type="checkbox" checked={active} onChange={() => toggle(key)} />
              <span className="font-mono">{key}</span>
              {m.contextWindow ? <span className="text-ink-2">({Math.round(m.contextWindow / 1024)}k)</span> : null}
            </label>
          );
        })}
      </div>
      {suite.track === 'agent' && (
        <textarea rows={2} value={promptB} onChange={(e) => setPromptB(e.target.value)} placeholder="Optional Prompt B override (queues default + Prompt B per model)" className="w-full rounded-[10px] border border-line bg-soft px-3 py-2 font-mono text-xs text-ink outline-none focus:border-accent focus:bg-surface" />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted">Drains one model before swapping to the next.</span>
        <div className="flex items-center gap-2">
          <button type="button" onClick={onCancel} className={BTN_SECONDARY}>Close</button>
          <button type="submit" disabled={busy} className={BTN_PRIMARY}>
            {busy ? 'Queueing…' : `Run matrix (${armCount})`}
          </button>
        </div>
      </div>
    </form>
  );
}

export function CreateSuiteForm({ datasets, onCreated, onCancel, setError }: {
  datasets: Dataset[]; onCreated: () => void; onCancel: () => void; setError: (m: string) => void;
}) {
  const [name, setName] = useState('');
  const [track, setTrack] = useState<EvalTrack>('agent');
  const [datasetId, setDatasetId] = useState('');
  const [repeat, setRepeat] = useState('1');
  const [timeoutMin, setTimeoutMin] = useState('30');
  const [busy, setBusy] = useState(false);

  const { matching, chosenId: chosenDs } = pickPinnedDataset(datasets, track, datasetId);

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !chosenDs) return;
    const mins = Number(timeoutMin);
    const timeoutMs = Number.isFinite(mins) && mins > 0 ? Math.round(mins * 60_000) : undefined;
    setBusy(true);
    try {
      await createSuite({ name: name.trim(), track, datasetId: chosenDs, defaultRepeat: Number(repeat) || 1, ...(track === 'agent' && { environment: { networkMode: 'strict-offline', ...(timeoutMs && { timeoutMs }) } }) });
      setName('');
      onCreated();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={onCreate} className={`${CARD} grid gap-3 sm:grid-cols-2`}>
      <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
        Suite name
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New suite name" required className={FIELD} />
      </label>
      <TrackDatasetFields track={track} onTrack={setTrack} datasetId={chosenDs} onDataset={setDatasetId} matching={matching} />
      <div className="grid grid-cols-2 gap-2.5">
        <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
          Repeats
          <input type="number" min={1} value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-label="Default repeats" className={FIELD} />
        </label>
        {track === 'agent' && (
          <label className="flex flex-col gap-1 text-xs font-medium text-ink-2">
            Timeout (min)
            <input type="number" min={1} max={240} value={timeoutMin} onChange={(e) => setTimeoutMin(e.target.value)} aria-label="Timeout (min)" className={FIELD} />
          </label>
        )}
      </div>
      <div className="flex justify-end gap-2 sm:col-span-2">
        <button type="button" onClick={onCancel} className={BTN_SECONDARY}>Cancel</button>
        <button type="submit" disabled={busy} className={BTN_PRIMARY}>{busy ? 'Creating…' : 'Create suite'}</button>
      </div>
    </form>
  );
}

/** Picks the run that best represents a suite's current standing: pinned baseline, else marked baseline, else newest completed run. */
function standingRun(suite: EvalSuite, runs: EvalRun[]): { run?: EvalRun; isBaseline: boolean } {
  const byId = suite.baselineRunId ? runs.find((r) => r.id === suite.baselineRunId) : undefined;
  if (byId) return { run: byId, isBaseline: true };
  const own = runs.filter((r) => r.track === suite.track && r.datasetId === suite.datasetId);
  const marked = own.find((r) => r.isBaseline && r.status === 'completed');
  if (marked) return { run: marked, isBaseline: true };
  return { run: own.find((r) => r.status === 'completed'), isBaseline: false };
}

function suiteSubtitle(suite: EvalSuite, run: EvalRun | undefined, isBaseline: boolean): string {
  if (!run?.summary) return `${trackLabel(suite.track)} · No runs yet`;
  const who = subjectModel(run.subject) ?? trackLabel(suite.track);
  const parts = [who, fmtDuration(run.summary.medianActiveMs), fmtCost(run.summary.totalCostUsd)];
  if (!isBaseline) parts.push('latest');
  return parts.join(' · ');
}

export function SuiteScorecard({ suites, runs, onOpen }: { suites: EvalSuite[]; runs: EvalRun[]; onOpen: (suiteId: string) => void }) {
  if (suites.length === 0) return <p className="m-0 px-1 text-sm text-muted">No suites yet.</p>;
  return (
    <ul className={LIST}>
      {suites.map((s) => {
        const { run, isBaseline } = standingRun(s, runs);
        const sub = suiteSubtitle(s, run, isBaseline);
        return (
          <li key={s.id} className={LIST_ROW}>
            <button type="button" onClick={() => onOpen(s.id)} className={`flex min-h-14 w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-4 py-3 text-left transition hover:bg-soft/70 ${LIST_ROW}`}>
              <RunStatus run={run} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span title={s.name} className="truncate text-[15px] font-semibold text-ink">{s.name}</span>
                <span title={sub} className="truncate text-[12.5px] text-muted tabular-nums">{sub}</span>
              </span>
              <ScoreColumn run={run} />
              <span aria-hidden="true" className="flex-none text-[18px] leading-none text-muted">›</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
