import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import type { OwnThread } from './feedback.ts';
import { countFindings, diffOf, type Finding, type ParsedReview, parseReview, resolveCitedPath, trackedFiles } from './review.ts';

export type InlineComment = { path: string; line: number; body: string };

/** New-file lines a diff shows (added and context), per path: the lines GitHub accepts an inline comment on. */
export function commentableLines(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let lines: Set<number> | undefined;
  let inHunk = false;
  let n = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) { lines = undefined; inHunk = false; continue; }
    const file = inHunk ? null : /^\+\+\+ b\/(.+)$/.exec(line);
    if (file) out.set(file[1], (lines = new Set()));
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) { inHunk = true; n = Number(hunk[1]); } else if (inHunk && lines && (line[0] === '+' || line[0] === ' ')) lines.add(n++);
  }
  return out;
}

const SENTENCE = /^.*?[.!?](?=\s|$)/;

function firstSentence(text: string): string {
  const first = text.split('\n')[0];
  return SENTENCE.exec(first)?.[0] ?? first;
}

const STOP = new Set([
  'an', 'as', 'at', 'be', 'by', 'do', 'if', 'in', 'is', 'it', 'of', 'on', 'or', 'so', 'to',
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'into', 'when', 'then', 'than', 'only',
  'also', 'does', 'not', 'are', 'was', 'were', 'has', 'have', 'had', 'its', 'but', 'can', 'will', 'all', 'any', 'out', 'off', 'one', 'two', 'use', 'used', 'using',
]);
const normText = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const contentTokens = (s: string) => new Set(normText(s).split(' ').filter((w) => w.length >= 2 && !STOP.has(w)));

type MatchEntry = { label: string; path?: string; line?: number; norm: string; tokens: Set<string> };

const entryOf = (f: Pick<Finding, 'label' | 'path' | 'line' | 'text'>, files: string[], repoName: string): MatchEntry => ({
  label: f.label,
  path: f.path ? (resolveCitedPath(files, repoName, f.path) ?? f.path) : undefined,
  line: f.line,
  norm: normText(f.text),
  tokens: contentTokens(f.text),
});

const THREAD_HEAD = /^\*\*(\w+)(?:\s*\([^)]*\))?\*\*:\s*([\s\S]*)$/;
const threadEntry = (t: OwnThread, files: string[], repoName: string): MatchEntry => {
  const m = THREAD_HEAD.exec(t.body.trim());
  const text = m ? m[2] : t.body.trim();
  return entryOf({ label: m ? m[1].toLowerCase() : 'comment', path: t.path, line: t.line ?? undefined, text }, files, repoName);
};

function tokenOverlap(a: Set<string>, b: Set<string>): { shared: number; jaccard: number; containment: number } {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  const union = a.size + b.size - shared;
  return { shared, jaccard: union ? shared / union : 0, containment: shared ? shared / Math.min(a.size, b.size) : 0 };
}

const isSimilar = (dist: number, { shared, jaccard, containment }: ReturnType<typeof tokenOverlap>) =>
  (dist <= 15 && (jaccard >= 0.4 || (containment >= 0.6 && shared >= 3))) || (jaccard >= 0.55 && shared >= 3);

// Scores how likely two findings describe the same issue across line shifts and minor rewording; 0 means no match.
function matchScore(cur: MatchEntry, prev: MatchEntry): number {
  if (cur.path !== prev.path || cur.label !== prev.label) return 0;
  if (cur.norm && cur.norm === prev.norm) return 2;
  if (!cur.path || cur.line === undefined || prev.line === undefined) return 0;
  const dist = Math.abs(cur.line - prev.line);
  if (dist > 50) return 0;
  const overlap = tokenOverlap(cur.tokens, prev.tokens);
  return isSimilar(dist, overlap) ? Math.max(overlap.jaccard, overlap.containment) - dist * 0.001 : 0;
}

// Consumes the best unmatched prior entry for `cur` (1-to-1) so two distinct findings never collapse onto one thread.
function claimMatch(cur: MatchEntry, pool: MatchEntry[], used: Set<number>): boolean {
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < pool.length; i++) {
    if (used.has(i)) continue;
    const score = matchScore(cur, pool[i]);
    if (score > bestScore) { bestScore = score; best = i; }
  }
  if (best < 0) return false;
  used.add(best);
  return true;
}

const unanchored = (f: Finding) => `- **${f.label}${f.anchor ? ` (${f.anchor})` : ''}**${f.path ? ` (\`${f.path}:${f.line}\`)` : ''}: ${f.text}`;
const EVIDENCE_SKIP = new Set(['takeaway', 'verdict', 'findings', 'approach']);

type Rendered = { approach: Finding[]; inline: Finding[]; unposted: Finding[]; openPrior: number; openPriorUnanchored: number; openThreads: number; resolved?: number };

const priorSummary = (x: Rendered) => {
  if (x.resolved === undefined) return '';
  const where = x.openPriorUnanchored > 0 ? 'still open' : 'still open in their threads';
  return `Since the last review: ${x.resolved} no longer raised, ${x.openPrior} ${where}.`;
};

const commentablePath = (f: Finding, shown: Map<string, Set<number>>, files: string[], repoName: string) => {
  const path = f.path && f.line ? resolveCitedPath(files, repoName, f.path) : undefined;
  return path && shown.get(path)?.has(f.line!) ? path : undefined;
};

const inlineComment = (f: Finding, path: string): InlineComment => {
  const first = firstSentence(f.text);
  const rest = f.text.slice(first.length).trim();
  return { path, line: f.line!, body: `**${f.label}${f.anchor ? ` (${f.anchor})` : ''}**: ${first}${rest ? `\n\n${rest}` : ''}` };
};

// GitHub already shows the verdict (the review state) and each inline finding, so the body keeps the takeaway, approach & scope, what is not inline, and the evidence collapsed.
function render(r: ParsedReview, x: Rendered): string {
  const out = [r.sections.takeaway?.trim() || `Verdict: ${r.verdict}.`];
  if (x.approach.length) out.push(['**Approach & scope**', ...x.approach.map(unanchored)].join('\n'));
  const parts = [
    x.inline.length ? `${countFindings(x.inline)} inline.` : '',
    priorSummary(x),
    x.openThreads > 0 ? `${x.openThreads} ${x.resolved !== undefined ? 'also ' : ''}still open in earlier threads.` : '',
  ].filter(Boolean);
  if (parts.length) out.push(parts.join(' '));
  if (x.unposted.length) out.push(['**Not anchored to a diff line**', ...x.unposted.map(unanchored)].join('\n'));
  const evidence = Object.entries(r.sections).filter(([k, v]) => !EVIDENCE_SKIP.has(k) && v.trim()).map(([k, v]) => `**${k[0].toUpperCase()}${k.slice(1)}**\n\n${v.trim()}`);
  if (evidence.length) out.push(`<details><summary>What I checked</summary>\n\n${evidence.join('\n\n')}\n\n</details>`);
  return out.join('\n\n');
}

// In-diff findings (including approach findings anchored to a diff line) become inline comments unless already open in `prior` or live unresolved `priorThreads`; `fallbackBody` lists every finding.
export function splitReview(content: string, diff: string, files: string[], repoName: string, prior?: string, priorThreads?: OwnThread[]): { body: string; fallbackBody: string; comments: InlineComment[] } {
  const shown = commentableLines(diff);
  const r = parseReview(content);
  const isInlineable = (f: Finding) => f.scope !== 'approach' || Boolean(commentablePath(f, shown, files, repoName));
  const approach = r.findings.filter((f) => !isInlineable(f));
  const codeFindings = r.findings.filter(isInlineable);
  const priorPool = prior === undefined ? undefined : parseReview(prior).findings.filter(isInlineable).map((f) => entryOf(f, files, repoName));
  const threadPool = (priorThreads ?? []).filter((t) => !t.outdated && !t.resolved).map((t) => threadEntry(t, files, repoName));
  const usedPrior = new Set<number>();
  const usedThreads = new Set<number>();
  const comments: InlineComment[] = [];
  const inline: Finding[] = [];
  const unposted: Finding[] = [];
  let openThreads = 0;
  let openPriorUnanchored = 0;
  for (const f of codeFindings) {
    const path = commentablePath(f, shown, files, repoName);
    const entry = entryOf(f, files, repoName);
    const inPrior = priorPool ? claimMatch(entry, priorPool, usedPrior) : false;
    const inThread = claimMatch(entry, threadPool, usedThreads);
    if (inPrior) { if (!path) openPriorUnanchored++; continue; }
    if (inThread) { openThreads++; continue; }
    if (!path) { unposted.push(f); continue; }
    inline.push(f);
    comments.push(inlineComment(f, path));
  }
  const openPrior = usedPrior.size;
  const resolved = priorPool ? priorPool.length - openPrior : undefined;
  const stats = { approach, openPrior, openPriorUnanchored, openThreads, resolved };
  return { body: render(r, { ...stats, inline, unposted }), fallbackBody: render(r, { ...stats, inline: [], unposted: [...inline, ...unposted] }), comments };
}

/** The review as it posts: in-diff findings inline, judged against the checkout's own diff; `prior` is the session's last posted review. */
export async function postable(api: ToolExecutionApi, repoDir: string, baseRef: string, content: string, ctx: Context, prior?: string, priorThreads?: OwnThread[]) {
  const diff = await diffOf(api, repoDir, baseRef, ctx);
  return splitReview(content, diff, diff ? await trackedFiles(api, repoDir, ctx) : [], repoDir.split('/').pop()!, prior, priorThreads);
}
