import { useState } from 'react';
import { SearchFilter, type FilterField } from '../../SearchFilter.tsx';
import { useUrlFilters } from '../../urlFilters.ts';
import { Button, EmptyState, PageHeader, Section } from '../../ui/index.ts';
import type { Dataset, DeploymentModelRow, EvalRun } from './api.ts';
import { runDayLabel } from './format.ts';
import { ActiveComparison, LaunchForm, RunListCard, useRunActions } from './RunList.tsx';

const FIELDS: FilterField[] = [
  { id: 'track', label: 'Track', any: 'All tracks', options: [{ value: 'agent', label: 'Agent' }, { value: 'judge', label: 'Judge' }] },
  { id: 'scope', label: 'Scope', any: 'All runs', options: [{ value: 'baselines', label: 'Baselines only' }] },
  { id: 'status', label: 'Status', any: 'Hide cancelled', options: [{ value: 'all', label: 'Include cancelled' }] },
];

const RUNS_FILTER_KEYS = ['track', 'scope', 'status'] as const;

export function RunsTab({ runs, datasets, models, reload, setError, onBack }: {
  runs: EvalRun[]; datasets: Dataset[]; models: DeploymentModelRow[]; reload: () => void; setError: (m: string) => void; onBack: () => void;
}) {
  const { text, setText, values: filters, setValues: setFilters } = useUrlFilters('evals', RUNS_FILTER_KEYS);
  const [launching, setLaunching] = useState(false);
  const [now] = useState(Date.now);
  const actions = useRunActions(runs, reload, setError);

  const query = text.trim().toLowerCase();
  const visible = runs.filter((r) => {
    if (filters.track && r.track !== filters.track) return false;
    if (filters.scope === 'baselines' && !r.isBaseline) return false;
    if (filters.status !== 'all' && r.status === 'cancelled') return false;
    if (query && !r.name.toLowerCase().includes(query)) return false;
    return true;
  });
  const days = Map.groupBy(visible, (r) => runDayLabel(r.createdAt, now));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Runs"
        back={{ label: 'Evals', onClick: onBack }}
        actions={
          <Button variant={launching ? 'secondary' : 'primary'} onClick={() => setLaunching((v) => !v)}>
            {launching ? 'Close' : 'New run'}
          </Button>
        }
      />

      <SearchFilter label="Search runs" text={text} onText={setText} fields={FIELDS} values={filters} onValues={setFilters} />

      {launching && <LaunchForm datasets={datasets} models={models} onStarted={() => (setLaunching(false), reload())} onCancel={() => setLaunching(false)} onError={setError} />}
      <ActiveComparison actions={actions} models={models} onError={setError} />

      {visible.length === 0 ? (
        <EmptyState title="No matching eval runs." />
      ) : (
        <div className="flex flex-col gap-5">
          {[...days].map(([day, list]) => (
            <Section key={day} title={day}>
              <RunListCard items={list} allRuns={runs} actions={actions} />
            </Section>
          ))}
        </div>
      )}
    </div>
  );
}
