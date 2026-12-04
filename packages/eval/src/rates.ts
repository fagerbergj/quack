import type { EvalSubject, ModelRate, TokenUsage } from './types.ts';

export const emptyTokens = (): TokenUsage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });

export const modelKey = (provider: string, modelId: string): string => `${provider}/${modelId}`;

/** Canonical model key for grouping trials in model-affinity scheduling. */
export function primaryModelKey(subject: EvalSubject): string {
  if (subject.track === 'judge') return modelKey(subject.judgeModel.provider, subject.judgeModel.modelId);
  return subject.model ? modelKey(subject.model.provider, subject.model.modelId) : `agent:${subject.agent}`;
}

export function addTokens(a: TokenUsage, b: Partial<TokenUsage>): TokenUsage {
  return {
    input: a.input + (b.input ?? 0),
    cacheRead: a.cacheRead + (b.cacheRead ?? 0),
    cacheWrite: a.cacheWrite + (b.cacheWrite ?? 0),
    output: a.output + (b.output ?? 0),
    reasoning: a.reasoning + (b.reasoning ?? 0),
  };
}

export const totalTokensOf = (t: TokenUsage): number => t.input + t.cacheRead + t.cacheWrite + t.output + t.reasoning;

export const isTimeoutError = (error?: string): boolean => Boolean(error && /timed?\s*out/i.test(error));

/** Arena-style A/B win rate counting ties as 0.5; null when no preferences exist. */
export function abWinRateOf(wins: number, ties: number, losses: number): number | null {
  const total = wins + ties + losses;
  return total > 0 ? Math.round(((wins + 0.5 * ties) / total) * 10_000) / 10_000 : null;
}

/** Dollar estimate from token counts and per-million rates; 0 when no rate is configured. */
export function estimateCost(tokens: TokenUsage, rate?: ModelRate): number {
  if (!rate) return 0;
  const perM = (n: number, r: number) => (n * r) / 1_000_000;
  const total =
    perM(tokens.input, rate.inputPerMillion) +
    perM(tokens.cacheRead, rate.cacheReadPerMillion) +
    perM(tokens.cacheWrite, rate.cacheWritePerMillion) +
    perM(tokens.output, rate.outputPerMillion) +
    perM(tokens.reasoning, rate.reasoningPerMillion);
  return Math.round(total * 1_000_000) / 1_000_000;
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export const median = (values: number[]): number => percentile(values, 50);
