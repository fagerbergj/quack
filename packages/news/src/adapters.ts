import { request as httpsRequest, type RequestOptions } from 'node:https';
import { publicLookup } from '@quack/sdk';
import type {
  DockerTagsSourceConfig, GitReleasesSourceConfig, HuggingFaceSourceConfig,
  RawCandidate, RssSourceConfig, SourceConfig, SourceKind,
} from './types.ts';
import { validatePublicHttpsUrl } from './validate.ts';
import { parseFeedXml } from './xml.ts';

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const HF_SORT_MAP: Record<string, string> = { last_modified: 'lastModified', downloads: 'downloads', likes: 'likes', created_at: 'createdAt' };

export type AdapterOptions = { fetch?: typeof fetch; githubToken?: string; hfToken?: string; now?: () => number };

export class AdapterError extends Error {
  readonly code: string;
  constructor(code: string, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.code = code;
  }
}

/** Matches simple glob patterns (* and ?) case-insensitively. */
export const matchGlob = (pattern: string, value: string): boolean =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i').test(value);

const matchesTag = (tag: string, pattern?: string) => Boolean(tag && (!pattern || matchGlob(pattern, tag)));

/** Performs one HTTPS GET with connect-time `publicLookup` SSRF enforcement and bounded body size. */
function publicHttpsFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
  const reqOpts: RequestOptions = {
    method: init?.method ?? 'GET', headers,
    lookup: publicLookup() as unknown as RequestOptions['lookup'],
    signal: init?.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  };
  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(target, reqOpts, (res) => {
      if (Number(res.headers['content-length'] ?? 0) > MAX_BODY_BYTES) return void res.destroy(new Error('response body too large'));
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) return void res.destroy(new Error('response body too large'));
        chunks.push(chunk);
      });
      res.on('end', () => {
        const outHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') outHeaders.set(k, v);
          else if (Array.isArray(v)) outHeaders.set(k, v.join(', '));
        }
        const status = res.statusCode ?? 502;
        resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage ?? '', headers: outHeaders }));
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

async function safeFetch(startUrl: string, init: RequestInit, doFetch: typeof fetch): Promise<Response> {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const err = validatePublicHttpsUrl(current, 'url');
    if (err) throw new AdapterError(hop > 0 ? 'redirect_blocked' : (err.code ?? 'invalid_url'), err.message);
    let res: Response;
    try { res = await doFetch(current, { ...init, redirect: 'manual' }); } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      throw new AdapterError(/non-public address/i.test(msg) ? 'source_url_private' : 'network_error', msg, cause);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new AdapterError('http_redirect', `HTTP ${res.status} without Location`);
      current = new URL(loc, current).href;
      continue;
    }
    if (!res.ok) throw new AdapterError(`http_${res.status}`, `HTTP ${res.status} ${res.statusText || ''}`.trim());
    return res;
  }
  throw new AdapterError('too_many_redirects', `exceeded ${MAX_REDIRECTS} redirects`);
}

async function fetchJsonArray<T>(url: string, headers: Record<string, string>, doFetch: typeof fetch): Promise<T[]> {
  const rows = (await (await safeFetch(url, { headers }, doFetch)).json()) as unknown;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

async function fetchRss(cfg: RssSourceConfig, doFetch: typeof fetch): Promise<RawCandidate[]> {
  const res = await safeFetch(cfg.url, { headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' } }, doFetch);
  try { return parseFeedXml(await res.text(), cfg.feedFormat ?? 'auto', cfg.maxItemsPerPoll ?? 100); } catch (cause) {
    throw new AdapterError('parse_error', cause instanceof Error ? cause.message : 'failed to parse feed XML', cause);
  }
}

type HfModelRow = { id?: string; modelId?: string; author?: string; lastModified?: string; createdAt?: string; downloads?: number; likes?: number; tags?: string[]; siblings?: Array<{ rfilename?: string }> };
type HfCollectionRow = { slug?: string; title?: string; description?: string; lastUpdated?: string; owner?: { name?: string }; items?: Array<{ id?: string; type?: string }> };

async function hfMatchFiles(row: HfModelRow, cfg: HuggingFaceSourceConfig, headers: Record<string, string>, doFetch: typeof fetch): Promise<string[] | undefined> {
  if (!cfg.fileExtension && !cfg.filePattern) return [];
  const sibs = (row.siblings ?? []).map((s) => s.rfilename ?? '').filter(Boolean);
  const files = sibs.length ? sibs : await fetchJsonArray<{ path?: string }>(`https://huggingface.co/api/models/${row.id ?? row.modelId ?? ''}/tree/main`, headers, doFetch).then((rs) => rs.map((r) => r.path ?? '').filter(Boolean), () => []);
  const lowExt = cfg.fileExtension ? (cfg.fileExtension.startsWith('.') ? cfg.fileExtension.toLowerCase() : `.${cfg.fileExtension.toLowerCase()}`) : undefined;
  const matched = files.filter((f) => (!lowExt || f.toLowerCase().endsWith(lowExt)) && (!cfg.filePattern || matchGlob(cfg.filePattern, f)));
  return matched.length ? matched : undefined;
}

async function hfRowToCandidate(row: HfModelRow, cfg: HuggingFaceSourceConfig, headers: Record<string, string>, doFetch: typeof fetch): Promise<RawCandidate | undefined> {
  const id = row.id ?? row.modelId;
  if (!id) return undefined;
  const matchedFiles = await hfMatchFiles(row, cfg, headers, doFetch);
  if (!matchedFiles) return undefined;
  const publishedAt = row.lastModified ?? row.createdAt ?? null;
  const stats = [
    row.downloads !== undefined && `${row.downloads} downloads`,
    row.likes !== undefined && `${row.likes} likes`,
    matchedFiles.length && `Files: ${matchedFiles.slice(0, 4).join(', ')}`,
  ].filter(Boolean);
  return {
    sourceItemId: `${id}@${publishedAt ?? 'latest'}`, title: matchedFiles.length ? `${id} (${matchedFiles[0]})` : id,
    url: `https://huggingface.co/${id}`, canonicalUrl: `https://huggingface.co/${id}`,
    summary: stats.join(' · ') || null, author: row.author ?? (id.includes('/') ? id.split('/')[0]! : null),
    version: publishedAt, publishedAt, tags: Array.isArray(row.tags) ? row.tags.slice(0, 8) : undefined,
  };
}

async function fetchHfCollections(cfg: HuggingFaceSourceConfig, headers: Record<string, string>, doFetch: typeof fetch): Promise<RawCandidate[]> {
  const qs = new URLSearchParams({ limit: String(cfg.limit ?? 50), ...(cfg.author && { owner: cfg.author }), ...(cfg.search && { q: cfg.search }) });
  const rows = await fetchJsonArray<HfCollectionRow>(`https://huggingface.co/api/collections?${qs}`, headers, doFetch);
  return rows.flatMap((col) => {
    if (!col.slug || !col.title) return [];
    const updated = col.lastUpdated ?? null;
    const url = `https://huggingface.co/collections/${col.slug}`;
    return [{
      sourceItemId: `collection:${col.slug}@${updated ?? 'latest'}`, title: col.title, url, canonicalUrl: url,
      summary: [col.description?.trim() ?? '', Array.isArray(col.items) ? `${col.items.length} items` : ''].filter(Boolean).join(' · ') || null,
      author: col.owner?.name ?? col.slug.split('/')[0] ?? null, version: updated, publishedAt: updated,
    }];
  });
}

function hfModelsQuery(cfg: HuggingFaceSourceConfig): URLSearchParams {
  const author = cfg.queryType === 'authors' ? (cfg.author ?? cfg.search) : cfg.author;
  const search = cfg.queryType === 'authors' && !cfg.author ? undefined : cfg.search;
  return new URLSearchParams({
    sort: HF_SORT_MAP[cfg.sort ?? 'last_modified'] ?? 'lastModified', direction: '-1', limit: String(cfg.limit ?? 50), full: 'true',
    ...(search && { search }), ...(author && { author }),
  });
}

async function fetchHuggingFace(cfg: HuggingFaceSourceConfig, opts: AdapterOptions, doFetch: typeof fetch): Promise<RawCandidate[]> {
  const headers: Record<string, string> = { accept: 'application/json', ...(opts.hfToken && { authorization: `Bearer ${opts.hfToken}` }) };
  if (cfg.queryType === 'collections') return fetchHfCollections(cfg, headers, doFetch);
  const rows = cfg.modelId
    ? [(await (await safeFetch(`https://huggingface.co/api/models/${cfg.modelId}`, { headers }, doFetch)).json()) as HfModelRow]
    : await fetchJsonArray<HfModelRow>(`https://huggingface.co/api/models?${hfModelsQuery(cfg)}`, headers, doFetch);
  const out: RawCandidate[] = [];
  for (const row of rows) { const c = await hfRowToCandidate(row, cfg, headers, doFetch); if (c) out.push(c); }
  return out;
}

type ReleaseRow = { id?: number | string; tag_name?: string; name?: string; body?: string; html_url?: string; prerelease?: boolean; draft?: boolean; published_at?: string; created_at?: string; author?: { login?: string } };
type TagRow = { name?: string; commit?: { sha?: string; created?: string } };

function mapReleaseRow(r: ReleaseRow, cfg: GitReleasesSourceConfig, htmlBase: string): { tag: string; item: RawCandidate } | undefined {
  const tag = r.tag_name ?? r.name ?? '';
  if (r.draft || (!cfg.includePrereleases && r.prerelease) || !matchesTag(tag, cfg.tagPattern)) return undefined;
  const url = r.html_url || `${htmlBase}/releases/tag/${encodeURIComponent(tag)}`;
  return {
    tag,
    item: {
      sourceItemId: `${cfg.provider}:${cfg.owner}/${cfg.repo}:release:${r.id ?? tag}`,
      title: r.name && r.name !== tag ? `${cfg.repo} ${tag} — ${r.name}` : `${cfg.repo} ${tag}`,
      url, canonicalUrl: url, summary: r.body ? r.body.replace(/\s+/g, ' ').trim().slice(0, 1200) : null,
      author: r.author?.login ?? cfg.owner, version: tag, publishedAt: r.published_at ?? r.created_at ?? null,
    },
  };
}

function mapTagRow(t: TagRow, cfg: GitReleasesSourceConfig, htmlBase: string, seenTags: Set<string>): RawCandidate | undefined {
  const name = t.name ?? '';
  if (!name || seenTags.has(name) || !matchesTag(name, cfg.tagPattern)) return undefined;
  const url = `${htmlBase}/releases/tag/${encodeURIComponent(name)}`;
  return {
    sourceItemId: `${cfg.provider}:${cfg.owner}/${cfg.repo}:tag:${name}`, title: `${cfg.repo} ${name}`,
    url, canonicalUrl: url, summary: t.commit?.sha ? `Tag ${name} (${t.commit.sha.slice(0, 7)})` : `Tag ${name}`,
    author: cfg.owner, version: name, publishedAt: t.commit?.created ?? null,
  };
}

async function fetchGitReleases(cfg: GitReleasesSourceConfig, opts: AdapterOptions, doFetch: typeof fetch): Promise<RawCandidate[]> {
  const isCodeberg = cfg.provider === 'codeberg';
  const apiBase = isCodeberg ? `https://codeberg.org/api/v1/repos/${cfg.owner}/${cfg.repo}` : `https://api.github.com/repos/${cfg.owner}/${cfg.repo}`;
  const htmlBase = isCodeberg ? `https://codeberg.org/${cfg.owner}/${cfg.repo}` : `https://github.com/${cfg.owner}/${cfg.repo}`;
  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'quack-news/1.0', ...(!isCodeberg && opts.githubToken && { authorization: `Bearer ${opts.githubToken}` }) };
  const limit = cfg.limit ?? 20;
  const out: RawCandidate[] = [];
  const seenTags = new Set<string>();
  if (cfg.includeReleases !== false) {
    for (const r of await fetchJsonArray<ReleaseRow>(`${apiBase}/releases?per_page=${limit}&limit=${limit}`, headers, doFetch)) {
      const m = mapReleaseRow(r, cfg, htmlBase);
      if (m) { out.push(m.item); seenTags.add(m.tag); }
    }
  }
  if (cfg.includeTags) {
    for (const t of await fetchJsonArray<TagRow>(`${apiBase}/tags?per_page=${limit}&limit=${limit}`, headers, doFetch)) {
      const item = mapTagRow(t, cfg, htmlBase, seenTags);
      if (item) out.push(item);
    }
  }
  return out.slice(0, limit);
}

type DockerHubTag = { name?: string; digest?: string; last_updated?: string; tag_last_pushed?: string; full_size?: number };

async function fetchDockerTags(cfg: DockerTagsSourceConfig, doFetch: typeof fetch): Promise<RawCandidate[]> {
  const limit = cfg.limit ?? 20;
  if (cfg.registry === 'oci') {
    const slash = cfg.repository.indexOf('/');
    const [host, path] = [cfg.repository.slice(0, slash), cfg.repository.slice(slash + 1)];
    const body = (await (await safeFetch(`https://${host}/v2/${path}/tags/list?n=${limit}`, { headers: { accept: 'application/json' } }, doFetch)).json()) as { tags?: string[] };
    return (Array.isArray(body.tags) ? body.tags : []).filter((tag) => matchesTag(tag, cfg.tagPattern)).slice(0, limit).map((tag) => ({
      sourceItemId: `${cfg.repository}:${tag}`, title: `${cfg.repository}:${tag}`, url: `https://${host}/${path}`,
      canonicalUrl: `https://${host}/${path}`, summary: `OCI tag ${tag}`, author: path.split('/')[0] ?? null, version: tag, publishedAt: null,
    }));
  }
  const repo = cfg.repository.includes('/') ? cfg.repository : `library/${cfg.repository}`;
  const body = (await (await safeFetch(`https://hub.docker.com/v2/repositories/${repo}/tags?page_size=${limit}&ordering=last_updated`, { headers: { accept: 'application/json' } }, doFetch)).json()) as { results?: DockerHubTag[] };
  return (Array.isArray(body.results) ? body.results : []).flatMap((r) => {
    const name = r.name ?? '';
    if (!matchesTag(name, cfg.tagPattern)) return [];
    const digest = r.digest ? r.digest.slice(0, 19) : '';
    const url = `https://hub.docker.com/r/${repo}/tags?name=${encodeURIComponent(name)}`;
    return [{
      sourceItemId: cfg.includeDigestChanges !== false && digest ? `${repo}:${name}@${digest}` : `${repo}:${name}`,
      title: `${repo}:${name}`, url, canonicalUrl: url,
      summary: [digest && `Digest ${digest}`, r.full_size && `${Math.round(r.full_size / 1_048_576)} MB`].filter(Boolean).join(' · ') || null,
      author: repo.split('/')[0] ?? null, version: name, publishedAt: r.last_updated ?? r.tag_last_pushed ?? null,
    }];
  }).slice(0, limit);
}

/** Fetches normalized candidates from a validated source configuration using connect-time SSRF-checked HTTPS by default. */
export async function fetchSourceCandidates(kind: SourceKind, config: SourceConfig, opts: AdapterOptions = {}): Promise<RawCandidate[]> {
  const doFetch = opts.fetch ?? publicHttpsFetch;
  if (kind === 'rss') return fetchRss(config as RssSourceConfig, doFetch);
  if (kind === 'huggingface') return fetchHuggingFace(config as HuggingFaceSourceConfig, opts, doFetch);
  if (kind === 'git_releases') return fetchGitReleases(config as GitReleasesSourceConfig, opts, doFetch);
  return fetchDockerTags(config as DockerTagsSourceConfig, doFetch);
}
