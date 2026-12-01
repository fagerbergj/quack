import { useState } from 'react';
import { MoreIcon } from '../../MoreIcon.tsx';
import { useMenu } from '../../useMenu.ts';
import { runSuite, splitModel, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite } from './api.ts';
import { DashboardTab } from './DashboardTab.tsx';
import { DatasetDetail } from './DatasetsTab.tsx';
import { BTN_GHOST, BTN_PRIMARY, BTN_SECONDARY, CARD, FIELD, fmtDuration, plural, SECTION_HEAD, trackLabel } from './format.ts';
import { ActiveComparison, RunListCard, useRunActions } from './RunList.tsx';
import { MatrixLauncher } from './SuitesTab.tsx';
import { BackLink, ICON_BTN, MENU_ITEM } from './ui.tsx';

function suiteMeta(suite: EvalSuite, dataset?: Dataset): string {
  const version = suite.datasetVersion === 'latest' ? (dataset?.latestVersion ? `v${dataset.latestVersion}` : 'latest') : `v${suite.datasetVersion}`;
  const dsPart = dataset && dataset.name !== suite.name ? `${dataset.name} ${version}` : version;
  return [
    trackLabel(suite.track),
    dsPart,
    suite.defaultRepeat > 1 ? `×${suite.defaultRepeat}` : '',
    suite.track === 'agent' && suite.environment?.timeoutMs ? `${fmtDuration(suite.environment.timeoutMs)} limit` : '',
  ].filter(Boolean).join(' · ');
}

function SuiteActionsMenu({ onMatrix, onOpenDataset }: { onMatrix: () => void; onOpenDataset?: () => void }) {
  const menu = useMenu();
  return (
    <div ref={menu.root} onKeyDown={menu.keys} className="relative flex-none">
      <button ref={menu.button} type="button" aria-label="Suite actions" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle} className={ICON_BTN}>
        <MoreIcon />
      </button>
      {menu.open && (
        <div role="menu" aria-label="Suite actions" className="absolute right-0 z-20 mt-1 min-w-44 rounded-xl border border-line-strong bg-surface py-1 shadow-float">
          <button type="button" role="menuitem" onClick={() => (menu.close(false), onMatrix())} className={`${MENU_ITEM} text-ink`}>A/B matrix</button>
          {onOpenDataset && (
            <button type="button" role="menuitem" onClick={() => (menu.close(false), onOpenDataset())} className={`${MENU_ITEM} text-ink`}>Open dataset</button>
          )}
        </div>
      )}
    </div>
  );
}

function SuiteRunPanel({ suite, models, agent, onAgent, artifactKind, onArtifactKind, onLaunched, setError }: {
  suite: EvalSuite; models: DeploymentModelRow[]; agent: string; onAgent: (v: string) => void;
  artifactKind: string; onArtifactKind: (v: string) => void; onLaunched: () => void; setError: (m: string) => void;
}) {
  const [selectedModel, setSelectedModel] = useState('');
  const [busy, setBusy] = useState(false);
  const activeModel = selectedModel || (models[0] ? `${models[0].provider}/${models[0].modelId}` : '');

  const launch = async () => {
    const model = splitModel(activeModel);
    if (!model) return setError('Select a provider/model first.');
    setBusy(true);
    try {
      const subject = suite.track === 'judge'
        ? { track: 'judge', artifactKind, judgeModel: model, decisionModel: null }
        : { track: 'agent', agent, model };
      await runSuite(suite.id, { name: `${suite.name} · ${model.modelId}`, subject });
      onLaunched();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`${CARD} flex flex-col gap-3`}>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Model" value={activeModel} onChange={(e) => setSelectedModel(e.target.value)} className={`${FIELD} min-w-48 flex-1`}>
          {models.map((m) => <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>{m.provider}/{m.modelId}{m.contextWindow ? ` (${Math.round(m.contextWindow / 1024)}k)` : ''}</option>)}
        </select>
        <button type="button" disabled={busy} onClick={launch} className={BTN_PRIMARY}>{busy ? 'Starting…' : 'Start'}</button>
      </div>
      <details className="text-xs">
        <summary className="cursor-pointer text-ink-2">Target options</summary>
        <div className="mt-2 flex flex-wrap gap-2">
          {suite.track === 'agent' ? (
            <label className="flex items-center gap-1.5 text-ink-2">Agent<input value={agent} onChange={(e) => onAgent(e.target.value)} className={`${FIELD} w-36`} /></label>
          ) : (
            <label className="flex items-center gap-1.5 text-ink-2">Judge kind<input value={artifactKind} onChange={(e) => onArtifactKind(e.target.value)} className={`${FIELD} w-40`} /></label>
          )}
        </div>
      </details>
    </div>
  );
}

function SuiteRunsSection({ own, allRuns, actions }: { own: EvalRun[]; allRuns: EvalRun[]; actions: ReturnType<typeof useRunActions> }) {
  const [showCancelled, setShowCancelled] = useState(false);
  const cancelledCount = own.filter((r) => r.status === 'cancelled').length;
  const visible = showCancelled ? own : own.filter((r) => r.status !== 'cancelled');
  return (
    <section aria-label="Suite runs">
      <h2 className={SECTION_HEAD}>Runs</h2>
      {visible.length === 0 ? (
        <p className="m-0 px-1 text-sm text-muted">
          {cancelledCount > 0 ? 'All runs for this suite were cancelled.' : 'No runs for this suite yet.'}
        </p>
      ) : (
        <RunListCard items={visible} allRuns={allRuns} actions={actions} />
      )}
      {cancelledCount > 0 && (
        <div className="mt-2 flex justify-center">
          <button type="button" onClick={() => setShowCancelled((v) => !v)} className={`${BTN_GHOST} text-xs text-muted`}>
            {showCancelled ? 'Hide cancelled runs' : `Show ${plural(cancelledCount, 'cancelled run')}`}
          </button>
        </div>
      )}
    </section>
  );
}

export function SuiteView({ suite, dataset, runs, models, reload, setError, onBack, onOpenDataset }: {
  suite: EvalSuite; dataset?: Dataset; runs: EvalRun[]; models: DeploymentModelRow[];
  reload: () => void; setError: (m: string) => void; onBack: () => void; onOpenDataset?: (datasetId: string) => void;
}) {
  const [panel, setPanel] = useState<'none' | 'run' | 'matrix'>('none');
  const [agent, setAgent] = useState(suite.name.replace(/-core$/, ''));
  const [artifactKind, setArtifactKind] = useState('research.report');

  const actions = useRunActions(runs, reload, setError);
  const own = runs.filter((r) => r.track === suite.track && r.datasetId === suite.datasetId);
  const togglePanel = (next: 'run' | 'matrix') => setPanel((p) => (p === next ? 'none' : next));

  return (
    <div className="flex flex-col gap-5">
      <BackLink onBack={onBack} />

      <header className="flex items-start justify-between gap-3 px-1">
        <div className="min-w-0">
          <h1 className="m-0 text-[20px] font-bold tracking-[-0.02em] text-ink [overflow-wrap:anywhere]">{suite.name}</h1>
          <p className="m-0 mt-0.5 text-[13px] text-muted">{suiteMeta(suite, dataset)}</p>
        </div>
        <div className="flex flex-none items-center gap-1">
          <button type="button" onClick={() => togglePanel('run')} className={panel === 'run' ? BTN_SECONDARY : BTN_PRIMARY}>
            {panel === 'run' ? 'Close' : 'Run suite'}
          </button>
          <SuiteActionsMenu onMatrix={() => togglePanel('matrix')} onOpenDataset={dataset && onOpenDataset ? () => onOpenDataset(dataset.id) : undefined} />
        </div>
      </header>

      {panel === 'run' && (
        <SuiteRunPanel suite={suite} models={models} agent={agent} onAgent={setAgent} artifactKind={artifactKind} onArtifactKind={setArtifactKind} onLaunched={() => (setPanel('none'), reload())} setError={setError} />
      )}
      {panel === 'matrix' && (
        <MatrixLauncher suites={[suite]} defaultSuiteId={suite.id} models={models} agent={agent} artifactKind={artifactKind} onLaunched={() => (setPanel('none'), reload())} onCancel={() => setPanel('none')} setError={setError} />
      )}
      <ActiveComparison actions={actions} datasetId={suite.datasetId} onError={setError} />
      <SuiteRunsSection own={own} allRuns={runs} actions={actions} />

      {dataset && dataset.latestVersion > 0 && (
        <section aria-label="Efficiency">
          <h2 className={SECTION_HEAD}>Efficiency</h2>
          <DashboardTab datasets={[dataset]} fixedDatasetId={dataset.id} setError={setError} />
        </section>
      )}

      {dataset && (
        <details className={CARD}>
          <summary className="flex min-h-8 cursor-pointer items-center justify-between text-[14.5px] font-semibold text-ink">
            <span>Dataset · {dataset.name}</span>
            <span className="text-xs font-normal text-muted tabular-nums">{dataset.latestVersion > 0 ? `v${dataset.latestVersion}` : 'No versions'}</span>
          </summary>
          <div className="mt-3">
            <DatasetDetail ds={dataset} reload={reload} setError={setError} embedded />
          </div>
        </details>
      )}
    </div>
  );
}
