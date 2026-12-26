import { useState, type ReactNode } from 'react';
import { ActionMenu, Button, Card, EmptyState, Field, MenuItem, PageHeader, Section, Select } from '../../ui/index.ts';
import { runSuite, splitModel, type Dataset, type DeploymentModelRow, type EvalRun, type EvalSuite } from './api.ts';
import { DashboardTab } from './DashboardTab.tsx';
import { DatasetDetail } from './DatasetsTab.tsx';
import { fmtDuration, plural, runsForSuite, trackLabel } from './format.ts';
import { ActiveComparison, RunListCard, useRunActions } from './RunList.tsx';
import { defaultSuiteAgent, MatrixLauncher } from './SuitesTab.tsx';
import { JudgeOptionFields } from './ui.tsx';

function suiteMeta(suite: EvalSuite, dataset?: Dataset): ReactNode {
  const version = suite.datasetVersion === 'latest' ? (dataset?.latestVersion ? `v${dataset.latestVersion}` : 'latest') : `v${suite.datasetVersion}`;
  const details = [
    dataset && dataset.name !== suite.name ? `${dataset.name} ${version}` : version,
    suite.defaultRepeat > 1 ? `×${suite.defaultRepeat}` : '',
    suite.track === 'agent' && suite.environment?.timeoutMs ? `${fmtDuration(suite.environment.timeoutMs)} limit` : '',
  ].filter(Boolean).join(', ');
  return <span title={details}>{trackLabel(suite.track)} suite ({version})</span>;
}

function SuiteActionsMenu({ onMatrix, onOpenDataset }: { onMatrix: () => void; onOpenDataset?: () => void }) {
  return (
    <ActionMenu label="Suite actions">
      <MenuItem onSelect={onMatrix}>A/B matrix</MenuItem>
      {onOpenDataset && <MenuItem onSelect={onOpenDataset}>Open dataset</MenuItem>}
    </ActionMenu>
  );
}

function SuiteRunPanel({ suite, models, agent, onAgent, artifactKind, onArtifactKind, onLaunched, setError }: {
  suite: EvalSuite; models: DeploymentModelRow[]; agent: string; onAgent: (v: string) => void;
  artifactKind: string; onArtifactKind: (v: string) => void; onLaunched: () => void; setError: (m: string) => void;
}) {
  const [selectedModel, setSelectedModel] = useState('');
  const [decisionModel, setDecisionModel] = useState('');
  const [rubricName, setRubricName] = useState('');
  const [reuse, setReuse] = useState(false);
  const [decisionOnly, setDecisionOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const activeModel = selectedModel || (models[0] ? `${models[0].provider}/${models[0].modelId}` : '');

  const launch = async () => {
    const model = splitModel(activeModel);
    if (!model) return setError('Select a provider/model first.');
    const dm = decisionModel.trim() ? splitModel(decisionModel) : null;
    if (suite.track === 'judge' && decisionModel.trim() && !dm) return setError('Decision model must be provider/model, e.g. clef/clef.');
    const rubric = rubricName.trim();
    setBusy(true);
    try {
      const subject = suite.track === 'judge'
        ? { track: 'judge', artifactKind, ...(rubric && { rubricName: rubric }), judgeModel: model, decisionModel: dm, reuse, decisionOnly }
        : { track: 'agent', agent, model };
      await runSuite(suite.id, { name: `${suite.name} (${model.modelId})`, subject });
      onLaunched();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="Model" value={activeModel} onChange={(e) => setSelectedModel(e.target.value)} className="min-w-48 flex-1">
          {models.map((m) => <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>{m.provider}/{m.modelId}{m.contextWindow ? ` (${Math.round(m.contextWindow / 1024)}k)` : ''}</option>)}
        </Select>
        <Button variant="primary" disabled={busy} onClick={launch}>{busy ? 'Starting…' : 'Start'}</Button>
      </div>
      <details className="text-xs">
        <summary className="cursor-pointer text-ink-2">Target options</summary>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {suite.track === 'agent' ? (
            <label className="flex items-center gap-1.5 text-ink-2">Agent<Field list="eval-target-list" value={agent} onChange={(e) => onAgent(e.target.value)} className="w-36" /></label>
          ) : (
            <>
              <Field label="Judge kind" value={artifactKind} onChange={(e) => onArtifactKind(e.target.value)} />
              <Field label="Decision model (optional)" value={decisionModel} onChange={(e) => setDecisionModel(e.target.value)} placeholder="clef/clef" />
              <JudgeOptionFields rubricName={rubricName} onRubricName={setRubricName} reuse={reuse} onReuse={setReuse} decisionOnly={decisionOnly} onDecisionOnly={setDecisionOnly} />
            </>
          )}
        </div>
      </details>
    </Card>
  );
}

function SuiteRunsSection({ own, allRuns, actions }: { own: EvalRun[]; allRuns: EvalRun[]; actions: ReturnType<typeof useRunActions> }) {
  const [showCancelled, setShowCancelled] = useState(false);
  const cancelledCount = own.filter((r) => r.status === 'cancelled').length;
  const visible = showCancelled ? own : own.filter((r) => r.status !== 'cancelled');
  return (
    <Section title="Runs" label="Suite runs">
      {visible.length === 0 ? (
        <EmptyState title={cancelledCount > 0 ? 'All runs for this suite were cancelled.' : 'No runs for this suite yet.'} />
      ) : (
        <RunListCard items={visible} allRuns={allRuns} actions={actions} />
      )}
      {cancelledCount > 0 && (
        <div className="mt-2 flex justify-center">
          <Button variant="ghost" size="sm" onClick={() => setShowCancelled((v) => !v)} className="text-muted">
            {showCancelled ? 'Hide cancelled runs' : `Show ${plural(cancelledCount, 'cancelled run')}`}
          </Button>
        </div>
      )}
    </Section>
  );
}

export function SuiteView({ suite, dataset, runs, models, reload, setError, onBack, onOpenDataset }: {
  suite: EvalSuite; dataset?: Dataset; runs: EvalRun[]; models: DeploymentModelRow[];
  reload: () => void; setError: (m: string) => void; onBack: () => void; onOpenDataset?: (datasetId: string) => void;
}) {
  const [panel, setPanel] = useState<'none' | 'run' | 'matrix'>('none');
  const [agent, setAgent] = useState(() => defaultSuiteAgent(suite, runs));
  const [artifactKind, setArtifactKind] = useState('research.report');

  const own = runsForSuite(runs, suite);
  const actions = useRunActions(own, reload, setError);
  const togglePanel = (next: 'run' | 'matrix') => setPanel((p) => (p === next ? 'none' : next));

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={suite.name}
        lead={suiteMeta(suite, dataset)}
        back={{ label: 'Evals', onClick: onBack }}
        actions={
          <>
            <Button variant={panel === 'run' ? 'secondary' : 'primary'} onClick={() => togglePanel('run')}>
              {panel === 'run' ? 'Close' : 'Run suite'}
            </Button>
            <SuiteActionsMenu onMatrix={() => togglePanel('matrix')} onOpenDataset={dataset && onOpenDataset ? () => onOpenDataset(dataset.id) : undefined} />
          </>
        }
      />

      {panel === 'run' && (
        <SuiteRunPanel suite={suite} models={models} agent={agent} onAgent={setAgent} artifactKind={artifactKind} onArtifactKind={setArtifactKind} onLaunched={() => (setPanel('none'), reload())} setError={setError} />
      )}
      {panel === 'matrix' && (
        <MatrixLauncher suites={[suite]} defaultSuiteId={suite.id} models={models} agent={agent} artifactKind={artifactKind} onLaunched={() => (setPanel('none'), reload())} onCancel={() => setPanel('none')} setError={setError} />
      )}
      <ActiveComparison actions={actions} datasetId={suite.datasetId} models={models} onError={setError} />
      <SuiteRunsSection own={own} allRuns={own} actions={actions} />

      {dataset && dataset.latestVersion > 0 && (
        <Section title="Efficiency">
          <DashboardTab datasets={[dataset]} fixedDatasetId={dataset.id} fixedSuiteId={suite.id} setError={setError} />
        </Section>
      )}

      {dataset && (
        <Card>
          <details>
            <summary className="flex min-h-8 cursor-pointer items-center justify-between text-[14.5px] font-semibold text-ink">
              <span>Dataset: {dataset.name}</span>
              <span className="text-xs font-normal text-muted tabular-nums">{dataset.latestVersion > 0 ? `v${dataset.latestVersion}` : 'No versions'}</span>
            </summary>
            <div className="mt-3">
              <DatasetDetail ds={dataset} reload={reload} setError={setError} embedded />
            </div>
          </details>
        </Card>
      )}
    </div>
  );
}
