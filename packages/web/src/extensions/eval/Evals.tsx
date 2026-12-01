import { useState } from 'react';
import type { Row } from '../../sessions.ts';
import { useLoad } from '../../useLoad.ts';
import { listDatasets, listModelsAndRates, listRuns, listSuites, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite } from './api.ts';
import { DashboardTab } from './DashboardTab.tsx';
import { DatasetsTab } from './DatasetsTab.tsx';
import { SEG_BTN, SEG_WRAP } from './format.ts';
import { RatesTab } from './RatesTab.tsx';
import { RunsTab } from './RunsTab.tsx';
import { SuitesTab } from './SuitesTab.tsx';

type Tab = 'dashboard' | 'runs' | 'suites' | 'datasets' | 'rates';

type Loaded = { runs: EvalRun[]; suites: EvalSuite[]; datasets: Dataset[]; models: DeploymentModelRow[] };

const TABS: ReadonlyArray<readonly [Tab, string]> = [
  ['runs', 'Runs'],
  ['dashboard', 'Dashboard'],
  ['suites', 'Suites'],
  ['datasets', 'Datasets'],
  ['rates', 'Rates'],
];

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
    <div className="mx-auto flex w-full max-w-[960px] flex-col gap-4 px-4 pt-4 pb-10 sm:px-6 lg:pt-8">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="m-0 hidden text-[22px] font-bold tracking-[-0.02em] text-ink lg:block">Evals</h1>
        <div role="tablist" aria-label="Eval views" className={`${SEG_WRAP} self-start`}>
          {TABS.map(([id, label]) => (
            <button
              key={id}
              id={`eval-tab-${id}`}
              type="button"
              role="tab"
              aria-selected={tab === id}
              aria-controls={`eval-panel-${id}`}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => (setActionError(''), setTab(id))}
              className={SEG_BTN(tab === id)}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-[13.5px] text-danger">{error}</p>}
      {!data && !error && <p className="m-0 text-sm text-muted">Loading evals…</p>}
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
