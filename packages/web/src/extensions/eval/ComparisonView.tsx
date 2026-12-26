import { useEffect, useState } from 'react';
import { Badge, Button, Card, Select, ToggleChip, type BadgeTone } from '../../ui/index.ts';
import { AbDiffPanel, AbSummaryBadges, type AbReviewQueue, type ReviewableCase } from './AbDiffPanel.tsx';
import { arenaNext, fetchComparisonMarkdown, getComparisonAgreement, getEvalSession, runBlindAb, splitModel, type AbJudgeRunReport, type AbSourceBreakdown, type ComparisonAgreement, type ComparisonReport, type DeploymentModelRow, type EvalRun, type EvalSessionRecord } from './api.ts';
import { fmtCost, fmtDuration, fmtPct } from './format.ts';

const fmtDelta = (v: number, render: (n: number) => string) => (v > 0 ? `+${render(v)}` : render(v));

const VERDICT_TONE: Record<ComparisonReport['verdict'], BadgeTone> = {
  pass: 'neutral',
  improved: 'success',
  mixed: 'warning',
  regression: 'danger',
};

type CaseFilter = 'all' | 'regressed' | 'improved' | 'unchanged' | 'other';

const isStandardStatus = (s: string) => s === 'regressed' || s === 'improved' || s === 'unchanged';
const ROW_BTN = 'focus-ring inline-flex min-h-7 cursor-pointer items-center rounded border-0 bg-transparent px-1.5 text-xs underline hover:bg-soft';

function deltaStyle(raw: number | null, higherIsBetter: boolean): { arrow: string; tone: string } {
  if (raw == null || raw === 0 || !Number.isFinite(raw)) return { arrow: '', tone: 'text-ink-2' };
  const up = raw > 0;
  const good = higherIsBetter ? up : !up;
  return { arrow: up ? '▲ ' : '▼ ', tone: good ? 'font-medium text-success' : 'font-medium text-danger' };
}

function CaseStatus({ status }: { status: string }) {
  if (status === 'regressed') return <span className="font-medium text-danger"><span aria-hidden="true">▼ </span>regressed</span>;
  if (status === 'improved') return <span className="font-medium text-success"><span aria-hidden="true">▲ </span>improved</span>;
  if (status === 'flaky') return <span className="font-medium text-warning">flaky</span>;
  return <span>{status}</span>;
}

function CaseComparisonSection({ cases, onInspect, onOpenDiff }: {
  cases: ComparisonReport['cases'];
  onInspect: (key: string) => void;
  onOpenDiff: (caseId: string, title: string, baseKey: string, candKey: string) => void;
}) {
  const [filter, setFilter] = useState<CaseFilter>('all');
  const counts = {
    all: cases.length,
    regressed: cases.filter((c) => c.status === 'regressed').length,
    improved: cases.filter((c) => c.status === 'improved').length,
    unchanged: cases.filter((c) => c.status === 'unchanged').length,
    other: cases.filter((c) => !isStandardStatus(c.status)).length,
  };
  const visible = filter === 'all'
    ? cases
    : filter === 'other'
      ? cases.filter((c) => !isStandardStatus(c.status))
      : cases.filter((c) => c.status === filter);
  const options: Array<readonly [CaseFilter, string]> = [
    ['all', `All (${counts.all})`],
    ['regressed', `Regressions (${counts.regressed})`],
    ['improved', `Improvements (${counts.improved})`],
    ['unchanged', `Unchanged (${counts.unchanged})`],
    ...(counts.other > 0 ? [['other', `Flaky / other (${counts.other})`] as const] : []),
  ];
  return (
    <div className="flex flex-col gap-2.5">
      <div role="group" aria-label="Filter cases" className="flex flex-wrap items-center gap-1.5">
        {options.map(([val, text]) => (
          <ToggleChip key={val} active={filter === val} onToggle={() => setFilter(val)}>
            {text}
          </ToggleChip>
        ))}
      </div>
      {visible.length === 0 ? (
        <p className="m-0 py-3 text-xs text-muted">No matching cases.</p>
      ) : (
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
              {visible.map((c) => (
                <tr key={c.caseId}>
                  <td className="py-2.5 pr-3 font-medium text-ink">{c.title}</td>
                  <td className="py-2.5 pr-3 text-muted">
                    <CaseStatus status={c.status} />
                    {c.candidateFailure && <Badge tone="danger" className="ml-1.5">{FAILURE_LABEL[c.candidateFailure] ?? c.candidateFailure}</Badge>}
                  </td>
                  <td className="py-2.5 pr-3 tabular-nums">{fmtPct(c.baselinePassRate, 1)}</td>
                  <td className="py-2.5 pr-3 tabular-nums">{fmtPct(c.candidatePassRate, 1)}</td>
                  <td className="py-2.5 pr-3 tabular-nums text-muted whitespace-nowrap">{fmtDuration(c.baselineActiveMs)} → {fmtDuration(c.candidateActiveMs)}</td>
                  <td className="py-2.5">
                    <div className="flex items-center gap-1">
                      {c.baselineSessionKey && <button type="button" onClick={() => onInspect(c.baselineSessionKey!)} className={`${ROW_BTN} text-accent-ink`}>base</button>}
                      {c.candidateSessionKey && <button type="button" onClick={() => onInspect(c.candidateSessionKey!)} className={`${ROW_BTN} text-accent-ink`}>cand</button>}
                      {c.baselineSessionKey && c.candidateSessionKey && (
                        <button type="button" onClick={() => onOpenDiff(c.caseId, c.title, c.baselineSessionKey!, c.candidateSessionKey!)} className={`${ROW_BTN} font-semibold text-ink`}>A/B diff</button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const FAILURE_LABEL: Record<string, string> = {
  timeout: 'timeout',
  revision_cap: 'rev cap',
  code_gate: 'code gate',
  severity_miscalibration: 'severity',
  unverified_link: 'unverified link',
  sandbox_error: 'sandbox',
  other: 'other',
};

function FailureBadges({ label, counts }: { label: string; counts?: Record<string, number> }) {
  const entries = Object.entries(counts ?? {}).filter(([, n]) => n > 0);
  if (!entries.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1">
      <span className="text-muted">{label}:</span>
      {entries.map(([cat, n]) => (
        <Badge key={cat} tone="danger">{FAILURE_LABEL[cat] ?? cat} ×{n}</Badge>
      ))}
    </div>
  );
}

function StatsAndFailuresBar({ report }: { report: ComparisonReport }) {
  const stats = report.passRateStats;
  const hasBaseFail = Object.values(report.baseline.summary.failureCounts ?? {}).some((n) => n > 0);
  const hasCandFail = Object.values(report.candidate.summary.failureCounts ?? {}).some((n) => n > 0);
  if (!stats && !hasBaseFail && !hasCandFail) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-soft px-3.5 py-2 text-xs tabular-nums">
      {stats?.baselineCi && (
        <span className="text-muted">
          Base 95% CI {fmtPct(stats.baselineCi[0], 1)}–{fmtPct(stats.baselineCi[1], 1)}
        </span>
      )}
      {stats?.candidateCi && (
        <span className="text-ink-2">
          Cand 95% CI {fmtPct(stats.candidateCi[0], 1)}–{fmtPct(stats.candidateCi[1], 1)}
        </span>
      )}
      {stats?.mcnemarP != null && (
        <Badge tone={stats.significant ? 'accent' : 'neutral'}>
          McNemar p={stats.mcnemarP.toFixed(3)}{stats.significant ? ' (significant)' : ''}
        </Badge>
      )}
      <FailureBadges label="Base failures" counts={report.baseline.summary.failureCounts} />
      <FailureBadges label="Cand failures" counts={report.candidate.summary.failureCounts} />
    </div>
  );
}

function kappaTone(kappa: number | null): BadgeTone {
  if (kappa == null) return 'neutral';
  if (kappa >= 0.6) return 'success';
  if (kappa >= 0.4) return 'warning';
  return 'danger';
}

function AgreementStrip({ agreement }: { agreement?: ComparisonAgreement }) {
  const m = agreement?.overall ?? agreement;
  if (!m || m.pairedCount <= 0) return null;
  const kappaText = m.kappa == null ? '—' : m.kappa.toFixed(2);
  return (
    <div
      role="region"
      aria-label="Human-LLM agreement"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-soft px-3.5 py-2 text-xs tabular-nums"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-ink">Human–LLM agreement</span>
        <span className="text-ink-2">Observed {fmtPct(m.observedAgreement)}</span>
        <Badge tone={kappaTone(m.kappa)}>κ {kappaText}</Badge>
      </div>
      <span className="text-muted">{m.pairedCount} paired</span>
    </div>
  );
}

function BlindAbBadges({ ab, lastRun }: { ab: ComparisonReport['abBySource']; lastRun?: AbJudgeRunReport }) {
  return (
    <div className="flex flex-wrap items-center gap-2 tabular-nums">
      <span className="font-semibold text-ink">Blind A/B</span>
      <AbSummaryBadges ab={ab} />
      {lastRun && (
        <span role="status" className="text-muted">
          Ran {lastRun.judgeModel}: {lastRun.winsRight}W/{lastRun.ties}T/{lastRun.winsLeft}L ({lastRun.positionSplits} splits)
        </span>
      )}
    </div>
  );
}

function BlindAbBar({ report, ab, models, reviewCount, reviewBusy, onStartReview, onRefresh, onError }: {
  report: ComparisonReport; ab: AbSourceBreakdown | undefined; models: DeploymentModelRow[];
  reviewCount: number; reviewBusy: boolean; onStartReview: () => void; onRefresh?: () => void; onError: (m: string) => void;
}) {
  const defaultJudge = models[0] ? `${models[0].provider}/${models[0].modelId}` : '';
  const [judge, setJudge] = useState(defaultJudge);
  const [busy, setBusy] = useState(false);
  const [lastRun, setLastRun] = useState<AbJudgeRunReport>();
  const activeJudge = judge || defaultJudge;
  if (!ab?.human.total && !ab?.llm.total && models.length === 0 && reviewCount === 0) return null;

  const trigger = async () => {
    const ref = splitModel(activeJudge);
    if (!ref) return onError('Select a judge model first.');
    setBusy(true);
    try {
      setLastRun(await runBlindAb({ leftRunId: report.baselineRunId, rightRunId: report.candidateRunId, judgeModel: ref }));
      onRefresh?.();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-soft px-3.5 py-2.5 text-xs">
      <BlindAbBadges ab={ab} lastRun={lastRun} />
      <div className="flex flex-wrap items-center gap-1.5">
        {reviewCount > 0 && (
          <Button size="sm" variant="primary" disabled={reviewBusy} onClick={onStartReview}>
            {reviewBusy ? 'Loading queue…' : 'Start blind review'}
          </Button>
        )}
        {models.length > 0 && (
          <>
            <Select compact aria-label="Blind A/B judge model" value={activeJudge} onChange={(e) => setJudge(e.target.value)} className="bg-surface">
              {models.map((m) => <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>{m.provider}/{m.modelId}</option>)}
            </Select>
            <Button size="sm" disabled={busy} onClick={trigger}>{busy ? 'Judging…' : 'Run blind A/B'}</Button>
          </>
        )}
      </div>
    </div>
  );
}

function useComparisonAgreement(comparisonId: string, refreshKey: unknown): ComparisonAgreement | undefined {
  const [state, setState] = useState<{ id: string; data: ComparisonAgreement } | undefined>();
  useEffect(() => {
    let alive = true;
    getComparisonAgreement(comparisonId)
      .then((data) => { if (alive) setState({ id: comparisonId, data }); })
      .catch(() => { if (alive) setState((prev) => (prev?.id === comparisonId ? undefined : prev)); });
    return () => { alive = false; };
  }, [comparisonId, refreshKey]);
  return state?.id === comparisonId ? state.data : undefined;
}

function ComparisonHeader({ report, baselines, copied, onSwitchBaseline, onCopy, onClose }: {
  report: ComparisonReport; baselines: EvalRun[]; copied: boolean;
  onSwitchBaseline?: (baseId: string) => void; onCopy: () => void; onClose: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h2 className="m-0 text-[15px] font-semibold text-ink">{report.candidate.name}</h2>
        <span className="text-xs text-muted">vs</span>
        {baselines.length > 1 && onSwitchBaseline ? (
          <Select compact aria-label="Compare against" value={report.baselineRunId} onChange={(e) => onSwitchBaseline(e.target.value)} className="max-w-56 font-medium">
            {baselines.map((b) => <option key={b.id} value={b.id}>{b.name}{b.isBaseline ? ' (baseline)' : ''}</option>)}
          </Select>
        ) : (
          <span className="text-[14px] font-medium text-ink-2">{report.baseline.name}</span>
        )}
        <Badge shape="tag" tone={VERDICT_TONE[report.verdict]}>{report.verdict}</Badge>
      </div>
      <div className="flex items-center gap-1.5">
        <Button onClick={onCopy}>{copied ? 'Copied Markdown' : 'Copy Markdown'}</Button>
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </div>
    </div>
  );
}

function ComparisonMetrics({ report }: { report: ComparisonReport }) {
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
      <MetricCard label="Pass rate" base={fmtPct(report.baseline.summary.passRate, 1)} cand={fmtPct(report.candidate.summary.passRate, 1)} delta={fmtDelta(report.deltas.passRate, (n) => fmtPct(n, 1))} rawDelta={report.deltas.passRate} />
      <MetricCard label="Mean score" base={report.baseline.summary.meanScore?.toFixed(2) ?? '—'} cand={report.candidate.summary.meanScore?.toFixed(2) ?? '—'} delta={report.deltas.meanScore === null ? '—' : fmtDelta(report.deltas.meanScore, (n) => n.toFixed(2))} rawDelta={report.deltas.meanScore} />
      <MetricCard label="Active p50" base={fmtDuration(report.baseline.summary.medianActiveMs)} cand={fmtDuration(report.candidate.summary.medianActiveMs)} delta={fmtDelta(report.deltas.medianActiveMs, fmtDuration)} rawDelta={report.deltas.medianActiveMs} higherIsBetter={false} />
      <MetricCard label="Total cost" base={fmtCost(report.baseline.summary.totalCostUsd)} cand={fmtCost(report.candidate.summary.totalCostUsd)} delta={fmtDelta(report.deltas.costUsd, fmtCost)} rawDelta={report.deltas.costUsd} higherIsBetter={false} />
      {report.track === 'judge' && (
        <>
          <MetricCard label="F1" base={fmtPct(report.baseline.summary.f1, 1)} cand={fmtPct(report.candidate.summary.f1, 1)} delta={report.deltas.f1 === null ? '—' : fmtDelta(report.deltas.f1, (n) => fmtPct(n, 1))} rawDelta={report.deltas.f1} />
          <MetricCard label="Escalation" base={fmtPct(report.baseline.summary.escalationRate, 1)} cand={fmtPct(report.candidate.summary.escalationRate, 1)} delta={report.deltas.escalationRate === null ? '—' : fmtDelta(report.deltas.escalationRate, (n) => fmtPct(n, 1))} rawDelta={report.deltas.escalationRate} higherIsBetter={false} />
        </>
      )}
    </div>
  );
}

export function ComparisonView({ report, datasetId, baselines = [], models = [], onSwitchBaseline, onRefresh, onClose, onError }: {
  report: ComparisonReport; datasetId: string; baselines?: EvalRun[]; models?: DeploymentModelRow[];
  onSwitchBaseline?: (baseId: string) => void; onRefresh?: () => void; onClose: () => void; onError: (m: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [inspected, setInspected] = useState<EvalSessionRecord>();
  const [reviewQueue, setReviewQueue] = useState<AbReviewQueue>();
  const [reviewBusy, setReviewBusy] = useState(false);
  const [liveAb, setLiveAb] = useState<AbSourceBreakdown | undefined>(report.abBySource);
  const agreement = useComparisonAgreement(report.id, liveAb);

  const reviewableCases: ReviewableCase[] = report.cases
    .filter((c): c is typeof c & { baselineSessionKey: string; candidateSessionKey: string } => Boolean(c.baselineSessionKey && c.candidateSessionKey))
    .map((c) => ({ caseId: c.caseId, title: c.title, baselineSessionKey: c.baselineSessionKey, candidateSessionKey: c.candidateSessionKey }));

  const inspect = async (key: string) => {
    try {
      setReviewQueue(undefined);
      setInspected(await getEvalSession(key));
    } catch (err) {
      onError((err as Error).message);
    }
  };
  const openDiff = async (caseId: string, _title: string, baseKey: string, candKey: string) => {
    try {
      setInspected(undefined);
      const [base, cand] = await Promise.all([getEvalSession(baseKey), getEvalSession(candKey)]);
      const idx = Math.max(0, reviewableCases.findIndex((c) => c.caseId === caseId));
      setReviewQueue({ kind: 'client', cases: reviewableCases, initialIndex: idx, initialSession: { caseId, base, cand } });
    } catch (err) {
      onError((err as Error).message);
    }
  };
  const startBlindReview = async () => {
    setInspected(undefined);
    setReviewBusy(true);
    const sessionKey = `cmp_${Math.random().toString(36).slice(2, 10)}`;
    try {
      const next = await arenaNext({ comparisonId: report.id, sessionKey });
      if (!next.exhausted && next.pairToken && next.sideA && next.sideB) {
        setReviewQueue({ kind: 'arena', comparisonId: report.id, sessionKey, initialPair: next, cases: reviewableCases });
        return;
      }
      if (reviewableCases.length > 0) setReviewQueue({ kind: 'client', cases: reviewableCases, initialIndex: 0 });
    } catch {
      if (reviewableCases.length > 0) setReviewQueue({ kind: 'client', cases: reviewableCases, initialIndex: 0 });
    } finally {
      setReviewBusy(false);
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
    <Card as="section" aria-label="Comparison report" className="flex flex-col gap-4">
      <ComparisonHeader report={report} baselines={baselines} copied={copied} onSwitchBaseline={onSwitchBaseline} onCopy={copyMd} onClose={onClose} />

      {report.warnings.length > 0 && (
        <div role="note" className="rounded-xl bg-warning-bg px-3.5 py-2.5 text-xs text-warning">
          {report.warnings.map((w) => <p key={w.code} className="m-0">{w.message}</p>)}
        </div>
      )}

      <ComparisonMetrics report={report} />

      <StatsAndFailuresBar report={report} />
      <AgreementStrip agreement={agreement} />
      <BlindAbBar
        report={report}
        ab={liveAb}
        models={models}
        reviewCount={reviewableCases.length}
        reviewBusy={reviewBusy}
        onStartReview={startBlindReview}
        onRefresh={onRefresh}
        onError={onError}
      />

      {report.cases.length > 0 && <CaseComparisonSection cases={report.cases} onInspect={inspect} onOpenDiff={openDiff} />}

      {reviewQueue && (
        <AbDiffPanel
          key={reviewQueue.kind === 'arena' ? `arena-${reviewQueue.comparisonId}` : `client-${reviewQueue.initialIndex}`}
          datasetId={datasetId}
          baseRunId={report.baselineRunId}
          candRunId={report.candidateRunId}
          baseName={report.baseline.name}
          candName={report.candidate.name}
          queue={reviewQueue}
          initialAb={liveAb}
          onAbUpdate={setLiveAb}
          onClose={() => setReviewQueue(undefined)}
          onError={onError}
        />
      )}

      {inspected && (
        <div role="region" aria-label="Trial session" className="rounded-xl border border-line bg-soft p-3.5 text-xs">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-mono font-semibold text-ink">{inspected.sessionKey}</span>
            <Button variant="ghost" size="sm" onClick={() => setInspected(undefined)}>Close</Button>
          </div>
          <div className="mb-2 flex flex-wrap items-center gap-2 text-ink-2 tabular-nums">
            <Badge tone="neutral">{inspected.outcome.status}</Badge>
            <span title={`${inspected.usage.input} in, ${inspected.usage.cacheRead} cached, ${inspected.usage.output} out`}>
              {inspected.turns} {inspected.turns === 1 ? 'turn' : 'turns'}
            </span>
          </div>
          {Object.entries(inspected.artifacts).map(([kind, vs]) => {
            const last = vs.at(-1);
            return last && (
              <details key={kind} open className="mt-1">
                <summary className="cursor-pointer font-medium text-ink">
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span>{kind} v{last.version}</span>
                    {last.verdict && (
                      <Badge tone={last.verdict.passed ? 'success' : 'warning'}>
                        {last.verdict.passed ? 'passed' : 'failed'} ({last.verdict.score.toFixed(2)})
                      </Badge>
                    )}
                  </span>
                </summary>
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
    </Card>
  );
}

function MetricCard({ label, base, cand, delta, rawDelta, higherIsBetter = true }: {
  label: string; base: string; cand: string; delta: string; rawDelta: number | null; higherIsBetter?: boolean;
}) {
  const { arrow, tone } = deltaStyle(rawDelta, higherIsBetter);
  return (
    <div className="rounded-xl border border-line bg-soft px-3 py-2.5">
      <div className="text-[11px] font-medium text-ink-2 uppercase">{label}</div>
      <div className="mt-0.5 text-[15px] font-semibold tabular-nums text-ink">{cand}</div>
      <div className="text-[11px] tabular-nums text-ink-2">
        was {base} (<span className={tone}>{arrow && <span aria-hidden="true">{arrow}</span>}{delta}</span>)
      </div>
    </div>
  );
}
