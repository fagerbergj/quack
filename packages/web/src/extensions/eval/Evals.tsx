import { useState } from 'react';
import type { Row } from '../../sessions.ts';
import { useLoad } from '../../useLoad.ts';
import { listDatasets, listModelsAndRates, listRuns, listSuites, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite } from './api.ts';
import { DashboardTab } from './DashboardTab.tsx';
import { DatasetsTab } from './DatasetsTab.tsx';
import { RatesTab } from './RatesTab.tsx';
import { RunsTab } from './RunsTab.tsx';
import { SuitesTab } from './SuitesTab.tsx';

type Tab = 'dashboard' | 'runs' | 'suites' | 'datasets' | 'rates';

type Loaded = { runs: EvalRun[]; suites: EvalSuite[]; datasets: Dataset[]; models: DeploymentModelRow[] };

async function loadAll(): Promise<Loaded> {
  const [runs, suites, datasets, modelData] = await Promise.all([listRuns(), listSuites(), listDatasets(), listModelsAndRates()]);
  return { runs, suites, datasets, models: modelData.models };
}

export function Evals(_props: { rows: Row[] | undefined }) {
  const [tab, setTab] = useState<Tab>('runs');
  const [actionError, setActionError] = useState('');
  const { data, error: loadError, reload } = useLoad<Loaded | undefined>(loadAll, [], undefined);
  const error = actionError || (loadError && (loadError === 'no such app' ? 'Eval extension is not mounted.' : `Eval is unavailable: ${loadError}`));

  return (
    <div className="mx-auto max-w-4xl px-4 py-4 lg:py-8">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h1 className="m-0 text-[19px] text-ink">Evals</h1>
        <div role="tablist" aria-label="Eval views" className="flex gap-1 rounded-xl border border-line bg-surface p-1">
          {([['runs', 'Runs'], ['dashboard', 'Dashboard'], ['suites', 'Suites'], ['datasets', 'Datasets'], ['rates', 'Model rates']] as const).map(([id, label]) => (
            <button
              key={id}
              id={`eval-tab-${id}`}
              type="button"
              role="tab"
              aria-selected={tab === id}
              aria-controls={`eval-panel-${id}`}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => setTab(id)}
              className={`cursor-pointer rounded-lg border-0 px-3 py-1.5 text-xs font-semibold ${tab === id ? 'bg-soft text-ink' : 'bg-transparent text-muted hover:text-ink'}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {!data && !error && <p className="text-sm text-muted">Loading evals…</p>}
      {data && (
        <div role="tabpanel" id={`eval-panel-${tab}`} aria-labelledby={`eval-tab-${tab}`}>
          {tab === 'dashboard' && <DashboardTab datasets={data.datasets} setError={setActionError} />}
          {tab === 'runs' && <RunsTab runs={data.runs} datasets={data.datasets} models={data.models} reload={reload} setError={setActionError} />}
          {tab === 'suites' && <SuitesTab suites={data.suites} datasets={data.datasets} models={data.models} reload={reload} setError={setActionError} onLaunched={() => { reload(); setTab('runs'); }} />}
          {tab === 'datasets' && <DatasetsTab datasets={data.datasets} reload={reload} setError={setActionError} />}
          {tab === 'rates' && <RatesTab models={data.models} reload={reload} setError={setActionError} />}
        </div>
      )}
    </div>
  );
}
