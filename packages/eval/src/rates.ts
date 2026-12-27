import type { EvalSubject, ModelRate, TokenUsage } from './types.ts';

export const round = (n: number, d = 4): number => {
  const f = 10 ** d;
  const v = Math.round(n * f) / f;
  return v === 0 ? 0 : v;
};

export const emptyTokens = (): TokenUsage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });
export const modelKey = (provider: string, modelId: string): string => `${provider}/${modelId}`;

/** Canonical model key for grouping trials in model-affinity scheduling. */
export function primaryModelKey(subject: EvalSubject): string {
  if (subject.track === 'judge') return modelKey(subject.judgeModel.provider, subject.judgeModel.modelId);
  return subject.model ? modelKey(subject.model.provider, subject.model.modelId) : `agent:${subject.agent}`;
}

export const addTokens = (a: TokenUsage, b: Partial<TokenUsage>): TokenUsage => ({
  input: a.input + (b.input ?? 0),
  cacheRead: a.cacheRead + (b.cacheRead ?? 0),
  cacheWrite: a.cacheWrite + (b.cacheWrite ?? 0),
  output: a.output + (b.output ?? 0),
  reasoning: a.reasoning + (b.reasoning ?? 0),
});

export const totalTokensOf = (t: TokenUsage): number => t.input + t.cacheRead + t.cacheWrite + t.output + t.reasoning;
export const isTimeoutError = (error?: string): boolean => Boolean(error && /timed?\s*out/i.test(error));

/** Derives total tokens, cache hit rate, and active output throughput for a token bundle and active duration. */
export function tokenRates(tokens: TokenUsage, totalActiveMs: number) {
  const promptTotal = tokens.input + tokens.cacheRead;
  const genTotal = tokens.output + tokens.reasoning;
  return {
    totalTokens: totalTokensOf(tokens),
    cacheHitRate: promptTotal > 0 ? round(tokens.cacheRead / promptTotal) : null,
    tokensPerActiveSec: totalActiveMs > 0 && genTotal > 0 ? round(genTotal / (totalActiveMs / 1000), 1) : null,
  };
}

/** Arena-style A/B win rate counting ties as 0.5; null when no preferences exist. */
export function abWinRateOf(wins: number, ties: number, losses: number): number | null {
  const total = wins + ties + losses;
  return total > 0 ? round((wins + 0.5 * ties) / total) : null;
}

/** Dollar estimate from token counts and per-million rates; 0 when no rate is configured. */
export function estimateCost(tokens: TokenUsage, rate?: ModelRate): number {
  if (!rate) return 0;
  const total = (
    tokens.input * rate.inputPerMillion +
    tokens.cacheRead * rate.cacheReadPerMillion +
    tokens.cacheWrite * rate.cacheWritePerMillion +
    tokens.output * rate.outputPerMillion +
    tokens.reasoning * rate.reasoningPerMillion
  ) / 1_000_000;
  return round(total, 6);
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

export const median = (values: number[]): number => percentile(values, 50);
