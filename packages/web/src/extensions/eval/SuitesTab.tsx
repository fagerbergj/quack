import { useState, type FormEvent } from 'react';
import { createSuite, runSuite, splitModel, startMatrix, type Dataset, type DeploymentModelRow, type EvalSuite, type EvalTrack } from './api.ts';

function MatrixLauncher({ suites, models, agent, artifactKind, onLaunched, setError }: {
  suites: EvalSuite[]; models: DeploymentModelRow[]; agent: string; artifactKind: string;
  onLaunched: () => void; setError: (m: string) => void;
}) {
  const [suiteId, setSuiteId] = useState(suites[0]?.id ?? '');
  const [picked, setPicked] = useState<string[]>(() => models.filter((m) => (m.contextWindow ?? 0) >= 262144).map((m) => `${m.provider}/${m.modelId}`));
  const [promptB, setPromptB] = useState('');
  const [busy, setBusy] = useState(false);

  const suite = suites.find((s) => s.id === suiteId) ?? suites[0];
  if (!suite) return null;

  const toggle = (key: string) => setPicked((cur) => (cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key]));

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
    <form onSubmit={launch} className="mb-4 rounded-[18px] border border-line bg-surface p-3.5 text-xs shadow-card">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-ink">Model / Prompt A/B Matrix</span>
        <select value={suite.id} onChange={(e) => setSuiteId(e.target.value)} aria-label="Matrix suite" className="rounded-lg border border-line bg-canvas px-2.5 py-1 text-xs text-ink">
          {suites.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.track})</option>)}
        </select>
      </div>
      <div className="mb-2 flex flex-wrap gap-3 text-muted">
        {models.map((m) => {
          const key = `${m.provider}/${m.modelId}`;
          return (
            <label key={key} className="flex items-center gap-1">
              <input type="checkbox" checked={picked.includes(key)} onChange={() => toggle(key)} />
              {key}{m.contextWindow ? ` (${Math.round(m.contextWindow / 1024)}k)` : ''}
            </label>
          );
        })}
      </div>
      {suite.track === 'agent' && (
        <textarea rows={2} value={promptB} onChange={(e) => setPromptB(e.target.value)} placeholder="Optional Prompt B override (queues default + Prompt B for every selected model)" className="mb-2 w-full rounded-lg border border-line bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink" />
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-muted">Scheduler drains one model before swapping to the next.</span>
        <button type="submit" disabled={busy} className="cursor-pointer rounded-lg border-0 bg-ink px-3.5 py-1.5 text-xs font-semibold text-canvas disabled:opacity-50">
          {busy ? 'Queueing…' : `Run matrix (${picked.length * (suite.track === 'agent' && promptB.trim() ? 2 : 1)} arms)`}
        </button>
      </div>
    </form>
  );
}

export function SuitesTab({ suites, datasets, models, reload, setError, onLaunched }: {
  suites: EvalSuite[]; datasets: Dataset[]; models: DeploymentModelRow[];
  reload: () => void; setError: (m: string) => void; onLaunched: () => void;
}) {
  const [name, setName] = useState('');
  const [track, setTrack] = useState<EvalTrack>('agent');
  const [datasetId, setDatasetId] = useState('');
  const [repeat, setRepeat] = useState('1');
  const [timeoutMin, setTimeoutMin] = useState('30');
  const [agent, setAgent] = useState('reviewer');
  const [artifactKind, setArtifactKind] = useState('research.report');
  const [selectedModel, setSelectedModel] = useState('');
  const [busyId, setBusyId] = useState('');

  const matching = datasets.filter((d) => d.track === track && d.latestVersion > 0);
  const chosenDs = datasetId && matching.some((d) => d.id === datasetId) ? datasetId : (matching[0]?.id ?? '');
  const modelOptions = models.map((m) => `${m.provider}/${m.modelId}`);
  const activeModel = selectedModel || modelOptions[0] || '';

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !chosenDs) return;
    const mins = Number(timeoutMin);
    const timeoutMs = Number.isFinite(mins) && mins > 0 ? Math.round(mins * 60_000) : undefined;
    try {
      await createSuite({ name: name.trim(), track, datasetId: chosenDs, defaultRepeat: Number(repeat) || 1, ...(track === 'agent' && { environment: { networkMode: 'strict-offline', ...(timeoutMs && { timeoutMs }) } }) });
      setName('');
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const launch = async (s: EvalSuite) => {
    const model = splitModel(activeModel);
    if (!model) return setError('Select a provider/model first.');
    setBusyId(s.id);
    try {
      const subject = s.track === 'judge'
        ? { track: 'judge', artifactKind, judgeModel: model, decisionModel: null }
        : { track: 'agent', agent, model };
      await runSuite(s.id, { name: `${s.name} · ${model.modelId}`, subject });
      onLaunched();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyId('');
    }
  };

  return (
    <div>
      <form onSubmit={onCreate} className="mb-4 flex flex-wrap gap-2 rounded-[18px] border border-line bg-surface p-3.5 shadow-card">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New suite name" className="min-w-40 flex-1 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs text-ink" />
        <select value={track} onChange={(e) => setTrack(e.target.value as EvalTrack)} className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-xs text-ink">
          <option value="agent">Agent</option>
          <option value="judge">Judge</option>
        </select>
        <select value={chosenDs} onChange={(e) => setDatasetId(e.target.value)} className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-xs text-ink">
          {matching.length === 0 && <option value="">No pinned datasets</option>}
          {matching.map((d) => <option key={d.id} value={d.id}>{d.name} (v{d.latestVersion})</option>)}
        </select>
        <input type="number" min={1} value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-label="Default repeats" className="w-16 rounded-lg border border-line bg-canvas px-2 py-1.5 text-xs text-ink" />
        {track === 'agent' && (
          <input type="number" min={1} max={240} value={timeoutMin} onChange={(e) => setTimeoutMin(e.target.value)} aria-label="Timeout (min)" title="Per-trial timeout in minutes" className="w-20 rounded-lg border border-line bg-canvas px-2 py-1.5 text-xs text-ink" />
        )}
        <button type="submit" className="cursor-pointer rounded-lg border-0 bg-ink px-3.5 py-1.5 text-xs font-semibold text-canvas">Create suite</button>
      </form>

      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted">
        <label className="flex items-center gap-1.5">
          Run with model
          <select value={activeModel} onChange={(e) => setSelectedModel(e.target.value)} className="rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-ink">
            {models.map((m) => <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>{m.provider}/{m.modelId}{m.contextWindow ? ` (${Math.round(m.contextWindow / 1024)}k)` : ''}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          Agent
          <input value={agent} onChange={(e) => setAgent(e.target.value)} className="w-28 rounded-lg border border-line bg-surface px-2 py-1 text-xs text-ink" />
        </label>
        <label className="flex items-center gap-1.5">
          Judge kind
          <input value={artifactKind} onChange={(e) => setArtifactKind(e.target.value)} className="w-32 rounded-lg border border-line bg-surface px-2 py-1 text-xs text-ink" />
        </label>
      </div>

      {suites.length > 0 && (
        <MatrixLauncher suites={suites} models={models} agent={agent} artifactKind={artifactKind} onLaunched={onLaunched} setError={setError} />
      )}

      {suites.length === 0 ? (
        <p className="text-sm text-muted">No suites yet.</p>
      ) : (
        <ul className="m-0 list-none divide-y divide-line rounded-[18px] border border-line bg-surface p-0 shadow-card">
          {suites.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[14px] font-semibold text-ink">{s.name}</span>
                  <span className="rounded-full bg-soft px-2 py-0.5 text-[11px] text-muted">{s.track}</span>
                </div>
                <div className="text-xs text-muted">
                  dataset {s.datasetId} · v{s.datasetVersion} · repeat {s.defaultRepeat}
                  {s.track === 'agent' && s.environment?.timeoutMs ? ` · timeout ${Math.round(s.environment.timeoutMs / 60_000)}m` : ''}
                </div>
              </div>
              <button type="button" disabled={busyId === s.id} onClick={() => launch(s)} className="cursor-pointer rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs font-semibold text-ink hover:bg-soft disabled:opacity-50">
                {busyId === s.id ? 'Starting…' : 'Run suite'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
