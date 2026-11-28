import { useState } from 'react';
import { fetchComparisonMarkdown, type ComparisonReport } from './api.ts';

const fmtPct = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
const fmtUsd = (v: number) => `$${v.toFixed(4)}`;
const fmtDelta = (v: number, render: (n: number) => string) => (v > 0 ? `+${render(v)}` : render(v));

const VERDICT_TONE: Record<ComparisonReport['verdict'], string> = {
  pass: 'bg-soft text-ink',
  improved: 'bg-soft text-accent-ink',
  mixed: 'bg-warning-bg text-warning',
  regression: 'bg-danger-bg text-danger',
};

export function ComparisonView({ report, onClose, onError }: { report: ComparisonReport; onClose: () => void; onError: (m: string) => void }) {
  const [copied, setCopied] = useState(false);
  const copyMd = async () => {
    try {
      const md = await fetchComparisonMarkdown(report.id);
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard is unavailable.');
      await navigator.clipboard.writeText(md);
      setCopied(true);
    } catch (err) {
      onError((err as Error).message);
    }
  };
  return (
    <section aria-label="Comparison report" className="mb-5 rounded-[18px] border border-line bg-surface p-4 shadow-card">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="m-0 text-[15px] font-semibold text-ink">{report.candidate.name} vs {report.baseline.name}</h2>
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold uppercase ${VERDICT_TONE[report.verdict]}`}>{report.verdict}</span>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={copyMd} className="cursor-pointer rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-soft">{copied ? 'Copied Markdown' : 'Copy Markdown'}</button>
          <button type="button" onClick={onClose} className="cursor-pointer rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-xs text-muted hover:bg-soft hover:text-ink">Close</button>
        </div>
      </div>

      {report.warnings.length > 0 && (
        <div role="note" className="mb-3 rounded-xl bg-warning-bg px-3 py-2 text-xs text-warning">
          {report.warnings.map((w) => <p key={w.code} className="m-0">{w.message}</p>)}
        </div>
      )}

      <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <MetricCard label="Pass rate" base={fmtPct(report.baseline.summary.passRate)} cand={fmtPct(report.candidate.summary.passRate)} delta={fmtDelta(report.deltas.passRate, fmtPct)} />
        <MetricCard label="Mean score" base={report.baseline.summary.meanScore?.toFixed(3) ?? '—'} cand={report.candidate.summary.meanScore?.toFixed(3) ?? '—'} delta={report.deltas.meanScore === null ? '—' : fmtDelta(report.deltas.meanScore, (n) => n.toFixed(3))} />
        <MetricCard label="Active p50" base={`${report.baseline.summary.medianActiveMs}ms`} cand={`${report.candidate.summary.medianActiveMs}ms`} delta={fmtDelta(report.deltas.medianActiveMs, (n) => `${n}ms`)} />
        <MetricCard label="Total cost" base={fmtUsd(report.baseline.summary.totalCostUsd)} cand={fmtUsd(report.candidate.summary.totalCostUsd)} delta={fmtDelta(report.deltas.costUsd, fmtUsd)} />
        {report.track === 'judge' && (
          <>
            <MetricCard label="F1" base={fmtPct(report.baseline.summary.f1)} cand={fmtPct(report.candidate.summary.f1)} delta={report.deltas.f1 === null ? '—' : fmtDelta(report.deltas.f1, fmtPct)} />
            <MetricCard label="Escalation" base={fmtPct(report.baseline.summary.escalationRate)} cand={fmtPct(report.candidate.summary.escalationRate)} delta={report.deltas.escalationRate === null ? '—' : fmtDelta(report.deltas.escalationRate, fmtPct)} />
          </>
        )}
      </div>

      {report.cases.length > 0 && (
        <div className="mb-4 overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line text-muted">
                <th className="py-1.5 pr-3 font-medium">Case</th>
                <th className="py-1.5 pr-3 font-medium">Status</th>
                <th className="py-1.5 pr-3 font-medium">Base</th>
                <th className="py-1.5 pr-3 font-medium">Cand</th>
                <th className="py-1.5 pr-3 font-medium">Time</th>
                <th className="py-1.5 font-medium">Sessions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {report.cases.map((c) => (
                <tr key={c.caseId}>
                  <td className="py-2 pr-3 font-medium text-ink">{c.title}</td>
                  <td className="py-2 pr-3 text-muted">{c.status}</td>
                  <td className="py-2 pr-3 tabular-nums">{fmtPct(c.baselinePassRate)}</td>
                  <td className="py-2 pr-3 tabular-nums">{fmtPct(c.candidatePassRate)}</td>
                  <td className="py-2 pr-3 tabular-nums text-muted">{c.baselineActiveMs}ms → {c.candidateActiveMs}ms</td>
                  <td className="py-2 flex gap-2">
                    {c.baselineSessionKey && <a href={`#/s/${encodeURIComponent(c.baselineSessionKey)}`} className="text-accent-ink underline">base</a>}
                    {c.candidateSessionKey && <a href={`#/s/${encodeURIComponent(c.candidateSessionKey)}`} className="text-accent-ink underline">cand</a>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {report.checks.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line text-muted">
                <th className="py-1.5 pr-3 font-medium">Check</th>
                <th className="py-1.5 pr-3 font-medium">Base Met</th>
                <th className="py-1.5 pr-3 font-medium">Cand Met</th>
                <th className="py-1.5 font-medium">Cand Esc</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {report.checks.map((k) => (
                <tr key={k.check}>
                  <td className="py-1.5 pr-3 font-mono text-[11.5px] text-ink">{k.check}</td>
                  <td className="py-1.5 pr-3 tabular-nums">{fmtPct(k.baselineMetRate)}</td>
                  <td className="py-1.5 pr-3 tabular-nums">{fmtPct(k.candidateMetRate)}</td>
                  <td className="py-1.5 tabular-nums">{fmtPct(k.candidateEscalationRate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function MetricCard({ label, base, cand, delta }: { label: string; base: string; cand: string; delta: string }) {
  return (
    <div className="rounded-xl border border-line bg-canvas px-3 py-2">
      <div className="text-[11px] font-medium text-muted uppercase">{label}</div>
      <div className="mt-0.5 text-[14px] font-semibold tabular-nums text-ink">{cand}</div>
      <div className="text-[11px] tabular-nums text-muted">{base} · {delta}</div>
    </div>
  );
}
