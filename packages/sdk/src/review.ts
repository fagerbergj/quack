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
  const m = /^\*\*([a-z]+)(?:\s*\([^)]*\))?\*\*:\s*([\s\S]*)$/i.exec(body);
  const sev = m ? m[1]!.toLowerCase() : 'suggestion';
  const text = (m ? m[2]! : body).trim();
  const path = typeof c.path === 'string' ? c.path.trim() : '';
  const line = typeof c.line === 'number' && Number.isFinite(c.line) ? `:${c.line}` : '';
  return path ? `- ${sev}: ${path}${line} — ${text}` : `- ${sev}: ${text}`;
}

/** Converts a GitHub review delivery payload into canonical `github.review` Markdown for cards and Arena slices. */
export function formatGitHubReviewDelivery(d: GitHubReviewDelivery): string {
  const verdict = typeof d.event === 'string' && d.event.trim() ? d.event.trim().toLowerCase() : 'comment';
  const cleaned = d.body.replace(/<!--[\s\S]*?-->/g, '').replace(/<details>[\s\S]*?<\/details>/gi, '').trim();
  const [headPart = '', unanchoredPart = ''] = cleaned.split(/\n+Not anchored to a diff line:\s*\n/i);
  const takeaway = headPart
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !/^\d+\s+(?:blocking|suggestions?|nits?|questions?)\b[\s\S]*inline\.?$/i.test(p))
    .join('\n\n');
  const inlineFindings = (Array.isArray(d.comments) ? d.comments : [])
    .map(formatDeliveryComment)
    .filter((x): x is string => Boolean(x));
  const unanchored = unanchoredPart.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- '));
  const findings = [...inlineFindings, ...unanchored];
  const parts = [`## Verdict\n${verdict}`];
  if (takeaway) parts.push(`## Takeaway\n${takeaway}`);
  if (findings.length) parts.push(`## Findings\n${findings.join('\n')}`);
  return parts.join('\n\n');
}
