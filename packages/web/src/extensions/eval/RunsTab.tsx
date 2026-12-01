import { useState } from 'react';
import { SearchFilter, type FilterField, type FilterValues } from '../../SearchFilter.tsx';
import type { Dataset, DeploymentModelRow, EvalRun } from './api.ts';
import { BTN_PRIMARY, BTN_SECONDARY, runDayLabel, SECTION_HEAD } from './format.ts';
import { ActiveComparison, LaunchForm, RunListCard, useRunActions } from './RunList.tsx';
import { BackLink } from './ui.tsx';

const FIELDS: FilterField[] = [
  { id: 'track', label: 'Track', any: 'All tracks', options: [{ value: 'agent', label: 'Agent' }, { value: 'judge', label: 'Judge' }] },
  { id: 'scope', label: 'Scope', any: 'All runs', options: [{ value: 'baselines', label: 'Baselines only' }] },
  { id: 'status', label: 'Status', any: 'Hide cancelled', options: [{ value: 'all', label: 'Include cancelled' }] },
];

export function RunsTab({ runs, datasets, models, reload, setError, onBack }: {
  runs: EvalRun[]; datasets: Dataset[]; models: DeploymentModelRow[]; reload: () => void; setError: (m: string) => void; onBack: () => void;
}) {
  const [text, setText] = useState('');
  const [filters, setFilters] = useState<FilterValues>({});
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
      <BackLink onBack={onBack} />

      <header className="flex items-center justify-between gap-2 px-1">
        <h1 className="m-0 text-[20px] font-bold tracking-[-0.02em] text-ink">Runs</h1>
        <button type="button" onClick={() => setLaunching((v) => !v)} className={launching ? BTN_SECONDARY : BTN_PRIMARY}>
          {launching ? 'Close' : 'New run'}
        </button>
      </header>

      <SearchFilter label="Search runs" text={text} onText={setText} fields={FIELDS} values={filters} onValues={setFilters} />

      {launching && <LaunchForm datasets={datasets} models={models} onStarted={() => (setLaunching(false), reload())} onCancel={() => setLaunching(false)} onError={setError} />}
      <ActiveComparison actions={actions} onError={setError} />

      {visible.length === 0 ? (
        <p className="m-0 px-1 text-sm text-muted">No matching eval runs.</p>
      ) : (
        <div className="flex flex-col gap-5">
          {[...days].map(([day, list]) => (
            <section key={day} aria-label={day}>
              <h2 className={SECTION_HEAD}>{day}</h2>
              <RunListCard items={list} allRuns={runs} actions={actions} />
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
