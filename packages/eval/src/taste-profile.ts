import { randomUUID } from 'node:crypto';
import { createAsyncJobManager, isPlainObject, notFound, unprocessable } from '@quack/sdk';
import { scoreFromPreference } from './bradley-terry.ts';
import { encodeCursor, type PageQuery } from './pagination.ts';
import type { EvalStore, StoredTasteProfileRow } from './store.ts';
import type {
  AbPreference,
  ABVerdictTasteProfile,
  Modality,
  TasteProfile,
  TasteProfileRefreshJob,
  TasteProfileRef,
  TasteProfileScope,
  TasteProfileVersionSummary,
  TasteScopeType,
  TasteTrait,
  TraitModality,
} from './types.ts';

export const DEFAULT_AUTO_REFRESH_THRESHOLD = 10;
const TRAIT_MODALITIES = new Set<TraitModality>(['all', 'ui', 'prose', 'code', 'analysis']);
const IMPORTANCES = new Set<'low' | 'medium' | 'high'>(['low', 'medium', 'high']);
const UPDATE_PROFILE_KEYS = new Set(['scope', 'guidance']);
const UPDATE_TRAIT_KEYS = new Set(['text', 'modalities', 'domains', 'pinned', 'importance']);

export type TasteSynthesisInput = {
  scope: TasteProfileScope;
  currentProfile: StoredTasteProfileRow | undefined;
  humanVotes: AbPreference[];
  preservedTraits: TasteTrait[];
};

export type TasteSynthesisOutput = {
  guidance: string;
  traits: Array<{
    text: string;
    modalities: TraitModality[];
    domains?: string[];
    importance?: 'low' | 'medium' | 'high';
    evidenceVoteIds?: string[];
  }>;
};

export type TasteSynthesizer = (input: TasteSynthesisInput, signal?: AbortSignal) => Promise<TasteSynthesisOutput>;

export type TasteProfileManagerDeps = {
  store: EvalStore;
  now: () => Date;
  synthesize?: TasteSynthesizer;
  autoRefreshThreshold?: number;
};

export type CompiledTasteGuidance = {
  version: number;
  scope: TasteScopeType;
  resolver: ABVerdictTasteProfile['resolver'];
  traitIdsUsed: string[];
  modalitiesUsed: Modality[];
  guidanceText: string;
  traits: TasteTrait[];
};

export function parseScopeQuery(rawScope: string | null, rawSuiteId: string | null): TasteProfileScope {
  const scope = rawScope ?? 'global';
  if (scope !== 'global' && scope !== 'suite') throw unprocessable('scope must be "global" or "suite"', 'validation');
  if (scope === 'global') return { type: 'global', suiteId: null };
  if (!rawSuiteId?.trim()) throw unprocessable('suiteId is required when scope is "suite"', 'validation');
  return { type: 'suite', suiteId: rawSuiteId.trim() };
}

export function parseScopeObject(raw: unknown, defaultGlobal = false): TasteProfileScope {
  if (raw === undefined && defaultGlobal) return { type: 'global', suiteId: null };
  if (!isPlainObject(raw)) throw unprocessable('scope must be an object with type "global" or "suite"', 'validation');
  if (raw.type !== 'global' && raw.type !== 'suite') throw unprocessable('scope.type must be "global" or "suite"', 'validation');
  if (raw.type === 'global') return { type: 'global', suiteId: null };
  if (typeof raw.suiteId !== 'string' || !raw.suiteId.trim()) throw unprocessable('scope.suiteId is required when scope.type is "suite"', 'validation');
  return { type: 'suite', suiteId: raw.suiteId.trim() };
}

function validateModalities(raw: unknown): TraitModality[] {
  if (!Array.isArray(raw) || raw.length === 0) throw unprocessable('modalities must be a non-empty array', 'validation');
  const out: TraitModality[] = [];
  for (const m of raw) {
    if (typeof m !== 'string' || !TRAIT_MODALITIES.has(m as TraitModality)) throw unprocessable('invalid modality value', 'validation');
    if (!out.includes(m as TraitModality)) out.push(m as TraitModality);
  }
  return out;
}

function validateDomains(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((d) => typeof d !== 'string' || !d.trim())) {
    throw unprocessable('domains must be an array of non-empty strings', 'validation');
  }
  return [...new Set((raw as string[]).map((d) => d.trim()))];
}

function validateTraitText(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 500) {
    throw unprocessable('text must be a non-empty string up to 500 characters', 'validation');
  }
  return raw.trim();
}

function humanVotesForScope(store: EvalStore, scope: TasteProfileScope): AbPreference[] {
  if (scope.type === 'global') return store.listPreferences({ source: 'human' });
  const suite = store.getSuite(scope.suiteId!) ?? store.getSuiteByName(scope.suiteId!);
  return store.listPreferences({ datasetId: suite?.datasetId ?? scope.suiteId!, source: 'human' });
}

function countPendingVotes(store: EvalStore, row: StoredTasteProfileRow): number {
  const votes = humanVotesForScope(store, row.scope);
  return row.lastSynthesizedAt ? votes.filter((v) => v.createdAt > row.lastSynthesizedAt!).length : votes.length;
}

function hydrateProfile(store: EvalStore, row: StoredTasteProfileRow): TasteProfile {
  const pendingVoteCount = countPendingVotes(store, row);
  return { ...row, status: pendingVoteCount > 0 ? 'stale' : 'fresh', pendingVoteCount };
}

const scopeKey = (scope: TasteProfileScope): string => (scope.type === 'suite' ? `suite:${scope.suiteId ?? ''}` : 'global');
const isPreservedTrait = (t: TasteTrait): boolean => t.pinned || t.origin === 'manual' || t.origin === 'edited';

function defaultHeuristicSynthesize(input: TasteSynthesisInput): TasteSynthesisOutput {
  const byTag = new Map<string, { count: number; modalities: Set<Modality>; voteIds: string[]; samples: string[] }>();
  for (const v of input.humanVotes) {
    const mod: Modality = v.modality ?? 'prose';
    for (const tag of v.tags?.length ? v.tags : (v.why ? ['general'] : [])) {
      const entry = byTag.get(tag) ?? { count: 0, modalities: new Set<Modality>(), voteIds: [], samples: [] };
      entry.count++;
      entry.modalities.add(mod);
      entry.voteIds.push(v.id);
      if (v.why?.trim() && entry.samples.length < 2) entry.samples.push(v.why.trim());
      byTag.set(tag, entry);
    }
  }
  const usedSamples = new Set<string>();
  const traits: TasteSynthesisOutput['traits'] = [...byTag.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .flatMap(([tag, info]) => {
      const sample = info.samples.find((s) => !usedSamples.has(s.toLowerCase()));
      if (sample) usedSamples.add(sample.toLowerCase());
      if (tag === 'general' && !sample) return [];
      const isNeg = /^too\s+/i.test(tag);
      const text = sample
        ? (tag === 'general' ? sample : `${isNeg ? `Avoid ${tag.toLowerCase()}` : tag} — ${sample}`)
        : `${isNeg ? 'Avoid outputs that are' : 'Prefer outputs with'} ${tag.toLowerCase()}`;
      return [{
        text,
        modalities: info.modalities.size > 0 ? [...info.modalities] : ['all'],
        domains: tag === 'general' ? [] : [tag],
        importance: info.count >= 3 ? 'high' : info.count >= 2 ? 'medium' : 'low',
        evidenceVoteIds: info.voteIds.slice(0, 10),
      }];
    });
  const meanAbs = input.humanVotes.length
    ? input.humanVotes.reduce((s, v) => s + Math.abs(scoreFromPreference(v)), 0) / input.humanVotes.length
    : 0;
  const allLines = [...input.preservedTraits.map((t) => t.text), ...traits.map((t) => t.text)];
  const guidance = allLines.length
    ? `User preferences (${input.humanVotes.length} votes, avg conviction ${meanAbs.toFixed(2)}): ${allLines.slice(0, 8).join(' · ')}`
    : (input.currentProfile?.guidance ?? '');
  return { guidance, traits };
}

function mergeSynthesizedTraits(preserved: TasteTrait[], incoming: TasteSynthesisOutput['traits'], at: string): TasteTrait[] {
  const seen = new Set(preserved.map((t) => t.text.trim().toLowerCase()));
  const merged: TasteTrait[] = [...preserved];
  for (const item of incoming) {
    const clean = item.text.trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    merged.push({
      id: `tr_${randomUUID().slice(0, 10)}`, text: clean.slice(0, 500),
      modalities: item.modalities.length ? item.modalities : ['all'], domains: item.domains ?? [],
      pinned: false, origin: 'synthesized', importance: item.importance ?? 'medium',
      evidenceVoteIds: item.evidenceVoteIds ?? [], createdAt: at, updatedAt: at,
    });
  }
  return merged;
}

function resolveTasteRow(store: EvalStore, ref: TasteProfileRef): { row: StoredTasteProfileRow; scope: TasteScopeType; resolver: ABVerdictTasteProfile['resolver'] } {
  const scope: TasteProfileScope = ref.scope === 'suite' ? { type: 'suite', suiteId: ref.suiteId ?? '' } : { type: 'global', suiteId: null };
  if (scope.type === 'suite' && !scope.suiteId) throw unprocessable('tasteProfile.suiteId is required when scope is "suite"', 'validation');
  if (ref.version != null) {
    const row = store.getTasteProfileVersion(scope, ref.version);
    if (!row) throw notFound(`taste profile version ${ref.version} not found`, 'taste-profile-not-found');
    return { row, scope: scope.type, resolver: 'pinned' };
  }
  if (scope.type === 'suite') {
    const suiteRow = store.getLatestTasteProfile(scope);
    if (suiteRow) return { row: suiteRow, scope: 'suite', resolver: 'suite-override' };
    const globalRow = store.getLatestTasteProfile({ type: 'global', suiteId: null });
    if (!globalRow) throw notFound('no taste profile found for suite or global fallback', 'taste-profile-not-found');
    return { row: globalRow, scope: 'global', resolver: 'global-fallback' };
  }
  const row = store.getLatestTasteProfile(scope);
  if (!row) throw notFound('global taste profile not found', 'taste-profile-not-found');
  return { row, scope: 'global', resolver: 'latest' };
}

const importanceRank = (imp: TasteTrait['importance']) => (imp === 'high' ? 2 : imp === 'medium' ? 1 : 0);

/** Resolves and compiles Taste Profile guidance for LLM or classifier A/B judges. */
export function compileTasteGuidance(store: EvalStore, ref: TasteProfileRef, artifactModalities?: Modality[]): CompiledTasteGuidance {
  const { row, scope: resolvedScope, resolver } = resolveTasteRow(store, ref);
  const requested = ref.modalities?.length ? ref.modalities : artifactModalities?.length ? artifactModalities : null;
  const reqSet = requested ? new Set<Modality>(requested) : null;
  const matching = row.traits
    .filter((t) => !reqSet || t.modalities.includes('all') || t.modalities.some((m) => m !== 'all' && reqSet.has(m)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || importanceRank(b.importance) - importanceRank(a.importance));
  const modalitiesUsed = new Set<Modality>(requested ?? []);
  for (const t of matching) for (const m of t.modalities) if (m !== 'all') modalitiesUsed.add(m);
  const lines = [
    ...(row.guidance.trim() ? [`Summary guidance: ${row.guidance.trim()}`] : []),
    ...matching.map((t) => `- ${t.pinned ? '[PINNED] ' : ''}${t.text} (${t.modalities.join(', ')})`),
  ];
  return {
    version: row.version, scope: resolvedScope, resolver,
    traitIdsUsed: matching.map((t) => t.id), modalitiesUsed: [...modalitiesUsed],
    guidanceText: lines.join('\n'), traits: matching,
  };
}

function assertAllowedKeys(raw: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const k of Object.keys(raw)) if (!allowed.has(k)) throw unprocessable(`unexpected field: ${k}`, 'validation');
}

/** Manages Living Taste Profiles, versioned trait mutations, evidence lookup, and async synthesis refreshes. */
export function createTasteProfileManager(deps: TasteProfileManagerDeps) {
  const { store, now } = deps;
  const threshold = deps.autoRefreshThreshold ?? DEFAULT_AUTO_REFRESH_THRESHOLD;
  const activeScopeJob = new Map<string, string>();
  const mgr = createAsyncJobManager<{ id: string; job: TasteProfileRefreshJob }>({
    isRunning: (e) => e.job.status === 'queued' || e.job.status === 'running',
  });

  function saveNext(scope: TasteProfileScope, prev: StoredTasteProfileRow | undefined, patch: Partial<Pick<StoredTasteProfileRow, 'basedOnVoteCount' | 'lastSynthesizedAt' | 'guidance' | 'traits'>>): StoredTasteProfileRow {
    return store.saveTasteProfileVersion({
      scope, version: (prev?.version ?? 0) + 1,
      basedOnVoteCount: patch.basedOnVoteCount ?? prev?.basedOnVoteCount ?? 0,
      lastSynthesizedAt: patch.lastSynthesizedAt !== undefined ? patch.lastSynthesizedAt : (prev?.lastSynthesizedAt ?? null),
      guidance: patch.guidance ?? prev?.guidance ?? '',
      traits: patch.traits ?? prev?.traits ?? [],
    });
  }

  function ensureProfile(scope: TasteProfileScope, createIfMissing: boolean): StoredTasteProfileRow {
    const existing = store.getLatestTasteProfile(scope);
    if (existing) return existing;
    if (!createIfMissing) throw notFound('taste profile not found for scope', 'taste-profile-not-found');
    return saveNext(scope, undefined, {});
  }

  function requireTraitOwner(traitId: string): { profile: StoredTasteProfileRow; index: number } {
    for (const profile of store.listAllLatestTasteProfiles()) {
      const index = profile.traits.findIndex((t) => t.id === traitId);
      if (index >= 0) return { profile, index };
    }
    throw notFound(`no such trait: ${traitId}`);
  }

  function updateGuidance(raw: Record<string, unknown>): TasteProfile {
    assertAllowedKeys(raw, UPDATE_PROFILE_KEYS);
    const scope = parseScopeObject(raw.scope);
    if (typeof raw.guidance !== 'string' || raw.guidance.length > 4000) {
      throw unprocessable('guidance must be a string up to 4000 characters', 'validation');
    }
    return hydrateProfile(store, saveNext(scope, store.getLatestTasteProfile(scope), { guidance: raw.guidance }));
  }

  function listVersions(scope: TasteProfileScope, page?: PageQuery): { data: TasteProfileVersionSummary[]; nextCursor: string | null } {
    const limit = page?.limit ?? 20;
    const rows = store.listTasteProfileVersions(scope, { limit: limit + 1, cursor: page?.cursor });
    const sliced = rows.slice(0, limit);
    const data: TasteProfileVersionSummary[] = sliced.map((r) => ({
      version: r.version, scope: r.scope, basedOnVoteCount: r.basedOnVoteCount,
      pendingVoteCount: countPendingVotes(store, r), lastSynthesizedAt: r.lastSynthesizedAt, createdAt: r.createdAt,
    }));
    const last = sliced.at(-1);
    return { data, nextCursor: rows.length > limit && last ? encodeCursor({ k: String(last.version), id: last.id }) : null };
  }

  function createTrait(raw: Record<string, unknown>): TasteTrait {
    const text = validateTraitText(raw.text);
    const modalities = validateModalities(raw.modalities);
    const domains = validateDomains(raw.domains);
    const importance = (raw.importance ?? 'medium') as TasteTrait['importance'];
    if (!IMPORTANCES.has(importance)) throw unprocessable('importance must be low, medium, or high', 'validation');
    const scope = parseScopeObject(raw.scope, true);
    const prev = store.getLatestTasteProfile(scope);
    const at = now().toISOString();
    const trait: TasteTrait = {
      id: `tr_${randomUUID().slice(0, 10)}`, text, modalities, domains,
      pinned: raw.pinned === undefined ? false : Boolean(raw.pinned),
      origin: 'manual', importance, evidenceVoteIds: [], createdAt: at, updatedAt: at,
    };
    saveNext(scope, prev, { traits: [...(prev?.traits ?? []), trait] });
    return trait;
  }

  function updateTrait(traitId: string, raw: Record<string, unknown>): TasteTrait {
    if (!Object.keys(raw).length) throw unprocessable('at least one trait field is required', 'validation');
    assertAllowedKeys(raw, UPDATE_TRAIT_KEYS);
    const { profile, index } = requireTraitOwner(traitId);
    const cur = profile.traits[index]!;
    if (raw.pinned !== undefined && typeof raw.pinned !== 'boolean') throw unprocessable('pinned must be a boolean', 'validation');
    if (raw.importance !== undefined && (typeof raw.importance !== 'string' || !IMPORTANCES.has(raw.importance as TasteTrait['importance']))) {
      throw unprocessable('importance must be low, medium, or high', 'validation');
    }
    const contentEdited = ['text', 'modalities', 'domains', 'importance'].some((k) => raw[k] !== undefined);
    const updated: TasteTrait = {
      ...cur,
      text: raw.text !== undefined ? validateTraitText(raw.text) : cur.text,
      modalities: raw.modalities !== undefined ? validateModalities(raw.modalities) : cur.modalities,
      domains: raw.domains !== undefined ? validateDomains(raw.domains) : cur.domains,
      pinned: raw.pinned !== undefined ? (raw.pinned as boolean) : cur.pinned,
      importance: (raw.importance as TasteTrait['importance'] | undefined) ?? cur.importance,
      origin: contentEdited && cur.origin === 'synthesized' ? 'edited' : cur.origin,
      updatedAt: now().toISOString(),
    };
    saveNext(profile.scope, profile, { traits: profile.traits.map((t, i) => (i === index ? updated : t)) });
    return updated;
  }

  function deleteTrait(traitId: string): void {
    const { profile } = requireTraitOwner(traitId);
    saveNext(profile.scope, profile, { traits: profile.traits.filter((t) => t.id !== traitId) });
  }

  function getTraitEvidence(traitId: string, page?: PageQuery): { traitId: string; data: AbPreference[]; nextCursor: string | null } {
    const { profile, index } = requireTraitOwner(traitId);
    const limit = page?.limit ?? 20;
    const rows = store.listPreferences({ ids: profile.traits[index]!.evidenceVoteIds, limit: limit + 1, cursor: page?.cursor });
    const data = rows.slice(0, limit);
    const last = data.at(-1);
    return { traitId, data, nextCursor: rows.length > limit && last ? encodeCursor({ k: last.createdAt, id: last.id }) : null };
  }

  function startRefresh(scope: TasteProfileScope, triggeredBy: 'manual' | 'auto' = 'manual'): TasteProfileRefreshJob {
    const sKey = scopeKey(scope);
    const existingId = activeScopeJob.get(sKey);
    const existing = existingId ? mgr.get(existingId)?.job : undefined;
    if (existing && (existing.status === 'queued' || existing.status === 'running')) return existing;
    const jobId = `tpref_${randomUUID().slice(0, 12)}`;
    const at = now().toISOString();
    const job: TasteProfileRefreshJob = {
      jobId, scope, status: 'queued', triggeredBy,
      basedOnVoteCount: null, resultingVersion: null, error: null, createdAt: at, updatedAt: at,
    };
    activeScopeJob.set(sKey, jobId);
    mgr.track({ id: jobId, job }, async (signal) => {
      try {
        job.status = 'running';
        job.updatedAt = now().toISOString();
        const currentProfile = store.getLatestTasteProfile(scope);
        const humanVotes = humanVotesForScope(store, scope);
        const synth = deps.synthesize ?? (async (inp) => defaultHeuristicSynthesize(inp));
        const output = await synth({ scope, currentProfile, humanVotes, preservedTraits: (currentProfile?.traits ?? []).filter(isPreservedTrait) }, signal);
        const finishedAt = now().toISOString();
        const latest = store.getLatestTasteProfile(scope);
        const saved = saveNext(scope, latest ?? currentProfile, {
          basedOnVoteCount: humanVotes.length, lastSynthesizedAt: finishedAt,
          guidance: output.guidance, traits: mergeSynthesizedTraits((latest?.traits ?? []).filter(isPreservedTrait), output.traits, finishedAt),
        });
        Object.assign(job, { status: 'completed', basedOnVoteCount: saved.basedOnVoteCount, resultingVersion: saved.version, updatedAt: finishedAt });
      } catch (err) {
        Object.assign(job, { status: 'failed', error: err instanceof Error ? err.message : String(err), updatedAt: now().toISOString() });
      } finally {
        if (activeScopeJob.get(sKey) === jobId) activeScopeJob.delete(sKey);
      }
    });
    return { ...job };
  }

  function maybeAutoRefresh(suiteId?: string): void {
    const scopes: TasteProfileScope[] = [{ type: 'global', suiteId: null }];
    if (suiteId && store.getLatestTasteProfile({ type: 'suite', suiteId })) scopes.push({ type: 'suite', suiteId });
    for (const scope of scopes) {
      if (activeScopeJob.has(scopeKey(scope))) continue;
      if (countPendingVotes(store, ensureProfile(scope, scope.type === 'global')) >= threshold) startRefresh(scope, 'auto');
    }
  }

  return {
    getProfile: (scope: TasteProfileScope) => hydrateProfile(store, ensureProfile(scope, scope.type === 'global')),
    updateGuidance, listVersions, createTrait, updateTrait, deleteTrait, getTraitEvidence, startRefresh,
    getRefreshJob: (jobId: string) => { const e = mgr.get(jobId); return e ? { ...e.job } : undefined; },
    maybeAutoRefresh, waitIdle: mgr.waitIdle, stop: mgr.stop,
  };
}
