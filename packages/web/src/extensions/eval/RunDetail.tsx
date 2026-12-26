import { Badge, Button, Card, EmptyState, type BadgeTone } from '../../ui/index.ts';
import { useLoad } from '../../useLoad.ts';
import { listRunTrials, type EvalRun, type EvalTrial } from './api.ts';
import { fmtCost, fmtDuration, trackLabel } from './format.ts';

function trialBadge(t: EvalTrial): { label: string; tone: BadgeTone } {
  if (t.status === 'failed' || t.error) return { label: t.failureCategory ?? 'error', tone: 'danger' };
  if (t.passed === true) return { label: 'pass', tone: 'success' };
  if (t.passed === false) return { label: 'fail', tone: 'warning' };
  return { label: t.status, tone: 'neutral' };
}

/** Single-run trial and error inspector when there is no comparison baseline or a person inspects one run directly. */
export function RunDetail({ run, onClose }: { run: EvalRun; onClose: () => void }) {
  const { data: trials, error } = useLoad(() => listRunTrials(run.id), [run.id], undefined);

  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 truncate text-[15px] font-semibold text-ink">{run.name}</h3>
            <Badge tone={run.status === 'failed' ? 'danger' : run.status === 'completed' ? 'success' : 'neutral'}>{run.status}</Badge>
          </div>
          <p
            title={`Dataset v${run.datasetVersion}, commit ${run.gitSha.slice(0, 8)}`}
            className="m-0 text-xs text-muted tabular-nums"
          >
            {trackLabel(run.track)}
          </p>
        </div>
        <Button size="sm" onClick={onClose}>Close</Button>
      </div>
      {error && <p role="alert" className="m-0 text-xs text-danger">{error}</p>}
      {!trials && !error ? (
        <p className="m-0 text-xs text-muted">Loading trials…</p>
      ) : trials && trials.length === 0 ? (
        <EmptyState title="No trials recorded for this run." />
      ) : trials ? (
        <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
          {trials.map((t) => {
            const badge = trialBadge(t);
            return (
              <li key={t.id} className="flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-mono font-medium text-ink">{t.caseId}</span>
                  {t.repeatIndex > 0 && <span className="text-muted">#{t.repeatIndex + 1}</span>}
                  <Badge tone={badge.tone}>{badge.label}</Badge>
                  {t.score != null && <span className="text-muted tabular-nums">score {t.score.toFixed(2)}</span>}
                  <span
                    title={`Estimated cost: ${fmtCost(t.metrics.estimatedCostUsd)}`}
                    className="ml-auto text-muted tabular-nums"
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
