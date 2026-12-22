import { useState } from 'react';
import type { SealedArtifact } from '../../api.ts';
import { Badge, Card, IconButton, type BadgeTone } from '../../ui/index.ts';
import type { DoctorProbeResult, DoctorReportData } from './api.ts';

const STATUS_TONE: Record<DoctorReportData['status'], BadgeTone> = {
  healthy: 'success',
  degraded: 'warning',
  unhealthy: 'danger',
};

const SEV_DOT: Record<string, string> = {
  critical: 'bg-danger',
  warn: 'bg-warning',
  info: 'bg-muted',
};

const PROBE_DOT: Record<DoctorProbeResult['status'], string> = {
  ok: 'bg-success',
  warn: 'bg-warning',
  error: 'bg-danger',
  na: 'bg-muted',
};

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(command).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="mt-1.5 flex items-center gap-1.5 rounded-lg bg-soft px-2.5 py-1.5">
      <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] text-ink">{command}</code>
      <IconButton size="sm" label={copied ? 'Copied command' : 'Copy command'} onClick={copy}>
        {copied ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 6 9 17l-5-5" />
          </svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
        )}
      </IconButton>
    </div>
  );
}

/** Concise Doctor healthcheck report artifact card rendered in transcripts and artifact pages. */
export function DoctorCard({ report }: { a: SealedArtifact; report: DoctorReportData }) {
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge tone={STATUS_TONE[report.status] ?? 'neutral'} className="capitalize">{report.status}</Badge>
          <span className="text-sm font-semibold text-ink">Doctor Healthcheck</span>
        </div>
        <span className="text-xs tabular-nums text-muted">Last {report.windowHours}h</span>
      </div>

      <p className="m-0 text-sm text-ink-2">{report.summary}</p>

      {report.probes.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {report.probes.map((p) => (
            <span key={p.name} title={p.detail} className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-soft/60 px-2 py-1 text-xs text-ink-2">
              <span className={`h-1.5 w-1.5 rounded-full ${PROBE_DOT[p.status]}`} />
              <span>{p.name}</span>
              {p.latencyMs !== undefined && <span className="tabular-nums text-muted">{p.latencyMs}ms</span>}
            </span>
          ))}
        </div>
      )}

      {report.findings.length === 0 ? (
        <p className="m-0 text-xs text-muted">No actionable tool or connection errors found in this window.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-xl border border-line bg-surface p-0">
          {report.findings.map((f) => (
            <li key={f.fingerprint} className="flex flex-col gap-1.5 p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className={`h-2 w-2 flex-none rounded-full ${SEV_DOT[f.severity] ?? 'bg-muted'}`} />
                  <span className="text-sm font-medium text-ink">{f.title}</span>
                </div>
                <span className="text-xs tabular-nums text-muted">
                  {f.impact.occurrences}× · {f.impact.sessions} {f.impact.sessions === 1 ? 'session' : 'sessions'}
                </span>
              </div>
              <p className="m-0 text-xs text-ink-2">{f.diagnosis}</p>
              <div className="text-xs text-ink-2">
                <span className="font-medium text-ink">Fix: </span>
                {f.remediation.summary}
                {f.remediation.command && <CopyCommand command={f.remediation.command} />}
              </div>
              {f.evidence.length > 0 && (
                <details className="mt-1 text-xs text-ink-2">
                  <summary className="cursor-pointer select-none text-muted hover:text-ink">
                    Evidence ({f.evidence.length})
                  </summary>
                  <div className="mt-1.5 flex flex-col gap-1">
                    {f.evidence.slice(0, 3).map((ev, idx) => (
                      <div key={`${ev.sessionKey}-${idx}`} className="rounded-lg bg-soft px-2.5 py-1.5">
                        <a href={`#/s/${encodeURIComponent(ev.sessionKey)}`} className="font-mono text-link hover:underline">
                          {ev.sessionKey}
                        </a>
                        {ev.tool && <span className="ml-1.5 text-muted">({ev.tool})</span>}
                        <p className="mt-0.5 mb-0 break-words font-mono text-[11px] text-ink-2">{ev.excerpt}</p>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
