import { randomUUID } from 'node:crypto';
import type { MutableModels } from '@earendil-works/pi-ai';
import { NotFound, UnprocessableEntity } from './app-validation.ts';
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
  modelsOf?: () => Promise<MutableModels>;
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
  if (scope !== 'global' && scope !== 'suite') {
    throw new UnprocessableEntity('scope must be "global" or "suite"', 'validation');
  }
  if (scope === 'suite') {
    if (!rawSuiteId?.trim()) throw new UnprocessableEntity('suiteId is required when scope is "suite"', 'validation');
    return { type: 'suite', suiteId: rawSuiteId.trim() };
  }
  return { type: 'global', suiteId: null };
}

export function parseScopeObject(raw: unknown, defaultGlobal = false): TasteProfileScope {
  if (raw === undefined && defaultGlobal) return { type: 'global', suiteId: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UnprocessableEntity('scope must be an object with type "global" or "suite"', 'validation');
  }
  const obj = raw as Record<string, unknown>;
  const type = obj.type;
  if (type !== 'global' && type !== 'suite') {
    throw new UnprocessableEntity('scope.type must be "global" or "suite"', 'validation');
  }
  if (type === 'suite') {
    if (typeof obj.suiteId !== 'string' || !obj.suiteId.trim()) {
      throw new UnprocessableEntity('scope.suiteId is required when scope.type is "suite"', 'validation');
    }
    return { type: 'suite', suiteId: obj.suiteId.trim() };
  }
  return { type: 'global', suiteId: null };
}

function validateModalities(raw: unknown): TraitModality[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new UnprocessableEntity('modalities must be a non-empty array', 'validation');
  }
  const out: TraitModality[] = [];
  for (const m of raw) {
    if (typeof m !== 'string' || !TRAIT_MODALITIES.has(m as TraitModality)) {
      throw new UnprocessableEntity('invalid modality value', 'validation');
    }
    if (!out.includes(m as TraitModality)) out.push(m as TraitModality);
  }
  return out;
}

function validateDomains(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((d) => typeof d !== 'string' || !d.trim())) {
    throw new UnprocessableEntity('domains must be an array of non-empty strings', 'validation');
  }
  return [...new Set((raw as string[]).map((d) => d.trim()))];
}

function humanVotesForScope(store: EvalStore, scope: TasteProfileScope): AbPreference[] {
  if (scope.type === 'global') return store.listPreferences({ source: 'human' });
  const suite = store.getSuite(scope.suiteId!) ?? store.getSuiteByName(scope.suiteId!);
  if (!suite) return store.listPreferences({ datasetId: scope.suiteId!, source: 'human' });
  return store.listPreferences({ datasetId: suite.datasetId, source: 'human' });
}

function countPendingVotes(store: EvalStore, row: StoredTasteProfileRow): number {
  const votes = humanVotesForScope(store, row.scope);
  if (!row.lastSynthesizedAt) return votes.length;
  return votes.filter((v) => v.createdAt > row.lastSynthesizedAt!).length;
}

function hydrateProfile(store: EvalStore, row: StoredTasteProfileRow): TasteProfile {
  const pendingVoteCount = countPendingVotes(store, row);
  return {
    ...row,
    status: pendingVoteCount > 0 ? 'stale' : 'fresh',
    pendingVoteCount,
  };
}

function scopeKey(scope: TasteProfileScope): string {
  return scope.type === 'suite' ? `suite:${scope.suiteId ?? ''}` : 'global';
}

function defaultHeuristicSynthesize(input: TasteSynthesisInput): TasteSynthesisOutput {
  const byTag = new Map<string, { count: number; modalities: Set<Modality>; voteIds: string[]; samples: string[] }>();
  for (const v of input.humanVotes) {
    const mod: Modality = v.modality ?? 'prose';
    const tags = v.tags?.length ? v.tags : (v.why ? ['general'] : []);
    for (const tag of tags) {
      const entry = byTag.get(tag) ?? { count: 0, modalities: new Set<Modality>(), voteIds: [], samples: [] };
      entry.count++;
      entry.modalities.add(mod);
      entry.voteIds.push(v.id);
      if (v.why?.trim() && entry.samples.length < 2) entry.samples.push(v.why.trim());
      byTag.set(tag, entry);
    }
  }
  const usedSamples = new Set<string>();
  const synthesized: TasteSynthesisOutput['traits'] = [...byTag.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .flatMap(([tag, info]) => {
      const freshSample = info.samples.find((s) => !usedSamples.has(s.toLowerCase()));
      if (freshSample) usedSamples.add(freshSample.toLowerCase());
      if (tag === 'general' && !freshSample) return [];
      const isNegative = /^too\s+/i.test(tag);
      const fallback = isNegative
        ? `Avoid outputs that are ${tag.toLowerCase()}`
        : `Prefer outputs with ${tag.toLowerCase()}`;
      const text = freshSample
        ? (tag === 'general' ? freshSample : isNegative ? `Avoid ${tag.toLowerCase()} — ${freshSample}` : `${tag} — ${freshSample}`)
        : fallback;
      return [{
        text,
        modalities: info.modalities.size > 0 ? [...info.modalities] : ['all'],
        domains: tag === 'general' ? [] : [tag],
        importance: info.count >= 3 ? 'high' : info.count >= 2 ? 'medium' : 'low',
        evidenceVoteIds: info.voteIds.slice(0, 10),
      }];
    });

  const meanAbs = input.humanVotes.length > 0
    ? input.humanVotes.reduce((s, v) => s + Math.abs(scoreFromPreference(v)), 0) / input.humanVotes.length
    : 0;
  const preservedLines = input.preservedTraits.map((t) => t.text);
  const newLines = synthesized.map((t) => t.text);
  const guidance = [...preservedLines, ...newLines].length > 0
    ? `User preferences (${input.humanVotes.length} votes, avg conviction ${meanAbs.toFixed(2)}): ${[...preservedLines, ...newLines].slice(0, 8).join(' · ')}`
    : (input.currentProfile?.guidance ?? '');
  return { guidance, traits: synthesized };
}

function mergeSynthesizedTraits(
  preserved: TasteTrait[],
  incoming: TasteSynthesisOutput['traits'],
  at: string,
): TasteTrait[] {
  const seenText = new Set(preserved.map((t) => t.text.trim().toLowerCase()));
  const merged: TasteTrait[] = [...preserved];
  for (const item of incoming) {
    const clean = item.text.trim();
    if (!clean || seenText.has(clean.toLowerCase())) continue;
    seenText.add(clean.toLowerCase());
    merged.push({
      id: `tr_${randomUUID().slice(0, 10)}`,
      text: clean.slice(0, 500),
      modalities: item.modalities.length ? item.modalities : ['all'],
      domains: item.domains ?? [],
      pinned: false,
      origin: 'synthesized',
      importance: item.importance ?? 'medium',
      evidenceVoteIds: item.evidenceVoteIds ?? [],
      createdAt: at,
      updatedAt: at,
    });
  }
  return merged;
}

function resolveTasteRow(store: EvalStore, ref: TasteProfileRef): { row: StoredTasteProfileRow; scope: TasteScopeType; resolver: ABVerdictTasteProfile['resolver'] } {
  const scope: TasteProfileScope = ref.scope === 'suite' ? { type: 'suite', suiteId: ref.suiteId ?? '' } : { type: 'global', suiteId: null };
  if (scope.type === 'suite' && !scope.suiteId) throw new UnprocessableEntity('tasteProfile.suiteId is required when scope is "suite"', 'validation');
  if (ref.version != null) {
    const row = store.getTasteProfileVersion(scope, ref.version);
    if (!row) throw new NotFound(`taste profile version ${ref.version} not found`, 'taste-profile-not-found');
    return { row, scope: scope.type, resolver: 'pinned' };
  }
  if (scope.type === 'suite') {
    const suiteRow = store.getLatestTasteProfile(scope);
    if (suiteRow) return { row: suiteRow, scope: 'suite', resolver: 'suite-override' };
    const globalRow = store.getLatestTasteProfile({ type: 'global', suiteId: null });
    if (!globalRow) throw new NotFound('no taste profile found for suite or global fallback', 'taste-profile-not-found');
    return { row: globalRow, scope: 'global', resolver: 'global-fallback' };
  }
  const row = store.getLatestTasteProfile(scope);
  if (!row) throw new NotFound('global taste profile not found', 'taste-profile-not-found');
  return { row, scope: 'global', resolver: 'latest' };
}

const importanceRank = (imp: TasteTrait['importance']) => (imp === 'high' ? 2 : imp === 'medium' ? 1 : 0);

/** Resolves and compiles Taste Profile guidance for LLM or classifier A/B judges. */
export function compileTasteGuidance(
  store: EvalStore,
  ref: TasteProfileRef,
  artifactModalities?: Modality[],
): CompiledTasteGuidance {
  const { row, scope: resolvedScope, resolver } = resolveTasteRow(store, ref);
  const requested = ref.modalities?.length ? ref.modalities : artifactModalities?.length ? artifactModalities : null;
  const requestedSet = requested ? new Set<Modality>(requested) : null;
  const matching = row.traits
    .filter((t) => !requestedSet || t.modalities.includes('all') || t.modalities.some((m) => m !== 'all' && requestedSet.has(m)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || importanceRank(b.importance) - importanceRank(a.importance));

  const modalitiesUsed = new Set<Modality>(requested ?? []);
  for (const t of matching) {
    for (const m of t.modalities) if (m !== 'all') modalitiesUsed.add(m);
  }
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

/** Manages Living Taste Profiles, versioned trait mutations, evidence lookup, and async synthesis refreshes. */
export function createTasteProfileManager(deps: TasteProfileManagerDeps) {
  const { store, now } = deps;
  const threshold = deps.autoRefreshThreshold ?? DEFAULT_AUTO_REFRESH_THRESHOLD;
  const jobs = new Map<string, TasteProfileRefreshJob>();
  const activeScopeJob = new Map<string, string>();
  const activeTasks = new Map<string, Promise<void>>();
  const controllers = new Set<AbortController>();

  function ensureProfile(scope: TasteProfileScope, createIfMissing: boolean): StoredTasteProfileRow {
    const existing = store.getLatestTasteProfile(scope);
    if (existing) return existing;
    if (!createIfMissing) throw new NotFound('taste profile not found for scope', 'taste-profile-not-found');
    return store.saveTasteProfileVersion({
      scope, version: 1, basedOnVoteCount: 0, lastSynthesizedAt: null, guidance: '', traits: [],
    });
  }

  function getProfile(scope: TasteProfileScope): TasteProfile {
    const row = ensureProfile(scope, scope.type === 'global');
    return hydrateProfile(store, row);
  }

  function updateGuidance(raw: Record<string, unknown>): TasteProfile {
    for (const k of Object.keys(raw)) {
      if (!UPDATE_PROFILE_KEYS.has(k)) throw new UnprocessableEntity(`unexpected field: ${k}`, 'validation');
    }
    const scope = parseScopeObject(raw.scope);
    if (typeof raw.guidance !== 'string' || raw.guidance.length > 4000) {
      throw new UnprocessableEntity('guidance must be a string up to 4000 characters', 'validation');
    }
    const prev = store.getLatestTasteProfile(scope);
    const next = store.saveTasteProfileVersion({
      scope,
      version: (prev?.version ?? 0) + 1,
      basedOnVoteCount: prev?.basedOnVoteCount ?? 0,
      lastSynthesizedAt: prev?.lastSynthesizedAt ?? null,
      guidance: raw.guidance,
      traits: prev?.traits ?? [],
    });
    return hydrateProfile(store, next);
  }

  function listVersions(scope: TasteProfileScope, page?: PageQuery): { data: TasteProfileVersionSummary[]; nextCursor: string | null } {
    const limit = page?.limit ?? 20;
    const rows = store.listTasteProfileVersions(scope, { limit: limit + 1, cursor: page?.cursor });
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const data: TasteProfileVersionSummary[] = sliced.map((r) => ({
      version: r.version,
      scope: r.scope,
      basedOnVoteCount: r.basedOnVoteCount,
      pendingVoteCount: countPendingVotes(store, r),
      lastSynthesizedAt: r.lastSynthesizedAt,
      createdAt: r.createdAt,
    }));
    const last = sliced.at(-1);
    const nextCursor = hasMore && last ? encodeCursor({ k: String(last.version), id: last.id }) : null;
    return { data, nextCursor };
  }

  function createTrait(raw: Record<string, unknown>): TasteTrait {
    if (typeof raw.text !== 'string' || !raw.text.trim() || raw.text.length > 500) {
      throw new UnprocessableEntity('text must be a non-empty string up to 500 characters', 'validation');
    }
    const modalities = validateModalities(raw.modalities);
    const domains = validateDomains(raw.domains);
    const pinned = raw.pinned === undefined ? false : Boolean(raw.pinned);
    const importance = (raw.importance ?? 'medium') as 'low' | 'medium' | 'high';
    if (!IMPORTANCES.has(importance)) throw new UnprocessableEntity('importance must be low, medium, or high', 'validation');
    const scope = parseScopeObject(raw.scope, true);
    const prev = store.getLatestTasteProfile(scope);
    const at = now().toISOString();
    const trait: TasteTrait = {
      id: `tr_${randomUUID().slice(0, 10)}`,
      text: raw.text.trim(),
      modalities,
      domains,
      pinned,
      origin: 'manual',
      importance,
      evidenceVoteIds: [],
      createdAt: at,
      updatedAt: at,
    };
    store.saveTasteProfileVersion({
      scope,
      version: (prev?.version ?? 0) + 1,
      basedOnVoteCount: prev?.basedOnVoteCount ?? 0,
      lastSynthesizedAt: prev?.lastSynthesizedAt ?? null,
      guidance: prev?.guidance ?? '',
      traits: [...(prev?.traits ?? []), trait],
    });
    return trait;
  }

  function findLatestOwner(traitId: string): { profile: StoredTasteProfileRow; index: number } | undefined {
    for (const profile of store.listAllLatestTasteProfiles()) {
      const index = profile.traits.findIndex((t) => t.id === traitId);
      if (index >= 0) return { profile, index };
    }
    return undefined;
  }

  function validateTraitPatchFields(raw: Record<string, unknown>): void {
    if (raw.text !== undefined && (typeof raw.text !== 'string' || !raw.text.trim() || raw.text.length > 500)) {
      throw new UnprocessableEntity('text must be a non-empty string up to 500 characters', 'validation');
    }
    if (raw.pinned !== undefined && typeof raw.pinned !== 'boolean') {
      throw new UnprocessableEntity('pinned must be a boolean', 'validation');
    }
    if (raw.importance !== undefined && (typeof raw.importance !== 'string' || !IMPORTANCES.has(raw.importance as TasteTrait['importance']))) {
      throw new UnprocessableEntity('importance must be low, medium, or high', 'validation');
    }
  }

  function parseTraitPatch(cur: TasteTrait, raw: Record<string, unknown>): TasteTrait {
    validateTraitPatchFields(raw);
    const contentEdited = ['text', 'modalities', 'domains', 'importance'].some((k) => raw[k] !== undefined);
    return {
      ...cur,
      text: raw.text !== undefined ? (raw.text as string).trim() : cur.text,
      modalities: raw.modalities !== undefined ? validateModalities(raw.modalities) : cur.modalities,
      domains: raw.domains !== undefined ? validateDomains(raw.domains) : cur.domains,
      pinned: raw.pinned !== undefined ? (raw.pinned as boolean) : cur.pinned,
      importance: (raw.importance as TasteTrait['importance'] | undefined) ?? cur.importance,
      origin: contentEdited && cur.origin === 'synthesized' ? 'edited' : cur.origin,
      updatedAt: now().toISOString(),
    };
  }

  function updateTrait(traitId: string, raw: Record<string, unknown>): TasteTrait {
    const keys = Object.keys(raw);
    if (!keys.length) throw new UnprocessableEntity('at least one trait field is required', 'validation');
    for (const k of keys) if (!UPDATE_TRAIT_KEYS.has(k)) throw new UnprocessableEntity(`unexpected field: ${k}`, 'validation');
    const owner = findLatestOwner(traitId);
    if (!owner) throw new NotFound(`no such trait: ${traitId}`);
    const updated = parseTraitPatch(owner.profile.traits[owner.index]!, raw);
    store.saveTasteProfileVersion({
      scope: owner.profile.scope,
      version: owner.profile.version + 1,
      basedOnVoteCount: owner.profile.basedOnVoteCount,
      lastSynthesizedAt: owner.profile.lastSynthesizedAt,
      guidance: owner.profile.guidance,
      traits: owner.profile.traits.map((t, i) => (i === owner.index ? updated : t)),
    });
    return updated;
  }

  function deleteTrait(traitId: string): void {
    const owner = findLatestOwner(traitId);
    if (!owner) throw new NotFound(`no such trait: ${traitId}`);
    const nextTraits = owner.profile.traits.filter((t) => t.id !== traitId);
    store.saveTasteProfileVersion({
      scope: owner.profile.scope,
      version: owner.profile.version + 1,
      basedOnVoteCount: owner.profile.basedOnVoteCount,
      lastSynthesizedAt: owner.profile.lastSynthesizedAt,
      guidance: owner.profile.guidance,
      traits: nextTraits,
    });
  }

  function getTraitEvidence(traitId: string, page?: PageQuery): { traitId: string; data: AbPreference[]; nextCursor: string | null } {
    const owner = findLatestOwner(traitId);
    if (!owner) throw new NotFound(`no such trait: ${traitId}`);
    const trait = owner.profile.traits[owner.index]!;
    const limit = page?.limit ?? 20;
    const rows = store.listPreferences({ ids: trait.evidenceVoteIds, limit: limit + 1, cursor: page?.cursor });
    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    const last = data.at(-1);
    const nextCursor = hasMore && last ? encodeCursor({ k: last.createdAt, id: last.id }) : null;
    return { traitId, data, nextCursor };
  }

  function startRefresh(scope: TasteProfileScope, triggeredBy: 'manual' | 'auto' = 'manual'): TasteProfileRefreshJob {
    const sKey = scopeKey(scope);
    const existingId = activeScopeJob.get(sKey);
    const existing = existingId ? jobs.get(existingId) : undefined;
    if (existing && (existing.status === 'queued' || existing.status === 'running')) return existing;
    const jobId = `tpref_${randomUUID().slice(0, 12)}`;
    const at = now().toISOString();
    const job: TasteProfileRefreshJob = {
      jobId,
      scope,
      status: 'queued',
      triggeredBy,
      basedOnVoteCount: null,
      resultingVersion: null,
      error: null,
      createdAt: at,
      updatedAt: at,
    };
    jobs.set(jobId, job);
    activeScopeJob.set(sKey, jobId);
    const ac = new AbortController();
    controllers.add(ac);

    const task = (async () => {
      try {
        job.status = 'running';
        job.updatedAt = now().toISOString();
        const currentProfile = store.getLatestTasteProfile(scope);
        const humanVotes = humanVotesForScope(store, scope);
        const preservedTraits = (currentProfile?.traits ?? []).filter((t) => t.pinned || t.origin === 'manual' || t.origin === 'edited');
        const synth = deps.synthesize ?? (async (inp) => defaultHeuristicSynthesize(inp));
        const output = await synth({ scope, currentProfile, humanVotes, preservedTraits }, ac.signal);
        const finishedAt = now().toISOString();
        const latestProfile = store.getLatestTasteProfile(scope);
        const latestPreserved = (latestProfile?.traits ?? []).filter((t) => t.pinned || t.origin === 'manual' || t.origin === 'edited');
        const nextTraits = mergeSynthesizedTraits(latestPreserved, output.traits, finishedAt);
        const saved = store.saveTasteProfileVersion({
          scope,
          version: (latestProfile?.version ?? currentProfile?.version ?? 0) + 1,
          basedOnVoteCount: humanVotes.length,
          lastSynthesizedAt: finishedAt,
          guidance: output.guidance,
          traits: nextTraits,
        });
        job.status = 'completed';
        job.basedOnVoteCount = saved.basedOnVoteCount;
        job.resultingVersion = saved.version;
        job.updatedAt = finishedAt;
      } catch (err) {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.updatedAt = now().toISOString();
      } finally {
        if (activeScopeJob.get(sKey) === jobId) activeScopeJob.delete(sKey);
        controllers.delete(ac);
        activeTasks.delete(jobId);
      }
    })();
    activeTasks.set(jobId, task);
    return { ...job };
  }

  function getRefreshJob(jobId: string): TasteProfileRefreshJob | undefined {
    const j = jobs.get(jobId);
    return j ? { ...j } : undefined;
  }

  function maybeAutoRefresh(suiteId?: string): void {
    const scopes: TasteProfileScope[] = [{ type: 'global', suiteId: null }];
    if (suiteId && store.getLatestTasteProfile({ type: 'suite', suiteId })) {
      scopes.push({ type: 'suite', suiteId });
    }
    for (const scope of scopes) {
      const sKey = scopeKey(scope);
      if (activeScopeJob.has(sKey)) continue;
      const current = ensureProfile(scope, scope.type === 'global');
      if (countPendingVotes(store, current) >= threshold) {
        startRefresh(scope, 'auto');
      }
    }
  }

  async function waitIdle(): Promise<void> {
    await Promise.allSettled(activeTasks.values());
  }

  async function stop(): Promise<void> {
    for (const ac of controllers) ac.abort();
    await Promise.allSettled(activeTasks.values());
  }

  return {
    getProfile,
    updateGuidance,
    listVersions,
    createTrait,
    updateTrait,
    deleteTrait,
    getTraitEvidence,
    startRefresh,
    getRefreshJob,
    maybeAutoRefresh,
    waitIdle,
    stop,
  };
}
