import { useState } from 'react';
import { listTargets } from '../../api.ts';
import type { Row } from '../../sessions.ts';
import { ActionMenu, MenuDivider, MenuItem, PageHeader, Section, Segmented } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { listDatasets, listModelsAndRates, listRuns, listSuites, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite } from './api.ts';
import { DashboardTab } from './DashboardTab.tsx';
import { DatasetsTab } from './DatasetsTab.tsx';
import { plural } from './format.ts';
import { LeaderboardTab } from './LeaderboardTab.tsx';
import { RatesTab } from './RatesTab.tsx';
import { ActiveComparison, LaunchForm, RunListCard, useRunActions, useWatchActiveRun } from './RunList.tsx';
import { RunsTab } from './RunsTab.tsx';
import { CreateSuiteForm, MatrixLauncher, SuiteScorecard } from './SuitesTab.tsx';
import { SuiteView } from './SuiteView.tsx';

type TopTab = 'overview' | 'leaderboard' | 'dashboards';

type View =
  | { kind: 'home' }
  | { kind: 'suite'; suiteId: string }
  | { kind: 'runs' }
  | { kind: 'datasets'; datasetId?: string }
  | { kind: 'rates' };

type Sheet = 'none' | 'new-run' | 'new-suite' | 'matrix';
type Loaded = { runs: EvalRun[]; suites: EvalSuite[]; datasets: Dataset[]; models: DeploymentModelRow[]; targets: string[] };

const RECENT_LIMIT = 5;

async function loadAll(): Promise<Loaded> {
  const [runs, suites, datasets, modelData, targetData] = await Promise.all([listRuns(), listSuites(), listDatasets(), listModelsAndRates(), listTargets()]);
  return { runs, suites, datasets, models: modelData.models, targets: targetData.targets };
}

function HomeMenu({ hasSuites, onAction }: { hasSuites: boolean; onAction: (action: 'new-run' | 'new-suite' | 'matrix' | 'runs' | 'datasets' | 'rates') => void }) {
  return (
    <ActionMenu label="Eval actions" widthClass="min-w-48">
      <MenuItem onSelect={() => onAction('new-run')}>New run</MenuItem>
      <MenuItem onSelect={() => onAction('new-suite')}>New suite</MenuItem>
      {hasSuites && <MenuItem onSelect={() => onAction('matrix')}>Run A/B matrix</MenuItem>}
      <MenuDivider />
      <MenuItem onSelect={() => onAction('runs')}>All runs</MenuItem>
      <MenuItem onSelect={() => onAction('datasets')}>Datasets</MenuItem>
      <MenuItem onSelect={() => onAction('rates')}>Model rates</MenuItem>
    </ActionMenu>
  );
}

function EvalHome({ tab, onTab, data, reload, setError, onNavigate }: {
  tab: TopTab; onTab: (t: TopTab) => void; data: Loaded; reload: () => void; setError: (m: string) => void; onNavigate: (v: View) => void;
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
      <PageHeader
        title="Evals"
        lead={lead}
        desktopOnlyTitle
        actions={<HomeMenu hasSuites={data.suites.length > 0} onAction={onMenuAction} />}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented
          label="Eval view"
          value={tab}
          options={[['overview', 'Overview'], ['leaderboard', 'Leaderboard'], ['dashboards', 'Dashboards']]}
          onChange={onTab}
        />
      </div>

      {sheet === 'new-run' && (
        <LaunchForm datasets={data.datasets} models={data.models} onStarted={() => (setSheet('none'), reload())} onCancel={() => setSheet('none')} onError={setError} />
      )}
      {sheet === 'new-suite' && (
        <CreateSuiteForm datasets={data.datasets} onCreated={() => (setSheet('none'), reload())} onCancel={() => setSheet('none')} setError={setError} />
      )}
      {sheet === 'matrix' && data.suites.length > 0 && (
        <MatrixLauncher suites={data.suites} runs={data.runs} models={data.models} onLaunched={() => (setSheet('none'), reload())} onCancel={() => setSheet('none')} setError={setError} />
      )}
      <ActiveComparison actions={actions} models={data.models} onError={setError} />

      {tab === 'leaderboard' && (
        <LeaderboardTab setError={setError} onOpenSuite={(suiteId) => onNavigate({ kind: 'suite', suiteId })} />
      )}

      {tab === 'dashboards' && (
        <DashboardTab datasets={data.datasets} setError={setError} />
      )}

      {tab === 'overview' && (
        <>
          {liveRuns.length > 0 && (
            <Section title="Running">
              <RunListCard items={liveRuns} allRuns={data.runs} actions={actions} />
            </Section>
          )}

          <Section title="Suites">
            <SuiteScorecard suites={data.suites} runs={data.runs} onOpen={(suiteId) => onNavigate({ kind: 'suite', suiteId })} />
          </Section>

          {recentRuns.length > 0 && (
            <Section
              title="Recent runs"
              action={
                <button type="button" onClick={() => onNavigate({ kind: 'runs' })} className="focus-ring cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-link hover:underline">
                  All runs ›
                </button>
              }
            >
              <RunListCard items={recentRuns} allRuns={data.runs} actions={actions} />
            </Section>
          )}
        </>
      )}
    </div>
  );
}

function EvalPage({ view, homeTab, onHomeTab, data, reload, setError, onNavigate }: {
  view: View; homeTab: TopTab; onHomeTab: (t: TopTab) => void; data: Loaded; reload: () => void; setError: (m: string) => void; onNavigate: (v: View) => void;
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
  return <EvalHome tab={homeTab} onTab={onHomeTab} data={data} reload={reload} setError={setError} onNavigate={onNavigate} />;
}

export function Evals(_props: { rows: Row[] | undefined }) {
  const [view, setView] = useState<View>({ kind: 'home' });
  const [homeTab, setHomeTab] = useState<TopTab>('overview');
  const [actionError, setActionError] = useState('');
  const { data, error: loadError, reload } = useLoad<Loaded | undefined>(loadAll, [], undefined);
  useWatchActiveRun(data?.runs ?? [], reload);

  const error = actionError || (loadError && (loadError === 'no such app' ? 'Eval extension is not mounted.' : `Eval is unavailable: ${loadError}`));
  const go = (next: View) => (setActionError(''), setView(next));

  return (
    <div className="mx-auto flex w-full max-w-[960px] flex-col gap-4 px-4 pt-4 pb-10 sm:px-6 lg:pt-8">
      {error && <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3.5 py-2.5 text-[13.5px] text-danger">{error}</p>}
      {!data && !error && <p className="m-0 text-sm text-muted">Loading evals…</p>}
      {data && (
        <>
          <datalist id="eval-target-list">{data.targets.map((t) => <option key={t} value={t} />)}</datalist>
          <EvalPage view={view} homeTab={homeTab} onHomeTab={(t) => (setActionError(''), setHomeTab(t))} data={data} reload={reload} setError={setActionError} onNavigate={go} />
        </>
      )}
    </div>
  );
}
