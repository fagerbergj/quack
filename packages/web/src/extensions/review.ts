import { parseReview as readReview, type Finding, type ParsedReview as Reading } from '@quack/sdk/review';

export { readReview, type Finding, type Reading };
/** A finding plus what the card shows: a one-sentence title and the rest, "why and fix", for a disclosure. */
export type Item = Finding & { title: string; more: string };
export type Review = Reading & { takeaway: string; items: Item[]; verified: string[]; notes: string[] };

// Top-level "- " lines start an item; a "- " inside a code fence belongs to the item above.
function items(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) fenced = !fenced;
    if (!fenced && line.startsWith('- ')) out.push(line.slice(2));
    else if (out.length) out[out.length - 1] += `\n${line}`;
  }
  return out.map((i) => i.trim());
}

const SENTENCE = /^([\s\S]{16,}?(?<!\b(?:e\.g|i\.e))[.!?])\s+(?=[A-Z`])/;
const TITLE_MAX = 140;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function cutTitle(s: string): string {
  const t = s.length > TITLE_MAX ? s.slice(0, TITLE_MAX).replace(/\s+\S*$/, '') : s;
  return t.length < s.length ? `${t}…` : t;
}

function item(f: Finding): Item {
  const [first, ...tail] = f.text.split('\n');
  const head = SENTENCE.exec(first);
  const title = cap(cutTitle(head ? head[1] : first));
  // The first paragraph's remainder and everything after it (a code block, say) is the "why and fix".
  const lead = title.endsWith('…') ? first : head ? first.slice(head[0].length) : '';
  return { ...f, title, more: [lead, ...tail].join('\n').trim() };
}

/** A review for the card; its `verdict` is undefined (or empty) when the text is not one. */
export function parseReview(md: string): Review {
  const r = readReview(md);
  return { ...r, takeaway: (r.sections.takeaway ?? '').trim(), items: r.findings.map(item), verified: items(r.sections.verified ?? ''), notes: items(r.sections.notes ?? '') };
}
