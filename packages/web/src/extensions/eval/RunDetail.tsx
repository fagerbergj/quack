import { Button, Card, EmptyState, StatusMark, type Mark } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { listRunTrials, type EvalRun, type EvalTrial } from './api.ts';
import { fmtCost, fmtDuration, trackLabel } from './format.ts';

function trialMark(t: EvalTrial): { mark: Mark; label: string; detail?: string } {
  if (t.status === 'failed' || t.error) return { mark: 'bad', label: t.failureCategory ?? 'Error', detail: t.failureCategory ?? 'Error' };
  if (t.passed === true) return { mark: 'ok', label: 'Passed' };
  if (t.passed === false) return { mark: 'bad', label: 'Failed', detail: 'Failed' };
  return { mark: 'draft', label: t.status, detail: t.status };
}

function runStatusMark(status: EvalRun['status']): { mark: Mark; label: string } {
  if (status === 'completed') return { mark: 'ok', label: 'Completed' };
  if (status === 'failed') return { mark: 'bad', label: 'Failed' };
  if (status === 'running') return { mark: 'need', label: 'Running' };
  return { mark: 'draft', label: status };
}

/** Single-run trial and error inspector when there is no comparison baseline or a person inspects one run directly. */
export function RunDetail({ run, onClose }: { run: EvalRun; onClose: () => void }) {
  const { data: trials, error } = useLoad(() => listRunTrials(run.id), [run.id], undefined);
  const runMark = runStatusMark(run.status);

  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <StatusMark mark={runMark.mark} label={runMark.label} />
            <h3 className="m-0 truncate text-[15px] font-semibold text-ink">{run.name}</h3>
          </div>
          <p
            title={`Dataset v${run.datasetVersion}, commit ${run.gitSha.slice(0, 8)}`}
            className="m-0 mt-0.5 text-xs text-muted tabular-nums"
          >
            {trackLabel(run.track)}
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>
      {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
      {!trials && !error ? (
        <p className="m-0 text-xs text-muted">Loading trials…</p>
      ) : trials && trials.length === 0 ? (
        <EmptyState title="No trials recorded for this run." />
      ) : trials ? (
        <ul className="m-0 flex list-none flex-col divide-y divide-line border-t border-line p-0">
          {trials.map((t) => {
            const status = trialMark(t);
            const subtitle = [
              status.detail,
              t.score != null && `Score ${t.score.toFixed(2)}`,
            ].filter(Boolean).join(', ');
            return (
              <li key={t.id} className="flex flex-col gap-1.5 py-2.5 last:pb-0">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <StatusMark mark={status.mark} label={status.label} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono font-medium text-ink">
                        {t.caseId}{t.repeatIndex > 0 ? ` #${t.repeatIndex + 1}` : ''}
                      </div>
                      {subtitle && <div className="truncate text-[11.5px] text-muted tabular-nums">{subtitle}</div>}
                    </div>
                  </div>
                  <span
                    title={`Estimated cost: ${fmtCost(t.metrics.estimatedCostUsd)}`}
                    className="flex-none text-muted tabular-nums"
                  >
                    {fmtDuration(t.metrics.activeMs || t.metrics.wallMs)}
                  </span>
                </div>
                {t.error && <p className="m-0 max-h-40 overflow-y-auto whitespace-pre-wrap rounded-lg bg-danger-bg/60 px-2.5 py-1.5 font-mono text-[11.5px] break-words text-danger">{t.error}</p>}
              </li>
            );
          })}
        </ul>
      ) : null}
    </Card>
  );
}
