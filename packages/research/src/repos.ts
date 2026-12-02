import { isAbsolute, relative, sep } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import type { Root } from 'mdast';
import type { RecordedSession } from '@quack/sdk';
import { nodes, parse } from './markdown.ts';

/** A citation's resolved target inside a cloned repository under workspace `repos/<owner>/<repo>/...`. */
export type RepoRef = { id: string; path: string; owner: string; repo: string; filePath: string };

/** Verified cloned-repo file text carried into judge evidence, bounded per file and in total. */
export type RepoSource = { id: string; path: string; text: string; truncated?: boolean };

export const MAX_REPO_FILE_CHARS = 16_000;
export const MAX_TOTAL_REPO_CHARS = 128_000;
// Worst-case UTF-8 expansion is 3 bytes per UTF-16 unit, so 4*chars+4 guarantees a full decoded prefix.
const MAX_REPO_FILE_BYTES = MAX_REPO_FILE_CHARS * 4 + 4;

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

/** Every unique syntactically valid cloned-repo file referenced in a parsed report tree, in report order (code excluded). */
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

function boundText(raw: string, remaining: number): { text: string; truncated: boolean } | undefined {
  // Reject binary files containing NUL bytes in the inspected prefix.
  if (raw.slice(0, MAX_REPO_FILE_CHARS).includes('\0')) return undefined;
  const cap = Math.min(MAX_REPO_FILE_CHARS, Math.max(0, remaining));
  return { text: raw.slice(0, cap), truncated: raw.length > cap };
}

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

async function readBinaryPrefix(api: ToolExecutionApi, path: string, ctx: Context): Promise<string | undefined> {
  const opened = await api.env!.openBinaryReader!(path, undefined, ctx);
  if (!opened.ok) return undefined;
  try {
    const info = await opened.value.info(ctx);
    if (!info.ok || info.value.kind !== 'file') return undefined;
    const chunks: Uint8Array[] = [];
    let offset = 0;
    while (offset < MAX_REPO_FILE_BYTES) {
      const chunk = await opened.value.read(offset, MAX_REPO_FILE_BYTES - offset, ctx);
      if (!chunk.ok) return undefined;
      if (!chunk.value.length) break;
      chunks.push(chunk.value);
      offset += chunk.value.length;
    }
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.concat(chunks));
  } finally {
    await opened.value.close(ctx);
  }
}

async function collectRepoSources(refs: RepoRef[], readRaw: (ref: RepoRef) => Promise<string | undefined>): Promise<RepoSource[]> {
  const out: RepoSource[] = [];
  let remaining = MAX_TOTAL_REPO_CHARS;
  for (const ref of refs) {
    const raw = await readRaw(ref);
    if (raw === undefined) continue;
    const bounded = boundText(raw, remaining);
    if (!bounded) continue;
    remaining -= bounded.text.length;
    out.push({ id: ref.id, path: ref.path, text: bounded.text, ...(bounded.truncated && { truncated: true }) });
  }
  return out;
}

/** Verifies and reads bounded text for each cloned-repo file referenced by a live report, enforcing workspace and repo containment. */
export async function liveRepoSources(api: ToolExecutionApi, report: string, ctx: Context): Promise<RepoSource[]> {
  const refs = citedRepoRefs(report);
  if (!refs.length || !api.env) return [];
  return collectRepoSources(refs, async (ref) => {
    if (!(await isContainedInRepo(api, ref, ctx))) return undefined;
    if (typeof api.env!.openBinaryReader === 'function') return readBinaryPrefix(api, ref.path, ctx);
    const read = await api.env!.readTextFile(ref.path, ctx);
    return read.ok ? read.value : undefined;
  });
}

/** Rebuilds the same verified cloned-repo evidence from a recorded session's workspace reader at `sealedAt`. */
export async function recordedRepoSources(session: RecordedSession, report: string, sealedAt?: number): Promise<RepoSource[]> {
  const refs = citedRepoRefs(report);
  if (!refs.length) return [];
  if (!session.readFile) throw new Error('the recording has no workspace reader to verify cited repo files');
  const read = session.readFile as (path: string, at?: number) => Promise<string | undefined>;
  return collectRepoSources(refs, (ref) => read(ref.path, sealedAt));
}
