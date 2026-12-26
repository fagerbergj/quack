import { useState, type SubmitEvent } from 'react';
import { Button, Card, EmptyState, Field, ListCard, Segmented, Select, Textarea } from '../../ui/index.ts';
import { createSuite, splitModel, startMatrix, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite, type EvalTrack } from './api.ts';
import { fmtDuration, passRateOf, runsForSuite, subjectModel, trackLabel } from './format.ts';
import { RunStatus, ScoreColumn } from './RunList.tsx';
import { AgentEnvFields, pickPinnedDataset, TrackDatasetFields } from './ui.tsx';

/** Authoritative default agent for a suite: newest run's `subject.agent` when present, else suite name with `-core` stripped. */
export function defaultSuiteAgent(suite?: EvalSuite, runs?: EvalRun[], override?: string): string {
  if (override) return override;
  if (suite && runs?.length) {
    const recent = runsForSuite(runs, suite).find((r) => typeof r.subject.agent === 'string' && r.subject.agent.trim());
    if (recent && typeof recent.subject.agent === 'string') return recent.subject.agent;
  }
  return suite?.name.replace(/-core$/, '') ?? 'quack';
}

export function MatrixLauncher({ suites, runs, defaultSuiteId, models, agent: initialAgent, artifactKind: initialKind, onLaunched, onCancel, setError }: {
  suites: EvalSuite[]; runs?: EvalRun[]; defaultSuiteId?: string; models: DeploymentModelRow[]; agent?: string; artifactKind?: string;
  onLaunched: () => void; onCancel: () => void; setError: (m: string) => void;
}) {
  const [suiteId, setSuiteId] = useState(defaultSuiteId ?? suites[0]?.id ?? '');
  const suite = suites.find((s) => s.id === suiteId) ?? suites[0];
  const [agent, setAgent] = useState(() => defaultSuiteAgent(suite, runs, initialAgent));
  const [agentEdited, setAgentEdited] = useState(Boolean(initialAgent));
  const [artifactKind, setArtifactKind] = useState(initialKind ?? 'research.report');
  const [picked, setPicked] = useState<string[]>(() => models.filter((m) => (m.contextWindow ?? 0) >= 262144).map((m) => `${m.provider}/${m.modelId}`));
  const [promptB, setPromptB] = useState('');
  const [busy, setBusy] = useState(false);

  if (!suite) return null;

  const pickSuite = (nextId: string) => {
    setSuiteId(nextId);
    if (!agentEdited) setAgent(defaultSuiteAgent(suites.find((s) => s.id === nextId), runs, initialAgent));
  };
  const toggle = (key: string) => setPicked((cur) => (cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key]));
  const armCount = picked.length * (suite.track === 'agent' && promptB.trim() ? 2 : 1);

  const launch = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!picked.length) return setError('Select at least one model for the matrix run.');
    const targetAgent = agent.trim();
    const targetKind = artifactKind.trim();
    if (suite.track === 'agent' && !targetAgent) return setError('Agent name is required.');
    if (suite.track === 'judge' && !targetKind) return setError('Judge kind is required.');
    setBusy(true);
    try {
      const arms = picked.flatMap((key): Array<{ label: string; subject: Record<string, unknown> }> => {
        const m = splitModel(key)!;
        if (suite.track === 'judge') {
          return [{ label: m.modelId, subject: { track: 'judge', artifactKind: targetKind, judgeModel: m, decisionModel: null } }];
        }
        const base = { label: m.modelId, subject: { track: 'agent', agent: targetAgent, model: m } };
        return promptB.trim()
          ? [base, { label: `${m.modelId} (prompt B)`, subject: { track: 'agent', agent: targetAgent, model: m, promptOverride: promptB } }]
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
    <Card>
      <form onSubmit={launch} className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[14.5px] font-semibold text-ink">Model / Prompt A/B Matrix</span>
          {!defaultSuiteId && (
            <Select value={suite.id} onChange={(e) => pickSuite(e.target.value)} aria-label="Matrix suite">
              {suites.map((s) => <option key={s.id} value={s.id}>{s.name} ({trackLabel(s.track)})</option>)}
            </Select>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {suite.track === 'agent' ? (
            <Field label="Agent" list="eval-target-list" value={agent} onChange={(e) => (setAgent(e.target.value), setAgentEdited(true))} wrapperClassName="flex-row items-center" className="w-40" />
          ) : (
            <Field label="Judge kind" value={artifactKind} onChange={(e) => setArtifactKind(e.target.value)} wrapperClassName="flex-row items-center" className="w-44" />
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
          <Textarea
            rows={2}
            value={promptB}
            onChange={(e) => setPromptB(e.target.value)}
            placeholder="Optional Prompt B override (queues default + Prompt B per model)"
            className="w-full font-mono text-xs"
          />
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted">Drains one model before swapping to the next.</span>
          <div className="flex items-center gap-2">
            <Button onClick={onCancel}>Close</Button>
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? 'Queueing…' : `Run matrix (${armCount})`}
            </Button>
          </div>
        </div>
      </form>
    </Card>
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
  const [networkMode, setNetworkMode] = useState('strict-offline');
  const [sleeperMode, setSleeperMode] = useState('');
  const [busy, setBusy] = useState(false);

  const { matching, chosenId: chosenDs } = pickPinnedDataset(datasets, track, datasetId);

  const onCreate = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!name.trim() || !chosenDs) return;
    const mins = Number(timeoutMin);
    const timeoutMs = Number.isFinite(mins) && mins > 0 ? Math.round(mins * 60_000) : undefined;
    setBusy(true);
    try {
      await createSuite({
        name: name.trim(), track, datasetId: chosenDs, defaultRepeat: Number(repeat) || 1,
        ...(track === 'agent' && { environment: { networkMode, ...(sleeperMode && { sleeperMode }), ...(timeoutMs && { timeoutMs }) } }),
      });
      setName('');
      onCreated();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <form onSubmit={onCreate} className="grid gap-3 sm:grid-cols-2">
        <Field label="Suite name" value={name} onChange={(e) => setName(e.target.value)} placeholder="New suite name" required />
        <TrackDatasetFields track={track} onTrack={setTrack} datasetId={chosenDs} onDataset={setDatasetId} matching={matching} />
        <div className="grid grid-cols-2 gap-2.5">
          <Field label="Repeats" type="number" min={1} value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-label="Default repeats" />
          {track === 'agent' && (
            <Field label="Timeout (min)" type="number" min={1} max={240} value={timeoutMin} onChange={(e) => setTimeoutMin(e.target.value)} aria-label="Timeout (min)" />
          )}
        </div>
        {track === 'agent' && (
          <AgentEnvFields networkMode={networkMode} onNetworkMode={setNetworkMode} sleeperMode={sleeperMode} onSleeperMode={setSleeperMode} />
        )}
        <div className="flex justify-end gap-2 sm:col-span-2">
          <Button onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>{busy ? 'Creating…' : 'Create suite'}</Button>
        </div>
      </form>
    </Card>
  );
}

const NON_EVAL_MODEL_RE = /(embed|asr|diariz|whisper|transcrib)/i;

function activeModelIdsForTrack(models: DeploymentModelRow[], track: EvalTrack): Set<string> | undefined {
  if (!models.length) return undefined;
  const ids = models
    .filter((m) => {
      if (NON_EVAL_MODEL_RE.test(m.modelId)) return false;
      if (track === 'agent' && (m.provider === 'clef' || m.api === 'systemone' || /^clef\b/i.test(m.modelId))) return false;
      return true;
    })
    .map((m) => m.modelId);
  return ids.length > 0 ? new Set(ids) : undefined;
}

function runModelId(subject: Record<string, unknown> | undefined): string | undefined {
  if (!subject) return undefined;
  const pick = (v: unknown) => (v && typeof v === 'object' && typeof (v as { modelId?: unknown }).modelId === 'string' ? (v as { modelId: string }).modelId : undefined);
  return pick(subject.model) ?? pick(subject.judgeModel);
}

/** Picks the best current completed run among active hosted models (falling back to newest). */
function standingRun(runs: EvalRun[], latestVer: number): EvalRun | undefined {
  const completed = runs.filter((r) => r.status === 'completed');
  if (!completed.length) return undefined;
  const current = completed.filter((r) => r.datasetVersion >= latestVer);
  const pool = current.length > 0 ? current : completed;
  return [...pool].sort((a, b) => {
    const rateDiff = (b.summary ? passRateOf(b.summary) : -1) - (a.summary ? passRateOf(a.summary) : -1);
    if (rateDiff !== 0) return rateDiff;
    const scoreDiff = (b.summary?.meanScore ?? -1) - (a.summary?.meanScore ?? -1);
    if (scoreDiff !== 0) return scoreDiff;
    return Number(Boolean(b.isBaseline)) - Number(Boolean(a.isBaseline));
  })[0];
}

function suiteSubtitle(
  run: EvalRun | undefined,
  modelsCurrent: number,
  expectedModels: number,
  staleCount: number,
  missingCount: number,
): string {
  if (!run?.summary) return 'No hosted runs yet';
  const who = subjectModel(run.subject) ?? '';
  const covBase = expectedModels > 0 ? `${modelsCurrent}/${expectedModels}` : `${modelsCurrent}`;
  const gaps = [staleCount > 0 ? `${staleCount} stale` : '', missingCount > 0 ? `${missingCount} missing` : ''].filter(Boolean);
  const coverage = gaps.length > 0 ? `${covBase} (${gaps.join(', ')})` : `${covBase} current`;
  return [coverage, who, gaps.length === 0 ? fmtDuration(run.summary.medianActiveMs) : ''].filter(Boolean).join(' · ');
}

export function SuiteScorecard({ suites, runs, datasets = [], models = [], onOpen, onRerunStale }: {
  suites: EvalSuite[];
  runs: EvalRun[];
  datasets?: Dataset[];
  models?: DeploymentModelRow[];
  onOpen: (suiteId: string) => void;
  onRerunStale?: () => void;
}) {
  const [track, setTrack] = useState<EvalTrack>('agent');
  if (suites.length === 0) return <EmptyState title="No suites yet." />;

  const agentCount = suites.filter((s) => s.track === 'agent').length;
  const judgeCount = suites.filter((s) => s.track === 'judge').length;
  const visible = agentCount > 0 && judgeCount > 0 ? suites.filter((s) => s.track === track) : suites;
  const activeTrack: EvalTrack = agentCount > 0 && judgeCount > 0 ? track : (suites[0]?.track ?? 'agent');
  const activeIds = activeModelIdsForTrack(models, activeTrack);

  const rows = visible.map((s) => {
    const latestVer = Math.max(1, datasets.find((d) => d.id === s.datasetId)?.latestVersion ?? (typeof s.datasetVersion === 'number' ? s.datasetVersion : 1));
    const allSuiteRuns = runsForSuite(runs, s).filter((r) => r.status === 'completed');
    const hostedRuns = activeIds ? allSuiteRuns.filter((r) => activeIds.has(runModelId(r.subject) ?? '')) : allSuiteRuns;
    const run = standingRun(hostedRuns, latestVer);
    const currentModelIds = new Set(hostedRuns.filter((r) => r.datasetVersion >= latestVer).map((r) => runModelId(r.subject) ?? r.id));
    const staleModelIds = new Set(hostedRuns.filter((r) => r.datasetVersion < latestVer && !currentModelIds.has(runModelId(r.subject) ?? r.id)).map((r) => runModelId(r.subject) ?? r.id));
    const modelsCurrent = currentModelIds.size;
    const expectedModels = activeIds ? activeIds.size : new Set(hostedRuns.map((r) => runModelId(r.subject) ?? r.id)).size;
    const staleCount = staleModelIds.size;
    const missingCount = Math.max(0, expectedModels - modelsCurrent - staleCount);
    const needsRefresh = staleCount + missingCount > 0;
    const sub = suiteSubtitle(run, modelsCurrent, expectedModels, staleCount, missingCount);
    return { suite: s, latestVer, run, needsRefresh, sub };
  });

  const suitesNeedingRefresh = rows.filter((r) => r.needsRefresh && r.run).length;

  return (
    <div className="flex flex-col gap-3">
      {agentCount > 0 && judgeCount > 0 && (
        <div className="flex items-center justify-between gap-2">
          <Segmented
            label="Suite track"
            value={track}
            options={[['agent', `Agent (${agentCount})`], ['judge', `Judge (${judgeCount})`]]}
            onChange={setTrack}
          />
        </div>
      )}
      {suitesNeedingRefresh > 0 && onRerunStale && (
        <div role="status" className="flex items-center justify-between gap-2 rounded-xl border border-line bg-soft px-3.5 py-2 text-xs">
          <span className="flex min-w-0 items-center gap-2 text-ink-2">
            <span aria-hidden="true" className="h-1.5 w-1.5 flex-none rounded-full bg-warning" />
            <span className="truncate">{suitesNeedingRefresh} {suitesNeedingRefresh === 1 ? 'suite has' : 'suites have'} stale or missing runs</span>
          </span>
          <button
            type="button"
            onClick={onRerunStale}
            className="flex-none cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-link hover:underline"
          >
            Refresh
          </button>
        </div>
      )}
      <ListCard>
        {rows.map(({ suite: s, latestVer, run, needsRefresh, sub }) => (
          <li key={s.id} className="overflow-hidden">
            <button type="button" onClick={() => onOpen(s.id)} className="flex min-h-14 w-full min-w-0 cursor-pointer items-center gap-3 border-0 bg-transparent px-4 py-3 text-left transition hover:bg-soft/70">
              <RunStatus run={run} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-center gap-1.5">
                  <span title={s.name} className="truncate text-[14.5px] font-semibold text-ink">{s.name}</span>
                  <span className="flex-none font-mono text-[11px] text-muted">v{latestVer}</span>
                </span>
                <span title={sub} className={`truncate text-xs tabular-nums ${needsRefresh && run ? 'text-warning' : 'text-muted'}`}>{sub}</span>
              </span>
              <ScoreColumn run={run} />
              <span aria-hidden="true" className="flex-none text-[18px] leading-none text-muted">›</span>
            </button>
          </li>
        ))}
      </ListCard>
    </div>
  );
}
