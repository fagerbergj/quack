import { randomUUID } from 'node:crypto';
import { dedupeAbPreferences, summarizeAbBySource } from './ab-judge.ts';
import { abWinRateOf, addTokens, emptyTokens, isTimeoutError, median, percentile, totalTokensOf } from './rates.ts';
import { classifyTrialFailure, computePassRateStats, repeatReliability, summarizeFailures } from './stats.ts';
import type {
  AbPreference,
  AbTally,
  AgentCriteria,
  AgentTrialAssertions,
  CaseComparison,
  CheckComparison,
  CheckOutcome,
  CompatibilityWarning,
  ComparisonReport,
  EvalCase,
  EvalRun,
  EvalTrial,
  JudgeTrialAssertions,
  RunSummary,
  TokenUsage,
} from './types.ts';

const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const avg = (xs: number[]): number | null => (xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

export function trialScore(t: EvalTrial): number | null {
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

function tokenRates(tokens: TokenUsage, totalActiveMs: number) {
  const promptTotal = tokens.input + tokens.cacheRead;
  const genTotal = tokens.output + tokens.reasoning;
  return {
    totalTokens: totalTokensOf(tokens),
    cacheHitRate: promptTotal > 0 ? round(tokens.cacheRead / promptTotal) : null,
    tokensPerActiveSec: totalActiveMs > 0 && genTotal > 0 ? round(genTotal / (totalActiveMs / 1000), 1) : null,
  };
}

/** Computes aggregate pass rate, score, tokens, wall time, cost, and track-specific metrics across a run's trials. */
export function summarizeRun(run: EvalRun, trials: EvalTrial[]): RunSummary {
  const done = trials.filter((t) => t.status === 'completed');
  const failed = trials.filter((t) => t.status === 'failed');
  const passed = done.filter((t) => t.passed === true);
  const scores = done.map(trialScore).filter((s): s is number => s !== null);
  const active = done.map((t) => t.metrics.activeMs);
  const walls = trials.map((t) => t.metrics.wallMs);
  const judgeMs = done.map((t) => t.metrics.judgeMs);
  const tokens = trials.reduce((acc, t) => addTokens(acc, t.metrics.tokens), emptyTokens());
  const allActiveMs = trials.reduce((s, t) => s + t.metrics.activeMs, 0);
  const totalWallMs = walls.reduce((s, n) => s + n, 0);
  const meanTurns = done.length ? round(done.reduce((s, t) => s + t.metrics.turns, 0) / done.length, 2) : 0;
  const timeoutTrials = failed.filter((t) => isTimeoutError(t.error)).length;
  const totalCostUsd = round(trials.reduce((s, t) => s + t.metrics.estimatedCostUsd, 0), 6);
  const totalRequests = trials.reduce((s, t) => s + Object.values(t.metrics.requestsByModel).reduce((a, b) => a + b, 0), 0);
  const failureCounts = summarizeFailures(trials);
  const rel = run.repeat > 1 ? repeatReliability(trials) : undefined;
  const base: RunSummary = {
    totalTrials: trials.length, completedTrials: done.length, failedTrials: failed.length, passedTrials: passed.length,
    passRate: trials.length ? round(passed.length / trials.length) : 0,
    ...(rel && { passAtK: rel.passAtK, passPowerK: rel.passPowerK }),
    meanScore: avg(scores),
    medianActiveMs: Math.round(median(active)),
    p90ActiveMs: Math.round(percentile(active, 90)),
    medianJudgeMs: Math.round(median(judgeMs)),
    totalWallMs, medianWallMs: Math.round(median(walls)), p90WallMs: Math.round(percentile(walls, 90)),
    tokens, ...tokenRates(tokens, allActiveMs), meanTurns, timeoutTrials,
    ...(Object.keys(failureCounts).length > 0 && { failureCounts }),
    totalCostUsd, totalRequests,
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

type CheckContext = { decisionModelId?: string; inherited?: boolean; judgeModelId?: string };

function checkContextFor(run: EvalRun, trial: EvalTrial): CheckContext {
  if (trial.verdict?.decisionModel) return { decisionModelId: trial.verdict.decisionModel };
  if (run.subject.track === 'judge') return { decisionModelId: run.subject.decisionModel?.modelId };
  if ((trial.assertions as AgentTrialAssertions | undefined)?.regraded) {
    return { decisionModelId: (run.criteria as AgentCriteria).evaluatorModels?.decisionModel?.modelId };
  }
  if (run.subject.inLoopJudge?.enabled === false) return {};
  if (run.subject.inLoopJudge?.decisionModel) return { decisionModelId: run.subject.inLoopJudge.decisionModel.modelId };
  return { inherited: true, judgeModelId: run.subject.inLoopJudge?.judgeModel?.modelId ?? run.subject.model?.modelId };
}

function checkEscalations(c: CheckOutcome, ctx: CheckContext): { esc: number; asked: number } {
  const entries = Object.entries(c.resolvers ?? {}).filter(([r]) => r !== 'code');
  const asked = entries.reduce((s, [, n]) => s + n, 0);
  if (!asked) return { esc: 0, asked: 0 };
  if (ctx.decisionModelId) {
    return { esc: entries.filter(([r]) => r !== ctx.decisionModelId).reduce((s, [, n]) => s + n, 0), asked };
  }
  // Legacy agent verdicts omit decisionModel; use recorded causes or the judge model to separate Clef settlements.
  if (ctx.inherited && c.escalated) {
    const raw = Object.entries(c.escalated).filter(([cause]) => cause !== 'outage').reduce((s, [, n]) => s + (n ?? 0), 0);
    return { esc: Math.min(raw, asked), asked };
  }
  if (ctx.inherited && ctx.judgeModelId) {
    const esc = entries
      .filter(([r]) => r === ctx.judgeModelId || r === 'judge-model' || r === 'agent-model')
      .reduce((s, [, n]) => s + n, 0);
    return { esc, asked };
  }
  return { esc: asked, asked };
}

function checkStats(run: EvalRun, trials: EvalTrial[]): Map<string, { met: number[]; esc: number; asked: number }> {
  const m = new Map<string, { met: number[]; esc: number; asked: number }>();
  for (const t of trials) {
    const ctx = checkContextFor(run, t);
    for (const c of t.verdict?.checks ?? []) {
      const key = `${c.criterion}.${c.id}`;
      const entry = m.get(key) ?? { met: [], esc: 0, asked: 0 };
      if (c.met !== null) entry.met.push(Number(c.met));
      const { esc, asked } = checkEscalations(c, ctx);
      entry.esc += esc;
      entry.asked += asked;
      m.set(key, entry);
    }
  }
  return m;
}

function compareChecks(base: EvalRun, baseTrials: EvalTrial[], cand: EvalRun, candTrials: EvalTrial[]): CheckComparison[] {
  const [b, c] = [checkStats(base, baseTrials), checkStats(cand, candTrials)];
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

function headToHeadAb(baseRunId: string, candRunId: string, prefs: AbPreference[]): AbTally {
  let [wins, ties, losses] = [0, 0, 0];
  for (const p of dedupeAbPreferences(prefs)) {
    const direct = p.leftRunId === baseRunId && p.rightRunId === candRunId;
    const swapped = p.leftRunId === candRunId && p.rightRunId === baseRunId;
    if (!direct && !swapped) continue;
    if (p.winner === 'tie') ties++;
    else if ((direct && p.winner === 'right') || (swapped && p.winner === 'left')) wins++;
    else losses++;
  }
  const total = wins + ties + losses;
  return { wins, ties, losses, total, winRate: abWinRateOf(wins, ties, losses) };
}

function enrichSummary(run: EvalRun, trials: EvalTrial[]): RunSummary {
  const computed = summarizeRun(run, trials);
  const stored = run.summary;
  if (!stored) return computed;
  return { ...computed, ...stored, passRate: stored.totalTrials ? round(stored.passedTrials / stored.totalTrials) : 0 };
}

function caseTokens(trials: EvalTrial[]): number {
  return trials.reduce((s, t) => s + totalTokensOf(t.metrics.tokens), 0);
}

function buildDeltas(bSum: RunSummary, cSum: RunSummary): ComparisonReport['deltas'] {
  const diff = (a: number | null | undefined, b: number | null | undefined) => (a != null && b != null ? round(b - a) : null);
  const [bTok, cTok] = [bSum.tokens ?? emptyTokens(), cSum.tokens ?? emptyTokens()];
  return {
    passRate: round(cSum.passRate - bSum.passRate),
    meanScore: diff(bSum.meanScore, cSum.meanScore),
    costUsd: round(cSum.totalCostUsd - bSum.totalCostUsd, 6),
    medianActiveMs: cSum.medianActiveMs - bSum.medianActiveMs,
    p90ActiveMs: cSum.p90ActiveMs - bSum.p90ActiveMs,
    totalWallMs: (cSum.totalWallMs ?? 0) - (bSum.totalWallMs ?? 0),
    medianWallMs: (cSum.medianWallMs ?? 0) - (bSum.medianWallMs ?? 0),
    totalTokens: (cSum.totalTokens ?? totalTokensOf(cTok)) - (bSum.totalTokens ?? totalTokensOf(bTok)),
    inputTokens: cTok.input - bTok.input,
    outputTokens: cTok.output - bTok.output,
    cacheReadTokens: cTok.cacheRead - bTok.cacheRead,
    cacheHitRate: diff(bSum.cacheHitRate, cSum.cacheHitRate),
    f1: diff(bSum.f1, cSum.f1),
    escalationRate: diff(bSum.escalationRate, cSum.escalationRate),
  };
}

function compareCase(caseId: string, bt: EvalTrial[], ct: EvalTrial[], caseTitles: Map<string, EvalCase>): CaseComparison {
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
    baselineWallMs: Math.round(median(bt.map((t) => t.metrics.wallMs))),
    candidateWallMs: Math.round(median(ct.map((t) => t.metrics.wallMs))),
    baselineTokens: caseTokens(bt),
    candidateTokens: caseTokens(ct),
    baselineFailure: bt.map(classifyTrialFailure).find(Boolean) ?? null,
    candidateFailure: ct.map(classifyTrialFailure).find(Boolean) ?? null,
  };
}

/** Compares a candidate run against a stored baseline run, producing a structured ComparisonReport. */
export function compareRuns(
  base: EvalRun,
  baseTrials: EvalTrial[],
  cand: EvalRun,
  candTrials: EvalTrial[],
  caseTitles: Map<string, EvalCase>,
  force = false,
  now: () => Date = () => new Date(),
  preferences: AbPreference[] = [],
): ComparisonReport {
  if (base.track !== cand.track) throw new Error(`cannot compare ${base.track} baseline with ${cand.track} candidate`);
  if (!force && base.datasetId !== cand.datasetId) throw new Error(`cannot compare different datasets (${base.datasetId} vs ${cand.datasetId})`);
  const [bSum, cSum] = [enrichSummary(base, baseTrials), enrichSummary(cand, candTrials)];
  const [bMap, cMap] = [groupByCase(baseTrials), groupByCase(candTrials)];
  const ids = [...new Set([...bMap.keys(), ...cMap.keys()])];
  const cases = ids.map((id) => compareCase(id, bMap.get(id) ?? [], cMap.get(id) ?? [], caseTitles))
    .sort((a, b) => RANK[a.status] - RANK[b.status] || a.caseId.localeCompare(b.caseId));
  const regressed = cases.some((c) => c.status === 'regressed');
  const improved = cases.some((c) => c.status === 'improved');
  const verdict = regressed && improved ? 'mixed' : regressed ? 'regression' : improved ? 'improved' : 'pass';
  return {
    id: `cmp_${randomUUID().slice(0, 12)}`, track: cand.track, baselineRunId: base.id, candidateRunId: cand.id, verdict,
    warnings: warningsFor(base, cand),
    baseline: { id: base.id, name: base.name, gitSha: base.gitSha, subject: base.subject, summary: bSum },
    candidate: { id: cand.id, name: cand.name, gitSha: cand.gitSha, subject: cand.subject, summary: cSum },
    ab: headToHeadAb(base.id, cand.id, preferences),
    abBySource: summarizeAbBySource(base.id, cand.id, preferences),
    passRateStats: computePassRateStats(cases),
    deltas: buildDeltas(bSum, cSum),
    cases,
    checks: compareChecks(base, baseTrials, cand, candTrials),
    createdAt: now().toISOString(),
  };
}

const pct = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
const usd = (v: number) => `$${v.toFixed(4)}`;
const signed = (v: number, fmt: (n: number) => string) => `${v > 0 ? '+' : ''}${fmt(v)}`;
const optSigned = (v: number | null | undefined, fmt: (n: number) => string) => (v == null ? '—' : signed(v, fmt));
const fmtTok = (n: number) => {
  const a = Math.abs(n);
  if (a >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (a >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
};

function tokenRows(b: RunSummary, c: RunSummary, d: ComparisonReport['deltas']): string[] {
  if (!b.tokens && !c.tokens) return [];
  const [bi, ci] = [b.tokens ?? emptyTokens(), c.tokens ?? emptyTokens()];
  const [bTot, cTot] = [b.totalTokens ?? totalTokensOf(bi), c.totalTokens ?? totalTokensOf(ci)];
  return [
    `| Total tokens | ${fmtTok(bTot)} | ${fmtTok(cTot)} | ${signed(d.totalTokens ?? cTot - bTot, fmtTok)} |`,
    `| Input / Output / Cache read | ${fmtTok(bi.input)} / ${fmtTok(bi.output)} / ${fmtTok(bi.cacheRead)} | ${fmtTok(ci.input)} / ${fmtTok(ci.output)} / ${fmtTok(ci.cacheRead)} | ${signed(ci.input - bi.input, fmtTok)} / ${signed(ci.output - bi.output, fmtTok)} / ${signed(ci.cacheRead - bi.cacheRead, fmtTok)} |`,
    `| Cache hit rate | ${pct(b.cacheHitRate)} | ${pct(c.cacheHitRate)} | ${optSigned(d.cacheHitRate, pct)} |`,
    `| Output tok/s (active) | ${b.tokensPerActiveSec ?? '—'} | ${c.tokensPerActiveSec ?? '—'} | — |`,
  ];
}

const optMs = (v: number | undefined) => (v == null ? '—' : `${v}ms`);

function wallRow(b: RunSummary, c: RunSummary, d: ComparisonReport['deltas']): string {
  const bStr = `${optMs(b.totalWallMs)} / ${optMs(b.medianWallMs)}`;
  const cStr = `${optMs(c.totalWallMs)} / ${optMs(c.medianWallMs)}`;
  return `| Wall time (total / p50) | ${bStr} | ${cStr} | ${optSigned(d.totalWallMs, (n) => `${n}ms`)} |`;
}

function judgeRows(r: ComparisonReport): string[] {
  if (r.track !== 'judge') return [];
  return [
    `| F1 | ${pct(r.baseline.summary.f1)} | ${pct(r.candidate.summary.f1)} | ${optSigned(r.deltas.f1, pct)} |`,
    `| Escalation rate | ${pct(r.baseline.summary.escalationRate)} | ${pct(r.candidate.summary.escalationRate)} | ${optSigned(r.deltas.escalationRate, pct)} |`,
  ];
}

function notableRows(cases: CaseComparison[]): string[] {
  const notable = cases.filter((c) => c.status !== 'unchanged');
  if (!notable.length) return [];
  return [
    '', '## Case Flips & Changes', '| Case | Status | Base Pass / Score | Cand Pass / Score | Δ Active | Δ Tokens |', '| --- | --- | ---: | ---: | ---: | ---: |',
    ...notable.map((c) => {
      const bStr = `${pct(c.baselinePassRate)} (${c.baselineScore?.toFixed(3) ?? '—'})`;
      const cStr = `${pct(c.candidatePassRate)} (${c.candidateScore?.toFixed(3) ?? '—'})`;
      const dTok = c.baselineTokens != null && c.candidateTokens != null ? signed(c.candidateTokens - c.baselineTokens, fmtTok) : '—';
      return `| ${c.title} (\`${c.caseId}\`) | ${c.status} | ${bStr} | ${cStr} | ${signed(c.candidateActiveMs - c.baselineActiveMs, (n) => `${n}ms`)} | ${dTok} |`;
    }),
  ];
}

function checkRows(checks: CheckComparison[]): string[] {
  if (!checks.length) return [];
  return [
    '', '## Check Breakdown', '| Check | Baseline Met | Candidate Met | Δ Met | Candidate Esc |', '| --- | ---: | ---: | ---: | ---: |',
    ...checks.map((c) => `| \`${c.check}\` | ${pct(c.baselineMetRate)} | ${pct(c.candidateMetRate)} | ${optSigned(c.deltaMetRate, pct)} | ${pct(c.candidateEscalationRate)} |`),
  ];
}

const fmtCi = (ci: [number, number] | null | undefined) => (ci ? `[${pct(ci[0])}, ${pct(ci[1])}]` : '—');
const fmtFailures = (f: RunSummary['failureCounts']) =>
  f && Object.keys(f).length ? Object.entries(f).sort(([, a], [, b]) => (b ?? 0) - (a ?? 0)).map(([k, v]) => `${k}: ${v}`).join(', ') : 'none';

function statsRows(r: ComparisonReport): string[] {
  const s = r.passRateStats;
  const rows: string[] = [];
  if (s) {
    const pStr = s.mcnemarP !== null ? `McNemar p=${s.mcnemarP.toFixed(4)}${s.significant ? ' (significant)' : ''}` : 'no discordant pairs';
    rows.push(`| Pass rate 95% CI | ${fmtCi(s.baselineCi)} | ${fmtCi(s.candidateCi)} | ${pStr} |`);
  }
  const [bSum, cSum] = [r.baseline.summary, r.candidate.summary];
  if (bSum.passAtK != null || cSum.passAtK != null) {
    rows.push(`| Repeat pass@k / pass^k | ${pct(bSum.passAtK)} / ${pct(bSum.passPowerK)} | ${pct(cSum.passAtK)} / ${pct(cSum.passPowerK)} | — |`);
  }
  if (bSum.failureCounts || cSum.failureCounts) {
    rows.push(`| Failure taxonomy | ${fmtFailures(bSum.failureCounts)} | ${fmtFailures(cSum.failureCounts)} | — |`);
  }
  return rows;
}

function abMarkdownRows(r: ComparisonReport): string[] {
  const s = r.abBySource;
  if (s && (s.human.total > 0 || s.llm.total > 0)) {
    const rows: string[] = [];
    if (s.human.total > 0) rows.push(`| Human A/B win rate (W/T/L) | — | ${pct(s.human.winRate)} (${s.human.wins}/${s.human.ties}/${s.human.losses}) | — |`);
    if (s.llm.total > 0) rows.push(`| LLM blind A/B win rate (W/T/L) | — | ${pct(s.llm.winRate)} (${s.llm.wins}/${s.llm.ties}/${s.llm.losses}) | — |`);
    if (s.agreement) rows.push(`| Human↔LLM A/B agreement | — | ${pct(s.agreement.exactRate)} (n=${s.agreement.overlap}) | — |`);
    return rows;
  }
  return r.ab?.total ? [`| A/B win rate (W/T/L) | — | ${pct(r.ab.winRate)} (${r.ab.wins}/${r.ab.ties}/${r.ab.losses}) | — |`] : [];
}

/** Renders a PR-ready Markdown report from a ComparisonReport. */
export function renderComparisonMarkdown(r: ComparisonReport): string {
  const [bSum, cSum] = [r.baseline.summary, r.candidate.summary];
  const abRows = abMarkdownRows(r);
  const warnRows = r.warnings.length ? ['', '## Compatibility Warnings', ...r.warnings.map((w) => `- **${w.code}**: ${w.message}`)] : [];
  return [
    `# Eval Comparison: ${r.candidate.name} vs ${r.baseline.name}`, '',
    `- **Track**: \`${r.track}\` | **Verdict**: \`${r.verdict.toUpperCase()}\` | **ID**: \`${r.id}\``,
    `- **Baseline**: \`${r.baseline.id}\` (${r.baseline.gitSha.slice(0, 8)})`,
    `- **Candidate**: \`${r.candidate.id}\` (${r.candidate.gitSha.slice(0, 8)})`,
    ...warnRows, '', '## Headline Metrics', '| Metric | Baseline | Candidate | Delta |', '| --- | ---: | ---: | ---: |',
    `| Pass rate | ${pct(bSum.passRate)} | ${pct(cSum.passRate)} | ${signed(r.deltas.passRate, pct)} |`,
    ...statsRows(r),
    `| Mean score | ${bSum.meanScore?.toFixed(3) ?? '—'} | ${cSum.meanScore?.toFixed(3) ?? '—'} | ${optSigned(r.deltas.meanScore, (n) => n.toFixed(3))} |`,
    ...abRows, wallRow(bSum, cSum, r.deltas),
    `| Active latency (p50 / p90) | ${bSum.medianActiveMs}ms / ${bSum.p90ActiveMs}ms | ${cSum.medianActiveMs}ms / ${cSum.p90ActiveMs}ms | ${signed(r.deltas.medianActiveMs, (n) => `${n}ms`)} |`,
    ...tokenRows(bSum, cSum, r.deltas),
    `| Mean turns / Timeouts | ${bSum.meanTurns ?? '—'} / ${bSum.timeoutTrials ?? 0} | ${cSum.meanTurns ?? '—'} / ${cSum.timeoutTrials ?? 0} | — |`,
    `| Total cost | ${usd(bSum.totalCostUsd)} | ${usd(cSum.totalCostUsd)} | ${signed(r.deltas.costUsd, usd)} |`,
    ...judgeRows(r), ...notableRows(r.cases), ...checkRows(r.checks),
  ].join('\n');
}
