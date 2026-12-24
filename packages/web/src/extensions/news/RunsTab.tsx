import { useState } from 'react';
import { Button, Card, EmptyState, ListCard } from '../../ui/index.ts';
import type { NewsSummary, Run } from './api.ts';
import { ChevronIcon, formatShortDate, formatShortTime } from './icons.tsx';

function formatDuration(start: string | null, end: string | null): string {
  if (!start || !end) return 'In progress';
  const sec = Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

function runDotClass(status: Run['status']): string {
  if (status === 'completed') return 'bg-success';
  if (status === 'partially_completed') return 'bg-warning';
  if (status === 'failed') return 'bg-danger';
  return 'bg-accent';
}

export function RunsTab({
  summary,
  runs,
  running,
  onRunNow,
  onOpenReport,
}: {
  summary: NewsSummary | undefined;
  runs: Run[];
  running: boolean;
  onRunNow: () => void;
  onOpenReport: (reportId: string) => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const latest = runs[0];

  return (
    <div className="flex flex-col gap-5 pt-4">
      <div>
        <h2 className="m-0 font-sans text-[17px] font-semibold text-ink">Runs</h2>
        <p className="mt-0.5 mb-0 text-xs text-muted">When reports were made, and what each run found.</p>
      </div>

      <Card padding="none">
        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3.5">
          <div>
            <div className="text-sm font-semibold text-ink">Last run</div>
            <div className="mt-0.5 text-xs tabular-nums text-muted">
              {latest
                ? `${formatShortDate(latest.createdAt)} at ${formatShortTime(latest.createdAt)} · ${formatDuration(latest.startedAt, latest.completedAt)}`
                : 'No runs yet'}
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
              {summary?.nextScheduledRunAt
                ? `${formatShortDate(summary.nextScheduledRunAt)} at ${formatShortTime(summary.nextScheduledRunAt)}`
                : 'Manual only — no schedule linked yet'}
            </div>
          </div>
          <Button size="sm" variant="secondary" disabled={running} onClick={onRunNow}>
            {running ? 'Running…' : 'Run now'}
          </Button>
        </div>

        <div className="px-4 py-3.5">
          <div className="text-sm font-semibold text-ink">Scheduled via Automations</div>
          <p className="mt-0.5 mb-2 text-xs text-muted">
            {summary?.automationLabel
              ? `${summary.automationLabel}${summary.nextScheduledRunAt ? ` · Next run ${formatShortDate(summary.nextScheduledRunAt)} at ${formatShortTime(summary.nextScheduledRunAt)}` : ''}`
              : 'Automations owns recurring schedules for News Report.'}
          </p>
          <a href="#/automations" className="text-xs font-medium text-link hover:underline">
            Manage in Automations →
          </a>
        </div>
      </Card>

      <section className="flex flex-col gap-2">
        <div>
          <h3 className="m-0 font-sans text-[15px] font-semibold text-ink">Recent runs</h3>
          <p className="mt-0.5 mb-0 text-xs text-muted">Newest first. Select a run to inspect details.</p>
        </div>

        {runs.length === 0 ? (
          <EmptyState title="No runs yet" detail="Click Run now to check your active sources." />
        ) : (
          <ListCard>
            {runs.map((r) => {
              const isOpen = expanded === r.id;
              return (
                <li key={r.id}>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setExpanded(isOpen ? null : r.id)}
                    className="focus-ring flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-4 py-3 text-left transition hover:bg-soft/40"
                  >
                    <span className={`h-2 w-2 flex-none rounded-full ${runDotClass(r.status)}`} aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-semibold tabular-nums text-ink">
                        {formatShortDate(r.createdAt)} · {formatShortTime(r.createdAt)}
                      </div>
                      <div className="mt-0.5 text-xs tabular-nums text-muted">
                        {formatDuration(r.startedAt, r.completedAt)} · {r.triggeredBy}
                      </div>
                    </div>
                    <div className="text-right text-xs tabular-nums text-muted">
                      <div>{r.discoveredCount} found · {r.keptCount} kept</div>
                      <div>{r.filteredCount} filtered</div>
                    </div>
                    <ChevronIcon open={isOpen} />
                  </button>

                  {isOpen && (
                    <div className="border-t border-line bg-soft/30 px-4 py-3 text-xs text-ink-2">
                      <p className="mt-0 mb-2">
                        Checked {r.sourcesChecked} source{r.sourcesChecked === 1 ? '' : 's'} ({r.newCandidateCount} new candidate{r.newCandidateCount === 1 ? '' : 's'}).
                      </p>
                      {r.error && <p className="mt-0 mb-2 text-danger">{r.error.message}</p>}
                      {r.sourceErrors.length > 0 && (
                        <ul className="mt-0 mb-2 list-disc pl-4 text-danger">
                          {r.sourceErrors.map((se) => (
                            <li key={se.sourceId}>{se.sourceName ?? se.sourceId}: {se.error.message}</li>
                          ))}
                        </ul>
                      )}
                      {r.reportId ? (
                        <button
                          type="button"
                          onClick={() => onOpenReport(r.reportId!)}
                          className="focus-ring cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-link hover:underline"
                        >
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
      </section>
    </div>
  );
}
