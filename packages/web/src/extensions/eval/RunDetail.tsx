import { useEffect, useState } from 'react';
import { Badge, Button, Card, EmptyState, type BadgeTone } from '../../ui/index.ts';
import { listRunTrials, type EvalRun, type EvalTrial } from './api.ts';
import { fmtCost, fmtDuration, trackLabel } from './format.ts';

function trialBadge(t: EvalTrial): { label: string; tone: BadgeTone } {
  if (t.status === 'failed' || t.error) return { label: t.failureCategory ?? 'error', tone: 'danger' };
  if (t.passed === true) return { label: 'pass', tone: 'success' };
  if (t.passed === false) return { label: 'fail', tone: 'warning' };
  return { label: t.status, tone: 'neutral' };
}

/** Single-run trial and error inspector when there is no comparison baseline or a person inspects one run directly. */
export function RunDetail({ run, onClose, onError }: { run: EvalRun; onClose: () => void; onError: (m: string) => void }) {
  const [trials, setTrials] = useState<EvalTrial[]>();

  useEffect(() => {
    let live = true;
    setTrials(undefined);
    listRunTrials(run.id).then(
      (rows) => { if (live) setTrials(rows); },
      (err: unknown) => { if (live) onError((err as Error).message); },
    );
    return () => { live = false; };
  }, [run.id, onError]);

  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="m-0 truncate text-[15px] font-semibold text-ink">{run.name}</h3>
          <p className="m-0 text-xs text-muted tabular-nums">
            {trackLabel(run.track)} · v{run.datasetVersion} · {run.status} · {run.gitSha.slice(0, 8)}
          </p>
        </div>
        <Button size="sm" onClick={onClose}>Close</Button>
      </div>
      {!trials ? (
        <p className="m-0 text-xs text-muted">Loading trials…</p>
      ) : trials.length === 0 ? (
        <EmptyState title="No trials recorded for this run." />
      ) : (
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
                  <span className="ml-auto text-muted tabular-nums">
                    {fmtDuration(t.metrics.activeMs || t.metrics.wallMs)} · {fmtCost(t.metrics.estimatedCostUsd)}
                  </span>
                </div>
                {t.error && <p className="m-0 rounded-lg bg-danger-bg/60 px-2.5 py-1.5 font-mono text-[11.5px] break-words text-danger">{t.error}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
