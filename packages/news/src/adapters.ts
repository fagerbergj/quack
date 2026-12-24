import { parseFeedXml } from './xml.ts';
import { validatePublicHttpsUrl } from './validate.ts';
import type {
  DockerTagsSourceConfig,
  GitReleasesSourceConfig,
  HuggingFaceSourceConfig,
  RawCandidate,
  RssSourceConfig,
  SourceConfig,
  SourceKind,
} from './types.ts';

export type AdapterOptions = {
  fetch: typeof fetch;
  githubToken?: string;
  hfToken?: string;
  now?: () => number;
};

export class AdapterError extends Error {
  readonly code: string;
  constructor(code: string, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.code = code;
  }
}

/** Matches simple glob patterns (* and ?) case-insensitively. */
export function matchGlob(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

async function safeFetch(url: string, init: RequestInit, doFetch: typeof fetch): Promise<Response> {
  const err = validatePublicHttpsUrl(url, 'url');
  if (err) throw new AdapterError(err.code ?? 'invalid_url', err.message);
  let res: Response;
  try {
    res = await doFetch(url, { ...init, redirect: 'manual' });
  } catch (cause) {
    throw new AdapterError('network_error', cause instanceof Error ? cause.message : String(cause), cause);
  }
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location');
    if (!loc) throw new AdapterError('http_redirect', `HTTP ${res.status} without Location`);
    const nextUrl = new URL(loc, url).href;
    const nextErr = validatePublicHttpsUrl(nextUrl, 'url');
    if (nextErr) throw new AdapterError('redirect_blocked', `redirect target rejected: ${nextErr.message}`);
    res = await doFetch(nextUrl, { ...init, redirect: 'error' }).catch((cause) => {
      throw new AdapterError('network_error', cause instanceof Error ? cause.message : String(cause), cause);
    });
  }
  if (!res.ok) throw new AdapterError(`http_${res.status}`, `HTTP ${res.status} ${res.statusText || ''}`.trim());
  return res;
}

async function fetchRss(cfg: RssSourceConfig, opts: AdapterOptions): Promise<RawCandidate[]> {
  const res = await safeFetch(cfg.url, { headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' } }, opts.fetch);
  const text = await res.text();
  try {
    return parseFeedXml(text, cfg.feedFormat ?? 'auto', cfg.maxItemsPerPoll ?? 100);
  } catch (cause) {
    throw new AdapterError('parse_error', cause instanceof Error ? cause.message : 'failed to parse feed XML', cause);
  }
}

type HfModelRow = {
  id?: string;
  modelId?: string;
  author?: string;
  lastModified?: string;
  createdAt?: string;
  downloads?: number;
  likes?: number;
  tags?: string[];
  siblings?: Array<{ rfilename?: string }>;
};

const HF_SORT_MAP: Record<string, string> = {
  last_modified: 'lastModified',
  downloads: 'downloads',
  likes: 'likes',
  created_at: 'createdAt',
};

function matchesFileFilter(files: string[], ext?: string, pattern?: string): string[] {
  const lowExt = ext ? (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`) : undefined;
  return files.filter((f) => {
    const extOk = !lowExt || f.toLowerCase().endsWith(lowExt);
    const patOk = !pattern || matchGlob(pattern, f);
    return extOk && patOk;
  });
}

async function fetchHfTree(id: string, headers: Record<string, string>, doFetch: typeof fetch): Promise<string[]> {
  try {
    const res = await safeFetch(`https://huggingface.co/api/models/${id}/tree/main`, { headers }, doFetch);
    const rows = (await res.json()) as Array<{ path?: string }>;
    return Array.isArray(rows) ? rows.map((r) => r.path ?? '').filter(Boolean) : [];
  } catch {
    return [];
  }
}

async function hfMatchFiles(row: HfModelRow, cfg: HuggingFaceSourceConfig, headers: Record<string, string>, doFetch: typeof fetch): Promise<string[] | undefined> {
  if (!cfg.fileExtension && !cfg.filePattern) return [];
  const sibs = (row.siblings ?? []).map((s) => s.rfilename ?? '').filter(Boolean);
  const files = sibs.length ? sibs : await fetchHfTree(row.id ?? row.modelId ?? '', headers, doFetch);
  const matched = matchesFileFilter(files, cfg.fileExtension, cfg.filePattern);
  return matched.length ? matched : undefined;
}

async function hfRowToCandidate(
  row: HfModelRow,
  cfg: HuggingFaceSourceConfig,
  headers: Record<string, string>,
  doFetch: typeof fetch,
): Promise<RawCandidate | undefined> {
  const id = row.id ?? row.modelId;
  if (!id) return undefined;
  const matchedFiles = await hfMatchFiles(row, cfg, headers, doFetch);
  if (!matchedFiles) return undefined;
  const author = row.author ?? (id.includes('/') ? id.split('/')[0]! : null);
  const publishedAt = row.lastModified ?? row.createdAt ?? null;
  const stats = [
    row.downloads !== undefined ? `${row.downloads} downloads` : '',
    row.likes !== undefined ? `${row.likes} likes` : '',
    matchedFiles.length ? `Files: ${matchedFiles.slice(0, 4).join(', ')}` : '',
  ].filter(Boolean);
  return {
    sourceItemId: `${id}@${publishedAt ?? 'latest'}`,
    title: matchedFiles.length ? `${id} (${matchedFiles[0]})` : id,
    url: `https://huggingface.co/${id}`,
    canonicalUrl: `https://huggingface.co/${id}`,
    summary: stats.join(' · ') || null,
    author,
    version: publishedAt,
    publishedAt,
    tags: Array.isArray(row.tags) ? row.tags.slice(0, 8) : undefined,
  };
}

async function fetchHuggingFace(cfg: HuggingFaceSourceConfig, opts: AdapterOptions): Promise<RawCandidate[]> {
  const headers: Record<string, string> = { accept: 'application/json', ...(opts.hfToken && { authorization: `Bearer ${opts.hfToken}` }) };
  let rows: HfModelRow[];
  if (cfg.modelId) {
    const res = await safeFetch(`https://huggingface.co/api/models/${cfg.modelId}`, { headers }, opts.fetch);
    rows = [(await res.json()) as HfModelRow];
  } else {
    const qs = new URLSearchParams({
      sort: HF_SORT_MAP[cfg.sort ?? 'last_modified'] ?? 'lastModified',
      direction: '-1',
      limit: String(cfg.limit ?? 50),
      full: 'true',
      ...(cfg.search && { search: cfg.search }),
      ...(cfg.author && { author: cfg.author }),
    });
    const res = await safeFetch(`https://huggingface.co/api/models?${qs}`, { headers }, opts.fetch);
    const body = (await res.json()) as unknown;
    rows = Array.isArray(body) ? (body as HfModelRow[]) : [];
  }
  const out: RawCandidate[] = [];
  for (const row of rows) {
    const c = await hfRowToCandidate(row, cfg, headers, opts.fetch);
    if (c) out.push(c);
  }
  return out;
}

type ReleaseRow = {
  id?: number | string;
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  prerelease?: boolean;
  draft?: boolean;
  published_at?: string;
  created_at?: string;
  author?: { login?: string };
};

type TagRow = { name?: string; commit?: { sha?: string; created?: string } };

function matchesTag(tag: string, pattern?: string): boolean {
  return Boolean(tag && (!pattern || matchGlob(pattern, tag)));
}

function releaseToCandidate(r: ReleaseRow, cfg: GitReleasesSourceConfig, baseHtml: string): RawCandidate | undefined {
  if (r.draft || (!cfg.includePrereleases && r.prerelease)) return undefined;
  const tag = r.tag_name ?? r.name ?? '';
  if (!matchesTag(tag, cfg.tagPattern)) return undefined;
  const url = r.html_url || `${baseHtml}/releases/tag/${encodeURIComponent(tag)}`;
  const summary = r.body ? r.body.replace(/\s+/g, ' ').trim().slice(0, 1200) : null;
  return {
    sourceItemId: `${cfg.provider}:${cfg.owner}/${cfg.repo}:release:${r.id ?? tag}`,
    title: r.name && r.name !== tag ? `${cfg.repo} ${tag} — ${r.name}` : `${cfg.repo} ${tag}`,
    url,
    canonicalUrl: url,
    summary,
    author: r.author?.login ?? cfg.owner,
    version: tag,
    publishedAt: r.published_at ?? r.created_at ?? null,
  };
}

function tagToCandidate(t: TagRow, cfg: GitReleasesSourceConfig, baseHtml: string): RawCandidate | undefined {
  const name = t.name ?? '';
  if (!matchesTag(name, cfg.tagPattern)) return undefined;
  const url = `${baseHtml}/releases/tag/${encodeURIComponent(name)}`;
  return {
    sourceItemId: `${cfg.provider}:${cfg.owner}/${cfg.repo}:tag:${name}`,
    title: `${cfg.repo} ${name}`,
    url,
    canonicalUrl: url,
    summary: t.commit?.sha ? `Tag ${name} (${t.commit.sha.slice(0, 7)})` : `Tag ${name}`,
    author: cfg.owner,
    version: name,
    publishedAt: t.commit?.created ?? null,
  };
}

async function fetchJsonArray<T>(url: string, headers: Record<string, string>, doFetch: typeof fetch): Promise<T[]> {
  const res = await safeFetch(url, { headers }, doFetch);
  const rows = (await res.json()) as unknown;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

async function fetchGitReleases(cfg: GitReleasesSourceConfig, opts: AdapterOptions): Promise<RawCandidate[]> {
  const isCodeberg = cfg.provider === 'codeberg';
  const apiBase = isCodeberg
    ? `https://codeberg.org/api/v1/repos/${cfg.owner}/${cfg.repo}`
    : `https://api.github.com/repos/${cfg.owner}/${cfg.repo}`;
  const htmlBase = isCodeberg ? `https://codeberg.org/${cfg.owner}/${cfg.repo}` : `https://github.com/${cfg.owner}/${cfg.repo}`;
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': 'quack-news/1.0',
    ...(!isCodeberg && opts.githubToken && { authorization: `Bearer ${opts.githubToken}` }),
  };
  const limit = cfg.limit ?? 20;
  const out: RawCandidate[] = [];
  const seenTags = new Set<string>();
  if (cfg.includeReleases !== false) {
    const rows = await fetchJsonArray<ReleaseRow>(`${apiBase}/releases?per_page=${limit}&limit=${limit}`, headers, opts.fetch);
    for (const r of rows) {
      const c = releaseToCandidate(r, cfg, htmlBase);
      if (c) { out.push(c); if (c.version) seenTags.add(c.version); }
    }
  }
  if (cfg.includeTags) {
    const rows = await fetchJsonArray<TagRow>(`${apiBase}/tags?per_page=${limit}&limit=${limit}`, headers, opts.fetch);
    for (const t of rows) {
      const c = t.name && !seenTags.has(t.name) ? tagToCandidate(t, cfg, htmlBase) : undefined;
      if (c) out.push(c);
    }
  }
  return out.slice(0, limit);
}

type DockerHubTag = { name?: string; digest?: string; last_updated?: string; tag_last_pushed?: string; full_size?: number };

function dockerHubRowToCandidate(r: DockerHubTag, repo: string, cfg: DockerTagsSourceConfig): RawCandidate | undefined {
  const name = r.name ?? '';
  if (!matchesTag(name, cfg.tagPattern)) return undefined;
  const digest = r.digest ? r.digest.slice(0, 19) : '';
  const itemId = cfg.includeDigestChanges !== false && digest ? `${repo}:${name}@${digest}` : `${repo}:${name}`;
  const url = `https://hub.docker.com/r/${repo}/tags?name=${encodeURIComponent(name)}`;
  const summary = [digest ? `Digest ${digest}` : '', r.full_size ? `${Math.round(r.full_size / 1_048_576)} MB` : ''].filter(Boolean).join(' · ') || null;
  return {
    sourceItemId: itemId,
    title: `${repo}:${name}`,
    url,
    canonicalUrl: url,
    summary,
    author: repo.split('/')[0] ?? null,
    version: name,
    publishedAt: r.last_updated ?? r.tag_last_pushed ?? null,
  };
}

async function fetchDockerHub(cfg: DockerTagsSourceConfig, opts: AdapterOptions): Promise<RawCandidate[]> {
  const repo = cfg.repository.includes('/') ? cfg.repository : `library/${cfg.repository}`;
  const limit = cfg.limit ?? 20;
  const url = `https://hub.docker.com/v2/repositories/${repo}/tags?page_size=${limit}&ordering=last_updated`;
  const res = await safeFetch(url, { headers: { accept: 'application/json' } }, opts.fetch);
  const body = (await res.json()) as { results?: DockerHubTag[] };
  const rows = Array.isArray(body.results) ? body.results : [];
  return rows.map((r) => dockerHubRowToCandidate(r, repo, cfg)).filter((c): c is RawCandidate => Boolean(c)).slice(0, limit);
}

async function fetchOciTags(cfg: DockerTagsSourceConfig, opts: AdapterOptions): Promise<RawCandidate[]> {
  const slash = cfg.repository.indexOf('/');
  const host = cfg.repository.slice(0, slash);
  const path = cfg.repository.slice(slash + 1);
  const limit = cfg.limit ?? 20;
  const res = await safeFetch(`https://${host}/v2/${path}/tags/list?n=${limit}`, { headers: { accept: 'application/json' } }, opts.fetch);
  const body = (await res.json()) as { tags?: string[] };
  const tags = Array.isArray(body.tags) ? body.tags : [];
  const out: RawCandidate[] = [];
  for (const tag of tags) {
    if (cfg.tagPattern && !matchGlob(cfg.tagPattern, tag)) continue;
    out.push({
      sourceItemId: `${cfg.repository}:${tag}`,
      title: `${cfg.repository}:${tag}`,
      url: `https://${host}/${path}`,
      canonicalUrl: `https://${host}/${path}`,
      summary: `OCI tag ${tag}`,
      author: path.split('/')[0] ?? null,
      version: tag,
      publishedAt: null,
    });
  }
  return out.slice(0, limit);
}

/** Fetches normalized candidates from a validated source configuration using the injected fetch seam. */
export async function fetchSourceCandidates(kind: SourceKind, config: SourceConfig, opts: AdapterOptions): Promise<RawCandidate[]> {
  if (kind === 'rss') return fetchRss(config as RssSourceConfig, opts);
  if (kind === 'huggingface') return fetchHuggingFace(config as HuggingFaceSourceConfig, opts);
  if (kind === 'git_releases') return fetchGitReleases(config as GitReleasesSourceConfig, opts);
  const d = config as DockerTagsSourceConfig;
  return d.registry === 'oci' ? fetchOciTags(d, opts) : fetchDockerHub(d, opts);
}
