import { useState, type ReactNode } from 'react';
import { errMsg } from '../../format.ts';
import { ActionMenu, Button, Card, DisclosureCard, EmptyState, Field, MenuItem, PageHeader, Section, Select } from '../../ui/index.ts';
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
    suite.defaultRepeat > 1 && `×${suite.defaultRepeat}`,
    suite.track === 'agent' && suite.environment?.timeoutMs && `${fmtDuration(suite.environment.timeoutMs)} limit`,
  ].filter(Boolean).join(', ');
  return <span title={details}>{trackLabel(suite.track)} suite ({version})</span>;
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
  const [optionsOpen, setOptionsOpen] = useState(false);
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
    } catch (err) { setError(errMsg(err)); } finally { setBusy(false); }
  };

  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="Model" value={activeModel} onChange={(e) => setSelectedModel(e.target.value)} className="min-w-48 flex-1">
          {models.map((m) => <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>{m.provider}/{m.modelId}{m.contextWindow ? ` (${Math.round(m.contextWindow / 1024)}k)` : ''}</option>)}
        </Select>
        <Button variant="primary" disabled={busy} onClick={launch}>{busy ? 'Starting…' : 'Start'}</Button>
      </div>
      <div className="border-t border-line pt-2.5 text-xs">
        <button
          type="button"
          aria-expanded={optionsOpen}
          onClick={() => setOptionsOpen((v) => !v)}
          className="focus-ring flex w-full cursor-pointer items-center justify-between rounded-md border-0 bg-transparent py-1 text-left font-medium text-ink-2 hover:text-ink"
        >
          <span>Target options</span>
          <span aria-hidden="true" className={`text-base leading-none text-muted transition-transform ${optionsOpen ? 'rotate-90' : ''}`}>›</span>
        </button>
        {optionsOpen && (
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {suite.track === 'agent' ? (
              <Field label="Agent" list="eval-target-list" value={agent} onChange={(e) => onAgent(e.target.value)} className="w-40" />
            ) : (
              <>
                <Field label="Judge kind" value={artifactKind} onChange={(e) => onArtifactKind(e.target.value)} />
                <Field label="Decision model (optional)" value={decisionModel} onChange={(e) => setDecisionModel(e.target.value)} placeholder="clef/clef" />
                <JudgeOptionFields rubricName={rubricName} onRubricName={setRubricName} reuse={reuse} onReuse={setReuse} decisionOnly={decisionOnly} onDecisionOnly={setDecisionOnly} />
              </>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

function SuiteDatasetCard({ dataset, reload, setError }: { dataset: Dataset; reload: () => void; setError: (m: string) => void }) {
  return (
    <DisclosureCard
      title={`Dataset: ${dataset.name}`}
      meta={<span className="text-muted">{dataset.latestVersion > 0 ? `v${dataset.latestVersion}` : 'No versions'}</span>}
    >
      <DatasetDetail ds={dataset} reload={reload} setError={setError} embedded />
    </DisclosureCard>
  );
}

export function SuiteView({ suite, dataset, runs, models, reload, setError, onBack, onOpenDataset }: {
  suite: EvalSuite; dataset?: Dataset; runs: EvalRun[]; models: DeploymentModelRow[];
  reload: () => void; setError: (m: string) => void; onBack: () => void; onOpenDataset?: (datasetId: string) => void;
}) {
  const [panel, setPanel] = useState<'none' | 'run' | 'matrix'>('none');
  const [agent, setAgent] = useState(() => defaultSuiteAgent(suite, runs));
  const [artifactKind, setArtifactKind] = useState('research.report');
  const [showCancelled, setShowCancelled] = useState(false);

  const own = runsForSuite(runs, suite);
  const actions = useRunActions(own, reload, setError);
  const togglePanel = (next: 'run' | 'matrix') => setPanel((p) => (p === next ? 'none' : next));
  const cancelledCount = own.filter((r) => r.status === 'cancelled').length;
  const visible = showCancelled ? own : own.filter((r) => r.status !== 'cancelled');

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={suite.name}
        lead={suiteMeta(suite, dataset)}
        back={{ label: 'Evals', onClick: onBack }}
        actions={
          <>
            <Button variant={panel === 'run' ? 'secondary' : 'primary'} onClick={() => togglePanel('run')}>{panel === 'run' ? 'Close' : 'Run suite'}</Button>
            <ActionMenu label="Suite actions">
              <MenuItem onSelect={() => togglePanel('matrix')}>A/B matrix</MenuItem>
              {dataset && onOpenDataset && <MenuItem onSelect={() => onOpenDataset(dataset.id)}>Open dataset</MenuItem>}
            </ActionMenu>
          </>
        }
      />

      {panel === 'run' && <SuiteRunPanel suite={suite} models={models} agent={agent} onAgent={setAgent} artifactKind={artifactKind} onArtifactKind={setArtifactKind} onLaunched={() => { setPanel('none'); reload(); }} setError={setError} />}
      {panel === 'matrix' && <MatrixLauncher suites={[suite]} defaultSuiteId={suite.id} models={models} agent={agent} artifactKind={artifactKind} onLaunched={() => { setPanel('none'); reload(); }} onCancel={() => setPanel('none')} setError={setError} />}
      <ActiveComparison actions={actions} datasetId={suite.datasetId} models={models} onError={setError} />

      <Section title="Runs" label="Suite runs">
        {visible.length === 0 ? <EmptyState title={cancelledCount > 0 ? 'All runs for this suite were cancelled.' : 'No runs for this suite yet.'} /> : <RunListCard items={visible} allRuns={own} actions={actions} />}
        {cancelledCount > 0 && (
          <div className="mt-2 flex justify-center">
            <Button variant="ghost" size="sm" onClick={() => setShowCancelled((v) => !v)} className="text-muted">
              {showCancelled ? 'Hide cancelled runs' : `Show ${plural(cancelledCount, 'cancelled run')}`}
            </Button>
          </div>
        )}
      </Section>

      {dataset && dataset.latestVersion > 0 && <Section title="Efficiency"><DashboardTab datasets={[dataset]} fixedDatasetId={dataset.id} fixedSuiteId={suite.id} setError={setError} /></Section>}
      {dataset && <SuiteDatasetCard dataset={dataset} reload={reload} setError={setError} />}
    </div>
  );
}
