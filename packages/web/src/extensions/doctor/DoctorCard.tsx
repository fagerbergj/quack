import type { SealedArtifact } from '../../api.ts';
import { Card } from '../../ui/index.ts';
import type { DoctorProbeResult, DoctorReportData } from './api.ts';

const STATUS_STYLE: Record<DoctorReportData['status'], string> = {
  healthy: 'bg-success-bg text-success',
  degraded: 'bg-warn-bg text-warn',
  unhealthy: 'bg-danger-bg text-danger',
};

const SEV_STYLE: Record<string, string> = {
  critical: 'bg-danger-bg text-danger',
  warn: 'bg-warn-bg text-warn',
  info: 'bg-soft text-ink-2',
};

const PROBE_DOT: Record<DoctorProbeResult['status'], string> = {
  ok: 'bg-success',
  warn: 'bg-warn',
  error: 'bg-danger',
  na: 'bg-muted',
};

export function DoctorCard({ report }: { a: SealedArtifact; report: DoctorReportData }) {
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${STATUS_STYLE[report.status] ?? 'bg-soft text-ink-2'}`}>
            {report.status}
          </span>
          <span className="text-sm font-semibold text-ink">Doctor Healthcheck</span>
        </div>
        <span className="text-xs text-muted">Last {report.windowHours}h</span>
      </div>

      <p className="m-0 text-sm text-ink-2">{report.summary}</p>

      {report.probes.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {report.probes.map((p) => (
            <span key={p.name} title={p.detail} className="inline-flex items-center gap-1.5 rounded-lg bg-soft px-2 py-1 text-xs text-ink-2">
              <span className={`h-1.5 w-1.5 rounded-full ${PROBE_DOT[p.status]}`} />
              <span>{p.name}</span>
              {p.latencyMs !== undefined && <span className="text-muted">{p.latencyMs}ms</span>}
            </span>
          ))}
        </div>
      )}

      {report.findings.length === 0 ? (
        <p className="m-0 text-xs text-muted">No actionable tool or connection errors found in this window.</p>
      ) : (
        <div className="flex flex-col gap-2.5">
          {report.findings.map((f) => (
            <div key={f.fingerprint} className="rounded-xl border border-line p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium uppercase ${SEV_STYLE[f.severity] ?? 'bg-soft text-ink-2'}`}>
                    {f.severity}
                  </span>
                  <span className="text-sm font-medium text-ink">{f.title}</span>
                </div>
                <span className="text-xs text-muted">
                  {f.impact.occurrences}x across {f.impact.sessions} session{f.impact.sessions === 1 ? '' : 's'}
                  {f.impact.silentSuccesses > 0 ? ` (${f.impact.silentSuccesses} silent)` : ''}
                </span>
              </div>
              <p className="mt-1.5 mb-2 text-xs text-ink-2">{f.diagnosis}</p>
              <div className="flex flex-col gap-1">
                {f.evidence.slice(0, 3).map((ev, idx) => (
                  <div key={`${ev.sessionKey}-${idx}`} className="rounded-lg bg-soft px-2.5 py-1.5 text-xs">
                    <a href={`#/s/${encodeURIComponent(ev.sessionKey)}`} className="font-mono text-link hover:underline">
                      {ev.sessionKey}
                    </a>
                    {ev.tool && <span className="ml-1.5 text-muted">({ev.tool})</span>}
                    <p className="mt-0.5 mb-0 break-words font-mono text-[11px] text-ink-2">{ev.excerpt}</p>
                  </div>
                ))}
              </div>
              <div className="mt-2 border-t border-line pt-2 text-xs text-ink-2">
                <span className="font-medium text-ink">Fix: </span>
                {f.remediation.summary}
                {f.remediation.command && (
                  <code className="mt-1 block overflow-x-auto rounded bg-soft px-2 py-1 font-mono text-[11px] text-ink">
                    {f.remediation.command}
                  </code>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
