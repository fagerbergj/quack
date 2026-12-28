import type { SealedArtifact } from '../../api.ts';
import { Badge, Card, StatusMark, type BadgeTone, type Mark } from '../../ui/index.ts';
import type { DiagnosisOutcome, DoctorReportData } from './api.ts';

const STATUS_TONE: Record<DoctorReportData['overallStatus'], BadgeTone> = {
  healthy: 'success',
  degraded: 'warning',
  unhealthy: 'danger',
};

const OUTCOME_META: Record<DiagnosisOutcome, { mark: Mark; label: string }> = {
  still_failing: { mark: 'bad', label: 'Still failing' },
  cleared: { mark: 'ok', label: 'Cleared' },
  inconclusive: { mark: 'need', label: 'Inconclusive' },
};

function reportCountsSummary(c: DoctorReportData['counts']): { label: string; title: string } {
  const title = `${c.failing} failing, ${c.warning} warning, ${c.activeSignals} signals, ${c.passing} passing`;
  if (c.failing > 0) return { label: `${c.failing} failing`, title };
  if (c.warning > 0) return { label: `${c.warning} warning`, title };
  if (c.activeSignals > 0) return { label: `${c.activeSignals} signal${c.activeSignals === 1 ? '' : 's'}`, title };
  return { label: `${c.passing} passing`, title };
}

/** Doctor v2 checkup report artifact card rendered in transcripts and artifact views. */
export function DoctorCard({ report }: { a: SealedArtifact; report: DoctorReportData }) {
  const summary = reportCountsSummary(report.counts);
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge tone={STATUS_TONE[report.overallStatus] ?? 'neutral'} className="capitalize">
            {report.overallStatus}
          </Badge>
          <span className="text-sm font-semibold text-ink">Doctor Checkup</span>
        </div>
        <span title={summary.title} className="text-xs tabular-nums text-muted">
          {summary.label}
        </span>
      </div>

      <p className="m-0 text-sm text-ink-2">{report.summary}</p>

      {report.results.length === 0 ? (
        <p className="m-0 text-xs text-muted">No open issues required investigation.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-line border-t border-line p-0">
          {report.results.map((r) => {
            const meta = OUTCOME_META[r.outcome];
            return (
              <li key={`${r.subjectType}:${r.subjectId}`} className="flex flex-col gap-1.5 py-3 last:pb-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-ink">{r.name}</span>
                  <StatusMark mark={meta.mark} label={meta.label} />
                </div>
                <p className="m-0 text-xs text-ink-2">{r.summary}</p>
                <p className="m-0 text-xs text-ink">
                  <strong>Recommendation: </strong>{r.recommendation}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
