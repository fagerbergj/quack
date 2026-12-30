import type { CodeResult } from '@quack/judge';
import type { Root } from 'mdast';
import { nodes, parse } from './markdown.ts';
import { parseGitHubBlobUrl, parseRepoId, parseRepoLink } from './repos.ts';

/** What the session retrieved by the time the report was sealed: each fetch's source id, final URL and the URL asked for, every search hit's URL, and any verified cloned-repo files. */
export type FetchLog = {
  fetched: Array<{ id: string; url: string; asked?: string }>;
  found: string[];
  repos?: Array<{ id: string; path: string }>;
  noWorkspace?: true;
};

// Query keys that track a visit or a session and never pick the page.
const TRACKING = /^(utm_\w+|fbclid|gclid|gclsrc|dclid|msclkid|yclid|igshid|mc_cid|mc_eid|_ga|_gl|_hsenc|_hsmi|ref|ref_src|ref_url|spm|amp|sessionid|session_id|sid|phpsessid|jsessionid)$/i;

const decoded = (path: string) => {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
};

/** One key per page: scheme, www/m/amp host prefix, fragment, tracking keys, key order, a trailing slash, index.html and an /amp suffix are dropped;
 *  the path and every other query key still tell pages apart. Undefined for anything but an http(s) URL. */
export function pageKey(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  const host = u.hostname.replace(/^(www|m|mobile|amp)\./, '') + (u.port ? `:${u.port}` : '');
  const path = decoded(u.pathname.replace(/;jsessionid=[^/]*/i, '')).replace(/\/(index\.html?|amp)?\/?$/i, '');
  const query = [...u.searchParams].filter(([k]) => !TRACKING.test(k)).sort(([a, x], [b, y]) => a.localeCompare(b) || x.localeCompare(y));
  return `${host}${path}${query.length ? `?${new URLSearchParams(query)}` : ''}`;
}

/** The http(s) links of a report in order, each once: inline, reference definitions and bare URLs; code is quoted material, not a link. */
export const linksOf = (report: string) => refsOf(parse(report)).links;

const URI_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

// Marks are read off the same tree as links, so one in any code, an indented block included, cites nothing.
function refsOf(tree: Root) {
  const all = [...nodes(tree)];
  const urls = all.flatMap((n) => (n.type === 'link' || n.type === 'definition' ? [n.url] : []));
  const ids = all.flatMap((n) => (n.type === 'text' ? [...n.value.matchAll(/\[(s\d+)\]/g)].map((m) => m[1]) : []));
  const repoMarks = all.flatMap((n) => (n.type === 'text' ? [...n.value.matchAll(/\[repo:([^\]\s]+)\]/g)].map((m) => m[1]) : []));
  return {
    links: [...new Set(urls.filter((u) => /^https?:/i.test(u)))],
    ids: [...new Set(ids)],
    repoMarks: [...new Set(repoMarks)],
    repoLinks: [...new Set(urls.filter((u) => !u.startsWith('#') && !URI_SCHEME.test(u)))],
    fileLinks: [...new Set(urls.filter((u) => /^file:/i.test(u)))],
  };
}

const shared = (a: string, b: string) => {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i;
};

/** The retrieved URL on the same host sharing the longest start with the link's key, so the writer sees which page it nearly was. */
function nearest(key: string, known: Map<string, string>): string | undefined {
  const host = key.split(/[/?]/, 1)[0];
  const same = [...known].filter(([k]) => k.split(/[/?]/, 1)[0] === host);
  return same.sort(([a], [b]) => shared(b, key) - shared(a, key))[0]?.[1];
}

function retrieved(log: FetchLog): Map<string, string> {
  const known = new Map<string, string>();
  for (const f of log.fetched) for (const u of [f.url, f.asked ?? f.url]) known.set(pageKey(u) ?? u, f.url);
  for (const u of log.found) if (!known.has(pageKey(u) ?? u)) known.set(pageKey(u) ?? u, u);
  return known;
}

const unverifiedRepo = (label: string, path: string, noWorkspace: boolean, missing: string) =>
  noWorkspace ? `${label} could not be verified: recording has no workspace reader to verify cited repo file: ${path}` : missing;

function webLinkProblem(u: string, known: Map<string, string>, verifiedRepos: Set<string>, noWorkspace: boolean): { text: string; repo?: true } | undefined {
  const key = pageKey(u) ?? u;
  if (known.has(key)) return undefined;
  const gh = parseGitHubBlobUrl(u);
  if (gh) {
    if (verifiedRepos.has(gh.path)) return undefined;
    return { text: unverifiedRepo(u, gh.path, noWorkspace, `${u} was neither fetched, found, nor present in cloned repo at ${gh.path}`), repo: true };
  }
  const near = nearest(key, known);
  return { text: `${u} was neither fetched nor in a search result${near ? ` (the nearest page this session retrieved is ${near})` : ''}` };
}

function repoMarkProblem(raw: string, verifiedRepos: Set<string>, noWorkspace: boolean): string | undefined {
  const ref = parseRepoId(raw);
  if (!ref) return `[repo:${raw}] is not a valid cloned repo path (expected [repo:<owner>/<repo>/<path>])`;
  if (verifiedRepos.has(ref.path)) return undefined;
  return unverifiedRepo(`[repo:${raw}]`, ref.path, noWorkspace, `[repo:${raw}] does not exist in the workspace at ${ref.path}`);
}

function repoLinkProblem(u: string, verifiedRepos: Set<string>, noWorkspace: boolean): string | undefined {
  const ref = parseRepoLink(u);
  if (!ref) return `${u} is not a valid cloned repo link (expected repos/<owner>/<repo>/<path>)`;
  if (verifiedRepos.has(ref.path)) return undefined;
  return unverifiedRepo(u, ref.path, noWorkspace, `${u} does not exist in the workspace at ${ref.path}`);
}

/** Every link names a page this session fetched, found or cloned under repos/, every [sN] a fetch it made, and every repo citation a verified workspace file. */
export function linksRetrieved(report: string, log: FetchLog): CodeResult {
  const known = retrieved(log);
  const returned = new Set(log.fetched.map((f) => f.id));
  const verifiedRepos = new Set((log.repos ?? []).map((r) => r.path));
  const noWorkspace = !!log.noWorkspace;
  const { links, ids, repoMarks, repoLinks, fileLinks } = refsOf(parse(report));
  const linkProblems = links.flatMap((u) => { const p = webLinkProblem(u, known, verifiedRepos, noWorkspace); return p ? [p] : []; });
  const idProblems = ids.filter((id) => !returned.has(id)).map((id) => `[${id}] is no source id returned by web_fetch or browser_fetch`);
  const repoProblems = [
    ...repoMarks.flatMap((raw) => { const p = repoMarkProblem(raw, verifiedRepos, noWorkspace); return p ? [p] : []; }),
    ...repoLinks.flatMap((u) => { const p = repoLinkProblem(u, verifiedRepos, noWorkspace); return p ? [p] : []; }),
    ...fileLinks.map((u) => `${u} is a local file URL; cite cloned repo files as [repo:<owner>/<repo>/<path>] or repos/<owner>/<repo>/<path>`),
  ];
  const notes = [...linkProblems.map((p) => p.text), ...idProblems, ...repoProblems];
  const total = links.length + ids.length + repoMarks.length + repoLinks.length + fileLinks.length;
  if (!notes.length) return { met: 1 };
  const hasRepoProblem = repoProblems.length > 0 || linkProblems.some((p) => p.repo);
  const fix = hasRepoProblem
    ? 'Fetch each web page you link with web_fetch or browser_fetch, clone the repository into repos/<owner>/<repo> and verify the file path, or drop the link.'
    : 'Fetch each page you link with web_fetch or browser_fetch, or drop the link.';
  return { met: (total - notes.length) / total, detail: `${notes.join('; ')}. ${fix}` };
}
