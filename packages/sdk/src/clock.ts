/** Injectable clock for eval determinism: reads QUACK_EVAL_NOW (ISO-8601 or epoch ms) when set, else wall clock. */
export function evalNowMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.QUACK_EVAL_NOW?.trim();
  if (!raw) return Date.now();
  const num = Number(raw);
  if (Number.isFinite(num)) return num;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

export const evalNow = (env: Record<string, string | undefined> = process.env): Date => new Date(evalNowMs(env));
