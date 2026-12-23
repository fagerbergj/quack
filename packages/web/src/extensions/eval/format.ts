import type { EvalRun, EvalSuite, EvalTrack } from './api.ts';

export const trackLabel = (t: EvalTrack) => (t === 'agent' ? 'Agent' : 'Judge');
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const runsForSuite = (runs: EvalRun[], suite: EvalSuite) => runs.filter((r) => r.suiteId === suite.id);

/** Extracts a short model label from a run's subject payload (e.g. "hy4-flash" or "clef + hy4-flash"). */
export function subjectModel(subject: Record<string, unknown> | undefined): string | undefined {
  if (!subject) return undefined;
  const idOf = (v: unknown) => (v && typeof v === 'object' && typeof (v as { modelId?: unknown }).modelId === 'string' ? (v as { modelId: string }).modelId : undefined);
  const model = idOf(subject.model);
  if (model) return model;
  const judge = idOf(subject.judgeModel);
  const decision = idOf(subject.decisionModel);
  if (decision && judge) return `${decision} + ${judge}`;
  return judge;
}

const DAY_FMT = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const midnight = (t: number) => new Date(t).setHours(0, 0, 0, 0);

/** Local-time day heading for grouped eval runs: Today, Yesterday, or "Sat, Nov 28". */
export function runDayLabel(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return 'Earlier';
  const days = Math.round((midnight(now) - midnight(at)) / 86_400_000);
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : DAY_FMT.format(at);
}

/** Recomputes pass rate from trial counts so historical runs match current denominator semantics. */
export const passRateOf = (s: { passedTrials: number; totalTrials: number }) => (s.totalTrials > 0 ? s.passedTrials / s.totalTrials : 0);

export function fmtPct(v: number | null | undefined, digits = 0): string {
  return v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(digits)}%`;
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const sign = ms < 0 ? '-' : '';
  const abs = Math.abs(ms);
  if (abs === 0) return '0s';
  if (abs < 1_000) return `${sign}${Math.round(abs)}ms`;
  if (abs < 10_000) return `${sign}${(abs / 1_000).toFixed(1)}s`;
  if (abs < 60_000) return `${sign}${Math.round(abs / 1_000)}s`;
  if (abs < 600_000) {
    const totalSec = Math.round(abs / 1_000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s > 0 ? `${sign}${m}m ${s}s` : `${sign}${m}m`;
  }
  const totalMin = Math.round(abs / 60_000);
  if (totalMin < 60) return `${sign}${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${sign}${h}h ${m}m` : `${sign}${h}h`;
}

export function fmtCost(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd)) return '—';
  const sign = usd < 0 ? '-' : '';
  const abs = Math.abs(usd);
  if (abs === 0) return '$0';
  if (abs < 0.001) return `${sign}<$0.001`;
  if (abs < 0.01) return `${sign}$${abs.toFixed(3)}`;
  return `${sign}$${abs.toFixed(2)}`;
}

export function fmtTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}
