import { isPlainObject, type DomainEvent, type EventCatalogEntry, type TrustLevel } from '@quack/sdk';

type Obj = Record<string, unknown>;
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const COMMAND_RE = /^\/([a-z][a-z0-9_-]*)(?:\s([\s\S]*))?$/i;
const ISSUE_ACTIONS = new Set(['opened', 'reopened', 'closed', 'labeled']);
const PR_ACTIONS = new Set(['opened', 'reopened', 'closed', 'ready_for_review', 'labeled', 'synchronize']);
const ALERT_ACTIONS = new Set(['created', 'reopened', 'reintroduced']);
const REPO = ['owner', 'repo', 'fullRepo'];
const ISSUE_FIELDS = [...REPO, 'number', 'state', 'title', 'body', 'author', 'labels', 'actor', 'url'];
const PR_FIELDS = [...REPO, 'number', 'state', 'draft', 'title', 'author', 'headSha', 'headRef', 'baseRef', 'labels', 'actor', 'url'];
const ALERT_FIELDS = [...REPO, 'number', 'state', 'package', 'ecosystem', 'manifestPath', 'scope', 'severity', 'ghsaId', 'cveId', 'summary', 'vulnerableRange', 'patchedVersion', 'url'];

const asObj = (v: unknown): Obj | undefined => (isPlainObject(v) ? v : undefined);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const labelNames = (raw: unknown): string[] => (Array.isArray(raw) ? raw.map((l) => str(asObj(l)?.name)).filter(Boolean) : []);

/** All domain event hooks emitted by `@quack/github` from verified GitHub webhooks. */
export const GITHUB_EMITS: readonly EventCatalogEntry[] = [
  { type: 'github.issue.opened', description: 'GitHub issue opened', fields: ISSUE_FIELDS },
  { type: 'github.issue.reopened', description: 'GitHub issue reopened', fields: ISSUE_FIELDS },
  { type: 'github.issue.closed', description: 'GitHub issue closed', fields: ISSUE_FIELDS },
  { type: 'github.issue.labeled', description: 'Label added to a GitHub issue', fields: [...REPO, 'number', 'state', 'title', 'body', 'label', 'labels', 'actor', 'url'] },
  { type: 'github.pr.opened', description: 'GitHub pull request opened', fields: [...REPO, 'number', 'state', 'draft', 'title', 'body', 'author', 'headSha', 'headRef', 'baseRef', 'labels', 'actor', 'url'] },
  { type: 'github.pr.reopened', description: 'GitHub pull request reopened', fields: PR_FIELDS },
  { type: 'github.pr.closed', description: 'GitHub pull request closed or merged', fields: [...REPO, 'number', 'state', 'merged', 'draft', 'title', 'author', 'headSha', 'headRef', 'baseRef', 'labels', 'actor', 'url'] },
  { type: 'github.pr.ready_for_review', description: 'Draft pull request marked ready for review', fields: PR_FIELDS },
  { type: 'github.pr.labeled', description: 'Label added to a GitHub pull request', fields: [...REPO, 'number', 'state', 'draft', 'title', 'author', 'label', 'labels', 'headSha', 'headRef', 'baseRef', 'actor', 'url'] },
  { type: 'github.pr.synchronize', description: 'New commits pushed to a pull request', fields: [...REPO, 'number', 'state', 'draft', 'title', 'author', 'headSha', 'beforeSha', 'headRef', 'baseRef', 'labels', 'actor', 'url'] },
  { type: 'github.pr.review_submitted', description: 'Pull request review submitted', fields: [...REPO, 'number', 'title', 'headSha', 'reviewer', 'state', 'reviewId', 'body', 'prAuthor', 'prState', 'draft', 'baseRef', 'headRef', 'labels', 'url'] },
  { type: 'github.pr.review_comment', description: 'Inline pull request review comment posted', fields: [...REPO, 'number', 'title', 'state', 'path', 'line', 'inReplyToId', 'author', 'trusted', 'body', 'command', 'instruction', 'url'] },
  { type: 'github.issue_comment', description: 'Comment posted on an issue or pull request', fields: [...REPO, 'number', 'state', 'title', 'isPr', 'author', 'trusted', 'body', 'command', 'instruction', 'url'] },
  { type: 'github.pr.checks_completed', description: 'Check suite completed on a pull request', fields: [...REPO, 'number', 'headSha', 'headBranch', 'conclusion', 'status', 'appSlug', 'author', 'state', 'draft', 'title', 'baseRef', 'labels', 'url'] },
  { type: 'github.pr.mergeability_changed', description: 'Pull request mergeability or CI readiness state changed', fields: [...REPO, 'number', 'state', 'draft', 'title', 'author', 'headSha', 'headRef', 'baseRef', 'baseSha', 'mergeability', 'previousMergeability', 'mergeable', 'mergeableState', 'checksConclusion', 'labels', 'url'] },
  { type: 'github.push', description: 'Commits pushed to a repository branch', fields: [...REPO, 'ref', 'branch', 'beforeSha', 'afterSha', 'pusher', 'commitsCount', 'created', 'deleted', 'forced', 'url'] },
  { type: 'github.release.published', description: 'GitHub release published', fields: [...REPO, 'tag', 'name', 'body', 'prerelease', 'draft', 'author', 'url'] },
  { type: 'github.dependabot_alert.created', description: 'Dependabot vulnerability alert created', fields: ALERT_FIELDS },
  { type: 'github.dependabot_alert.reopened', description: 'Dependabot vulnerability alert reopened', fields: ALERT_FIELDS },
  { type: 'github.dependabot_alert.reintroduced', description: 'Dependabot vulnerability alert reintroduced', fields: ALERT_FIELDS },
];

function repoInfo(p: Obj) {
  const r = asObj(p.repository);
  const owner = str(asObj(r?.owner)?.login);
  const repo = str(r?.name);
  const fullRepo = str(r?.full_name) || (owner && repo ? `${owner}/${repo}` : '');
  const isPrivate = Boolean(r?.private);
  return fullRepo ? { owner, repo, fullRepo, isPrivate, trust: (isPrivate ? 'private' : 'public') as TrustLevel } : undefined;
}

function normalizeReviewState(state: unknown, body: unknown): 'approved' | 'changes_requested' | 'commented' {
  const s = str(state).toLowerCase();
  if (s === 'approved' || s === 'changes_requested') return s;
  const text = str(body).trim();
  if (/^\*\*Verdict:\s*request changes\.\*\*/i.test(text)) return 'changes_requested';
  return /^\*\*Verdict:\s*approve\.\*\*/i.test(text) ? 'approved' : 'commented';
}

type RepoInfo = NonNullable<ReturnType<typeof repoInfo>>;
const makeEvent = (id: string, type: string, r: RepoInfo, data: Obj): DomainEvent =>
  ({ id, type, trust: r.trust, data: { owner: r.owner, repo: r.repo, fullRepo: r.fullRepo, isPrivate: r.isPrivate, ...data } });

function commentFields(comment: Obj, fallbackUrl: unknown) {
  const body = str(comment.body);
  const assoc = str(comment.author_association);
  const cmd = COMMAND_RE.exec(body.trim());
  return {
    author: str(asObj(comment.user)?.login), authorAssociation: assoc, trusted: TRUSTED.has(assoc),
    body, command: cmd ? `/${cmd[1]!.toLowerCase()}` : '', instruction: cmd?.[2]?.trim() ?? '', url: str(comment.html_url) || str(fallbackUrl),
  };
}

function issueEvent(id: string, p: Obj, r: RepoInfo): DomainEvent | undefined {
  const issue = asObj(p.issue);
  const action = str(p.action);
  if (!ISSUE_ACTIONS.has(action) || !issue || issue.pull_request) return undefined;
  const label = str(asObj(p.label)?.name);
  if (action === 'labeled' && !label) return undefined;
  return makeEvent(id, `github.issue.${action}`, r, {
    number: issue.number, state: str(issue.state), title: str(issue.title), body: str(issue.body),
    author: str(asObj(issue.user)?.login), labels: labelNames(issue.labels), actor: str(asObj(p.sender)?.login), url: str(issue.html_url),
    ...(action === 'labeled' && { label }),
  });
}

function prEvent(id: string, p: Obj, r: RepoInfo): DomainEvent | undefined {
  const pr = asObj(p.pull_request);
  const action = str(p.action);
  if (!pr || !PR_ACTIONS.has(action)) return undefined;
  const label = str(asObj(p.label)?.name);
  if (action === 'labeled' && !label) return undefined;
  const head = asObj(pr.head);
  return makeEvent(id, `github.pr.${action}`, r, {
    number: pr.number, state: str(pr.state), draft: Boolean(pr.draft), title: str(pr.title), body: str(pr.body),
    author: str(asObj(pr.user)?.login), headSha: str(head?.sha), headRef: str(head?.ref), baseRef: str(asObj(pr.base)?.ref),
    labels: labelNames(pr.labels), actor: str(asObj(p.sender)?.login), url: str(pr.html_url),
    ...(action === 'labeled' && { label }), ...(action === 'synchronize' && { beforeSha: str(p.before) }), ...(action === 'closed' && { merged: Boolean(pr.merged) }),
  });
}

function reviewSubmittedEvent(id: string, p: Obj, r: RepoInfo): DomainEvent | undefined {
  const pr = asObj(p.pull_request);
  const review = asObj(p.review);
  if (p.action !== 'submitted' || !pr || !review) return undefined;
  const head = asObj(pr.head);
  return makeEvent(id, 'github.pr.review_submitted', r, {
    number: pr.number, title: str(pr.title), headSha: str(review.commit_id) || str(head?.sha), headRef: str(head?.ref), baseRef: str(asObj(pr.base)?.ref),
    prAuthor: str(asObj(pr.user)?.login), prState: str(pr.state), draft: Boolean(pr.draft), labels: labelNames(pr.labels),
    reviewer: str(asObj(review.user)?.login), state: normalizeReviewState(review.state, review.body), reviewId: review.id, body: str(review.body), url: str(review.html_url) || str(pr.html_url),
  });
}

function reviewCommentEvent(id: string, p: Obj, r: RepoInfo): DomainEvent | undefined {
  const pr = asObj(p.pull_request);
  const comment = asObj(p.comment);
  if (p.action !== 'created' || !pr || !comment) return undefined;
  return makeEvent(id, 'github.pr.review_comment', r, {
    number: pr.number, state: str(pr.state), title: str(pr.title), path: str(comment.path),
    line: typeof comment.line === 'number' ? comment.line : comment.original_line,
    ...(typeof comment.in_reply_to_id === 'number' && { inReplyToId: comment.in_reply_to_id }), ...commentFields(comment, pr.html_url),
  });
}

function issueCommentEvent(id: string, p: Obj, r: RepoInfo): DomainEvent | undefined {
  const issue = asObj(p.issue);
  const comment = asObj(p.comment);
  if (p.action !== 'created' || !issue || !comment) return undefined;
  return makeEvent(id, 'github.issue_comment', r, {
    number: issue.number, state: str(issue.state), title: str(issue.title), isPr: Boolean(issue.pull_request), ...commentFields(comment, issue.html_url),
  });
}

function checksCompletedEvent(id: string, p: Obj, r: RepoInfo): DomainEvent | undefined {
  const suite = p.action === 'completed' ? asObj(p.check_suite) : undefined;
  const pr = (Array.isArray(suite?.pull_requests) ? suite.pull_requests : []).map(asObj).find((o) => o && typeof o.number === 'number');
  if (!suite || !pr) return undefined;
  return makeEvent(id, 'github.pr.checks_completed', r, {
    number: pr.number, headSha: str(suite.head_sha), headBranch: str(suite.head_branch), conclusion: str(suite.conclusion).toLowerCase(),
    status: str(suite.status), appSlug: str(asObj(suite.app)?.slug), checkSuiteId: suite.id, url: str(suite.url) || `https://github.com/${r.fullRepo}/pull/${String(pr.number)}`,
  });
}

function pushEvent(id: string, p: Obj, r: RepoInfo): DomainEvent | undefined {
  const ref = str(p.ref);
  if (!ref) return undefined;
  return makeEvent(id, 'github.push', r, {
    ref, branch: ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '', beforeSha: str(p.before), afterSha: str(p.after),
    pusher: str(asObj(p.pusher)?.name) || str(asObj(p.sender)?.login), commitsCount: Array.isArray(p.commits) ? p.commits.length : 0,
    created: Boolean(p.created), deleted: Boolean(p.deleted), forced: Boolean(p.forced), url: str(p.compare),
  });
}

function releaseEvent(id: string, p: Obj, r: RepoInfo): DomainEvent | undefined {
  const rel = p.action === 'published' ? asObj(p.release) : undefined;
  if (!rel) return undefined;
  return makeEvent(id, 'github.release.published', r, {
    tag: str(rel.tag_name), name: str(rel.name), body: str(rel.body), prerelease: Boolean(rel.prerelease), draft: Boolean(rel.draft),
    author: str(asObj(rel.author)?.login) || str(asObj(p.sender)?.login), url: str(rel.html_url),
  });
}

/** Normalizes a GitHub Dependabot alert REST/webhook payload into a compact, typed record. */
export function alertFieldsOf(raw: unknown) {
  const alert = asObj(raw);
  if (!alert || typeof alert.number !== 'number' || !Number.isInteger(alert.number) || alert.number < 1) return undefined;
  const dep = asObj(alert.dependency);
  const pkg = asObj(dep?.package);
  const adv = asObj(alert.security_advisory);
  const vuln = asObj(alert.security_vulnerability);
  return {
    number: alert.number, state: str(alert.state), package: str(pkg?.name), ecosystem: str(pkg?.ecosystem),
    manifestPath: str(dep?.manifest_path), scope: str(dep?.scope), severity: (str(vuln?.severity) || str(adv?.severity)).toLowerCase(),
    ghsaId: str(adv?.ghsa_id), cveId: str(adv?.cve_id), summary: str(adv?.summary),
    vulnerableRange: str(vuln?.vulnerable_version_range), patchedVersion: str(asObj(vuln?.first_patched_version)?.identifier), url: str(alert.html_url),
  };
}

const HANDLERS: Record<string, (id: string, p: Obj, r: RepoInfo) => DomainEvent | undefined> = {
  issues: issueEvent, pull_request: prEvent, pull_request_review: reviewSubmittedEvent,
  pull_request_review_comment: reviewCommentEvent, issue_comment: issueCommentEvent,
  check_suite: checksCompletedEvent, push: pushEvent, release: releaseEvent,
  dependabot_alert: (id, p, r) => {
    const action = str(p.action);
    const fields = ALERT_ACTIONS.has(action) ? alertFieldsOf(p.alert) : undefined;
    return fields ? makeEvent(id, `github.dependabot_alert.${action}`, r, fields) : undefined;
  },
};

/** Translates a verified GitHub webhook payload into a typed, trust-tagged `DomainEvent` for the distributor event bus. */
export function webhookEventFor(event: string | undefined, payload: unknown, deliveryId: string): DomainEvent | undefined {
  const p = asObj(payload);
  const r = event && p && deliveryId ? repoInfo(p) : undefined;
  return r ? HANDLERS[event!]?.(`github:${deliveryId}`, p!, r) : undefined;
}
