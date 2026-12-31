import { Suspense, useEffect, useState } from 'react';
import { listTargets } from '../../api.ts';
import { lazyPick } from '../../extension.ts';
import { isAppMissing, usePoll } from '../../format.ts';
import type { Row } from '../../sessions.ts';
import { ActionMenu, Alert, MenuDivider, MenuItem, Section, TabBar } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import {
  getArenaProgress, getBaselineRefreshJob, listBaselineRefreshJobs,
  listDatasets, listModelsAndRates, listRuns, listSuites,
  type BaselineRefreshJob, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite, type EvalTrack,
} from './api.ts';
import { BaselineProgressBar, BaselineRefreshModal } from './BaselineRefreshModal.tsx';
import { LeaderboardTab } from './LeaderboardTab.tsx';
import { ActiveComparison, LaunchForm, RunListCard, useRunActions, useWatchActiveRun } from './RunList.tsx';
import { CreateSuiteForm, MatrixLauncher, SuiteScorecard } from './SuitesTab.tsx';

const ArenaTab = lazyPick(() => import('./ArenaTab.tsx'), 'ArenaTab');
const DashboardTab = lazyPick(() => import('./DashboardTab.tsx'), 'DashboardTab');
const DatasetsTab = lazyPick(() => import('./DatasetsTab.tsx'), 'DatasetsTab');
const RatesTab = lazyPick(() => import('./RatesTab.tsx'), 'RatesTab');
const RunsTab = lazyPick(() => import('./RunsTab.tsx'), 'RunsTab');
const SuiteView = lazyPick(() => import('./SuiteView.tsx'), 'SuiteView');
const TasteProfileTab = lazyPick(() => import('./TasteProfileTab.tsx'), 'TasteProfileTab');

type TopTab = 'leaderboard' | 'arena' | 'taste' | 'suites' | 'dashboards';
type View = { kind: 'home' } | { kind: 'suite'; suiteId: string } | { kind: 'runs' } | { kind: 'datasets'; datasetId?: string } | { kind: 'rates' };
type Sheet = 'none' | 'new-run' | 'new-suite' | 'matrix';
type MenuAction = 'new-run' | 'new-suite' | 'matrix' | 'baseline' | 'runs' | 'datasets' | 'rates';
type Loaded = { runs: EvalRun[]; suites: EvalSuite[]; datasets: Dataset[]; models: DeploymentModelRow[]; targets: string[] };

const RECENT_LIMIT = 5;

async function loadAll(): Promise<Loaded> {
  const [runs, suites, datasets, modelData, targetData] = await Promise.all([listRuns(), listSuites(), listDatasets(), listModelsAndRates(), listTargets()]);
  return { runs, suites, datasets, models: modelData.models, targets: targetData.targets };
}

function HomeMenu({ hasSuites, onAction }: { hasSuites: boolean; onAction: (action: MenuAction) => void }) {
  return (
    <ActionMenu label="Eval actions" widthClass="min-w-48">
      <MenuItem onSelect={() => onAction('new-run')}>New run</MenuItem>
      <MenuItem onSelect={() => onAction('new-suite')}>New suite</MenuItem>
      {hasSuites && <MenuItem onSelect={() => onAction('matrix')}>Run A/B matrix</MenuItem>}
      {hasSuites && <MenuItem onSelect={() => onAction('baseline')}>Re-run baseline</MenuItem>}
      <MenuDivider />
      <MenuItem onSelect={() => onAction('runs')}>All runs</MenuItem>
      <MenuItem onSelect={() => onAction('datasets')}>Datasets</MenuItem>
      <MenuItem onSelect={() => onAction('rates')}>Model rates</MenuItem>
    </ActionMenu>
  );
}

function useArenaRemaining(reloadTick: number) {
  const [arenaRemaining, setArenaRemaining] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    getArenaProgress().then((p) => { if (alive) setArenaRemaining(p.remainingPairs); }).catch(() => {});
    return () => { alive = false; };
  }, [reloadTick]);
  return arenaRemaining;
}

function EvalHomeSheets({ sheet, data, onDone, onCancel, setError }: {
  sheet: Sheet; data: Loaded; onDone: () => void; onCancel: () => void; setError: (m: string) => void;
}) {
  if (sheet === 'new-run') return <LaunchForm datasets={data.datasets} models={data.models} onStarted={onDone} onCancel={onCancel} onError={setError} />;
  if (sheet === 'new-suite') return <CreateSuiteForm datasets={data.datasets} onCreated={onDone} onCancel={onCancel} setError={setError} />;
  if (sheet === 'matrix' && data.suites.length > 0) return <MatrixLauncher suites={data.suites} runs={data.runs} models={data.models} onLaunched={onDone} onCancel={onCancel} setError={setError} />;
  return null;
}

type BaselineModalState = { open: boolean; suiteId?: string; track?: EvalTrack; mode?: 'stale_and_missing' | 'force_all' };
type CompletedBakeOff = { jobId: string; modelKeys: string[]; track?: EvalTrack };

function EvalHomeBody({ tab, data, actions, recentRuns, leaderboardTick, completedBakeOff, onTab, onNavigate, onOpenBaseline, onVoted, setError }: {
  tab: TopTab; data: Loaded; actions: ReturnType<typeof useRunActions>; recentRuns: EvalRun[];
  leaderboardTick: number; completedBakeOff: CompletedBakeOff | null;
  onTab: (t: TopTab) => void; onNavigate: (v: View) => void; onOpenBaseline: (opts?: Omit<BaselineModalState, 'open'>) => void;
  onVoted: () => void; setError: (m: string) => void;
}) {
  if (tab === 'leaderboard') {
    return (
      <LeaderboardTab
        setError={setError}
        refreshTick={leaderboardTick}
        bakeOffJob={completedBakeOff}
        onOpenSuite={(suiteId) => onNavigate({ kind: 'suite', suiteId })}
        onOpenArena={() => onTab('arena')}
        onOpenBaseline={(opts) => onOpenBaseline(opts)}
      />
    );
  }
  if (tab === 'arena') return <ArenaTab suites={data.suites} onVoted={onVoted} onOpenTaste={() => onTab('taste')} onError={setError} />;
  if (tab === 'taste') return <TasteProfileTab suites={data.suites} models={data.models} runs={data.runs} onError={setError} />;
  if (tab === 'dashboards') return <DashboardTab datasets={data.datasets} setError={setError} />;
  return (
    <>
      <SuiteScorecard suites={data.suites} runs={data.runs} datasets={data.datasets} models={data.models} onOpen={(suiteId) => onNavigate({ kind: 'suite', suiteId })} onRerunStale={() => onOpenBaseline()} />
      {recentRuns.length > 0 && (
        <Section
          title="Recent runs"
          action={<button type="button" onClick={() => onNavigate({ kind: 'runs' })} className="focus-ring cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-link hover:underline">All runs ›</button>}
        >
          <RunListCard items={recentRuns} allRuns={data.runs} actions={actions} />
        </Section>
      )}
    </>
  );
}

function EvalHome({ tab, onTab, data, reload, setError, onNavigate }: {
  tab: TopTab; onTab: (t: TopTab) => void; data: Loaded; reload: () => void; setError: (m: string) => void; onNavigate: (v: View) => void;
}) {
  const [sheet, setSheet] = useState<Sheet>('none');
  const [baselineModal, setBaselineModal] = useState<BaselineModalState>({ open: false });
  const [baselineJob, setBaselineJob] = useState<BaselineRefreshJob | null>(null);
  const [completedBakeOff, setCompletedBakeOff] = useState<CompletedBakeOff | null>(null);
  const [leaderboardTick, setLeaderboardTick] = useState(0);
  const [badgeTick, setBadgeTick] = useState(0);
  const arenaRemaining = useArenaRemaining(badgeTick);

  useEffect(() => {
    let alive = true;
    listBaselineRefreshJobs()
      .then((jobs) => {
        if (!alive) return;
        const active = jobs.find((j) => j.status === 'queued' || j.status === 'running');
        if (active) setBaselineJob((cur) => cur ?? active);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const recordBakeOffComplete = (job: BaselineRefreshJob) => {
    setLeaderboardTick((t) => t + 1);
    if (job.status === 'completed' && job.modelKeys.length > 0) {
      setCompletedBakeOff({ jobId: job.jobId, modelKeys: job.modelKeys, track: job.track });
    }
  };

  const jobActive = Boolean(baselineJob && (baselineJob.status === 'queued' || baselineJob.status === 'running'));
  usePoll(jobActive, () => {
    if (!baselineJob) return;
    return getBaselineRefreshJob(baselineJob.jobId).then((next) => {
      setBaselineJob(next);
      if (next.status !== 'queued' && next.status !== 'running') {
        reload();
        recordBakeOffComplete(next);
      }
    }).catch(() => {});
  }, 1500);

  const actions = useRunActions(data.runs, reload, setError);
  const liveRuns = data.runs.filter((r) => r.status === 'running' || r.status === 'queued');
  const recentRuns = data.runs.filter((r) => r.status !== 'cancelled' && r.status !== 'running' && r.status !== 'queued').slice(0, RECENT_LIMIT);

  const onMenuAction = (action: MenuAction) => {
    setError('');
    if (action === 'runs' || action === 'datasets' || action === 'rates') return onNavigate({ kind: action });
    if (action === 'baseline') return setBaselineModal({ open: true, mode: 'stale_and_missing' });
    setSheet((s) => (s === action ? 'none' : action));
  };

  return (
    <div className="flex flex-col gap-3.5">
      <h1 className="m-0 hidden px-1 text-[20px] font-bold tracking-[-0.02em] text-ink lg:block">Evals</h1>
      <TabBar
        label="Eval view"
        value={tab}
        options={[
          ['leaderboard', 'Leaderboard'],
          ['arena', <span key="arena" className="inline-flex items-center gap-1.5">Arena {arenaRemaining != null && arenaRemaining > 0 && <span className="text-[11px] text-muted tabular-nums">{arenaRemaining}</span>}</span>],
          ['taste', 'Taste'],
          ['suites', 'Suites'],
          ['dashboards', 'Dashboards'],
        ]}
        onChange={onTab}
        trailing={<HomeMenu hasSuites={data.suites.length > 0} onAction={onMenuAction} />}
      />
      {baselineJob && (
        <BaselineProgressBar job={baselineJob} onUpdated={setBaselineJob} onDismiss={() => setBaselineJob(null)} onError={setError} />
      )}
      <EvalHomeSheets sheet={sheet} data={data} onDone={() => (setSheet('none'), reload())} onCancel={() => setSheet('none')} setError={setError} />
      <ActiveComparison actions={actions} models={data.models} onError={setError} />
      {liveRuns.length > 0 && <Section title="Running"><RunListCard items={liveRuns} allRuns={data.runs} actions={actions} /></Section>}
      <EvalHomeBody
        tab={tab} data={data} actions={actions} recentRuns={recentRuns}
        leaderboardTick={leaderboardTick} completedBakeOff={completedBakeOff}
        onTab={onTab} onNavigate={onNavigate}
        onOpenBaseline={(opts) => setBaselineModal({ open: true, ...opts })}
        onVoted={() => setBadgeTick((t) => t + 1)} setError={setError}
      />
      {baselineModal.open && (
        <BaselineRefreshModal
          key={`${baselineModal.suiteId ?? 'all'}:${baselineModal.track ?? 'any'}:${baselineModal.mode ?? 'stale_and_missing'}`}
          open={baselineModal.open}
          initialSuiteId={baselineModal.suiteId}
          initialTrack={baselineModal.track}
          initialMode={baselineModal.mode}
          models={data.models} suites={data.suites} datasets={data.datasets} runs={data.runs}
          onStarted={(job) => {
            setBaselineJob(job);
            reload();
            if (job.status !== 'queued' && job.status !== 'running') recordBakeOffComplete(job);
          }}
          onClose={() => setBaselineModal({ open: false })}
          onError={setError}
        />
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
          suite={suite} dataset={data.datasets.find((d) => d.id === suite.datasetId)}
          runs={data.runs} models={data.models} reload={reload} setError={setError}
          onBack={home} onOpenDataset={(datasetId) => onNavigate({ kind: 'datasets', datasetId })}
        />
      );
    }
  }
  if (view.kind === 'runs') return <RunsTab runs={data.runs} datasets={data.datasets} models={data.models} reload={reload} setError={setError} onBack={home} />;
  if (view.kind === 'datasets') return <DatasetsTab datasets={data.datasets} initialDatasetId={view.datasetId} reload={reload} setError={setError} onBack={home} />;
  if (view.kind === 'rates') return <RatesTab models={data.models} reload={reload} setError={setError} onBack={home} />;
  return <EvalHome tab={homeTab} onTab={onHomeTab} data={data} reload={reload} setError={setError} onNavigate={onNavigate} />;
}

function initialEvalView(): View {
  const qIdx = location.hash.indexOf('?');
  if (qIdx === -1 || !location.hash.startsWith('#/evals')) return { kind: 'home' };
  return new URLSearchParams(location.hash.slice(qIdx + 1)).get('view') === 'runs' ? { kind: 'runs' } : { kind: 'home' };
}

function syncEvalViewHash(next: View) {
  if (!location.hash.startsWith('#/evals')) return;
  const qIdx = location.hash.indexOf('?');
  const params = new URLSearchParams(qIdx === -1 ? '' : location.hash.slice(qIdx + 1));
  if (next.kind === 'runs') params.set('view', 'runs');
  else params.delete('view');
  const qs = params.toString();
  const target = qs ? `#/evals?${qs}` : '#/evals';
  if (location.hash !== target) history.replaceState(null, '', target);
}

export function Evals(_props: { rows: Row[] | undefined }) {
  const [view, setView] = useState<View>(initialEvalView);
  const [homeTab, setHomeTab] = useState<TopTab>('leaderboard');
  const [actionError, setActionError] = useState('');
  const { data, error: loadError, reload } = useLoad<Loaded | undefined>(loadAll, [], undefined);
  useWatchActiveRun(data?.runs ?? [], reload);

  const navigate = (next: View) => {
    setActionError('');
    syncEvalViewHash(next);
    setView(next);
  };

  const error = actionError || (loadError ? (isAppMissing(loadError) ? 'Eval extension is not mounted.' : `Eval is unavailable: ${loadError}`) : '');
  return (
    <div className="mx-auto flex w-full max-w-[1140px] flex-col gap-4 px-4 pt-4 pb-10 sm:px-6 lg:pt-8">
      {error && <Alert>{error}</Alert>}
      {!data && !error && <p className="m-0 text-sm text-muted">Loading evals…</p>}
      {data && (
        <>
          <datalist id="eval-target-list">{data.targets.map((t) => <option key={t} value={t} />)}</datalist>
          <Suspense fallback={null}>
            <EvalPage view={view} homeTab={homeTab} onHomeTab={(t) => (setActionError(''), setHomeTab(t))} data={data} reload={reload} setError={setActionError} onNavigate={navigate} />
          </Suspense>
        </>
      )}
    </div>
  );
}
