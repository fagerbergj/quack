import { useState } from 'react';
import { AbDiffPanel } from './AbDiffPanel.tsx';
import { fetchComparisonMarkdown, getEvalSession, type ComparisonReport, type EvalRun, type EvalSessionRecord } from './api.ts';
import { BTN_GHOST, BTN_SECONDARY, CARD, fmtCost, fmtDuration, fmtPct } from './format.ts';

const fmtDelta = (v: number, render: (n: number) => string) => (v > 0 ? `+${render(v)}` : render(v));

const VERDICT_TONE: Record<ComparisonReport['verdict'], string> = {
  pass: 'bg-soft text-ink',
  improved: 'bg-success-bg text-success',
  mixed: 'bg-warning-bg text-warning',
  regression: 'bg-danger-bg text-danger',
};

type DiffTarget = { caseId: string; title: string; base: EvalSessionRecord; cand: EvalSessionRecord };

export function ComparisonView({ report, datasetId, baselines = [], onSwitchBaseline, onClose, onError }: {
  report: ComparisonReport; datasetId: string; baselines?: EvalRun[]; onSwitchBaseline?: (baseId: string) => void; onClose: () => void; onError: (m: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [inspected, setInspected] = useState<EvalSessionRecord>();
  const [diff, setDiff] = useState<DiffTarget>();
  const inspect = async (key: string) => {
    try {
      setDiff(undefined);
      setInspected(await getEvalSession(key));
    } catch (err) {
      onError((err as Error).message);
    }
  };
  const openDiff = async (caseId: string, title: string, baseKey: string, candKey: string) => {
    try {
      setInspected(undefined);
      const [base, cand] = await Promise.all([getEvalSession(baseKey), getEvalSession(candKey)]);
      setDiff({ caseId, title, base, cand });
    } catch (err) {
      onError((err as Error).message);
    }
  };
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
    <section aria-label="Comparison report" className={`${CARD} flex flex-col gap-4`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="m-0 text-[15px] font-semibold text-ink">{report.candidate.name}</h2>
          <span className="text-xs text-muted">vs</span>
          {baselines.length > 1 && onSwitchBaseline ? (
            <select aria-label="Compare against" value={report.baselineRunId} onChange={(e) => onSwitchBaseline(e.target.value)} className="h-8 max-w-56 rounded-lg border border-line bg-soft px-2 text-xs font-medium text-ink outline-none focus:border-accent focus:bg-surface">
              {baselines.map((b) => <option key={b.id} value={b.id}>{b.name}{b.isBaseline ? ' (baseline)' : ''}</option>)}
            </select>
          ) : (
            <span className="text-[14px] font-medium text-ink-2">{report.baseline.name}</span>
          )}
          <span className={`rounded-md px-2 py-0.5 text-[11px] font-semibold uppercase ${VERDICT_TONE[report.verdict]}`}>{report.verdict}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={copyMd} className={BTN_SECONDARY}>{copied ? 'Copied Markdown' : 'Copy Markdown'}</button>
          <button type="button" onClick={onClose} className={BTN_GHOST}>Close</button>
        </div>
      </div>

      {report.warnings.length > 0 && (
        <div role="note" className="rounded-xl bg-warning-bg px-3.5 py-2.5 text-xs text-warning">
          {report.warnings.map((w) => <p key={w.code} className="m-0">{w.message}</p>)}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <MetricCard label="Pass rate" base={fmtPct(report.baseline.summary.passRate, 1)} cand={fmtPct(report.candidate.summary.passRate, 1)} delta={fmtDelta(report.deltas.passRate, (n) => fmtPct(n, 1))} />
        <MetricCard label="Mean score" base={report.baseline.summary.meanScore?.toFixed(2) ?? '—'} cand={report.candidate.summary.meanScore?.toFixed(2) ?? '—'} delta={report.deltas.meanScore === null ? '—' : fmtDelta(report.deltas.meanScore, (n) => n.toFixed(2))} />
        <MetricCard label="Active p50" base={fmtDuration(report.baseline.summary.medianActiveMs)} cand={fmtDuration(report.candidate.summary.medianActiveMs)} delta={fmtDelta(report.deltas.medianActiveMs, fmtDuration)} />
        <MetricCard label="Total cost" base={fmtCost(report.baseline.summary.totalCostUsd)} cand={fmtCost(report.candidate.summary.totalCostUsd)} delta={fmtDelta(report.deltas.costUsd, fmtCost)} />
        {report.track === 'judge' && (
          <>
            <MetricCard label="F1" base={fmtPct(report.baseline.summary.f1, 1)} cand={fmtPct(report.candidate.summary.f1, 1)} delta={report.deltas.f1 === null ? '—' : fmtDelta(report.deltas.f1, (n) => fmtPct(n, 1))} />
            <MetricCard label="Escalation" base={fmtPct(report.baseline.summary.escalationRate, 1)} cand={fmtPct(report.candidate.summary.escalationRate, 1)} delta={report.deltas.escalationRate === null ? '—' : fmtDelta(report.deltas.escalationRate, (n) => fmtPct(n, 1))} />
          </>
        )}
      </div>

      {report.cases.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line text-muted">
                <th className="py-2 pr-3 font-medium">Case</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                <th className="py-2 pr-3 font-medium">Base</th>
                <th className="py-2 pr-3 font-medium">Cand</th>
                <th className="py-2 pr-3 font-medium">Time</th>
                <th className="py-2 font-medium">Sessions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {report.cases.map((c) => (
                <tr key={c.caseId}>
                  <td className="py-2.5 pr-3 font-medium text-ink">{c.title}</td>
                  <td className="py-2.5 pr-3 text-muted">{c.status}</td>
                  <td className="py-2.5 pr-3 tabular-nums">{fmtPct(c.baselinePassRate, 1)}</td>
                  <td className="py-2.5 pr-3 tabular-nums">{fmtPct(c.candidatePassRate, 1)}</td>
                  <td className="py-2.5 pr-3 tabular-nums text-muted whitespace-nowrap">{fmtDuration(c.baselineActiveMs)} → {fmtDuration(c.candidateActiveMs)}</td>
                  <td className="py-2.5">
                    <div className="flex items-center gap-2.5">
                      {c.baselineSessionKey && <button type="button" onClick={() => inspect(c.baselineSessionKey!)} className="cursor-pointer border-0 bg-transparent p-0 text-xs text-accent-ink underline">base</button>}
                      {c.candidateSessionKey && <button type="button" onClick={() => inspect(c.candidateSessionKey!)} className="cursor-pointer border-0 bg-transparent p-0 text-xs text-accent-ink underline">cand</button>}
                      {c.baselineSessionKey && c.candidateSessionKey && (
                        <button type="button" onClick={() => openDiff(c.caseId, c.title, c.baselineSessionKey!, c.candidateSessionKey!)} className="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-ink underline">A/B diff</button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {diff && (
        <AbDiffPanel
          datasetId={datasetId}
          caseId={diff.caseId}
          caseTitle={diff.title}
          baseRunId={report.baselineRunId}
          candRunId={report.candidateRunId}
          baseName={report.baseline.name}
          candName={report.candidate.name}
          baseSession={diff.base}
          candSession={diff.cand}
          onClose={() => setDiff(undefined)}
          onError={onError}
        />
      )}

      {inspected && (
        <div role="region" aria-label="Trial session" className="rounded-xl border border-line bg-soft p-3.5 text-xs">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-mono font-semibold text-ink">{inspected.sessionKey}</span>
            <button type="button" onClick={() => setInspected(undefined)} className="cursor-pointer border-0 bg-transparent text-ink-2 hover:text-ink">Close</button>
          </div>
          <p className="m-0 mb-2 text-ink-2 tabular-nums">
            status {inspected.outcome.status} · {inspected.turns} turns · {inspected.usage.input} in / {inspected.usage.cacheRead} cached / {inspected.usage.output} out
          </p>
          {Object.entries(inspected.artifacts).map(([kind, vs]) => {
            const last = vs.at(-1);
            return last && (
              <details key={kind} open className="mt-1">
                <summary className="cursor-pointer font-medium text-ink">{kind} v{last.version}{last.verdict ? ` (${last.verdict.passed ? 'passed' : 'failed'} · ${last.verdict.score.toFixed(2)})` : ''}</summary>
                <pre className="mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface p-2.5 text-[11px] text-ink">{last.content}</pre>
              </details>
            );
          })}
        </div>
      )}

      {report.checks.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line text-muted">
                <th className="py-2 pr-3 font-medium">Check</th>
                <th className="py-2 pr-3 font-medium">Base Met</th>
                <th className="py-2 pr-3 font-medium">Cand Met</th>
                <th className="py-2 font-medium">Cand Esc</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {report.checks.map((k) => (
                <tr key={k.check}>
                  <td className="py-2 pr-3 font-mono text-[11.5px] text-ink">{k.check}</td>
                  <td className="py-2 pr-3 tabular-nums">{fmtPct(k.baselineMetRate, 1)}</td>
                  <td className="py-2 pr-3 tabular-nums">{fmtPct(k.candidateMetRate, 1)}</td>
                  <td className="py-2 tabular-nums">{fmtPct(k.candidateEscalationRate, 1)}</td>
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
    <div className="rounded-xl border border-line bg-soft px-3 py-2.5">
      <div className="text-[11px] font-medium text-ink-2 uppercase">{label}</div>
      <div className="mt-0.5 text-[15px] font-semibold tabular-nums text-ink">{cand}</div>
      <div className="text-[11px] tabular-nums text-ink-2">was {base} ({delta})</div>
    </div>
  );
}
