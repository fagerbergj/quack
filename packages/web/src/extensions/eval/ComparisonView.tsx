import { useEffect, useState } from 'react';
import { errMsg, plural } from '../../format.ts';
import { ActionMenu, Badge, Button, Card, DisclosureCard, MenuItem, Select, StatusMark, StatusStrip, ToggleChip, type BadgeTone } from '../../ui/index.ts';
import { AbDiffPanel, AbSummaryBadges, type AbReviewQueue, type ReviewableCase } from './AbDiffPanel.tsx';
import {
  arenaNext, fetchComparisonMarkdown, getComparisonAgreement, getEvalSession, runBlindAb, splitModel,
  type AbJudgeRunReport, type AbSourceBreakdown, type ComparisonAgreement, type ComparisonReport, type DeploymentModelRow, type EvalRun, type EvalSessionRecord,
} from './api.ts';
import { RenderedArtifact } from './ArenaArtifactView.tsx';
import { fmtCost, fmtDuration, fmtPct } from './format.ts';

const fmtDelta = (v: number, render: (n: number) => string) => (v > 0 ? `+${render(v)}` : render(v));
const VERDICT_TONE: Record<ComparisonReport['verdict'], BadgeTone> = { pass: 'neutral', improved: 'success', mixed: 'warning', regression: 'danger' };
const FAILURE_LABEL: Record<string, string> = {
  timeout: 'timeout', revision_cap: 'rev cap', code_gate: 'code gate', severity_miscalibration: 'severity',
  unverified_link: 'unverified link', sandbox_error: 'sandbox', other: 'other',
};
const isStandardStatus = (s: string) => s === 'regressed' || s === 'improved' || s === 'unchanged';
type CaseFilter = 'all' | 'regressed' | 'improved' | 'unchanged' | 'other';

function deltaStyle(raw: number | null, higherIsBetter: boolean) {
  if (raw == null || raw === 0 || !Number.isFinite(raw)) return { arrow: '', tone: 'text-ink-2' };
  const up = raw > 0;
  return { arrow: up ? '▲ ' : '▼ ', tone: (higherIsBetter ? up : !up) ? 'font-medium text-success' : 'font-medium text-danger' };
}

function CaseStatus({ status }: { status: string }) {
  if (status === 'regressed') return <span className="font-medium text-danger"><span aria-hidden="true">▼ </span>regressed</span>;
  if (status === 'improved') return <span className="font-medium text-success"><span aria-hidden="true">▲ </span>improved</span>;
  if (status === 'flaky') return <span className="font-medium text-warning">flaky</span>;
  return <span>{status}</span>;
}

function CaseComparisonSection({ cases, onInspect, onOpenDiff }: {
  cases: ComparisonReport['cases']; onInspect: (key: string) => void;
  onOpenDiff: (caseId: string, title: string, baseKey: string, candKey: string) => void;
}) {
  const [filter, setFilter] = useState<CaseFilter>('all');
  const count = (fn: (s: string) => boolean) => cases.filter((c) => fn(c.status)).length;
  const otherCount = count((s) => !isStandardStatus(s));
  const visible = filter === 'all' ? cases : filter === 'other' ? cases.filter((c) => !isStandardStatus(c.status)) : cases.filter((c) => c.status === filter);
  const options: Array<readonly [CaseFilter, string]> = [
    ['all', `All (${cases.length})`],
    ['regressed', `Regressions (${count((s) => s === 'regressed')})`],
    ['improved', `Improvements (${count((s) => s === 'improved')})`],
    ['unchanged', `Unchanged (${count((s) => s === 'unchanged')})`],
    ...(otherCount > 0 ? [['other', `Flaky / other (${otherCount})`] as const] : []),
  ];
  return (
    <div className="flex flex-col gap-2.5">
      <div role="group" aria-label="Filter cases" className="flex flex-wrap items-center gap-1.5">
        {options.map(([val, text]) => <ToggleChip key={val} active={filter === val} onToggle={() => setFilter(val)}>{text}</ToggleChip>)}
      </div>
      {visible.length === 0 ? <p className="m-0 py-3 text-xs text-muted">No matching cases.</p> : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-line text-muted">
                <th className="py-2 pr-3 font-medium">Case</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                <th className="hidden py-2 pr-3 font-medium sm:table-cell">Base</th>
                <th className="hidden py-2 pr-3 font-medium sm:table-cell">Cand</th>
                <th className="hidden py-2 pr-3 font-medium sm:table-cell">Time</th>
                <th className="py-2 text-right font-medium">Sessions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {visible.map((c) => {
                const failureLabel = c.candidateFailure ? (FAILURE_LABEL[c.candidateFailure] ?? c.candidateFailure) : undefined;
                const hasBoth = Boolean(c.baselineSessionKey && c.candidateSessionKey);
                const hasAnySession = Boolean(c.baselineSessionKey || c.candidateSessionKey);
                return (
                  <tr key={c.caseId}>
                    <td className="py-2.5 pr-3">
                      <div className="font-medium text-ink">{c.title}</div>
                      <div className="mt-0.5 text-[11px] tabular-nums text-muted sm:hidden">
                        {fmtPct(c.baselinePassRate, 1)} → {fmtPct(c.candidatePassRate, 1)}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 text-muted">
                      <span className="inline-flex items-center gap-1.5">
                        <CaseStatus status={c.status} />
                        {failureLabel && <StatusMark mark="bad" label={`Candidate failure: ${failureLabel}`} />}
                      </span>
                    </td>
                    <td className="hidden py-2.5 pr-3 tabular-nums sm:table-cell">{fmtPct(c.baselinePassRate, 1)}</td>
                    <td className="hidden py-2.5 pr-3 tabular-nums sm:table-cell">{fmtPct(c.candidatePassRate, 1)}</td>
                    <td className="hidden py-2.5 pr-3 tabular-nums text-muted whitespace-nowrap sm:table-cell">{fmtDuration(c.baselineActiveMs)} → {fmtDuration(c.candidateActiveMs)}</td>
                    <td className="py-2.5 text-right">
                      {hasAnySession && (
                        <div className="inline-flex items-center justify-end gap-1">
                          {hasBoth && (
                            <Button size="sm" variant="ghost" onClick={() => onOpenDiff(c.caseId, c.title, c.baselineSessionKey!, c.candidateSessionKey!)}>
                              A/B diff
                            </Button>
                          )}
                          <ActionMenu label={`Sessions for ${c.title}`} widthClass="min-w-44">
                            {c.baselineSessionKey && <MenuItem onSelect={() => onInspect(c.baselineSessionKey!)}>Inspect baseline</MenuItem>}
                            {c.candidateSessionKey && <MenuItem onSelect={() => onInspect(c.candidateSessionKey!)}>Inspect candidate</MenuItem>}
                          </ActionMenu>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function FailureBadges({ label, counts }: { label: string; counts?: Record<string, number> }) {
  const entries = Object.entries(counts ?? {}).filter(([, n]) => n > 0);
  if (!entries.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1">
      <span className="text-muted">{label}:</span>
      {entries.map(([cat, n]) => <Badge key={cat} tone="danger">{FAILURE_LABEL[cat] ?? cat} ×{n}</Badge>)}
    </div>
  );
}

function StatsAndFailuresDisclosure({ report }: { report: ComparisonReport }) {
  const stats = report.passRateStats;
  const hasFail = (c?: Record<string, number>) => Object.values(c ?? {}).some((n) => n > 0);
  if (!stats && !hasFail(report.baseline.summary.failureCounts) && !hasFail(report.candidate.summary.failureCounts)) return null;
  const meta = stats?.mcnemarP != null ? (stats.significant ? 'Statistically significant' : 'Not significant') : undefined;
  return (
    <DisclosureCard title="Statistical details" meta={meta ? <span className="text-muted">{meta}</span> : undefined}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs tabular-nums">
        {stats?.baselineCi && <span className="text-muted">Base 95% CI {fmtPct(stats.baselineCi[0], 1)}–{fmtPct(stats.baselineCi[1], 1)}</span>}
        {stats?.candidateCi && <span className="text-ink-2">Cand 95% CI {fmtPct(stats.candidateCi[0], 1)}–{fmtPct(stats.candidateCi[1], 1)}</span>}
        {stats?.mcnemarP != null && <Badge tone={stats.significant ? 'accent' : 'neutral'}>McNemar p={stats.mcnemarP.toFixed(3)}{stats.significant ? ' (significant)' : ''}</Badge>}
        <FailureBadges label="Base failures" counts={report.baseline.summary.failureCounts} />
        <FailureBadges label="Cand failures" counts={report.candidate.summary.failureCounts} />
      </div>
    </DisclosureCard>
  );
}

const kappaTone = (k: number | null): BadgeTone => (k == null ? 'neutral' : k >= 0.6 ? 'success' : k >= 0.4 ? 'warning' : 'danger');
const agreementStrength = (k: number | null): string => (k == null ? 'Pending' : k >= 0.6 ? 'Strong' : k >= 0.4 ? 'Moderate' : 'Weak');

function AgreementStrip({ agreement }: { agreement?: ComparisonAgreement }) {
  const m = agreement?.overall ?? agreement;
  if (!m || m.pairedCount <= 0) return null;
  const strength = agreementStrength(m.kappa);
  const kappaTitle = m.kappa == null ? undefined : `Cohen's kappa ${m.kappa.toFixed(2)}`;
  return (
    <div role="region" aria-label="Human-LLM agreement">
      <StatusStrip
        tone={kappaTone(m.kappa)}
        message={
          <span title={kappaTitle} className="tabular-nums">
            Human–LLM agreement: <strong className="font-semibold text-ink">{strength} ({fmtPct(m.observedAgreement)})</strong> ({m.pairedCount} paired)
          </span>
        }
      />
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
      onError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs">
      <div className="flex flex-wrap items-center gap-2 tabular-nums">
        <span className="font-semibold text-ink">Blind A/B</span>
        <AbSummaryBadges ab={ab} />
        {lastRun && <span role="status" className="text-muted">Ran {lastRun.judgeModel}: {lastRun.winsRight}W/{lastRun.ties}T/{lastRun.winsLeft}L ({lastRun.positionSplits} splits)</span>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {reviewCount > 0 && <Button size="sm" variant="primary" disabled={reviewBusy} onClick={onStartReview}>{reviewBusy ? 'Loading queue…' : 'Start blind review'}</Button>}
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

function MetricCell({ label, base, cand, delta, rawDelta, higherIsBetter = true }: {
  label: string; base: string; cand: string; delta: string; rawDelta: number | null; higherIsBetter?: boolean;
}) {
  const { arrow, tone } = deltaStyle(rawDelta, higherIsBetter);
  return (
    <div className="min-w-0">
      <div className="text-[11px] font-medium text-muted uppercase">{label}</div>
      <div className="mt-0.5 text-[16px] font-semibold tabular-nums text-ink">{cand}</div>
      <div className="text-[11px] tabular-nums text-ink-2">was {base} (<span className={tone}>{arrow && <span aria-hidden="true">{arrow}</span>}{delta}</span>)</div>
    </div>
  );
}

function ComparisonMetrics({ report }: { report: ComparisonReport }) {
  const [b, c, d] = [report.baseline.summary, report.candidate.summary, report.deltas];
  const pct1 = (n: number) => fmtPct(n, 1);
  const cards = [
    { label: 'Pass rate', base: pct1(b.passRate), cand: pct1(c.passRate), delta: fmtDelta(d.passRate, pct1), rawDelta: d.passRate },
    { label: 'Mean score', base: b.meanScore?.toFixed(2) ?? '—', cand: c.meanScore?.toFixed(2) ?? '—', delta: d.meanScore === null ? '—' : fmtDelta(d.meanScore, (n) => n.toFixed(2)), rawDelta: d.meanScore },
    { label: 'Median time', base: fmtDuration(b.medianActiveMs), cand: fmtDuration(c.medianActiveMs), delta: fmtDelta(d.medianActiveMs, fmtDuration), rawDelta: d.medianActiveMs, higherIsBetter: false },
    { label: 'Total cost', base: fmtCost(b.totalCostUsd), cand: fmtCost(c.totalCostUsd), delta: fmtDelta(d.costUsd, fmtCost), rawDelta: d.costUsd, higherIsBetter: false },
    ...(report.track === 'judge' ? [
      { label: 'F1', base: fmtPct(b.f1, 1), cand: fmtPct(c.f1, 1), delta: d.f1 === null ? '—' : fmtDelta(d.f1, pct1), rawDelta: d.f1 },
      { label: 'Escalation', base: fmtPct(b.escalationRate, 1), cand: fmtPct(c.escalationRate, 1), delta: d.escalationRate === null ? '—' : fmtDelta(d.escalationRate, pct1), rawDelta: d.escalationRate, higherIsBetter: false },
    ] : []),
  ];
  return <div className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-line pt-3 sm:grid-cols-4">{cards.map((m) => <MetricCell key={m.label} {...m} />)}</div>;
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
    try { setReviewQueue(undefined); setInspected(await getEvalSession(key)); } catch (err) { onError(errMsg(err)); }
  };
  const openDiff = async (caseId: string, _title: string, baseKey: string, candKey: string) => {
    try {
      setInspected(undefined);
      const [base, cand] = await Promise.all([getEvalSession(baseKey), getEvalSession(candKey)]);
      setReviewQueue({ kind: 'client', cases: reviewableCases, initialIndex: Math.max(0, reviewableCases.findIndex((c) => c.caseId === caseId)), initialSession: { caseId, base, cand } });
    } catch (err) { onError(errMsg(err)); }
  };
  const startBlindReview = async () => {
    setInspected(undefined); setReviewBusy(true);
    const sessionKey = `cmp_${Math.random().toString(36).slice(2, 10)}`;
    try {
      const next = await arenaNext({ comparisonId: report.id, sessionKey });
      if (!next.exhausted && next.pairToken && next.sideA && next.sideB) {
        setReviewQueue({ kind: 'arena', comparisonId: report.id, sessionKey, initialPair: next, cases: reviewableCases });
      } else if (reviewableCases.length > 0) {
        setReviewQueue({ kind: 'client', cases: reviewableCases, initialIndex: 0 });
      }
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
    } catch (err) { onError(errMsg(err)); }
  };

  return (
    <section aria-label="Comparison report" className="flex flex-col gap-3">
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="m-0 text-[15px] font-semibold text-ink">{report.candidate.name}</h2>
            <span className="text-xs text-muted">vs</span>
            {baselines.length > 1 && onSwitchBaseline ? (
              <Select compact aria-label="Compare against" value={report.baselineRunId} onChange={(e) => onSwitchBaseline(e.target.value)} className="max-w-56 font-medium">
                {baselines.map((b) => <option key={b.id} value={b.id}>{b.name}{b.isBaseline ? ' (baseline)' : ''}</option>)}
              </Select>
            ) : <span className="text-[14px] font-medium text-ink-2">{report.baseline.name}</span>}
            <Badge shape="tag" tone={VERDICT_TONE[report.verdict]}>{report.verdict}</Badge>
          </div>
          <div className="flex items-center gap-1.5">
            <Button size="sm" onClick={copyMd}>{copied ? 'Copied Markdown' : 'Copy Markdown'}</Button>
            <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
          </div>
        </div>

        {report.warnings.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {report.warnings.map((w, i) => (
              <StatusStrip
                key={`${w.code}:${i}`}
                tone="warning"
                className="[&_span.truncate]:overflow-visible [&_span.truncate]:whitespace-normal"
                message={<span title={w.message}>{w.message}</span>}
              />
            ))}
          </div>
        )}

        <ComparisonMetrics report={report} />
        <AgreementStrip agreement={agreement} />
        <BlindAbBar report={report} ab={liveAb} models={models} reviewCount={reviewableCases.length} reviewBusy={reviewBusy} onStartReview={startBlindReview} onRefresh={onRefresh} onError={onError} />
        {report.cases.length > 0 && (
          <div className="border-t border-line pt-3">
            <CaseComparisonSection cases={report.cases} onInspect={inspect} onOpenDiff={openDiff} />
          </div>
        )}

        {report.checks.length > 0 && (
          <div className="overflow-x-auto border-t border-line pt-3">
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

      <StatsAndFailuresDisclosure report={report} />

      {reviewQueue && (
        <AbDiffPanel
          key={reviewQueue.kind === 'arena' ? `arena-${reviewQueue.comparisonId}` : `client-${reviewQueue.initialIndex}`}
          datasetId={datasetId} baseRunId={report.baselineRunId} candRunId={report.candidateRunId}
          baseName={report.baseline.name} candName={report.candidate.name}
          queue={reviewQueue} initialAb={liveAb} onAbUpdate={setLiveAb} onClose={() => setReviewQueue(undefined)} onError={onError}
        />
      )}

      {inspected && (
        <div role="region" aria-label="Trial session" className="flex flex-col gap-2.5">
          <Card className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="truncate font-mono font-semibold text-ink">{inspected.sessionKey}</span>
              <StatusMark mark={inspected.outcome.status === 'done' ? 'ok' : 'bad'} label={inspected.outcome.status} />
              <span title={`${inspected.usage.input} in, ${inspected.usage.cacheRead} cached, ${inspected.usage.output} out`} className="text-muted tabular-nums">
                {plural(inspected.turns, 'turn')}
              </span>
            </div>
            <Button variant="ghost" size="sm" onClick={() => setInspected(undefined)}>Close</Button>
          </Card>
          {Object.entries(inspected.artifacts).map(([kind, vs]) => {
            const last = vs.at(-1);
            return last && (
              <DisclosureCard
                key={kind}
                defaultOpen
                title={`${kind} v${last.version}`}
                meta={last.verdict && (
                  <StatusMark
                    mark={last.verdict.passed ? 'ok' : 'bad'}
                    label={`${last.verdict.passed ? 'Passed' : 'Failed'} (${last.verdict.score.toFixed(2)})`}
                  />
                )}
              >
                <RenderedArtifact content={last.content} artifactKind={kind} sideId={`${inspected.sessionKey}-${kind}-${last.version}`} maxHeightClass="max-h-80" />
              </DisclosureCard>
            );
          })}
        </div>
      )}
    </section>
  );
}
