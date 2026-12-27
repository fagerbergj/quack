import { useState } from 'react';
import { plural } from '../../format.ts';
import { Button, Card, DisclosureCard, EmptyState, IconButton, ListCard, Section } from '../../ui/index.ts';
import type { NewsItem, NewsSummary, Run } from './api.ts';
import { ChevronIcon, formatShortDate, formatShortTime, RefreshIcon } from './icons.tsx';

const RUN_DOT: Partial<Record<Run['status'], string>> = {
  completed: 'bg-success',
  partially_completed: 'bg-warning',
  failed: 'bg-danger',
};

function runDuration(start: string | null, end: string | null): string {
  if (!start || !end) return 'In progress';
  const sec = Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

export function RunsTab({ summary, runs, filteredItems, running, onRunNow, onOpenReport, onRestoreFiltered }: {
  summary: NewsSummary | undefined;
  runs: Run[];
  filteredItems: NewsItem[];
  running: boolean;
  onRunNow: () => void;
  onOpenReport: (reportId: string) => void;
  onRestoreFiltered: (item: NewsItem) => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const latest = runs[0];

  return (
    <div className="flex flex-col gap-5 pt-4">
      <Card padding="none">
        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3.5">
          <div>
            <div className="text-sm font-semibold text-ink">Last run</div>
            <div className="mt-0.5 text-xs tabular-nums text-muted" title={latest ? `Duration ${runDuration(latest.startedAt, latest.completedAt)}` : undefined}>
              {latest ? `${formatShortDate(latest.createdAt)} at ${formatShortTime(latest.createdAt)}` : 'No runs yet'}
            </div>
          </div>
          {latest && (
            <div className="text-right text-xs tabular-nums text-muted">
              <div>{latest.keptCount} kept</div>
              <div>{latest.filteredCount} filtered</div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3.5">
          <div>
            <div className="text-sm font-semibold text-ink">Next run</div>
            <div className="mt-0.5 text-xs tabular-nums text-muted">
              {summary?.nextScheduledRunAt ? `${formatShortDate(summary.nextScheduledRunAt)} at ${formatShortTime(summary.nextScheduledRunAt)}` : 'Manual only — no schedule linked yet'}
            </div>
          </div>
          <Button size="sm" variant="secondary" disabled={running} onClick={onRunNow}>{running ? 'Running…' : 'Run now'}</Button>
        </div>

        <div className="px-4 py-3.5">
          <div className="text-sm font-semibold text-ink">Schedule</div>
          {summary?.automationLabel && <p className="mt-0.5 mb-2 text-xs text-muted">{summary.automationLabel}</p>}
          <a href="#/automations" className={`${summary?.automationLabel ? '' : 'mt-1 inline-block '}text-xs font-medium text-link hover:underline`}>Manage in Automations →</a>
        </div>
      </Card>

      <Section title="Recent runs">
        {runs.length === 0 ? (
          <EmptyState title="No runs yet" />
        ) : (
          <ListCard>
            {runs.map((r) => {
              const isOpen = expanded === r.id;
              return (
                <li key={r.id}>
                  <button type="button" aria-expanded={isOpen} onClick={() => setExpanded(isOpen ? null : r.id)} className="focus-ring flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-4 py-3 text-left transition hover:bg-soft/40">
                    <span className={`h-2 w-2 flex-none rounded-full ${RUN_DOT[r.status] ?? 'bg-accent'}`} aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-semibold tabular-nums text-ink">{formatShortDate(r.createdAt)}, {formatShortTime(r.createdAt)}</div>
                      <div title={`Triggered by ${r.triggeredBy}`} className="mt-0.5 text-xs tabular-nums text-muted">{runDuration(r.startedAt, r.completedAt)}</div>
                    </div>
                    <div title={`${r.discoveredCount} found, ${r.filteredCount} filtered`} className="text-right text-xs tabular-nums text-muted">
                      <div>{r.keptCount} kept</div>
                    </div>
                    <ChevronIcon open={isOpen} />
                  </button>

                  {isOpen && (
                    <div className="border-t border-line bg-soft/30 px-4 py-3 text-xs text-ink-2">
                      <p className="mt-0 mb-2">Checked {plural(r.sourcesChecked, 'source')} ({plural(r.newCandidateCount, 'new candidate')}).</p>
                      {r.error && <p className="mt-0 mb-2 text-danger">{r.error.message}</p>}
                      {r.sourceErrors.length > 0 && (
                        <ul className="mt-0 mb-2 list-disc pl-4 text-danger">
                          {r.sourceErrors.map((se) => <li key={se.sourceId}>{se.sourceName ?? se.sourceId}: {se.error.message}</li>)}
                        </ul>
                      )}
                      {r.reportId ? (
                        <button type="button" onClick={() => onOpenReport(r.reportId!)} className="focus-ring cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-link hover:underline">
                          Open this run’s report →
                        </button>
                      ) : (
                        <span className="text-muted">No new report published (0 items kept).</span>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ListCard>
        )}
      </Section>

      {filteredItems.length > 0 && (
        <DisclosureCard
          title="Filtered out"
          meta={<span className="text-muted">{plural(filteredItems.length, 'item')}</span>}
        >
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
            {filteredItems.map((f) => (
              <li key={f.id} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1">
                  <p className="m-0 text-sm font-medium text-ink">{f.title}</p>
                  <p className="mt-0.5 mb-0 text-xs text-muted">{f.skipRationale || 'Filtered out by curator.'}</p>
                </div>
                <IconButton size="sm" label={`Restore ${f.title}`} onClick={() => onRestoreFiltered(f)}>
                  <RefreshIcon size={15} />
                </IconButton>
              </li>
            ))}
          </ul>
        </DisclosureCard>
      )}
    </div>
  );
}
