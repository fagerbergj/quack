import type { MergedSourceRef, Mute, StagedCandidate } from './types.ts';

export type CandidateGroup = {
  primary: StagedCandidate;
  mergedFrom: MergedSourceRef[];
  candidateIds: string[];
};

export type FilterTarget = {
  title: string;
  summary?: string | null;
  author?: string | null;
  sourceIds?: string[];
};

const SEMVER_RE = /\bv?(\d+\.\d+(?:\.\d+)?(?:-[0-9a-z.-]+)?)\b/i;

function normalizeVersion(raw: string | null | undefined, title: string): string | undefined {
  const m = SEMVER_RE.exec(raw || '') ?? SEMVER_RE.exec(title);
  return m ? m[1]!.toLowerCase() : undefined;
}

function projectKey(c: StagedCandidate): string | undefined {
  const ver = normalizeVersion(c.version, c.title);
  if (!ver) return undefined;
  const fromUrl = /\/([^/?#]+?)(?:\/releases|\/tags|$)/i.exec(c.url)?.[1];
  const fromTitle = c.title.toLowerCase().replace(/[^a-z0-9/_-]+/g, ' ').trim().split(/\s+/)[0];
  const base = (fromTitle?.includes('/') ? fromTitle.split('/').at(-1) : fromTitle) || fromUrl;
  const clean = base?.toLowerCase().replace(/:.*$/, '').replace(/[^a-z0-9_-]/g, '');
  return clean && clean.length >= 2 ? `${clean}@${ver}` : undefined;
}

const toRef = (c: StagedCandidate): MergedSourceRef => ({
  sourceId: c.sourceId,
  sourceItemId: c.sourceItemId,
  url: c.url,
  sourceName: c.sourceName,
  sourceKind: c.sourceKind,
});

/** Collapses overlapping announcements across sources (same canonical URL or same project+version) into single groups. */
export function mergeCandidateGroups(candidates: StagedCandidate[]): CandidateGroup[] {
  const groups: CandidateGroup[] = [];
  const byKey = new Map<string, CandidateGroup>();
  for (const c of candidates) {
    const urlKey = (c.canonicalUrl || c.url).replace(/\/+$/, '').toLowerCase();
    const pKey = projectKey(c);
    const existing = byKey.get(urlKey) ?? (pKey ? byKey.get(pKey) : undefined);
    if (existing) {
      if (!existing.mergedFrom.some((m) => m.sourceId === c.sourceId && m.url === c.url)) {
        existing.mergedFrom.push(toRef(c));
      }
      existing.candidateIds.push(c.id);
      // Prefer git_releases or rss over docker_tags as primary display item.
      if (existing.primary.sourceKind === 'docker_tags' && c.sourceKind !== 'docker_tags') existing.primary = c;
    } else {
      const g: CandidateGroup = { primary: c, mergedFrom: [toRef(c)], candidateIds: [c.id] };
      groups.push(g);
      byKey.set(urlKey, g);
      if (pKey) byKey.set(pKey, g);
    }
  }
  return groups;
}

/** Projects a merged candidate group into the minimal text/source shape checked against mutes and exclusions. */
export function groupFilterTarget(group: CandidateGroup): FilterTarget {
  return {
    title: group.primary.title,
    summary: group.primary.summary ?? null,
    author: group.primary.author ?? null,
    sourceIds: group.mergedFrom.map((r) => r.sourceId),
  };
}

function matchMute(m: Mute, hay: string, author: string, sourceIds: string[]): string | undefined {
  if (m.scope === 'source' && m.sourceId && sourceIds.length > 0 && sourceIds.every((id) => id === m.sourceId)) {
    return `Muted source (${m.reason ?? m.sourceId})`;
  }
  const val = m.value?.toLowerCase();
  if (!val) return undefined;
  if (m.scope === 'author' && author.includes(val)) return `Muted author "${m.value}"`;
  if ((m.scope === 'keyword' || m.scope === 'topic') && hay.includes(val)) return `Muted ${m.scope} "${m.value}"`;
  return undefined;
}

/** Returns a deterministic mute reason when any active source, author, keyword, or topic mute matches the target. */
export function muteReason(target: FilterTarget, mutes: Mute[]): string | undefined {
  const hay = `${target.title} ${target.summary ?? ''} ${target.author ?? ''}`.toLowerCase();
  const author = (target.author ?? '').toLowerCase();
  const sourceIds = target.sourceIds ?? [];
  for (const m of mutes) {
    const hit = matchMute(m, hay, author, sourceIds);
    if (hit) return hit;
  }
  return undefined;
}

/** Returns a deterministic exclusion reason when every significant token of a profile exclusion appears in title/summary. */
export function exclusionReason(target: FilterTarget, exclusions: string[]): string | undefined {
  const hay = `${target.title} ${target.summary ?? ''}`.toLowerCase();
  for (const ex of exclusions) {
    const tokens = ex.toLowerCase().split(/\W+/).filter((t) => t.length >= 4);
    if (tokens.length > 0 && tokens.every((t) => hay.includes(t))) return `Excluded by rule "${ex}"`;
  }
  return undefined;
}

/** Evaluates deterministic mutes and profile exclusions together, returning the first blocking reason if any. */
export function preFilterReason(target: FilterTarget, mutes: Mute[], exclusions: string[]): string | undefined {
  return muteReason(target, mutes) ?? exclusionReason(target, exclusions);
}
