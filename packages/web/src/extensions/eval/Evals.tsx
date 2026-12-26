import { useEffect, useState } from 'react';
import { listTargets } from '../../api.ts';
import type { Row } from '../../sessions.ts';
import { ActionMenu, IconButton, MenuDivider, MenuItem, PageHeader, Section, TabBar } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import {
  getArenaProgress,
  getBaselineRefreshJob,
  getTasteProfile,
  listDatasets,
  listModelsAndRates,
  listRuns,
  listSuites,
  type BaselineRefreshJob,
  type Dataset,
  type DeploymentModelRow,
  type EvalRun,
  type EvalSuite,
} from './api.ts';
import { ArenaTab } from './ArenaTab.tsx';
import { BaselineProgressBar, BaselineRefreshModal } from './BaselineRefreshModal.tsx';
import { DashboardTab } from './DashboardTab.tsx';
import { DatasetsTab } from './DatasetsTab.tsx';
import { plural } from './format.ts';
import { LeaderboardTab } from './LeaderboardTab.tsx';
import { RatesTab } from './RatesTab.tsx';
import { ActiveComparison, LaunchForm, RunListCard, useRunActions, useWatchActiveRun } from './RunList.tsx';
import { RunsTab } from './RunsTab.tsx';
import { CreateSuiteForm, MatrixLauncher, SuiteScorecard } from './SuitesTab.tsx';
import { SuiteView } from './SuiteView.tsx';
import { TasteProfileTab } from './TasteProfileTab.tsx';

type TopTab = 'leaderboard' | 'arena' | 'taste' | 'suites' | 'dashboards';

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

function HomeMenu({ hasSuites, onAction }: {
  hasSuites: boolean;
  onAction: (action: 'new-run' | 'new-suite' | 'matrix' | 'baseline' | 'runs' | 'datasets' | 'rates') => void;
}) {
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

function useBadgeCounts(reloadTick: number) {
  const [arenaRemaining, setArenaRemaining] = useState<number | null>(null);
  const [tasteStale, setTasteStale] = useState(false);

  useEffect(() => {
    let alive = true;
    getArenaProgress().then((p) => { if (alive) setArenaRemaining(p.remainingPairs); }).catch(() => {});
    getTasteProfile('global').then((tp) => { if (alive) setTasteStale(tp.pendingVoteCount > 0); }).catch(() => {});
    return () => { alive = false; };
  }, [reloadTick]);

  return { arenaRemaining, tasteStale, setTasteStale };
}

function usePollBaselineJob(job: BaselineRefreshJob | null, setJob: (j: BaselineRefreshJob | null) => void, reload: () => void) {
  const jobId = job?.jobId;
  const active = Boolean(job && (job.status === 'queued' || job.status === 'running'));
  useEffect(() => {
    if (!jobId || !active) return;
    let alive = true;
    const timer = setInterval(() => {
      getBaselineRefreshJob(jobId)
        .then((next) => {
          if (!alive) return;
          setJob(next);
          if (next.status !== 'queued' && next.status !== 'running') reload();
        })
        .catch(() => {});
    }, 1500);
    return () => { alive = false; clearInterval(timer); };
  }, [jobId, active, setJob, reload]);
}

function EvalHomeSheets({ sheet, data, onDone, onCancel, setError }: {
  sheet: Sheet; data: Loaded; onDone: () => void; onCancel: () => void; setError: (m: string) => void;
}) {
  if (sheet === 'new-run') return <LaunchForm datasets={data.datasets} models={data.models} onStarted={onDone} onCancel={onCancel} onError={setError} />;
  if (sheet === 'new-suite') return <CreateSuiteForm datasets={data.datasets} onCreated={onDone} onCancel={onCancel} setError={setError} />;
  if (sheet === 'matrix' && data.suites.length > 0) return <MatrixLauncher suites={data.suites} runs={data.runs} models={data.models} onLaunched={onDone} onCancel={onCancel} setError={setError} />;
  return null;
}

function EvalHomeBody({ tab, data, search, actions, recentRuns, onTab, onNavigate, onOpenBaseline, onVoted, onTasteStale, setError }: {
  tab: TopTab; data: Loaded; search: string; actions: ReturnType<typeof useRunActions>; recentRuns: EvalRun[];
  onTab: (t: TopTab) => void; onNavigate: (v: View) => void; onOpenBaseline: (suiteId?: string) => void;
  onVoted: () => void; onTasteStale: (stale: boolean) => void; setError: (m: string) => void;
}) {
  if (tab === 'leaderboard') {
    return (
      <LeaderboardTab
        setError={setError}
        search={search}
        onOpenSuite={(suiteId) => onNavigate({ kind: 'suite', suiteId })}
        onOpenArena={() => onTab('arena')}
        onOpenBaseline={() => onOpenBaseline()}
      />
    );
  }
  if (tab === 'arena') return <ArenaTab suites={data.suites} onVoted={onVoted} onOpenTaste={() => onTab('taste')} onError={setError} />;
  if (tab === 'taste') return <TasteProfileTab suites={data.suites} models={data.models} runs={data.runs} onProfileChange={(p) => onTasteStale(p.pendingVoteCount > 0)} onError={setError} />;
  if (tab === 'dashboards') return <DashboardTab datasets={data.datasets} setError={setError} />;
  return (
    <>
      <SuiteScorecard
        suites={data.suites}
        runs={data.runs}
        datasets={data.datasets}
        models={data.models}
        onOpen={(suiteId) => onNavigate({ kind: 'suite', suiteId })}
        onRerunStale={(suiteId) => onOpenBaseline(suiteId)}
      />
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
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [baselineModal, setBaselineModal] = useState<{ open: boolean; suiteId?: string }>({ open: false });
  const [baselineJob, setBaselineJob] = useState<BaselineRefreshJob | null>(null);
  const [badgeTick, setBadgeTick] = useState(0);
  const { arenaRemaining, tasteStale, setTasteStale } = useBadgeCounts(badgeTick);
  usePollBaselineJob(baselineJob, setBaselineJob, reload);

  const actions = useRunActions(data.runs, reload, setError);
  const liveRuns = data.runs.filter((r) => r.status === 'running' || r.status === 'queued');
  const recentRuns = data.runs.filter((r) => r.status !== 'cancelled' && r.status !== 'running' && r.status !== 'queued').slice(0, RECENT_LIMIT);
  const baselines = data.runs.filter((r) => r.isBaseline).length;
  const lead = [plural(data.suites.length, 'suite'), baselines > 0 ? plural(baselines, 'baseline') : ''].filter(Boolean).join(' · ');

  const onMenuAction = (action: 'new-run' | 'new-suite' | 'matrix' | 'baseline' | 'runs' | 'datasets' | 'rates') => {
    setError('');
    if (action === 'runs' || action === 'datasets' || action === 'rates') return onNavigate({ kind: action });
    if (action === 'baseline') return setBaselineModal({ open: true });
    setSheet((s) => (s === action ? 'none' : action));
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Evals"
        lead={lead}
        desktopOnlyTitle
        actions={
          <div className="flex items-center gap-1">
            <IconButton label="Search and filter models" size="sm" onClick={() => (onTab('leaderboard'), setSearchOpen((v) => !v))}>⌕</IconButton>
            <HomeMenu hasSuites={data.suites.length > 0} onAction={onMenuAction} />
          </div>
        }
      />

      <TabBar
        label="Eval view"
        value={tab}
        options={[
          ['leaderboard', 'Leaderboard'],
          ['arena', <span key="arena" className="inline-flex items-center gap-1.5">Arena {arenaRemaining != null && arenaRemaining > 0 && <span className="text-[11px] text-muted tabular-nums">{arenaRemaining}</span>}</span>],
          ['taste', <span key="taste" className="inline-flex items-center gap-1.5">Taste Profile {tasteStale && <span aria-label="New votes to fold in" className="inline-block h-1.5 w-1.5 rounded-full bg-warning" />}</span>],
          ['suites', 'Suites'],
          ['dashboards', 'Dashboards'],
        ]}
        onChange={onTab}
      />

      {searchOpen && tab === 'leaderboard' && (
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter models by name…"
          aria-label="Filter models by name"
          className="w-full max-w-xs rounded-xl border border-line bg-surface px-3 py-1.5 text-xs text-ink"
        />
      )}

      {baselineJob && <BaselineProgressBar job={baselineJob} onUpdated={setBaselineJob} onError={setError} />}
      <EvalHomeSheets sheet={sheet} data={data} onDone={() => (setSheet('none'), reload())} onCancel={() => setSheet('none')} setError={setError} />
      <ActiveComparison actions={actions} models={data.models} onError={setError} />

      {liveRuns.length > 0 && (
        <Section title="Running">
          <RunListCard items={liveRuns} allRuns={data.runs} actions={actions} />
        </Section>
      )}

      <EvalHomeBody
        tab={tab} data={data} search={search} actions={actions} recentRuns={recentRuns}
        onTab={onTab} onNavigate={onNavigate} onOpenBaseline={(suiteId) => setBaselineModal({ open: true, suiteId })}
        onVoted={() => setBadgeTick((t) => t + 1)} onTasteStale={setTasteStale} setError={setError}
      />

      <BaselineRefreshModal
        key={baselineModal.suiteId ?? 'all'}
        open={baselineModal.open}
        initialSuiteId={baselineModal.suiteId}
        models={data.models}
        suites={data.suites}
        datasets={data.datasets}
        runs={data.runs}
        onStarted={(job) => { setBaselineJob(job); reload(); }}
        onClose={() => setBaselineModal({ open: false })}
        onError={setError}
      />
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
  const [homeTab, setHomeTab] = useState<TopTab>('leaderboard');
  const [actionError, setActionError] = useState('');
  const { data, error: loadError, reload } = useLoad<Loaded | undefined>(loadAll, [], undefined);
  useWatchActiveRun(data?.runs ?? [], reload);

  const error = actionError || (loadError && (loadError === 'no such app' ? 'Eval extension is not mounted.' : `Eval is unavailable: ${loadError}`));
  const go = (next: View) => (setActionError(''), setView(next));

  return (
    <div className="mx-auto flex w-full max-w-[1140px] flex-col gap-4 px-4 pt-4 pb-10 sm:px-6 lg:pt-8">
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
