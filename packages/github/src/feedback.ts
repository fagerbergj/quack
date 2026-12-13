import type { GithubApp } from './app.ts';

/** The review feedback still open on a pull request: what a person or another session asked for, not yet answered. */
export type ReviewFeedback = {
  reviews: Array<{ author: string; state: 'CHANGES_REQUESTED' | 'COMMENTED'; commit: string; /** The review was made on the current head. */ current: boolean; body: string }>;
  /** First comment of each unresolved review thread. */
  comments: Array<{ author: string; path: string; line: number | null; body: string }>;
  /** Why the threads could not be read; the comments above are then incomplete. */
  commentsError?: string;
  /** The app's own inline comments, newest first, each with its newest replies; absent from older records. */
  ownThreads?: OwnThread[];
  /** Own comments left out past the cap, and why the comments could not be read. */
  ownThreadsCut?: number;
  ownThreadsError?: string;
  /** The app's GitHub login (e.g. `quack[bot]`), so other-reviewer rendering skips the app's own reviews and comments. */
  botLogin?: string;
};

export type OwnThread = { id: number; path: string; line: number | null; commit: string; at: string; /** GitHub no longer shows it on the diff: the commented code changed. */ outdated: boolean; /** Resolved on GitHub (via GraphQL), even when the commented line did not change. */ resolved?: boolean; body: string; replies: Array<{ author: string; at: string; body: string }>; repliesCut: number };

export const MAX_OWN_THREADS = 20;
export const MAX_THREAD_REPLIES = 5;

const THREADS = `query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$n){reviewThreads(first:100){nodes{isResolved path line originalLine comments(first:1){nodes{databaseId body author{login}}}}}}}}`;

export type GithubReview = {
  id?: number;
  node_id?: string;
  html_url?: string;
  state?: string;
  submitted_at?: string;
  commit_id?: string;
  body?: string | null;
  user?: { login?: string } | null;
};

export type GithubReviewComment = {
  id: number;
  in_reply_to_id?: number;
  path: string;
  line?: number | null;
  original_line?: number | null;
  commit_id?: string;
  original_commit_id?: string;
  created_at: string;
  body?: string | null;
  user?: { login?: string } | null;
};

type ThreadNode = {
  isResolved?: boolean;
  path: string;
  line?: number | null;
  originalLine?: number | null;
  comments?: { nodes?: Array<{ databaseId?: number; body: string; author?: { login?: string } | null }> };
};

type ThreadsResponse = {
  data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: ThreadNode[] } } } };
  errors?: Array<{ message?: string }>;
};

/** Each reviewer's latest review that still asks for something; an approval clears the reviewer's earlier request. */
export function openReviews(reviews: GithubReview[], headSha: string): ReviewFeedback['reviews'] {
  const latest = new Map<string, GithubReview>();
  for (const r of [...reviews].sort((a, b) => String(a.submitted_at ?? '').localeCompare(String(b.submitted_at ?? '')))) {
    const counts = r.state === 'CHANGES_REQUESTED' || r.state === 'APPROVED' || (r.state === 'COMMENTED' && r.body?.trim());
    if (counts && r.user?.login) latest.set(r.user.login, r);
  }
  return [...latest.values()].filter((r) => r.state !== 'APPROVED')
    .map((r) => ({ author: r.user!.login!, state: r.state as 'CHANGES_REQUESTED' | 'COMMENTED', commit: r.commit_id ?? '', current: r.commit_id === headSha, body: r.body ?? '' }));
}

// Resolution exists only in GraphQL. shortcut: the first 100 threads; a busier PR shows its oldest.
async function openComments(app: GithubApp, owner: string, repo: string, number: number): Promise<{ comments: ReviewFeedback['comments']; resolvedIds: Set<number> }> {
  const json = (await app.asInstallation(owner, repo, 'POST', '/graphql', { query: THREADS, variables: { owner, repo, n: number } })).json as ThreadsResponse | undefined;
  const nodes = json?.data?.repository?.pullRequest?.reviewThreads?.nodes;
  if (json?.errors?.length || !nodes) throw new Error(json?.errors?.[0]?.message ?? 'no review threads returned');
  const resolvedIds = new Set<number>();
  const comments: ReviewFeedback['comments'] = [];
  for (const t of nodes) {
    const first = t.comments?.nodes?.[0];
    if (!first) continue;
    if (t.isResolved) { if (typeof first.databaseId === 'number') resolvedIds.add(first.databaseId); continue; }
    comments.push({ author: first.author?.login ?? 'unknown', path: t.path, line: t.line ?? t.originalLine ?? null, body: first.body });
  }
  return { comments, resolvedIds };
}

/** `login`'s top-level review comments, newest first, each with its newest replies; GitHub points every reply at the thread's first comment. */
export function ownThreads(comments: GithubReviewComment[], login: string, maxThreads = MAX_OWN_THREADS, maxReplies = MAX_THREAD_REPLIES): { threads: OwnThread[]; cut: number } {
  const byAt = (a: GithubReviewComment, b: GithubReviewComment) => String(b.created_at).localeCompare(String(a.created_at));
  const mine = comments.filter((c) => !c.in_reply_to_id && String(c.user?.login).toLowerCase() === login.toLowerCase()).sort(byAt);
  const threads = mine.slice(0, maxThreads).map((c) => {
    const replies = comments.filter((r) => r.in_reply_to_id === c.id).sort(byAt);
    return {
      id: c.id, path: c.path, line: c.line ?? c.original_line ?? null, commit: String(c.original_commit_id ?? c.commit_id), at: c.created_at, outdated: c.line == null, body: c.body ?? '',
      replies: replies.slice(0, maxReplies).reverse().map((r) => ({ author: r.user?.login ?? 'unknown', at: r.created_at, body: r.body ?? '' })),
      repliesCut: Math.max(0, replies.length - maxReplies),
    };
  });
  return { threads, cut: mine.length - threads.length };
}

const MAX_REVIEW_PAGES = 30;
const MAX_COMMENT_PAGES = 10;

async function allPages<T>(app: GithubApp, owner: string, repo: string, path: string, maxPages: number): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = ((await app.asInstallation(owner, repo, 'GET', `${path}per_page=100&page=${page}`)).json ?? []) as T[];
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

// Every page, since the list is oldest first and the newest review is the one that counts. shortcut: 3,000 reviews unless maxPages says more.
export const allReviews = (app: GithubApp, owner: string, repo: string, base: string, maxPages = MAX_REVIEW_PAGES) => allPages<GithubReview>(app, owner, repo, `${base}/reviews?`, maxPages);

const MAX_CHECK_PAGES = 10;

/** Reads every check run for a commit across pages; refuses past 1,000 rather than judging on a partial CI result. */
export async function allCheckRuns(app: GithubApp, owner: string, repo: string, sha: string): Promise<Array<{ name?: string; status?: string; conclusion?: string | null }>> {
  const runs: Array<{ name?: string; status?: string; conclusion?: string | null }> = [];
  for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
    const res = await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`);
    const batch = ((res.json as { check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null }> } | undefined)?.check_runs) ?? [];
    runs.push(...batch);
    if (batch.length < 100) return runs;
  }
  throw new Error(`more than ${MAX_CHECK_PAGES * 100} check runs on ${sha}; refusing to review against a partial CI result`);
}

// Newest first, so the page cap drops the oldest. shortcut: 1,000 comments; a reply whose thread start is older is not shown.
const reviewComments = (app: GithubApp, owner: string, repo: string, base: string) => allPages<GithubReviewComment>(app, owner, repo, `${base}/comments?sort=created&direction=desc&`, MAX_COMMENT_PAGES);

export async function reviewFeedback(app: GithubApp, owner: string, repo: string, number: number, headSha: string): Promise<ReviewFeedback> {
  const found: ReviewFeedback = { reviews: openReviews(await allReviews(app, owner, repo, `/repos/${owner}/${repo}/pulls/${number}`), headSha), comments: [] };
  let resolvedIds = new Set<number>();
  try {
    const res = await openComments(app, owner, repo, number);
    found.comments = res.comments;
    resolvedIds = res.resolvedIds;
  } catch (err) {
    found.commentsError = (err as Error).message.slice(0, 200);
  }
  try {
    const login = `${await app.slug()}[bot]`;
    found.botLogin = login;
    const { threads, cut } = ownThreads(await reviewComments(app, owner, repo, `/repos/${owner}/${repo}/pulls/${number}`), login);
    Object.assign(found, { ownThreads: threads.map((t) => (resolvedIds.has(t.id) ? { ...t, resolved: true } : t)), ownThreadsCut: cut });
  } catch (err) {
    found.ownThreadsError = (err as Error).message.slice(0, 200);
  }
  return found;
}

const BUDGET = 6_000;
const EACH = 1_500;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)} [cut ${s.length - n} chars]` : s);

// Items in order until the budget runs out, each clipped; the rest are counted, not dropped silently.
function fit(items: string[], budget: number, each = EACH, what = 'review items'): string[] {
  const shown: string[] = [];
  let used = 0;
  for (const item of items) {
    const text = clip(item, each);
    if (used + text.length > budget) break;
    shown.push(text);
    used += text.length;
  }
  return [...shown, ...(shown.length < items.length ? [`(${items.length - shown.length} more ${what} cut to fit the size budget; read them on the pull request)`] : [])];
}

function formatFeedbackItems(reviews: ReviewFeedback['reviews'], comments: ReviewFeedback['comments']): string[] {
  return [
    ...reviews.map((r) => `- ${r.author} ${r.state} on ${r.commit.slice(0, 7)} (${r.current ? 'current head' : 'an older head'})${r.body.trim() ? `:\n${r.body.trim()}` : ''}`),
    ...comments.map((c) => `- ${c.author} on ${c.path}${c.line ? `:${c.line}` : ''}:\n${c.body.trim()}`),
  ];
}

/** The feedback as text for the implementer, within a total character budget. */
export function renderFeedback(f: ReviewFeedback | undefined, budget = BUDGET): string {
  if (!f) return '';
  const lines = fit(formatFeedbackItems(f.reviews, f.comments), budget);
  if (f.commentsError) lines.push(`(inline review comments could not be read: ${f.commentsError})`);
  return lines.length ? `Open review feedback:\n${lines.join('\n')}` : '';
}

const OWN_BUDGET = 12_000;
const OTHER_BUDGET = 4_000;
const indent = (s: string) => s.trim().split('\n').map((l) => `  ${l}`).join('\n');
const sameAuthor = (a: string, b?: string) => Boolean(b && a.toLowerCase() === b.toLowerCase());

function renderThread(t: OwnThread): string {
  const where = `${t.path}${t.line ? `:${t.line}` : ''}`;
  const state = t.resolved ? 'resolved on GitHub' : t.outdated ? 'the commented code has changed since' : 'the commented line is unchanged in the current diff';
  const replies = t.replies.map((r) => `- reply by ${r.author} at ${r.at}:\n${indent(r.body)}`);
  if (t.repliesCut) replies.unshift(`- (${t.repliesCut} older replies not shown)`);
  return [`### ${where}, commented on ${t.commit.slice(0, 8)} at ${t.at}; ${state}`, t.body.trim(), ...(replies.length ? replies : ['- no replies'])].join('\n');
}

/** The reviewer's own earlier inline comments and their replies, for a re-review; empty on a first review. */
export function renderOwnThreads(f: ReviewFeedback | undefined, budget = OWN_BUDGET): string {
  if (f?.ownThreadsError) return `(your earlier inline comments could not be read: ${f.ownThreadsError})`;
  if (!f?.ownThreads?.length) return '';
  const cut = f.ownThreadsCut ? [`(${f.ownThreadsCut} older comments of yours not shown)`] : [];
  const head = `Your earlier inline comments on this pull request, newest first: up to ${MAX_OWN_THREADS}, each with its newest ${MAX_THREAD_REPLIES} replies.`;
  return [head, ...fit(f.ownThreads.map(renderThread), budget, 3_000, 'of your comments'), ...cut].join('\n\n');
}

/** Other reviewers' open reviews and unresolved inline comments, excluding the app's own threads already shown separately. */
export function renderOtherFeedback(f: ReviewFeedback | undefined, budget = OTHER_BUDGET): string {
  if (!f) return '';
  const ownKeys = new Set((f.ownThreads ?? []).map((t) => `${t.path}|${t.body.trim()}`));
  const reviews = f.reviews.filter((r) => !sameAuthor(r.author, f.botLogin) && !r.body.includes('<!-- quack-delivery:'));
  const comments = f.comments.filter((c) => !sameAuthor(c.author, f.botLogin) && !ownKeys.has(`${c.path}|${c.body.trim()}`));
  const lines = fit(formatFeedbackItems(reviews, comments), budget);
  if (f.commentsError) lines.push(`(other reviewers' inline comments could not be read: ${f.commentsError})`);
  return lines.length ? `Other reviewers' open feedback:\n${lines.join('\n')}` : '';
}
