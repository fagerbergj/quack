import type { CodeResult, Question } from '@quack/judge';

/** `n` of `of` units held; with no unit the check holds, and the detail is kept only for a shortfall. */
export const share = (n: number, of: number, detail: string): CodeResult => ({ met: of === 0 ? 1 : n / of, detail: n < of ? detail : undefined });
export const parseCard = <C>(artifact: string) => JSON.parse(artifact) as C;

export const yes = (instructions: string): Question => ({ type: 'bool', instructions });
// A pitfall is asked as the defect, so "yes" flags it and the item holds on "no".
export const defect = (instructions: string): Question => ({ type: 'bool', instructions, pass: ['no'] });
export const SHARE = { name: 'share' } as const;

/** Fails prose entries that leak a raw numeric Sleeper player id (3+ digits, outside commas/decimals). */
export function checkNoBareIds(texts: string[], ids: string[]): CodeResult {
  const numeric = ids.filter((id) => /^\d{3,}$/.test(id));
  const bad = texts.filter((t) => numeric.some((id) => new RegExp(`(?<![\\d,.])${id}(?![\\d,])`).test(t)));
  return share(texts.length - bad.length, texts.length, `${bad.map((t) => t.slice(0, 36)).join('; ')} carry a raw player id in their text`);
}
