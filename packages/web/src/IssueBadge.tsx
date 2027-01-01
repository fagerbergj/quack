import type { SessionDeliverable, SessionTicket } from './api.ts';
import type { Row } from './sessions.ts';
import { safeHttpUrl } from './sessionTree.ts';

export type IssueLink = {
  number: string;
  url: string;
  closed: boolean;
  repo?: string;
};

const REPO_ISSUE_RE = /^(?:github\.issue:)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const KEY_ISSUE_RE = /^(?:impl|plan|issue):([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const GH_ISSUE_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#]|$)/;

function fromRef(ref?: string, rawUrl?: string, closed = false): IssueLink | undefined {
  const safe = safeHttpUrl(rawUrl);
  const urlMatch = safe ? GH_ISSUE_URL_RE.exec(safe) : null;
  if (urlMatch) {
    return { repo: urlMatch[1], number: urlMatch[2]!, url: safe!, closed };
  }
  const refMatch = ref ? REPO_ISSUE_RE.exec(ref.trim()) : null;
  if (refMatch) {
    return { repo: refMatch[1], number: refMatch[2]!, url: `https://github.com/${refMatch[1]}/issues/${refMatch[2]}`, closed };
  }
  return undefined;
}

/** Extracts a linkable GitHub issue from a session's deliverables, ticket, or key (`impl:owner/repo#n`). */
export function issueLinkOf(row: Pick<Row, 'key' | 'ticket' | 'expectedDeliverables'>): IssueLink | undefined {
  const issueDeliv = (row.expectedDeliverables ?? []).find((d: SessionDeliverable) => d.kind === 'github.issue');
  if (issueDeliv) {
    const parsed = fromRef(issueDeliv.ref, issueDeliv.url, issueDeliv.status === 'closed');
    if (parsed) return parsed;
  }
  if (row.ticket) {
    const parsed = fromRef(row.ticket.ref, row.ticket.url, false);
    if (parsed) return parsed;
  }
  const keyMatch = KEY_ISSUE_RE.exec(row.key);
  if (keyMatch) {
    return { repo: keyMatch[1], number: keyMatch[2]!, url: `https://github.com/${keyMatch[1]}/issues/${keyMatch[2]}`, closed: false };
  }
  return undefined;
}

/** Extracts a linkable GitHub issue from a ticket reference or session key (for the session header). */
export function headerIssueLink(sessionKey: string, ticket?: SessionTicket): IssueLink | undefined {
  return issueLinkOf({ key: sessionKey, ticket });
}

const BADGE_BASE = 'relative flex flex-none items-center gap-1 rounded-full border px-1.5 text-[11px] leading-4 font-medium tabular-nums whitespace-nowrap no-underline after:absolute after:-inset-x-1 after:-inset-y-1.5 hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-ink';

/** GitHub-style clickable issue pill (`#62 ↗`), matching `PrChip` in size, contrast, and tap target. */
export function IssueBadge({ issue }: { issue: IssueLink }) {
  const tone = issue.closed ? 'border-transparent bg-merged-bg text-merged' : 'border-transparent bg-success-bg text-success';
  const label = issue.closed ? `Issue #${issue.number}, closed, on GitHub` : `Issue #${issue.number} on GitHub`;
  const title = issue.repo ? `${issue.repo}#${issue.number}` : `Issue #${issue.number}`;
  return (
    <a href={issue.url} target="_blank" rel="noopener noreferrer" aria-label={label} title={title} className={`${BADGE_BASE} ${tone}`}>
      {issue.closed ? (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="8.5" />
          <path d="M8.5 12.5l2.3 2.3 4.7-5" />
        </svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="12" cy="12" r="8.5" />
          <circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none" />
        </svg>
      )}
      {`#${issue.number}`}
      <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
        <path d="M8 4h12v12M20 4L5 19" />
      </svg>
    </a>
  );
}
