import type { DomainEvent, TrustLevel } from '@quack/sdk';

type Obj = Record<string, unknown>;

const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const COMMAND_RE = /^\/([a-z][a-z0-9_-]*)(?:\s([\s\S]*))?$/i;

const asObj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const labelNames = (raw: unknown): string[] => (Array.isArray(raw) ? raw.map((l) => str(asObj(l)?.name)).filter(Boolean) : []);

function repoInfo(p: Obj) {
  const r = asObj(p.repository);
  const owner = str(asObj(r?.owner)?.login);
  const repo = str(r?.name);
  const fullRepo = str(r?.full_name) || (owner && repo ? `${owner}/${repo}` : '');
  const isPrivate = Boolean(r?.private);
  const trust: TrustLevel = isPrivate ? 'private' : 'public';
  return fullRepo ? { owner, repo, fullRepo, isPrivate, trust } : undefined;
}

// GitHub rejects APPROVE/REQUEST_CHANGES from a PR's own author, so self-reviews post as COMMENT with a Verdict prefix.
function normalizeReviewState(state: unknown, body: unknown): 'approved' | 'changes_requested' | 'commented' {
  const s = str(state).toLowerCase();
  if (s === 'approved') return 'approved';
  if (s === 'changes_requested') return 'changes_requested';
  const text = str(body).trim();
  if (/^\*\*Verdict:\s*request changes\.\*\*/i.test(text)) return 'changes_requested';
  if (/^\*\*Verdict:\s*approve\.\*\*/i.test(text)) return 'approved';
  return 'commented';
}

function issueLabeledEvent(id: string, p: Obj, r: NonNullable<ReturnType<typeof repoInfo>>): DomainEvent | undefined {
  const issue = asObj(p.issue);
  const label = str(asObj(p.label)?.name);
  if (p.action !== 'labeled' || !issue || issue.pull_request || !label) return undefined;
  return {
    id, type: 'github.issue.labeled', trust: r.trust,
    data: {
      owner: r.owner, repo: r.repo, fullRepo: r.fullRepo, isPrivate: r.isPrivate,
      number: issue.number, state: str(issue.state), title: str(issue.title), body: str(issue.body),
      label, labels: labelNames(issue.labels), actor: str(asObj(p.sender)?.login), url: str(issue.html_url),
    },
  };
}

function prEvent(id: string, p: Obj, r: NonNullable<ReturnType<typeof repoInfo>>): DomainEvent | undefined {
  const pr = asObj(p.pull_request);
  if (!pr) return undefined;
  const head = asObj(pr.head);
  const base = asObj(pr.base);
  const shared = {
    owner: r.owner, repo: r.repo, fullRepo: r.fullRepo, isPrivate: r.isPrivate,
    number: pr.number, state: str(pr.state), draft: Boolean(pr.draft), title: str(pr.title), body: str(pr.body),
    author: str(asObj(pr.user)?.login), headSha: str(head?.sha), headRef: str(head?.ref), baseRef: str(base?.ref),
    labels: labelNames(pr.labels), actor: str(asObj(p.sender)?.login), url: str(pr.html_url),
  };
  const label = str(asObj(p.label)?.name);
  if (p.action === 'labeled' && label) return { id, type: 'github.pr.labeled', trust: r.trust, data: { ...shared, label } };
  if (p.action === 'synchronize') return { id, type: 'github.pr.synchronize', trust: r.trust, data: { ...shared, beforeSha: str(p.before) } };
  return undefined;
}

function reviewSubmittedEvent(id: string, p: Obj, r: NonNullable<ReturnType<typeof repoInfo>>): DomainEvent | undefined {
  const pr = asObj(p.pull_request);
  const review = asObj(p.review);
  if (p.action !== 'submitted' || !pr || !review) return undefined;
  return {
    id, type: 'github.pr.review_submitted', trust: r.trust,
    data: {
      owner: r.owner, repo: r.repo, fullRepo: r.fullRepo, isPrivate: r.isPrivate,
      number: pr.number, title: str(pr.title),
      headSha: str(review.commit_id) || str(asObj(pr.head)?.sha),
      reviewer: str(asObj(review.user)?.login),
      state: normalizeReviewState(review.state, review.body),
      reviewId: review.id, body: str(review.body), url: str(review.html_url) || str(pr.html_url),
    },
  };
}

function issueCommentEvent(id: string, p: Obj, r: NonNullable<ReturnType<typeof repoInfo>>): DomainEvent | undefined {
  const issue = asObj(p.issue);
  const comment = asObj(p.comment);
  if (p.action !== 'created' || !issue || !comment) return undefined;
  const body = str(comment.body);
  const cmd = COMMAND_RE.exec(body.trim());
  const assoc = str(comment.author_association);
  return {
    id, type: 'github.issue_comment', trust: r.trust,
    data: {
      owner: r.owner, repo: r.repo, fullRepo: r.fullRepo, isPrivate: r.isPrivate,
      number: issue.number, state: str(issue.state), title: str(issue.title), isPr: Boolean(issue.pull_request),
      author: str(asObj(comment.user)?.login), authorAssociation: assoc, trusted: TRUSTED.has(assoc),
      body, command: cmd ? `/${cmd[1]!.toLowerCase()}` : '', instruction: cmd?.[2]?.trim() ?? '',
      url: str(comment.html_url) || str(issue.html_url),
    },
  };
}

// Completed check suites map to the PR's checks_completed event; branch pushes without an open PR carry no usable pull_requests entry.
function checksCompletedEvent(id: string, p: Obj, r: NonNullable<ReturnType<typeof repoInfo>>): DomainEvent | undefined {
  if (p.action !== 'completed') return undefined;
  const suite = asObj(p.check_suite);
  if (!suite) return undefined;
  const prs = Array.isArray(suite.pull_requests) ? suite.pull_requests : [];
  const pr = prs.map((e) => asObj(e)).find((o) => o && typeof o.number === 'number');
  if (!pr) return undefined;
  return {
    id, type: 'github.pr.checks_completed', trust: r.trust,
    data: {
      owner: r.owner, repo: r.repo, fullRepo: r.fullRepo, isPrivate: r.isPrivate,
      number: pr.number, headSha: str(suite.head_sha), headBranch: str(suite.head_branch),
      conclusion: str(suite.conclusion).toLowerCase(), status: str(suite.status),
      appSlug: str(asObj(suite.app)?.slug), checkSuiteId: suite.id,
      url: str(suite.url) || `https://github.com/${r.fullRepo}/pull/${String(pr.number)}`,
    },
  };
}

/** Translates a verified GitHub webhook payload into a typed, trust-tagged `DomainEvent` for the distributor event bus. */
export function webhookEventFor(event: string | undefined, payload: Obj, deliveryId: string): DomainEvent | undefined {
  const r = repoInfo(payload);
  if (!r || !event || !deliveryId) return undefined;
  const id = `github:${deliveryId}`;
  if (event === 'issues') return issueLabeledEvent(id, payload, r);
  if (event === 'pull_request') return prEvent(id, payload, r);
  if (event === 'pull_request_review') return reviewSubmittedEvent(id, payload, r);
  if (event === 'issue_comment') return issueCommentEvent(id, payload, r);
  if (event === 'check_suite') return checksCompletedEvent(id, payload, r);
  return undefined;
}
