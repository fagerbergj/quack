import { isAbsolute, relative, sep } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import type { Root } from 'mdast';
import type { RecordedSession } from '@quack/sdk';
import { nodes, parse } from './markdown.ts';

/** A citation's resolved target inside a cloned repository under workspace `repos/<owner>/<repo>/...`. */
export type RepoRef = { id: string; path: string; owner: string; repo: string; filePath: string };

/** A cloned-repo file verified to exist as a readable text file under workspace `repos/<owner>/<repo>/...`. */
export type VerifiedRepo = { id: string; path: string };

const BINARY_SNIFF_BYTES = 8_192;
const OWNER_OR_REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const LINE_SUFFIX = /(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/;
const UNSAFE_RAW_PATH = /(?:^|\/)\.\.?(?:\/|$)|[\\\0]|%(?:2e|2f|5c|00)/i;
const REPO_MARK = /\[repo:([^\]\s]+)\]/g;

function safeSegments(parts: string[], decode: boolean): string[] | undefined {
  if (!parts.length) return undefined;
  const out: string[] = [];
  for (const raw of parts) {
    let seg = raw;
    if (decode) {
      try { seg = decodeURIComponent(raw); } catch { return undefined; }
    }
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git' || /[\\/\0]/.test(seg)) return undefined;
    out.push(seg);
  }
  return out;
}

function makeRepoRef(owner: string | undefined, repo: string | undefined, parts: string[], decode = false): RepoRef | undefined {
  if (!owner || !repo || !OWNER_OR_REPO.test(owner) || !OWNER_OR_REPO.test(repo)) return undefined;
  const segs = safeSegments(parts, decode);
  if (!segs) return undefined;
  const filePath = segs.join('/');
  return { id: `repo:${owner}/${repo}/${filePath}`, path: `repos/${owner}/${repo}/${filePath}`, owner, repo, filePath };
}

/** Parses `[repo:<owner>/<repo>/<path>]`'s inner value (with optional `:line` or `#L...` suffix) into a safe RepoRef. */
export function parseRepoId(raw: string): RepoRef | undefined {
  const stripped = raw.replace(LINE_SUFFIX, '');
  if (/[?#\\]|\0/.test(stripped)) return undefined;
  const [owner, repo, ...rest] = stripped.split('/');
  return makeRepoRef(owner, repo, rest, false);
}

/** Parses a workspace-relative `repos/<owner>/<repo>/<path>` Markdown link (with optional `#...` fragment) into a safe RepoRef. */
export function parseRepoLink(rawUrl: string): RepoRef | undefined {
  const noFrag = rawUrl.trim().split('#', 1)[0];
  if (noFrag.includes('?')) return undefined;
  const clean = noFrag.replace(/^\.\//, '');
  if (!clean.startsWith('repos/') || UNSAFE_RAW_PATH.test(clean)) return undefined;
  const [owner, repo, ...rest] = clean.slice('repos/'.length).split('/');
  return makeRepoRef(owner, repo, rest, true);
}

/** Parses a `https://github.com/<owner>/<repo>/blob/<ref>/<path>` URL into its local `repos/<owner>/<repo>/<path>` RepoRef. */
export function parseGitHubBlobUrl(rawUrl: string): RepoRef | undefined {
  const trimmed = rawUrl.trim();
  const rawPath = trimmed.replace(/^https?:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0];
  if (UNSAFE_RAW_PATH.test(rawPath)) return undefined;
  let u: URL;
  try { u = new URL(trimmed); } catch { return undefined; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  const host = u.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return undefined;
  const [owner, repo, kind, ref, ...rest] = u.pathname.slice(1).split('/');
  if (kind !== 'blob' || !ref || ref === '.' || ref === '..') return undefined;
  return makeRepoRef(owner, repo, rest, true);
}

function repoRefsInTree(tree: Root): RepoRef[] {
  const seen = new Map<string, RepoRef>();
  const add = (ref: RepoRef | undefined) => { if (ref && !seen.has(ref.path)) seen.set(ref.path, ref); };
  for (const n of nodes(tree)) {
    if (n.type === 'link' || n.type === 'definition') add(parseGitHubBlobUrl(n.url) ?? parseRepoLink(n.url));
    else if (n.type === 'text') for (const m of n.value.matchAll(REPO_MARK)) add(parseRepoId(m[1]));
  }
  return [...seen.values()];
}

/** Unique syntactically valid cloned-repo references in a report's own prose/links, outside code fences and inline code. */
export const citedRepoRefs = (report: string): RepoRef[] => repoRefsInTree(parse(report));

const inside = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

async function isContainedInRepo(api: ToolExecutionApi, ref: RepoRef, ctx: Context): Promise<boolean> {
  const canonical = api.env?.canonicalPath;
  if (typeof canonical !== 'function') return true;
  const [root, repoRoot, target] = await Promise.all([
    canonical.call(api.env, '.', ctx),
    canonical.call(api.env, `repos/${ref.owner}/${ref.repo}`, ctx),
    canonical.call(api.env, ref.path, ctx),
  ]);
  if (!root.ok || !repoRoot.ok || !target.ok) return false;
  if (!inside(root.value, repoRoot.value) || !inside(repoRoot.value, target.value)) return false;
  return !relative(repoRoot.value, target.value).split(sep).some((s) => s.toLowerCase() === '.git');
}

async function isTextPrefix(api: ToolExecutionApi, path: string, ctx: Context): Promise<boolean> {
  const opened = await api.env!.openBinaryReader!(path, undefined, ctx);
  if (!opened.ok) return false;
  try {
    const info = await opened.value.info(ctx);
    if (!info.ok || info.value.kind !== 'file') return false;
    let offset = 0;
    while (offset < BINARY_SNIFF_BYTES) {
      const chunk = await opened.value.read(offset, BINARY_SNIFF_BYTES - offset, ctx);
      if (!chunk.ok) return false;
      if (!chunk.value.length) break;
      if (chunk.value.includes(0)) return false;
      offset += chunk.value.length;
    }
    return true;
  } finally {
    await opened.value.close(ctx);
  }
}

async function isReadableTextLive(api: ToolExecutionApi, ref: RepoRef, ctx: Context): Promise<boolean> {
  if (!(await isContainedInRepo(api, ref, ctx))) return false;
  if (typeof api.env!.openBinaryReader === 'function') return isTextPrefix(api, ref.path, ctx);
  const read = await api.env!.readTextFile(ref.path, ctx);
  return read.ok && !read.value.slice(0, BINARY_SNIFF_BYTES).includes('\0');
}

/** Verifies each cloned-repo file referenced by a live report exists as a readable text file strictly inside its repo. */
export async function liveVerifiedRepos(api: ToolExecutionApi, report: string, ctx: Context): Promise<VerifiedRepo[]> {
  const refs = citedRepoRefs(report);
  if (!refs.length || !api.env) return [];
  const out: VerifiedRepo[] = [];
  for (const ref of refs) {
    if (await isReadableTextLive(api, ref, ctx)) out.push({ id: ref.id, path: ref.path });
  }
  return out;
}

/** Rebuilds the verified cloned-repo list from a recorded session at `sealedAt`; flags `noWorkspace` when the recording has no reader. */
export async function recordedVerifiedRepos(
  session: RecordedSession,
  report: string,
  sealedAt?: number,
): Promise<{ repos: VerifiedRepo[]; noWorkspace?: true }> {
  const refs = citedRepoRefs(report);
  if (!refs.length) return { repos: [] };
  if (!session.readFile) return { repos: [], noWorkspace: true };
  const read = session.readFile as (path: string, at?: number) => Promise<string | undefined>;
  const repos: VerifiedRepo[] = [];
  for (const ref of refs) {
    const raw = await read(ref.path, sealedAt);
    if (raw !== undefined && !raw.slice(0, BINARY_SNIFF_BYTES).includes('\0')) repos.push({ id: ref.id, path: ref.path });
  }
  return { repos };
}
