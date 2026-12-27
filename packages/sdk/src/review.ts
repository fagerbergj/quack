// The github.review Markdown grammar: sections, verdict, and findings under `## Approach & Scope` and `## Findings`.

export const LABELS = ['blocking', 'suggestion', 'nit', 'question'] as const;
export const VERDICTS = ['approve', 'comment', 'request_changes'] as const;

export type Finding = { index: number; label: string; anchor?: string; path?: string; line?: number; text: string; scope?: 'approach' };
export type ParsedReview = { sections: Record<string, string>; verdict?: string; findings: Finding[]; unparsed: string[] };

const FINDING = /^- (?:\*\*(\w+)(?:\s*\((\w+)\))?\*\*(?::|\s*[—–-])|(\w+)(?:\s*\((\w+)\))?:)\s*(.*)$/;
// A path with a directory or an extension, a root dotfile (.gitignore), or a capitalized root file (Dockerfile), so `node:18` is not one.
const CITATION = /^`?((?:\.{1,2}\/)?[\w.@+-]*\/[\w.@/+-]+|[\w@+-][\w@+-]*\.[\w.@+-]+|\.[\w@+-][\w.@+-]*|[A-Z][\w-]*):(\d+)(?:-\d+)?`?\s*[—–-]?\s*(.*)$/s;

const FENCE = /^(```|~~~)/;
// A '- ' line that is no finding, or a '* ' / '+ ' / '1. ' item: a list the gates would never see.
const BULLET = /^(- |[*+] |\d+\. )/;

function findingFrom(m: RegExpExecArray, index: number, scope?: 'approach'): Finding {
  const label = m[1] ?? m[3];
  const anchor = m[2] ?? m[4];
  const body = m[5];
  const cite = CITATION.exec(body);
  return { index, ...(scope && { scope }), label, anchor, path: cite?.[1], line: cite ? Number(cite[2]) : undefined, text: cite?.[3] ?? body };
}

/** Parses finding bullets in a review section; a fenced block is the finding's continuation, whatever its lines start with. */
function parseFindings(section: string, startIndex = 1, scope?: 'approach'): Pick<ParsedReview, 'findings' | 'unparsed'> {
  const findings: Finding[] = [];
  const unparsed: string[] = [];
  let fenced = false;
  for (const line of section.split('\n')) {
    const fence = FENCE.test(line);
    const inside = fenced || fence;
    if (fence) fenced = !fenced;
    const m = inside ? null : FINDING.exec(line);
    if (m) findings.push(findingFrom(m, startIndex + findings.length, scope));
    else if (!inside && BULLET.test(line)) unparsed.push(line);
    else if (findings.length && (inside || line.trim())) findings.at(-1)!.text += `\n${line}`;
  }
  // The blank lines that end an unclosed fence are the section's padding, not part of the block.
  if (fenced && findings.length) findings.at(-1)!.text = findings.at(-1)!.text.replace(/\n+$/, '');
  return { findings, unparsed };
}

/** Splits a review into its `## ` sections and parses its findings; tolerant, so the validator can name what is wrong. */
export function parseReview(text: string): ParsedReview {
  const sections: Record<string, string> = {};
  let current = '';
  for (const line of text.split('\n')) {
    const heading = /^## (\w+)/.exec(line);
    if (heading) current = heading[1].toLowerCase();
    else if (current) sections[current] = `${sections[current] ?? ''}${line}\n`;
  }
  const approach = parseFindings(sections.approach ?? '', 1, 'approach');
  const inline = parseFindings(sections.findings ?? '', approach.findings.length + 1);
  return {
    sections,
    verdict: sections.verdict?.trim().split(/\s/)[0]?.toLowerCase(),
    findings: [...approach.findings, ...inline.findings],
    unparsed: [...approach.unparsed, ...inline.unparsed],
  };
}

export type GitHubReviewDelivery = { event?: string; commitId?: string; body: string; comments?: unknown[] };

/** Detects a serialized GitHub review delivery payload (`{ commitId, event, body, comments }`). */
export function isGitHubReviewDelivery(d: unknown): d is GitHubReviewDelivery {
  if (!d || typeof d !== 'object') return false;
  const o = d as Record<string, unknown>;
  return typeof o.body === 'string' && (typeof o.event === 'string' || typeof o.commitId === 'string');
}

function formatDeliveryComment(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Record<string, unknown>;
  const body = typeof c.body === 'string' ? c.body.trim() : '';
  if (!body) return undefined;
  const m = /^\*\*([a-z]+)(?:\s*\(([^)]+)\))?\*\*:\s*([\s\S]*)$/i.exec(body);
  const sev = m ? m[1]!.toLowerCase() : 'suggestion';
  const anchor = m?.[2] ? ` (${m[2].trim()})` : '';
  const text = (m ? m[3]! : body).trim();
  const path = typeof c.path === 'string' ? c.path.trim() : '';
  const line = typeof c.line === 'number' && Number.isFinite(c.line) ? `:${c.line}` : '';
  return path ? `- ${sev}${anchor}: ${path}${line} — ${text}` : `- ${sev}${anchor}: ${text}`;
}

const RENDERED_BULLET = /^-\s+\*\*([a-z]+)(?:\s*\(([^)]+)\))?\*\*(?:\s*\(`?([^)`]+)`?\))?:\s*([\s\S]*)$/i;
const SUMMARY_META_RE = /^(?:\d+\s+(?:blocking|suggestions?|nits?|questions?)\b[\s\S]*inline\.?|Since the last review:|\d+\s+(?:also\s+)?still open in earlier threads\.)/i;

function normalizeRenderedFinding(bullet: string): string {
  const m = RENDERED_BULLET.exec(bullet.trim());
  if (!m) return bullet.trim();
  const sev = m[1]!.toLowerCase();
  const anchor = m[2] ? ` (${m[2].trim()})` : '';
  const cite = m[3]?.trim();
  const text = m[4]!.trim();
  return cite ? `- ${sev}${anchor}: ${cite} — ${text}` : `- ${sev}${anchor}: ${text}`;
}

function splitBullets(block: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of block.split('\n')) {
    if (FENCE.test(line)) fenced = !fenced;
    if (!fenced && line.startsWith('- ')) out.push(line);
    else if (out.length) out[out.length - 1] += `\n${line}`;
  }
  return out.map(normalizeRenderedFinding);
}

/** Converts a GitHub review delivery payload into canonical `github.review` Markdown for cards and Arena slices. */
export function formatGitHubReviewDelivery(d: GitHubReviewDelivery): string {
  const verdict = typeof d.event === 'string' && d.event.trim() ? d.event.trim().toLowerCase() : 'comment';
  const cleaned = d.body.replace(/<!--[\s\S]*?-->/g, '').replace(/<details>[\s\S]*?<\/details>/gi, '').trim();
  const takeawayParts: string[] = [];
  const approachFindings: string[] = [];
  const unanchoredFindings: string[] = [];
  for (const block of cleaned.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean)) {
    if (/^\*\*Approach & scope\*\*\s*\n/i.test(block)) {
      approachFindings.push(...splitBullets(block.replace(/^\*\*Approach & scope\*\*\s*\n/i, '')));
    } else if (/^(?:\*\*Not anchored to a diff line\*\*|Not anchored to a diff line:)\s*\n/i.test(block)) {
      unanchoredFindings.push(...splitBullets(block.replace(/^(?:\*\*Not anchored to a diff line\*\*|Not anchored to a diff line:)\s*\n/i, '')));
    } else if (!SUMMARY_META_RE.test(block)) {
      takeawayParts.push(block);
    }
  }
  const inlineFindings = (Array.isArray(d.comments) ? d.comments : [])
    .map(formatDeliveryComment)
    .filter((x): x is string => Boolean(x));
  const findings = [...inlineFindings, ...unanchoredFindings];
  const parts = [`## Verdict\n${verdict}`];
  if (takeawayParts.length) parts.push(`## Takeaway\n${takeawayParts.join('\n\n')}`);
  if (approachFindings.length) parts.push(`## Approach & Scope\n${approachFindings.join('\n')}`);
  if (findings.length) parts.push(`## Findings\n${findings.join('\n')}`);
  return parts.join('\n\n');
}
