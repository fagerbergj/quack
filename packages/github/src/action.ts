import { obj, str } from '@earendil-works/pi-schema';
import { appEndpoint, submitToSession, type Action, type ActionContext, type TrustLevel } from '@quack/sdk';

const params = obj({ url: str({ description: 'The pull request URL, https://github.com/owner/repo/pull/N' }) }, { open: true });

function parse(url: string): { owner: string; repo: string; number: string } {
  const u = new URL(url);
  const m = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(u.pathname);
  if (u.hostname.toLowerCase() !== 'github.com' || !m) throw new Error(`not a github.com pull request URL: ${url}`);
  return { owner: m[1], repo: m[2], number: m[3] };
}

// Fail closed to public when repo visibility cannot be read, so a public PR never runs with private extensions.
async function resolveTrust(owner: string, repo: string, number: string, ctx: ActionContext): Promise<TrustLevel> {
  let ep: { url: string; token: string };
  try { ep = appEndpoint('github'); } catch { return 'public'; }
  const res = await ctx.fetch(`${ep.url}/pulls/${owner}/${repo}/${number}/head`, { headers: { authorization: `Bearer ${ep.token}` } }).catch(() => undefined);
  if (!res?.ok) return 'public';
  const body = (await res.json().catch(() => ({}))) as { private?: unknown };
  return body.private === true ? 'private' : 'public';
}

/** Starts the reviewer as the review label does, under the same session key, so a label later joins this session instead of opening another. */
export const reviewPullRequest: Action<typeof params> = {
  name: 'review_pull_request',
  summary: 'Review a GitHub pull request with the code reviewer',
  params,
  async start({ url }, ctx) {
    const { owner, repo, number } = parse(url);
    const session = `github:${owner}/${repo}#${number}`;
    const title = `Review ${owner}/${repo}#${number}`;
    const trust = await resolveTrust(owner, repo, number, ctx);
    const res = await submitToSession(ctx.distributorUrl, {
      key: session, agent: 'quack', trust, title, requestId: `home-review:${session}`,
      input: `Load the pr-review skill and review pull request ${owner}/${repo}#${number} (requested from home).\nURL: ${url}`,
    }, ctx.fetch);
    if (!res.ok) throw new Error(`the distributor refused the review: HTTP ${res.status}`);
    return { session, title };
  },
};
