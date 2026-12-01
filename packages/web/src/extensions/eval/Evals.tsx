import { useState } from 'react';
import { MoreIcon } from '../../MoreIcon.tsx';
import type { Row } from '../../sessions.ts';
import { useLoad } from '../../useLoad.ts';
import { useMenu } from '../../useMenu.ts';
import { listDatasets, listModelsAndRates, listRuns, listSuites, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite } from './api.ts';
import { DatasetsTab } from './DatasetsTab.tsx';
import { plural, SECTION_HEAD } from './format.ts';
import { RatesTab } from './RatesTab.tsx';
import { ActiveComparison, LaunchForm, RunListCard, useRunActions, useWatchActiveRun } from './RunList.tsx';
import { RunsTab } from './RunsTab.tsx';
import { CreateSuiteForm, MatrixLauncher, SuiteScorecard } from './SuitesTab.tsx';
import { SuiteView } from './SuiteView.tsx';
import { ICON_BTN, MENU_ITEM } from './ui.tsx';

type View =
  | { kind: 'home' }
  | { kind: 'suite'; suiteId: string }
  | { kind: 'runs' }
  | { kind: 'datasets'; datasetId?: string }
  | { kind: 'rates' };

type Sheet = 'none' | 'new-run' | 'new-suite' | 'matrix';
type Loaded = { runs: EvalRun[]; suites: EvalSuite[]; datasets: Dataset[]; models: DeploymentModelRow[] };

const RECENT_LIMIT = 5;

async function loadAll(): Promise<Loaded> {
  const [runs, suites, datasets, modelData] = await Promise.all([listRuns(), listSuites(), listDatasets(), listModelsAndRates()]);
  return { runs, suites, datasets, models: modelData.models };
}

function HomeMenu({ hasSuites, onAction }: { hasSuites: boolean; onAction: (action: 'new-run' | 'new-suite' | 'matrix' | 'runs' | 'datasets' | 'rates') => void }) {
  const menu = useMenu();
  const pick = (a: Parameters<typeof onAction>[0]) => () => (menu.close(false), onAction(a));
  return (
    <div ref={menu.root} onKeyDown={menu.keys} className="relative flex-none">
      <button ref={menu.button} type="button" aria-label="Eval actions" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle} className={ICON_BTN}>
        <MoreIcon />
      </button>
      {menu.open && (
        <div role="menu" aria-label="Eval actions" className="absolute right-0 z-20 mt-1 min-w-48 rounded-xl border border-line-strong bg-surface py-1 shadow-float">
          <button type="button" role="menuitem" onClick={pick('new-run')} className={`${MENU_ITEM} text-ink`}>New run</button>
          <button type="button" role="menuitem" onClick={pick('new-suite')} className={`${MENU_ITEM} text-ink`}>New suite</button>
          {hasSuites && <button type="button" role="menuitem" onClick={pick('matrix')} className={`${MENU_ITEM} text-ink`}>Run A/B matrix</button>}
          <div className="my-1 border-t border-line" />
          <button type="button" role="menuitem" onClick={pick('runs')} className={`${MENU_ITEM} text-ink`}>All runs</button>
          <button type="button" role="menuitem" onClick={pick('datasets')} className={`${MENU_ITEM} text-ink`}>Datasets</button>
          <button type="button" role="menuitem" onClick={pick('rates')} className={`${MENU_ITEM} text-ink`}>Model rates</button>
        </div>
      )}
    </div>
  );
}

function EvalHome({ data, reload, setError, onNavigate }: {
  data: Loaded; reload: () => void; setError: (m: string) => void; onNavigate: (v: View) => void;
}) {
  const [sheet, setSheet] = useState<Sheet>('none');
  const actions = useRunActions(data.runs, reload, setError);
  const liveRuns = data.runs.filter((r) => r.status === 'running' || r.status === 'queued');
  const recentRuns = data.runs.filter((r) => r.status !== 'cancelled' && r.status !== 'running' && r.status !== 'queued').slice(0, RECENT_LIMIT);
  const baselines = data.runs.filter((r) => r.isBaseline).length;
  const lead = [plural(data.suites.length, 'suite'), baselines > 0 ? plural(baselines, 'baseline') : ''].filter(Boolean).join(' · ');

  const onMenuAction = (action: 'new-run' | 'new-suite' | 'matrix' | 'runs' | 'datasets' | 'rates') => {
    setError('');
    if (action === 'runs') return onNavigate({ kind: 'runs' });
    if (action === 'datasets') return onNavigate({ kind: 'datasets' });
    if (action === 'rates') return onNavigate({ kind: 'rates' });
    setSheet((s) => (s === action ? 'none' : action));
  };

  return (
    <div className="flex flex-col gap-5">
      <header className="flex items-center justify-between gap-2 px-1">
        <div className="min-w-0">
          <h1 className="m-0 hidden text-[22px] font-bold tracking-[-0.02em] text-ink lg:block">Evals</h1>
          <p className="m-0 text-[13px] text-ink-2 lg:mt-0.5">{lead}</p>
        </div>
        <HomeMenu hasSuites={data.suites.length > 0} onAction={onMenuAction} />
      </header>

      {sheet === 'new-run' && (
        <LaunchForm datasets={data.datasets} models={data.models} onStarted={() => (setSheet('none'), reload())} onCancel={() => setSheet('none')} onError={setError} />
      )}
      {sheet === 'new-suite' && (
        <CreateSuiteForm datasets={data.datasets} onCreated={() => (setSheet('none'), reload())} onCancel={() => setSheet('none')} setError={setError} />
      )}
      {sheet === 'matrix' && data.suites.length > 0 && (
        <MatrixLauncher suites={data.suites} models={data.models} onLaunched={() => (setSheet('none'), reload())} onCancel={() => setSheet('none')} setError={setError} />
      )}
      <ActiveComparison actions={actions} onError={setError} />

      {liveRuns.length > 0 && (
        <section aria-label="Running">
          <h2 className={SECTION_HEAD}>Running</h2>
          <RunListCard items={liveRuns} allRuns={data.runs} actions={actions} />
        </section>
      )}

      <section aria-label="Suites">
        <h2 className={SECTION_HEAD}>Suites</h2>
        <SuiteScorecard suites={data.suites} runs={data.runs} onOpen={(suiteId) => onNavigate({ kind: 'suite', suiteId })} />
      </section>

      {recentRuns.length > 0 && (
        <section aria-label="Recent runs">
          <div className="mb-1.5 flex items-center justify-between px-1">
            <h2 className="m-0 font-sans text-xs font-semibold tracking-wider text-muted uppercase">Recent runs</h2>
            <button type="button" onClick={() => onNavigate({ kind: 'runs' })} className="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-link hover:underline">
              All runs ›
            </button>
          </div>
          <RunListCard items={recentRuns} allRuns={data.runs} actions={actions} />
        </section>
      )}
    </div>
  );
}

function EvalPage({ view, data, reload, setError, onNavigate }: {
  view: View; data: Loaded; reload: () => void; setError: (m: string) => void; onNavigate: (v: View) => void;
}) {
  const home = () => onNavigate({ kind: 'home' });
  if (view.kind === 'suite') {
    const suite = data.suites.find((s) => s.id === view.suiteId);
    if (suite) {
      return (
        <SuiteView
          suite={suite}
          dataset={data.datasets.find((d) => d.id === suite.datasetId)}
          runs={data.runs}
          models={data.models}
          reload={reload}
          setError={setError}
          onBack={home}
          onOpenDataset={(datasetId) => onNavigate({ kind: 'datasets', datasetId })}
        />
      );
    }
  }
  if (view.kind === 'runs') return <RunsTab runs={data.runs} datasets={data.datasets} models={data.models} reload={reload} setError={setError} onBack={home} />;
  if (view.kind === 'datasets') return <DatasetsTab datasets={data.datasets} initialDatasetId={view.datasetId} reload={reload} setError={setError} onBack={home} />;
  if (view.kind === 'rates') return <RatesTab models={data.models} reload={reload} setError={setError} onBack={home} />;
  return <EvalHome data={data} reload={reload} setError={setError} onNavigate={onNavigate} />;
}

export function Evals(_props: { rows: Row[] | undefined }) {
  const [view, setView] = useState<View>({ kind: 'home' });
  const [actionError, setActionError] = useState('');
  const { data, error: loadError, reload } = useLoad<Loaded | undefined>(loadAll, [], undefined);
  useWatchActiveRun(data?.runs ?? [], reload);

  const error = actionError || (loadError && (loadError === 'no such app' ? 'Eval extension is not mounted.' : `Eval is unavailable: ${loadError}`));
  const go = (next: View) => (setActionError(''), setView(next));

  return (
    <div className="mx-auto flex w-full max-w-[960px] flex-col gap-4 px-4 pt-4 pb-10 sm:px-6 lg:pt-8">
      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-[13.5px] text-danger">{error}</p>}
      {!data && !error && <p className="m-0 text-sm text-muted">Loading evals…</p>}
      {data && <EvalPage view={view} data={data} reload={reload} setError={setActionError} onNavigate={go} />}
    </div>
  );
}
