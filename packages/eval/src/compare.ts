import { randomUUID } from 'node:crypto';
import { median, percentile } from './rates.ts';
import type {
  AgentTrialAssertions,
  CaseComparison,
  CheckComparison,
  CompatibilityWarning,
  ComparisonReport,
  EvalCase,
  EvalRun,
  EvalTrial,
  JudgeTrialAssertions,
  RunSummary,
} from './types.ts';

const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const avg = (xs: number[]): number | null => (xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

function trialScore(t: EvalTrial): number | null {
  if (typeof t.verdict?.score === 'number') return t.verdict.score;
  const a = t.assertions as AgentTrialAssertions | undefined;
  return typeof a?.finalScore === 'number' ? a.finalScore : null;
}

function judgeTotals(trials: EvalTrial[]) {
  let [tp, fp, fn, clef, esc, outages] = [0, 0, 0, 0, 0, 0];
  for (const t of trials) {
    const a = t.assertions as JudgeTrialAssertions | undefined;
    if (a) { tp += a.tp; fp += a.fp; fn += a.fn; }
    clef += t.metrics.clefSettled ?? 0;
    esc += t.metrics.escalated ?? 0;
    outages += t.metrics.outages ?? 0;
  }
  const f1 = tp + fp + fn > 0 ? round((2 * tp) / (2 * tp + fp + fn)) : null;
  const escalationRate = clef + esc > 0 ? round(esc / (clef + esc)) : null;
  return { f1, escalationRate, outages };
}

function agentLabelTotals(trials: EvalTrial[]) {
  let [caught, badCases, falseBlocks, goodCases] = [0, 0, 0, 0];
  for (const t of trials) {
    const a = t.assertions as AgentTrialAssertions | undefined;
    if (a?.caught !== undefined) { badCases++; caught += a.caught ? 1 : 0; }
    if (a?.falseBlock !== undefined) { goodCases++; falseBlocks += a.falseBlock ? 1 : 0; }
  }
  return { caught, badCases, falseBlocks, goodCases };
}

/** Computes aggregate pass rate, score, cost, latency, and track-specific metrics across a run's trials. */
export function summarizeRun(run: EvalRun, trials: EvalTrial[]): RunSummary {
  const done = trials.filter((t) => t.status === 'completed');
  const failed = trials.filter((t) => t.status === 'failed');
  const passed = done.filter((t) => t.passed === true);
  const scores = done.map(trialScore).filter((s): s is number => s !== null);
  const active = done.map((t) => t.metrics.activeMs);
  const judgeMs = done.map((t) => t.metrics.judgeMs);
  const totalCostUsd = round(trials.reduce((s, t) => s + t.metrics.estimatedCostUsd, 0), 6);
  const totalRequests = trials.reduce((s, t) => s + Object.values(t.metrics.requestsByModel).reduce((a, b) => a + b, 0), 0);
  const base: RunSummary = {
    totalTrials: trials.length, completedTrials: done.length, failedTrials: failed.length, passedTrials: passed.length,
    passRate: trials.length ? round(passed.length / trials.length) : 0,
    meanScore: avg(scores),
    medianActiveMs: Math.round(median(active)),
    p90ActiveMs: Math.round(percentile(active, 90)),
    medianJudgeMs: Math.round(median(judgeMs)),
    totalCostUsd,
    totalRequests,
  };
  return run.track === 'judge' ? { ...base, ...judgeTotals(done) } : { ...base, ...agentLabelTotals(done) };
}

function warningsFor(base: EvalRun, cand: EvalRun): CompatibilityWarning[] {
  const w: CompatibilityWarning[] = [];
  if (base.datasetVersion !== cand.datasetVersion) w.push({ code: 'dataset-version-drift', message: `Baseline used dataset v${base.datasetVersion}, candidate used v${cand.datasetVersion}` });
  if (base.environment?.networkMode !== cand.environment?.networkMode) w.push({ code: 'env-mode-drift', message: `Environment networkMode differs (${base.environment?.networkMode ?? 'none'} vs ${cand.environment?.networkMode ?? 'none'})` });
  if (JSON.stringify(base.criteria) !== JSON.stringify(cand.criteria)) w.push({ code: 'criteria-drift', message: 'Criteria configuration differs between baseline and candidate; consider re-grading baseline' });
  if (base.repeat !== cand.repeat) w.push({ code: 'repeat-mismatch', message: `Repeat count differs (${base.repeat} vs ${cand.repeat})` });
  if (base.gitSha !== cand.gitSha) w.push({ code: 'git-sha-change', message: `Code revision changed (${base.gitSha.slice(0, 8)} → ${cand.gitSha.slice(0, 8)})` });
  return w;
}

const passRateOf = (ts: EvalTrial[]): number | null => (ts.length ? round(ts.filter((t) => t.passed === true).length / ts.length) : null);

function scoreDeltaStatus(bs: number | null, cs: number | null): CaseComparison['status'] {
  if (bs === null || cs === null) return 'unchanged';
  return cs < bs - 0.05 ? 'regressed' : cs > bs + 0.05 ? 'improved' : 'unchanged';
}

function caseStatus(bp: number | null, cp: number | null, bs: number | null, cs: number | null): CaseComparison['status'] {
  if (bp === null) return 'only-candidate';
  if (cp === null) return 'only-baseline';
  const flaky = (cp > 0 && cp < 1) || (bp > 0 && bp < 1);
  if (flaky) return cp < bp - 0.05 ? 'regressed' : cp > bp + 0.05 ? 'improved' : 'flaky';
  if (cp !== bp) return cp < bp ? 'regressed' : 'improved';
  return scoreDeltaStatus(bs, cs);
}

function groupByCase(trials: EvalTrial[]): Map<string, EvalTrial[]> {
  const m = new Map<string, EvalTrial[]>();
  for (const t of trials) m.set(t.caseId, [...(m.get(t.caseId) ?? []), t]);
  return m;
}

function checkStats(trials: EvalTrial[], decisionModelId?: string): Map<string, { met: number[]; esc: number; asked: number }> {
  const m = new Map<string, { met: number[]; esc: number; asked: number }>();
  for (const t of trials) {
    for (const c of t.verdict?.checks ?? []) {
      const key = `${c.criterion}.${c.id}`;
      const entry = m.get(key) ?? { met: [], esc: 0, asked: 0 };
      if (c.met !== null) entry.met.push(Number(c.met));
      const modelAsked = Object.entries(c.resolvers ?? {}).filter(([r]) => r !== 'code').reduce((s, [, n]) => s + n, 0);
      const modelEsc = Object.entries(c.resolvers ?? {}).filter(([r]) => r !== 'code' && r !== decisionModelId).reduce((s, [, n]) => s + n, 0);
      entry.esc += modelEsc;
      entry.asked += modelAsked;
      m.set(key, entry);
    }
  }
  return m;
}

const decisionIdOf = (r: EvalRun): string | undefined =>
  r.subject.track === 'judge' ? r.subject.decisionModel?.modelId : r.subject.inLoopJudge?.decisionModel?.modelId;

function compareChecks(base: EvalRun, baseTrials: EvalTrial[], cand: EvalRun, candTrials: EvalTrial[]): CheckComparison[] {
  const [b, c] = [checkStats(baseTrials, decisionIdOf(base)), checkStats(candTrials, decisionIdOf(cand))];
  const keys = [...new Set([...b.keys(), ...c.keys()])].sort();
  return keys.map((check) => {
    const [bs, cs] = [b.get(check), c.get(check)];
    const bMet = bs ? avg(bs.met) : null;
    const cMet = cs ? avg(cs.met) : null;
    const bEsc = bs && bs.asked > 0 ? round(bs.esc / bs.asked) : null;
    const cEsc = cs && cs.asked > 0 ? round(cs.esc / cs.asked) : null;
    return { check, baselineMetRate: bMet, candidateMetRate: cMet, baselineEscalationRate: bEsc, candidateEscalationRate: cEsc, deltaMetRate: bMet !== null && cMet !== null ? round(cMet - bMet) : null };
  });
}

const RANK: Record<CaseComparison['status'], number> = { regressed: 0, flaky: 1, improved: 2, 'only-candidate': 3, 'only-baseline': 4, unchanged: 5 };

/** Compares a candidate run against a stored baseline run, producing a structured ComparisonReport. */
export function compareRuns(base: EvalRun, baseTrials: EvalTrial[], cand: EvalRun, candTrials: EvalTrial[], caseTitles: Map<string, EvalCase>, force = false, now: () => Date = () => new Date()): ComparisonReport {
  if (base.track !== cand.track) throw new Error(`cannot compare ${base.track} baseline with ${cand.track} candidate`);
  if (!force && base.datasetId !== cand.datasetId) throw new Error(`cannot compare different datasets (${base.datasetId} vs ${cand.datasetId})`);
  const normalize = (s: RunSummary): RunSummary => ({ ...s, passRate: s.totalTrials ? round(s.passedTrials / s.totalTrials) : 0 });
  const [bSum, cSum] = [normalize(base.summary ?? summarizeRun(base, baseTrials)), normalize(cand.summary ?? summarizeRun(cand, candTrials))];
  const [bMap, cMap] = [groupByCase(baseTrials), groupByCase(candTrials)];
  const ids = [...new Set([...bMap.keys(), ...cMap.keys()])];
  const cases: CaseComparison[] = ids.map((caseId) => {
    const [bt, ct] = [bMap.get(caseId) ?? [], cMap.get(caseId) ?? []];
    const [bp, cp] = [passRateOf(bt), passRateOf(ct)];
    const [bs, cs] = [avg(bt.map(trialScore).filter((x): x is number => x !== null)), avg(ct.map(trialScore).filter((x): x is number => x !== null))];
    const hash = ct[0]?.caseHash ?? bt[0]?.caseHash ?? '';
    return {
      caseId, title: caseTitles.get(hash)?.title ?? caseId, caseHash: hash,
      baselinePassRate: bp, candidatePassRate: cp, baselineScore: bs, candidateScore: cs,
      status: caseStatus(bp, cp, bs, cs),
      baselineSessionKey: bt[0]?.sessionKey, candidateSessionKey: ct[0]?.sessionKey,
      baselineCostUsd: round(bt.reduce((s, t) => s + t.metrics.estimatedCostUsd, 0), 6),
      candidateCostUsd: round(ct.reduce((s, t) => s + t.metrics.estimatedCostUsd, 0), 6),
      baselineActiveMs: Math.round(median(bt.map((t) => t.metrics.activeMs))),
      candidateActiveMs: Math.round(median(ct.map((t) => t.metrics.activeMs))),
    };
  }).sort((a, b) => RANK[a.status] - RANK[b.status] || a.caseId.localeCompare(b.caseId));

  const regressed = cases.some((c) => c.status === 'regressed');
  const improved = cases.some((c) => c.status === 'improved');
  const verdict = regressed && improved ? 'mixed' : regressed ? 'regression' : improved ? 'improved' : 'pass';
  const diff = (a: number | null | undefined, b: number | null | undefined) => (a != null && b != null ? round(b - a) : null);
  return {
    id: `cmp_${randomUUID().slice(0, 12)}`, track: cand.track, baselineRunId: base.id, candidateRunId: cand.id, verdict,
    warnings: warningsFor(base, cand),
    baseline: { id: base.id, name: base.name, gitSha: base.gitSha, subject: base.subject, summary: bSum },
    candidate: { id: cand.id, name: cand.name, gitSha: cand.gitSha, subject: cand.subject, summary: cSum },
    deltas: {
      passRate: round(cSum.passRate - bSum.passRate),
      meanScore: diff(bSum.meanScore, cSum.meanScore),
      costUsd: round(cSum.totalCostUsd - bSum.totalCostUsd, 6),
      medianActiveMs: cSum.medianActiveMs - bSum.medianActiveMs,
      p90ActiveMs: cSum.p90ActiveMs - bSum.p90ActiveMs,
      f1: diff(bSum.f1, cSum.f1),
      escalationRate: diff(bSum.escalationRate, cSum.escalationRate),
    },
    cases,
    checks: compareChecks(base, baseTrials, cand, candTrials),
    createdAt: now().toISOString(),
  };
}

const pct = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
const usd = (v: number) => `$${v.toFixed(4)}`;
const signed = (v: number, fmt: (n: number) => string) => `${v > 0 ? '+' : ''}${fmt(v)}`;

/** Renders a PR-ready Markdown report from a ComparisonReport. */
export function renderComparisonMarkdown(r: ComparisonReport): string {
  const lines: string[] = [
    `# Eval Comparison: ${r.candidate.name} vs ${r.baseline.name}`,
    '',
    `- **Track**: \`${r.track}\` | **Verdict**: \`${r.verdict.toUpperCase()}\` | **ID**: \`${r.id}\``,
    `- **Baseline**: \`${r.baseline.id}\` (${r.baseline.gitSha.slice(0, 8)})`,
    `- **Candidate**: \`${r.candidate.id}\` (${r.candidate.gitSha.slice(0, 8)})`,
  ];
  if (r.warnings.length) {
    lines.push('', '## Compatibility Warnings', ...r.warnings.map((w) => `- **${w.code}**: ${w.message}`));
  }
  lines.push(
    '', '## Headline Metrics',
    '| Metric | Baseline | Candidate | Delta |',
    '| --- | ---: | ---: | ---: |',
    `| Pass rate | ${pct(r.baseline.summary.passRate)} | ${pct(r.candidate.summary.passRate)} | ${signed(r.deltas.passRate, pct)} |`,
    `| Mean score | ${r.baseline.summary.meanScore?.toFixed(3) ?? '—'} | ${r.candidate.summary.meanScore?.toFixed(3) ?? '—'} | ${r.deltas.meanScore === null ? '—' : signed(r.deltas.meanScore, (n) => n.toFixed(3))} |`,
    `| Active latency (p50 / p90) | ${r.baseline.summary.medianActiveMs}ms / ${r.baseline.summary.p90ActiveMs}ms | ${r.candidate.summary.medianActiveMs}ms / ${r.candidate.summary.p90ActiveMs}ms | ${signed(r.deltas.medianActiveMs, (n) => `${n}ms`)} |`,
    `| Total cost | ${usd(r.baseline.summary.totalCostUsd)} | ${usd(r.candidate.summary.totalCostUsd)} | ${signed(r.deltas.costUsd, usd)} |`,
  );
  if (r.track === 'judge') {
    lines.push(
      `| F1 | ${pct(r.baseline.summary.f1)} | ${pct(r.candidate.summary.f1)} | ${r.deltas.f1 === null ? '—' : signed(r.deltas.f1, pct)} |`,
      `| Escalation rate | ${pct(r.baseline.summary.escalationRate)} | ${pct(r.candidate.summary.escalationRate)} | ${r.deltas.escalationRate === null ? '—' : signed(r.deltas.escalationRate, pct)} |`,
    );
  }
  const notable = r.cases.filter((c) => c.status !== 'unchanged');
  if (notable.length) {
    lines.push('', '## Case Flips & Changes', '| Case | Status | Base Pass / Score | Cand Pass / Score | Δ Active |', '| --- | --- | ---: | ---: | ---: |');
    for (const c of notable) {
      const bStr = `${pct(c.baselinePassRate)} (${c.baselineScore?.toFixed(3) ?? '—'})`;
      const cStr = `${pct(c.candidatePassRate)} (${c.candidateScore?.toFixed(3) ?? '—'})`;
      lines.push(`| ${c.title} (\`${c.caseId}\`) | ${c.status} | ${bStr} | ${cStr} | ${signed(c.candidateActiveMs - c.baselineActiveMs, (n) => `${n}ms`)} |`);
    }
  }
  if (r.checks.length) {
    lines.push('', '## Check Breakdown', '| Check | Baseline Met | Candidate Met | Δ Met | Candidate Esc |', '| --- | ---: | ---: | ---: | ---: |');
    for (const c of r.checks) {
      lines.push(`| \`${c.check}\` | ${pct(c.baselineMetRate)} | ${pct(c.candidateMetRate)} | ${c.deltaMetRate === null ? '—' : signed(c.deltaMetRate, pct)} | ${pct(c.candidateEscalationRate)} |`);
    }
  }
  return lines.join('\n');
}
