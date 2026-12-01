import { useState, type FormEvent } from 'react';
import { createSuite, runSuite, splitModel, startMatrix, type Dataset, type DeploymentModelRow, type EvalSuite, type EvalTrack } from './api.ts';
import { BTN_PRIMARY, BTN_SECONDARY, CARD, FIELD, fmtDuration, LIST, LIST_ROW, plural, trackLabel } from './format.ts';
import { pickPinnedDataset, TrackDatasetFields } from './ui.tsx';

function MatrixLauncher({ suites, models, agent, artifactKind, onLaunched, onCancel, setError }: {
  suites: EvalSuite[]; models: DeploymentModelRow[]; agent: string; artifactKind: string;
  onLaunched: () => void; onCancel: () => void; setError: (m: string) => void;
}) {
  const [suiteId, setSuiteId] = useState(suites[0]?.id ?? '');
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
        <select value={suite.id} onChange={(e) => setSuiteId(e.target.value)} aria-label="Matrix suite" className={FIELD}>
          {suites.map((s) => <option key={s.id} value={s.id}>{s.name} ({trackLabel(s.track)})</option>)}
        </select>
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

function CreateSuiteForm({ datasets, onCreated, onCancel, setError }: {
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

export function SuitesTab({ suites, datasets, models, reload, setError, onLaunched }: {
  suites: EvalSuite[]; datasets: Dataset[]; models: DeploymentModelRow[];
  reload: () => void; setError: (m: string) => void; onLaunched: () => void;
}) {
  const [panel, setPanel] = useState<'none' | 'create' | 'matrix'>('none');
  const [agent, setAgent] = useState('reviewer');
  const [artifactKind, setArtifactKind] = useState('research.report');
  const [selectedModel, setSelectedModel] = useState('');
  const [busyId, setBusyId] = useState('');

  const datasetNames = new Map(datasets.map((d) => [d.id, d.name]));
  const modelOptions = models.map((m) => `${m.provider}/${m.modelId}`);
  const activeModel = selectedModel || modelOptions[0] || '';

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

  const togglePanel = (next: 'create' | 'matrix') => setPanel((p) => (p === next ? 'none' : next));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="px-1 text-[13px] text-ink-2">{plural(suites.length, 'suite')}</span>
        <div className="flex items-center gap-2">
          {suites.length > 0 && (
            <button type="button" aria-pressed={panel === 'matrix'} onClick={() => togglePanel('matrix')} className={panel === 'matrix' ? 'inline-flex min-h-10 cursor-pointer items-center justify-center rounded-[10px] border border-accent bg-soft px-3 text-[13px] font-semibold text-accent-ink transition sm:min-h-[34px]' : BTN_SECONDARY}>
              A/B matrix
            </button>
          )}
          <button type="button" onClick={() => togglePanel('create')} className={panel === 'create' ? BTN_SECONDARY : BTN_PRIMARY}>
            {panel === 'create' ? 'Close' : 'New suite'}
          </button>
        </div>
      </div>

      {panel === 'create' && (
        <CreateSuiteForm datasets={datasets} onCreated={() => (setPanel('none'), reload())} onCancel={() => setPanel('none')} setError={setError} />
      )}

      {panel === 'matrix' && suites.length > 0 && (
        <MatrixLauncher suites={suites} models={models} agent={agent} artifactKind={artifactKind} onLaunched={onLaunched} onCancel={() => setPanel('none')} setError={setError} />
      )}

      {suites.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 px-1 text-xs text-muted">
          <label className="inline-flex items-center gap-2">
            <span className="whitespace-nowrap">Run with</span>
            <select value={activeModel} onChange={(e) => setSelectedModel(e.target.value)} className="h-8 max-w-64 rounded-lg border border-line bg-surface px-2.5 text-xs text-ink outline-none focus:border-accent">
              {models.map((m) => <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>{m.provider}/{m.modelId}{m.contextWindow ? ` (${Math.round(m.contextWindow / 1024)}k)` : ''}</option>)}
            </select>
          </label>
          <details className="text-xs">
            <summary className="cursor-pointer list-none rounded-lg px-2 py-1 text-ink-2 hover:bg-soft">Target options</summary>
            <div className="mt-2 flex flex-wrap gap-2">
              <label className="flex items-center gap-1.5 text-ink-2">
                Agent
                <input value={agent} onChange={(e) => setAgent(e.target.value)} className="h-8 w-28 rounded-lg border border-line bg-surface px-2 text-xs text-ink" />
              </label>
              <label className="flex items-center gap-1.5 text-ink-2">
                Judge kind
                <input value={artifactKind} onChange={(e) => setArtifactKind(e.target.value)} className="h-8 w-32 rounded-lg border border-line bg-surface px-2 text-xs text-ink" />
              </label>
            </div>
          </details>
        </div>
      )}

      {suites.length === 0 ? (
        <p className="m-0 px-1 text-sm text-muted">No suites yet.</p>
      ) : (
        <ul className={LIST}>
          {suites.map((s) => {
            const dsName = datasetNames.get(s.datasetId) ?? s.datasetId;
            const version = s.datasetVersion === 'latest' ? 'latest' : `v${s.datasetVersion}`;
            const dsLabel = dsName === s.name ? version : `${dsName} ${version}`;
            const meta = [
              trackLabel(s.track),
              dsLabel,
              s.defaultRepeat > 1 ? `×${s.defaultRepeat}` : '',
              s.track === 'agent' && s.environment?.timeoutMs ? `${fmtDuration(s.environment.timeoutMs)} limit` : '',
            ].filter(Boolean).join(' · ');
            return (
              <li key={s.id} className={`flex items-center justify-between gap-3 px-4 py-3 ${LIST_ROW}`}>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span title={s.name} className="truncate text-[14.5px] font-semibold text-ink">{s.name}</span>
                  <span title={meta} className="truncate text-[12.5px] text-muted tabular-nums">{meta}</span>
                </div>
                <button type="button" disabled={busyId === s.id} onClick={() => launch(s)} className={`${BTN_SECONDARY} flex-none`}>
                  {busyId === s.id ? 'Starting…' : 'Run suite'}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
