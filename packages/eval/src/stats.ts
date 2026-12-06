import { isTimeoutError } from './rates.ts';
import type { AgentTrialAssertions, EvalTrial, FailureCategory, PassRateStats } from './types.ts';

const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const Z_95 = 1.959963984540054;
const SANDBOX_RE = /sandbox|docker|container|enoent|econnrefused|spawn|unanswered:.*(?:abort|exit|signal|oom)/i;
const LINK_RE = /unverified|link|citation|source_url|url/i;
const SEVERITY_RE = /severity|blocking|calibration|false_positive|false_block/i;

function failedCheckIds(trial: EvalTrial): string[] {
  const gates = trial.verdict?.gatesFailed ?? [];
  const failedChecks = (trial.verdict?.checks ?? [])
    .filter((c) => c.met !== null && Number(c.met) < 1)
    .map((c) => `${c.criterion}.${c.id}`);
  return [...gates, ...failedChecks];
}

/** True when any adapter code-gate score counter is positive. */
export function hasFailedCodeScores(scores: Record<string, number> | undefined): boolean {
  return Boolean(scores && Object.entries(scores).some(([k, v]) => k.endsWith('.code_gates_failed') && v > 0));
}

function hasFailedCodeGate(trial: EvalTrial): boolean {
  if ((trial.verdict?.gatesFailed?.length ?? 0) > 0) return true;
  return hasFailedCodeScores((trial.assertions as AgentTrialAssertions | undefined)?.codeScores);
}

function isNonPassingTrial(trial: EvalTrial): boolean {
  if (trial.status === 'queued' || trial.status === 'running' || trial.status === 'cancelled') return false;
  if (trial.status === 'completed' && trial.passed === true) return false;
  return trial.passed !== null || Boolean(trial.error);
}

function classifyVerdictFailure(trial: EvalTrial): FailureCategory {
  if (trial.verdict?.limitReached) return 'revision_cap';
  const ids = failedCheckIds(trial);
  if (ids.some((id) => LINK_RE.test(id))) return 'unverified_link';
  const a = trial.assertions as AgentTrialAssertions | undefined;
  if (a?.falseBlock === true || a?.caught === false || ids.some((id) => SEVERITY_RE.test(id))) return 'severity_miscalibration';
  return hasFailedCodeGate(trial) ? 'code_gate' : 'other';
}

/** Classifies a failed or non-passing trial into one actionable failure taxonomy bucket. */
export function classifyTrialFailure(trial: EvalTrial): FailureCategory | null {
  if (!isNonPassingTrial(trial)) return null;
  if (isTimeoutError(trial.error)) return 'timeout';
  if (trial.error && SANDBOX_RE.test(trial.error)) return 'sandbox_error';
  return classifyVerdictFailure(trial);
}

/** Tallies non-zero failure counts per FailureCategory across a set of trials. */
export function summarizeFailures(trials: EvalTrial[]): Partial<Record<FailureCategory, number>> {
  const counts: Partial<Record<FailureCategory, number>> = {};
  for (const t of trials) {
    const cat = classifyTrialFailure(t);
    if (cat) counts[cat] = (counts[cat] ?? 0) + 1;
  }
  return counts;
}

/** Computes pass@k (at least one repeat passed) and pass^k (all repeats passed) across multi-repeat cases. */
export function repeatReliability(trials: EvalTrial[]): { passAtK: number; passPowerK: number } | undefined {
  const byCase = new Map<string, EvalTrial[]>();
  for (const t of trials) byCase.set(t.caseId, [...(byCase.get(t.caseId) ?? []), t]);
  if (!byCase.size) return undefined;
  let [anyPass, allPass] = [0, 0];
  for (const group of byCase.values()) {
    if (group.some((t) => t.passed === true)) anyPass++;
    if (group.every((t) => t.passed === true)) allPass++;
  }
  return { passAtK: round(anyPass / byCase.size), passPowerK: round(allPass / byCase.size) };
}

/** Wilson 95% score confidence interval [low, high] for pass rate k / n. */
export function wilsonInterval(passed: number, total: number): [number, number] | null {
  if (total <= 0) return null;
  const p = Math.max(0, Math.min(1, passed / total));
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return [round(Math.max(0, center - half)), round(Math.min(1, center + half))];
}

function logFactorial(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}

/** Exact two-sided McNemar p-value for paired discordant counts (regressed=b, improved=c). */
export function mcnemarPValue(regressed: number, improved: number): number {
  const n = regressed + improved;
  if (n <= 0) return 1;
  const k = Math.min(regressed, improved);
  const logN = logFactorial(n);
  const logHalf = -n * Math.LN2;
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += Math.exp(logN - logFactorial(i) - logFactorial(n - i) + logHalf);
  }
  return round(Math.min(1, 2 * tail), 6);
}

/** Builds paired per-case Wilson 95% CIs (majority-pass >= 0.5) and exact two-sided McNemar significance stats. */
export function computePassRateStats(
  paired: Array<{ baselinePassRate: number | null; candidatePassRate: number | null }>,
): PassRateStats {
  let [nPaired, bPassed, cPassed, regressed, improved] = [0, 0, 0, 0, 0];
  for (const c of paired) {
    if (c.baselinePassRate === null || c.candidatePassRate === null) continue;
    nPaired++;
    const bPass = c.baselinePassRate >= 0.5;
    const cPass = c.candidatePassRate >= 0.5;
    if (bPass) bPassed++;
    if (cPass) cPassed++;
    if (bPass && !cPass) regressed++;
    else if (!bPass && cPass) improved++;
  }
  const mcnemarP = regressed + improved > 0 ? mcnemarPValue(regressed, improved) : null;
  return {
    baselineCi: wilsonInterval(bPassed, nPaired),
    candidateCi: wilsonInterval(cPassed, nPaired),
    mcnemarP,
    discordant: { regressed, improved },
    significant: mcnemarP !== null && mcnemarP < 0.05,
  };
}
