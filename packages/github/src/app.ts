import { createSign } from 'node:crypto';
import { limiter } from '@quack/judge';

export type AppConfig = {
  appId: string; privateKey: string; apiUrl?: string;
  /** Per request, body included; default 30 s. */
  timeoutMs?: number;
  /** Requests in flight at once; GitHub's secondary limits punish bursts. Default 4. */
  maxConcurrent?: number;
  /** Waits out a rate limit; tests inject a fake. */
  sleep?: (ms: number) => Promise<void>;
};

const TOKEN_SKEW_MS = 60_000;
const TIMEOUT_MS = 30_000;
const MAX_CONCURRENT = 4;
const RATE_ATTEMPTS = 3;
// A longer wait is handed back to the caller as a 503 with Retry-After rather than held open.
const MAX_RATE_WAIT_MS = 60_000;
const SECONDARY_WAIT_MS = 60_000;
const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');

export class NoInstallation extends Error {}

/** A non-2xx GitHub response, with its status so callers can tell a refusal from an outage. */
export class GithubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** GitHub's rate limit outlasted the bounded retry; `retryAfterMs` is how long GitHub asked to wait. */
export class RateLimited extends GithubError {
  readonly retryAfterMs: number;
  constructor(status: number, retryAfterMs: number, message: string) {
    super(status, message);
    this.retryAfterMs = retryAfterMs;
  }
}

// Primary limit: 403/429 with x-ratelimit-remaining 0 until x-ratelimit-reset. Secondary: Retry-After, or a "rate limit" message and a minute's wait.
function rateLimitWait(res: Response, text: string, now: number): number | undefined {
  if (res.status !== 403 && res.status !== 429) return undefined;
  const after = res.headers.get('retry-after');
  if (after !== null && Number.isFinite(Number(after))) return Number(after) * 1000;
  const reset = Number(res.headers.get('x-ratelimit-reset') ?? NaN);
  if (res.headers.get('x-ratelimit-remaining') === '0') return Number.isFinite(reset) ? Math.max(0, reset * 1000 - now) : SECONDARY_WAIT_MS;
  return res.status === 429 || /rate limit/i.test(text) ? SECONDARY_WAIT_MS : undefined;
}

export type InstalledRepo = {
  fullName: string;
  owner: string;
  repo: string;
  defaultBranch: string;
  language: string | null;
  archived: boolean;
  fork: boolean;
  private: boolean;
  pushedAt: string | null;
};

type Reply = { status: number; json: unknown; link: string };

const MAX_INSTALLATION_PAGES = 5;
const MAX_REPO_PAGES = 10;
const DEFAULT_MAX_PAGES = 5;
const NEXT_LINK_RE = /<([^>]+)>;\s*rel="next"/i;

function nextPagePath(link: string | undefined): string | undefined {
  const href = link ? NEXT_LINK_RE.exec(link)?.[1] : undefined;
  if (!href) return undefined;
  const u = new URL(href, 'https://api.github.com');
  return `${u.pathname}${u.search}`;
}

async function walkPages(
  initialPath: string,
  maxPages: number,
  fetchPage: (path: string) => Promise<Reply>,
  onPage: (res: Reply) => boolean | void,
): Promise<{ truncated: boolean }> {
  let next: string | undefined = initialPath;
  for (let page = 0; page < maxPages && next; page++) {
    const res = await fetchPage(next);
    const keepGoing = onPage(res);
    next = nextPagePath(res.link);
    if (keepGoing === false) return { truncated: false };
  }
  return { truncated: Boolean(next) };
}

type RawRepo = {
  full_name?: unknown;
  name?: unknown;
  owner?: { login?: unknown } | null;
  default_branch?: unknown;
  language?: unknown;
  archived?: unknown;
  fork?: unknown;
  private?: unknown;
  pushed_at?: unknown;
};

const optStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function parseInstalledRepo(raw: unknown): InstalledRepo | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as RawRepo;
  const owner = optStr(r.owner?.login) ?? '';
  const repo = optStr(r.name) ?? '';
  if (!owner || !repo) return undefined;
  return {
    fullName: optStr(r.full_name) || `${owner}/${repo}`,
    owner,
    repo,
    defaultBranch: optStr(r.default_branch) || 'main',
    language: optStr(r.language),
    archived: r.archived === true,
    fork: r.fork === true,
    private: r.private === true,
    pushedAt: optStr(r.pushed_at),
  };
}

function comparePushedDesc(a: InstalledRepo, b: InstalledRepo): number {
  const ta = a.pushedAt ? Date.parse(a.pushedAt) : NaN;
  const tb = b.pushedAt ? Date.parse(b.pushedAt) : NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
  if (Number.isFinite(ta) !== Number.isFinite(tb)) return Number.isFinite(ta) ? -1 : 1;
  return a.fullName.localeCompare(b.fullName);
}

// A GitHub App client: RS256 JWT for the app, then a cached installation token per repo, as v0 does.
export function githubApp(config: AppConfig, fetchImpl: typeof fetch = fetch) {
  const api = (config.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const installs = new Map<string, number>();
  const tokens = new Map<number, { token: string; expires: number }>();

  function appJwt(): string {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: config.appId }));
    const signature = createSign('RSA-SHA256').update(`${head}.${body}`).sign(config.privateKey);
    return `${head}.${body}.${b64url(signature)}`;
  }

  const slot = limiter(config.maxConcurrent ?? MAX_CONCURRENT);
  const sleep = config.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // One attempt; a rate-limited answer comes back as its wait, so the retry sleeps outside the concurrency slot.
  async function attempt(method: string, path: string, auth: string, body?: unknown): Promise<Reply | { wait: number; error: RateLimited }> {
    try {
      const res = await fetchImpl(api + path, {
        method,
        // GraphQL has its own version scheme; the REST version header is not one it accepts.
        headers: { authorization: auth, accept: 'application/vnd.github+json', ...(path === '/graphql' ? {} : { 'x-github-api-version': '2022-11-28' }), 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(config.timeoutMs ?? TIMEOUT_MS),
      });
      if (res.status === 404) return { status: 404, json: undefined, link: '' };
      if (res.ok) return { status: res.status, json: await res.json(), link: res.headers.get('link') ?? '' };
      const text = await res.text();
      const message = `github ${method} ${path}: ${res.status} ${text.slice(0, 300)}`;
      const wait = rateLimitWait(res, text, Date.now());
      if (wait === undefined) throw new GithubError(res.status, message);
      return { wait, error: new RateLimited(res.status, wait, message) };
    } catch (err) {
      if (err instanceof GithubError) throw err;
      // A timeout or a dropped connection is an outage, which callers answer as a bad gateway.
      throw new GithubError(502, `github ${method} ${path}: ${(err as Error).name === 'TimeoutError' ? 'timed out' : (err as Error).message}`);
    }
  }

  async function call(method: string, path: string, auth: string, body?: unknown): Promise<Reply> {
    for (let n = 1; ; n++) {
      const r = await slot(() => attempt(method, path, auth, body));
      if (!('wait' in r)) return r;
      if (n >= RATE_ATTEMPTS || r.wait > MAX_RATE_WAIT_MS) throw r.error;
      await sleep(r.wait);
    }
  }

  async function installationFor(owner: string, repo: string): Promise<number> {
    const key = `${owner}/${repo}`.toLowerCase();
    const known = installs.get(key);
    if (known) return known;
    const { status, json } = await call('GET', `/repos/${owner}/${repo}/installation`, `Bearer ${appJwt()}`);
    if (status === 404) throw new NoInstallation(`the app is not installed on ${owner}/${repo}`);
    const id = (json as { id: number }).id;
    installs.set(key, id);
    return id;
  }

  async function tokenForInstallation(id: number): Promise<string> {
    const cached = tokens.get(id);
    if (cached && Date.now() < cached.expires - TOKEN_SKEW_MS) return cached.token;
    const json = (await call('POST', `/app/installations/${id}/access_tokens`, `Bearer ${appJwt()}`)).json as { token?: string; expires_at?: string } | undefined;
    if (!json?.token) throw new Error(`installation ${id} returned no token`);
    tokens.set(id, { token: json.token, expires: Date.parse(json.expires_at ?? '') });
    return json.token;
  }

  async function tokenFor(owner: string, repo: string): Promise<string> {
    return tokenForInstallation(await installationFor(owner, repo));
  }

  async function listInstallationIds(): Promise<number[]> {
    const ids: number[] = [];
    await walkPages('/app/installations?per_page=100', MAX_INSTALLATION_PAGES, (p) => call('GET', p, `Bearer ${appJwt()}`), (res) => {
      if (!Array.isArray(res.json)) return;
      for (const inst of res.json as Array<{ id?: unknown }>) {
        if (typeof inst?.id === 'number') ids.push(inst.id);
      }
    });
    return ids;
  }

  async function collectReposForInstallation(id: number, byName: Map<string, InstalledRepo>): Promise<void> {
    const token = await tokenForInstallation(id);
    await walkPages('/installation/repositories?per_page=100', MAX_REPO_PAGES, (p) => call('GET', p, `token ${token}`), (res) => {
      const list = (res.json as { repositories?: unknown } | undefined)?.repositories;
      if (!Array.isArray(list)) return;
      for (const item of list) {
        const parsed = parseInstalledRepo(item);
        if (parsed && !parsed.archived && !parsed.fork) byName.set(parsed.fullName.toLowerCase(), parsed);
      }
    });
  }

  async function listInstallationRepos(): Promise<InstalledRepo[]> {
    const byName = new Map<string, InstalledRepo>();
    const ids = await listInstallationIds();
    let succeeded = 0;
    let lastError: unknown;
    for (const id of ids) {
      try {
        await collectReposForInstallation(id, byName);
        succeeded++;
      } catch (err) {
        lastError = err;
        console.warn(`github: could not list repositories for installation ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (ids.length > 0 && succeeded === 0) throw lastError;
    return [...byName.values()].sort(comparePushedDesc);
  }

  // Minted for one repository with contents: write only, and cached apart from tokenFor's: a session's token can never serve the service or another repository.
  const scoped = new Map<string, { token: string; expiresAt: string; expires: number }>();
  async function credentialFor(owner: string, repo: string): Promise<{ token: string; expiresAt: string }> {
    const id = await installationFor(owner, repo);
    const key = `${id}/${owner}/${repo}`.toLowerCase();
    const cached = scoped.get(key);
    if (cached && Date.now() < cached.expires - TOKEN_SKEW_MS) return cached;
    const json = (await call('POST', `/app/installations/${id}/access_tokens`, `Bearer ${appJwt()}`, { repositories: [repo], permissions: { contents: 'write' } })).json as { token?: string; expires_at?: string } | undefined;
    if (!json?.token) throw new Error(`installation ${id} returned no token`);
    const minted = { token: String(json.token), expiresAt: String(json.expires_at), expires: Date.parse(json.expires_at ?? '') };
    scoped.set(key, minted);
    return minted;
  }

  let slugPromise: Promise<string> | undefined;
  // The app's own handle: users mention the bot as @<slug>, and its comments are authored by <slug>[bot].
  const slug = () => (slugPromise ??= call('GET', '/app', `Bearer ${appJwt()}`).then((r) => String((r.json as { slug?: string } | undefined)?.slug)).catch((err) => { slugPromise = undefined; throw err; }));

  return {
    tokenFor,
    credentialFor,
    slug,
    listInstallationRepos,
    /** Calls the REST API as the app itself (JWT), for endpoints such as webhook deliveries. */
    async asApp(method: string, path: string) {
      return call(method, path, `Bearer ${appJwt()}`);
    },
    /** Calls the REST API as the installation that covers owner/repo. */
    async asInstallation(owner: string, repo: string, method: string, path: string, body?: unknown) {
      return call(method, path, `token ${await tokenFor(owner, repo)}`, body);
    },
  };
}

export type GithubApp = ReturnType<typeof githubApp>;

type OpenPull = { number: number; title: string; headRef: string; url: string };

function parseOpenPull(raw: unknown): OpenPull | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const p = raw as { number?: unknown; title?: unknown; head?: { ref?: unknown } | null; html_url?: unknown };
  if (typeof p.number !== 'number') return undefined;
  return {
    number: p.number,
    title: optStr(p.title) ?? '',
    headRef: optStr(p.head?.ref) ?? '',
    url: optStr(p.html_url) ?? '',
  };
}

/** Fetches a paginated GitHub REST list endpoint via `Link` `rel="next"` up to `maxPages`, with optional early stop via `onPage`. */
export async function pagedGet<T>(
  app: GithubApp,
  owner: string,
  repo: string,
  initialPath: string,
  opts?: { maxPages?: number; onPage?: (items: T[]) => boolean | void },
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  const { truncated } = await walkPages(
    initialPath,
    opts?.maxPages ?? DEFAULT_MAX_PAGES,
    (path) => app.asInstallation(owner, repo, 'GET', path),
    (res) => {
      if (!Array.isArray(res.json)) return;
      const pageItems = res.json as T[];
      if (opts?.onPage) return opts.onPage(pageItems);
      items.push(...pageItems);
    },
  );
  return { items, truncated };
}

/** Lists open pull requests for a repository via `Link` header pagination up to a bounded page cap, stopping early when `stopWhen` matches. */
export async function listOpenPulls(
  app: GithubApp,
  owner: string,
  repo: string,
  stopWhen?: (pull: OpenPull) => boolean,
): Promise<OpenPull[]> {
  const pulls: OpenPull[] = [];
  await pagedGet<unknown>(app, owner, repo, `/repos/${owner}/${repo}/pulls?state=open&per_page=100`, {
    onPage: (page) => {
      for (const raw of page) {
        const pull = parseOpenPull(raw);
        if (!pull) continue;
        pulls.push(pull);
        if (stopWhen?.(pull)) return false;
      }
    },
  });
  return pulls;
}
