import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GithubApp } from './app.ts';
import type { MergeabilitySnapshot, MergeabilityTransition } from './mergeability.ts';

/** A subset of GitHub's pull request object, with its names and types: https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request */
export type Pull = { number: number; state: 'open' | 'closed'; merged: boolean; merged_at: string | null; closed_at: string | null; html_url: string; title: string };
/** GitHub's `pull_request` webhook event, cut to what the badges use: https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request */
export type PullEvent = { action: string; repository: { full_name: string }; pull_request: Pull };
type MirroredEntry = Pull & { checked: number; mergeability?: MergeabilitySnapshot };
type Entry = Partial<Pull> & { checked: number; mergeability?: MergeabilitySnapshot };

const OPEN_TTL_MS = 10 * 60_000;
const KEEP_FINAL_MS = 30 * 24 * 3600_000;
const FIELDS = ['number', 'state', 'merged', 'merged_at', 'closed_at', 'html_url', 'title'] as const;

/** GET /repos/{owner}/{repo}/pulls/{pull_number}, in GitHub's characters for owner and repo names. */
export const MIRROR_PATH = /^\/repos\/([\w.-]+)\/([\w.-]+)\/pulls\/(\d+)$/;

const keyOf = (fullName: string, number: number) => `${fullName.toLowerCase()}#${number}`;

type PullLike = { number: number; state?: string; merged?: boolean; merged_at?: string | null; closed_at?: string | null; html_url: string; title: string };

/** The mirrored subset of a GitHub pull request, from the REST response or a webhook payload. */
export const pullOf = (pr: PullLike): Pull => ({
  number: pr.number, state: pr.state === 'closed' ? 'closed' : 'open', merged: pr.merged === true,
  merged_at: pr.merged_at ?? null, closed_at: pr.closed_at ?? null, html_url: pr.html_url, title: pr.title,
});

// GitHub's own action names: a state change is closed or reopened, any other change to the subset is an edit.
function actionFor(before: MirroredEntry | undefined, after: Pull): string {
  if (before?.state === after.state) return 'edited';
  if (after.state === 'closed') return 'closed';
  return before ? 'reopened' : 'opened';
}

const hasPull = (e: Entry | undefined): e is MirroredEntry => Boolean(e?.html_url);

/** PRs as GitHub last reported them, kept across restarts when given a file; closed is final, open is re-read after a TTL. Every change is published to `subscribe`rs. */
export function pullStates(file?: string, now: () => number = Date.now) {
  let entries: { [key: string]: Entry } = {};
  try {
    if (file) entries = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // First run or an unreadable file: PRs are re-read lazily.
  }
  const listeners = new Set<(e: PullEvent) => void>();
  const save = () => {
    // A dropped closed entry is read again if a page still asks.
    for (const [k, e] of Object.entries(entries)) if (e.state !== undefined && e.state !== 'open' && now() - e.checked > KEEP_FINAL_MS) delete entries[k];
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(entries));
    renameSync(`${file}.tmp`, file);
  };
  // An entry from before the mirror lacks html_url, so it is read again.
  const fresh = (e: Entry | undefined): e is MirroredEntry => hasPull(e) && (e.state !== 'open' || now() - e.checked < OPEN_TTL_MS);

  /** The one write path: webhooks and re-reads both land here, so no change skips the event. */
  function write(fullName: string, pull: Pull, action?: string) {
    const key = keyOf(fullName, pull.number);
    const before = entries[key];
    const mergeability = pull.state === 'closed' ? undefined : before?.mergeability;
    entries[key] = { ...pull, checked: now(), ...(mergeability && { mergeability }) };
    save();
    const mirrored = hasPull(before) ? before : undefined;
    if (mirrored && FIELDS.every((f) => mirrored[f] === pull[f])) return;
    const event = { action: action ?? actionFor(mirrored, pull), repository: { full_name: fullName }, pull_request: pull };
    for (const listener of listeners) listener(event);
  }

  /** Persists the latest emitted mergeability snapshot and reports whether this snapshot is a new transition. */
  function recordMergeability(fullName: string, number: number, next: MergeabilitySnapshot): MergeabilityTransition {
    const key = keyOf(fullName, number);
    const existing = entries[key];
    const prev = existing?.mergeability;
    const changed = !prev || next.state !== prev.state || next.headSha !== prev.headSha || (next.state === 'conflicting' && next.baseSha !== prev.baseSha);
    if (!changed) return { changed: false, previousState: prev.state };
    entries[key] = existing ? { ...existing, mergeability: next } : { checked: now(), mergeability: next };
    save();
    return { changed: true, previousState: prev?.state ?? '' };
  }

  return {
    write,
    recordMergeability,
    /** The PR, from the store while fresh, else from GitHub; undefined when GitHub has no such PR. Throws NoInstallation or GithubError. */
    async read(app: GithubApp, owner: string, repo: string, number: number): Promise<Pull | undefined> {
      const e = entries[keyOf(`${owner}/${repo}`, number)];
      if (fresh(e)) return pullOf(e);
      const pr = (await app.asInstallation(owner, repo, 'GET', `/repos/${owner}/${repo}/pulls/${number}`)).json as (PullLike & { base?: { repo?: { full_name?: string } } }) | undefined;
      if (!pr) return undefined;
      const pull = pullOf(pr);
      write(pr.base?.repo?.full_name ?? `${owner}/${repo}`, pull);
      return pull;
    },
    /** The stored copy and its age in seconds since GitHub last answered for it; undefined when none or from before the mirror. */
    stored(owner: string, repo: string, number: number): { pull: Pull; age: number } | undefined {
      const e = entries[keyOf(`${owner}/${repo}`, number)];
      return hasPull(e) ? { pull: pullOf(e), age: Math.floor((now() - e.checked) / 1000) } : undefined;
    },
    subscribe(listener: (e: PullEvent) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
