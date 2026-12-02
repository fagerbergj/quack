import type { CodeResult, Question } from '@quack/judge';

/** `n` of `of` units held; with no unit the check holds, and the detail is kept only for a shortfall. */
export const share = (n: number, of: number, detail: string): CodeResult => ({ met: of === 0 ? 1 : n / of, detail: n < of ? detail : undefined });
export const parseCard = <C>(artifact: string) => JSON.parse(artifact) as C;

export const yes = (instructions: string): Question => ({ type: 'bool', instructions });
// A pitfall is asked as the defect, so "yes" flags it and the item holds on "no".
export const defect = (instructions: string): Question => ({ type: 'bool', instructions, pass: ['no'] });
export const SHARE = { name: 'share' } as const;

// 3-digit ids can sit inside comma-grouped numbers ("12,345", "300,000"); 4+ digit ids never do.
const bareIdPattern = (id: string) =>
  id.length === 3
    ? new RegExp(`(?<![\\d.]|\\d,)${id}(?!\\d|\\.\\d|,\\d{3}(?!\\d))`)
    : new RegExp(`(?<![\\d.])${id}(?!\\d|\\.\\d)`);

/** Fails prose entries that leak a raw numeric Sleeper player id (3+ digits, outside decimals and thousands separators). */
export function checkNoBareIds(texts: string[], ids: string[]): CodeResult {
  const patterns = ids.filter((id) => /^\d{3,}$/.test(id)).map(bareIdPattern);
  const bad = texts.filter((t) => patterns.some((re) => re.test(t)));
  return share(texts.length - bad.length, texts.length, `${bad.map((t) => t.slice(0, 36)).join('; ')} carry a raw player id in their text`);
}
