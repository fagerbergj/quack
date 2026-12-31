import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createModels, createProvider, envApiKeyAuth, type MutableModels, type ProviderClassifier, type ThinkingLevel } from '@earendil-works/pi-ai';
import { llamaCppClassifyApi } from '@earendil-works/pi-ai/api/llama-cpp-classify.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIDecisionsApi } from '@earendil-works/pi-ai/api/openai-decisions.lazy';
import { piDecisionApi } from '@earendil-works/pi-ai/api/pi-decision.lazy';
import { typesafeSystemOneApi } from '@earendil-works/pi-ai/api/typesafe-system-one.lazy';
import type { Extension } from '@earendil-works/pi-durable';
import {
  defaultProviderApi, isDecisionApi, isPermissionsMode, isPlainObject, parseModelRef, PROVIDER_APIS, retryEngineBusy,
  type ExtensionEntry, type PermissionsMode, type ProviderApi, type StoreEntry,
} from '@quack/sdk';
import type { ExecPolicy } from './exec.ts';
import type { CompactionConfig } from './idle-compact.ts';
import type { AgentSpec } from './runtime.ts';

/** Client-side reasoning effort forwarded to OpenAI-compatible reasoning models via `reasoning_effort`. */
export type ReasoningEffort = ThinkingLevel;
const REASONING_EFFORTS: readonly ReasoningEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const validEffort = (v: unknown): v is ReasoningEffort => typeof v === 'string' && (REASONING_EFFORTS as readonly string[]).includes(v);
const EFFORT_MESSAGE = `reasoningEffort must be one of ${REASONING_EFFORTS.join(', ')}`;
const VALID_PROVIDER_APIS = new Set<string>(PROVIDER_APIS);
const isProviderApi = (v: unknown): v is ProviderApi => typeof v === 'string' && VALID_PROVIDER_APIS.has(v);

/** Normalized list of wire protocols a provider speaks (defaults to `['openai-completions']`). */
export function providerApis(p: Pick<ProviderConfig, 'api' | 'apis'>): ProviderApi[] {
  const raw = p.apis?.length ? p.apis : p.api ? [p.api] : ['openai-completions'];
  return [...new Set(raw.filter(isProviderApi))];
}

/** `images` declares image input; without it pi-ai replaces image blocks with a text placeholder before the request. */
export type ModelLimits = { api?: ProviderApi; capacity?: number; contextWindow?: number; maxTokens?: number; thinkingBudget?: number; reasoningEffort?: ReasoningEffort; reasoning?: boolean; images?: boolean; price?: Partial<Price> };
type Price = { input: number; output: number; cacheRead: number; cacheWrite: number };
const PRICE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];
type ProviderConfig = { baseUrl: string; api?: ProviderApi; apis?: ProviderApi[]; apiKeyEnv?: string; capacity?: number; models?: Record<string, ModelLimits>; hide?: string[] };
export type DeploymentConfig = { providers: Record<string, ProviderConfig>; defaultModel?: string; timeZone?: string; stores?: Record<string, StoreEntry>; catalog?: { store?: string }; extensions?: Record<string, ExtensionEntry>; exec?: ExecPolicy; modelOutageHours?: number };
export type AgentDefinition = { name: string; version: number; model: string; reasoningEffort?: ReasoningEffort; prompt?: string; extensions: Record<string, unknown>; exec?: { timeoutSeconds?: number }; retention?: { idleDays: number }; compaction?: CompactionConfig };
export type CatalogEntry = ((config: unknown) => Extension[] | Promise<Extension[]>) & { env?: readonly string[] | ((config: unknown) => readonly string[]); validate?: (config: unknown, deployment: DeploymentConfig) => string[]; requires?: readonly string[]; optional?: readonly string[]; configSource?: 'pinned' | 'current' };
export type Catalog = Record<string, CatalogEntry>;

const positive = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v > 0;
const idList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((h) => typeof h === 'string'));
const unknownKeys = (obj: Record<string, unknown>, allowed: readonly string[], msg: (k: string) => string) =>
  Object.keys(obj).filter((k) => !allowed.includes(k)).map(msg);

function providerApiProblems(id: string, p: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (p.api !== undefined && !isProviderApi(p.api)) out.push(`providers.${id}.api must be one of ${PROVIDER_APIS.join(', ')}`);
  if (p.apis !== undefined && (!Array.isArray(p.apis) || !p.apis.length || !p.apis.every(isProviderApi))) out.push(`providers.${id}.apis must be a non-empty list of ${PROVIDER_APIS.join(', ')}`);
  return out;
}

function providerProblems(id: string, p: unknown): string[] {
  if (!isPlainObject(p)) return [`providers.${id} must be an object`];
  const problems: string[] = [...providerApiProblems(id, p)];
  if (typeof p.baseUrl !== 'string' || !/^https?:\/\//.test(p.baseUrl)) problems.push(`providers.${id}.baseUrl must be an http(s) URL`);
  if (p.apiKeyEnv !== undefined && typeof p.apiKeyEnv !== 'string') problems.push(`providers.${id}.apiKeyEnv must be a string`);
  if (p.capacity !== undefined && !positive(p.capacity)) problems.push(`providers.${id}.capacity must be a positive integer`);
  if (!idList(p.hide)) problems.push(`providers.${id}.hide must be a list of model ids`);
  if (p.models === undefined) return problems;
  if (!isPlainObject(p.models)) return [...problems, `providers.${id}.models must be an object`];
  return [...problems, ...Object.entries(p.models).flatMap(([m, l]) => limitProblems(`providers.${id}.models.${m}`, l))];
}

function limitProblems(at: string, l: unknown): string[] {
  if (!isPlainObject(l)) return [`${at} must be an object`];
  const problems = ['contextWindow', 'maxTokens', 'thinkingBudget'].filter((k) => l[k] !== undefined && !positive(l[k])).map((k) => `${at}.${k} must be a positive integer`);
  problems.push(...['reasoning', 'images'].filter((k) => l[k] !== undefined && typeof l[k] !== 'boolean').map((k) => `${at}.${k} must be a boolean`));
  if (l.api !== undefined && !isProviderApi(l.api)) problems.push(`${at}.api must be one of ${PROVIDER_APIS.join(', ')}`);
  if (l.capacity !== undefined && (typeof l.capacity !== 'number' || !Number.isInteger(l.capacity) || l.capacity < 0)) problems.push(`${at}.capacity must be a non-negative integer`);
  if (l.reasoningEffort !== undefined && !validEffort(l.reasoningEffort)) problems.push(`${at}.${EFFORT_MESSAGE}`);
  if (l.price !== undefined && !(isPlainObject(l.price) && Object.entries(l.price).every(([k, v]) => PRICE_KEYS.includes(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0))) {
    problems.push(`${at}.price must map ${PRICE_KEYS.join(', ')} to non-negative numbers (per million tokens)`);
  }
  return problems;
}

function execProblems(at: string, e: unknown, deployment: boolean): string[] {
  if (!isPlainObject(e)) return [`${at} must be an object`];
  const problems: string[] = [];
  if (e.timeoutSeconds !== undefined && !positive(e.timeoutSeconds)) problems.push(`${at}.timeoutSeconds must be a positive integer`);
  if (!deployment) return [...problems, ...unknownKeys(e, ['timeoutSeconds'], (k) => `${at}.${k} is set by the deployment, not an agent`)];
  if (e.env !== undefined && !(Array.isArray(e.env) && e.env.every((n) => typeof n === 'string'))) problems.push(`${at}.env must be a list of variable names`);
  const known = ['addressSpaceMb', 'maxProcs', 'maxFileSizeMb'];
  if (e.limits !== undefined && !(isPlainObject(e.limits) && Object.entries(e.limits).every(([k, v]) => known.includes(k) && Number.isInteger(v) && (v as number) >= 0))) {
    problems.push(`${at}.limits must map ${known.join(', ')} to non-negative integers`);
  }
  return problems;
}

const retentionProblems = (r: unknown) =>
  r === undefined || (isPlainObject(r) && positive(r.idleDays) && Object.keys(r).length === 1) ? [] : ['retention must be { idleDays: positive integer }'];

function compactionProblems(c: unknown): string[] {
  if (c === undefined) return [];
  if (!isPlainObject(c)) return ['compaction must be an object'];
  const problems = unknownKeys(c, ['idle'], (k) => `compaction.${k} is not a compaction key`);
  if (c.idle === undefined) return problems;
  if (!isPlainObject(c.idle)) return [...problems, 'compaction.idle must be an object'];
  problems.push(...unknownKeys(c.idle, ['enabled', 'threshold'], (k) => `compaction.idle.${k} is not an idle compaction key`));
  if (typeof c.idle.enabled !== 'boolean') problems.push('compaction.idle.enabled must be a boolean');
  if (c.idle.threshold !== undefined && !(typeof c.idle.threshold === 'number' && Number.isFinite(c.idle.threshold) && c.idle.threshold > 0 && c.idle.threshold < 1)) {
    problems.push('compaction.idle.threshold must be a number between 0 and 1 (exclusive)');
  }
  return problems;
}

const validZone = (z: unknown): boolean => { try { return typeof z === 'string' && !!new Intl.DateTimeFormat('en', { timeZone: z }); } catch { return false; } };
const validStoreRef = (ref: unknown, stores: unknown) => typeof ref === 'string' && isPlainObject(stores) && Object.hasOwn(stores, ref);

function storeProblems(stores: unknown): string[] {
  if (stores === undefined) return [];
  if (!isPlainObject(stores)) return ['stores must be an object'];
  return Object.entries(stores).flatMap(([name, s]) => {
    if (!isPlainObject(s) || (s.kind !== 'sqlite' && s.kind !== 'postgres')) return [`stores.${name}.kind must be sqlite or postgres`];
    const kind = s.kind;
    const extra = unknownKeys(s, kind === 'postgres' ? ['kind', 'urlEnv'] : ['kind'], (k) => `stores.${name}.${k} is not a ${kind} store key`);
    return kind === 'postgres' && typeof s.urlEnv !== 'string' ? [...extra, `stores.${name}.urlEnv must name the variable holding the postgres URL`] : extra;
  });
}

function deployedExtensionProblems(extensions: unknown, stores: unknown): string[] {
  if (extensions === undefined) return [];
  if (!isPlainObject(extensions)) return ['extensions must be an object'];
  return Object.entries(extensions).flatMap(([name, e]) => {
    if (!isPlainObject(e)) return [`extensions.${name} must be an object`];
    const problems = unknownKeys(e, ['store', 'settings'], (k) => `extensions.${name}.${k} is not an extension key`);
    if (e.store !== undefined && !validStoreRef(e.store, stores)) problems.push(`extensions.${name}.store ${typeof e.store === 'string' ? e.store : JSON.stringify(e.store)} is not in stores`);
    if (e.settings !== undefined && !isPlainObject(e.settings)) problems.push(`extensions.${name}.settings must be an object`);
    return problems;
  });
}

const ROOT_KEYS = ['providers', 'defaultModel', 'timeZone', 'exec', 'stores', 'extensions', 'catalog', 'modelOutageHours'];

function catalogProblems(catalog: unknown, stores: unknown, extensions: unknown): string[] {
  const problems = isPlainObject(extensions) && Object.hasOwn(extensions, 'index') ? ['extensions.index is refused: the catalog is core, so name its store at catalog.store'] : [];
  if (catalog === undefined) return problems;
  if (!isPlainObject(catalog)) return [...problems, 'catalog must be an object'];
  problems.push(...unknownKeys(catalog, ['store'], (k) => `catalog.${k} is not a catalog key`));
  if (catalog.store !== undefined && !validStoreRef(catalog.store, stores)) problems.push(`catalog.store ${typeof catalog.store === 'string' ? catalog.store : JSON.stringify(catalog.store)} is not in stores`);
  return problems;
}

function rootProblems(raw: Record<string, unknown>): string[] {
  const problems = unknownKeys(raw, ROOT_KEYS, (k) => (k === 'services' ? 'unknown top-level key services: it was renamed extensions, and an entry takes only store and settings' : `unknown top-level key ${k}`));
  if (!isPlainObject(raw.providers) || !Object.keys(raw.providers).length) problems.push('providers must be an object naming at least one provider');
  else problems.push(...Object.entries(raw.providers).flatMap(([id, p]) => providerProblems(id, p)));
  if (raw.defaultModel !== undefined && (typeof raw.defaultModel !== 'string' || !parseModelRef(raw.defaultModel))) problems.push('defaultModel must be "provider/model"');
  if (raw.exec !== undefined) problems.push(...execProblems('exec', raw.exec, true));
  problems.push(...storeProblems(raw.stores), ...deployedExtensionProblems(raw.extensions, raw.stores), ...catalogProblems(raw.catalog, raw.stores, raw.extensions));
  if (raw.timeZone !== undefined && !validZone(raw.timeZone)) problems.push('timeZone must be an IANA zone such as America/New_York');
  if (raw.modelOutageHours !== undefined && !(typeof raw.modelOutageHours === 'number' && raw.modelOutageHours > 0 && raw.modelOutageHours <= 168)) problems.push('modelOutageHours must be a number of hours above 0 and at most 168');
  return problems;
}

/** Validates the deployment file's shape, reporting every problem at once. */
export function parseDeployment(raw: unknown): DeploymentConfig {
  const problems = isPlainObject(raw) ? rootProblems(raw) : ['config must be an object'];
  if (problems.length) throw new Error(`invalid deployment config:\n- ${problems.join('\n- ')}`);
  return raw as DeploymentConfig;
}

const UNKNOWN_CONTEXT_WINDOW = 32_768;
const UNKNOWN_MAX_TOKENS = 8_192;
const RESERVED_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const statedContext = (m: Record<string, unknown>) => [isPlainObject(m.meta) ? m.meta.n_ctx : undefined, m.context_length, m.max_model_len].find(positive) as number | undefined;
export const isEmbeddingModel = (m: Record<string, unknown>) => isPlainObject(m.capabilities) && m.capabilities.embeddings === true;
export const isDecisionModel = (m: Record<string, unknown>) =>
  (isPlainObject(m.capabilities) && m.capabilities.decisions === true)
  || (isPlainObject(m.architecture) && Array.isArray(m.architecture.output_modalities) && m.architecture.output_modalities.includes('decisions'));
export const isTranscriptionModel = (m: Record<string, unknown>) =>
  (isPlainObject(m.capabilities) && m.capabilities.audio_transcriptions === true)
  || (
    isPlainObject(m.architecture)
    && Array.isArray(m.architecture.input_modalities)
    && Array.isArray(m.architecture.output_modalities)
    && m.architecture.input_modalities.includes('audio')
    && !m.architecture.input_modalities.includes('text')
    && m.architecture.output_modalities.includes('text')
  );
const chats = (m: Record<string, unknown>) => !isEmbeddingModel(m) && !isDecisionModel(m) && !isTranscriptionModel(m) && (!isPlainObject(m.architecture) || !Array.isArray(m.architecture.output_modalities) || m.architecture.output_modalities.includes('text'));
const sameModel = (id: string, name: string) => id === name || id.endsWith(`/${name}`);

function listedModelLimits(m: Record<string, unknown>, allowChat: boolean, decisionApi: ProviderApi | undefined): ModelLimits | undefined {
  const decision = isDecisionModel(m);
  if (decision ? !decisionApi : !allowChat || !chats(m)) return undefined;
  const context = statedContext(m);
  const modalities = isPlainObject(m.architecture) && Array.isArray(m.architecture.input_modalities) ? m.architecture.input_modalities : undefined;
  return { ...(decision && decisionApi ? { api: decisionApi } : {}), ...(context && { contextWindow: context }), ...(modalities && { images: modalities.includes('image') }) };
}

function listed(body: unknown, apis: readonly ProviderApi[] = ['openai-completions']): Record<string, ModelLimits> {
  const data = isPlainObject(body) && Array.isArray(body.data) ? body.data : [];
  const allowChat = apis.includes('openai-completions');
  const decisionApi = apis.find(isDecisionApi);
  const out: Record<string, ModelLimits> = Object.create(null);
  for (const m of data) {
    if (!isPlainObject(m) || typeof m.id !== 'string' || RESERVED_MODEL_KEYS.has(m.id)) continue;
    const limits = listedModelLimits(m, allowChat, decisionApi);
    if (limits) out[m.id] = limits;
  }
  return { ...out };
}

/** First speech-to-text model id advertised in a provider's `GET /models` response, ignoring chat-picker `hide` lists. */
export function findTranscriptionModel(body: unknown): string | undefined {
  const data = isPlainObject(body) && Array.isArray(body.data) ? body.data : [];
  for (const m of data) {
    if (isPlainObject(m) && typeof m.id === 'string' && !RESERVED_MODEL_KEYS.has(m.id) && isTranscriptionModel(m)) return m.id;
  }
  return undefined;
}

async function discover(id: string, p: ProviderConfig, fetchFn: typeof fetch, env: NodeJS.ProcessEnv = process.env, onListed?: (providerId: string, body: unknown) => void): Promise<Record<string, ModelLimits>> {
  const apis = providerApis(p);
  if (!apis.includes('openai-completions')) return {};
  const u = new URL(p.baseUrl);
  u.search = ''; u.hash = ''; u.pathname = `${u.pathname.replace(/\/+$/, '')}/models`;
  const key = env[providerEnv({ providers: { [id]: p } })[0]];
  try {
    const res = await fetchFn(u.toString(), { signal: AbortSignal.timeout(10_000), redirect: 'error', headers: key ? { authorization: `Bearer ${key}` } : {} });
    if (res.ok) {
      const body = await res.json();
      onListed?.(id, body);
      return listed(body, apis);
    }
    console.error(`providers.${id}: listing models failed with ${res.status}, using the hand-written ones`);
  } catch (err) {
    console.error(`providers.${id}: could not list models, using the hand-written ones: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {};
}

function merged(p: ProviderConfig, found: Record<string, ModelLimits>, elsewhere: string[]): Record<string, ModelLimits> {
  const models: Record<string, ModelLimits> = Object.create(null);
  const listedAs = (m: string) => (Object.hasOwn(found, m) ? m : Object.keys(found).find((id) => sameModel(id, m)));
  for (const [m, l] of Object.entries(p.models ?? {})) if (!RESERVED_MODEL_KEYS.has(m)) models[m] = { ...found[listedAs(m) ?? m], ...l };
  const taken = [...Object.keys(models), ...(p.hide ?? []), ...elsewhere];
  for (const [id, l] of Object.entries(found)) if (!RESERVED_MODEL_KEYS.has(id) && !taken.some((name) => sameModel(id, name))) models[id] = l;
  return { ...models };
}

/** Fills each provider's models with the merge rule above; a provider that cannot list keeps its hand-written ones. */
export async function discoverModels(deployment: DeploymentConfig, fetchFn: typeof fetch = fetch, only?: readonly string[], env: NodeJS.ProcessEnv = process.env, onListed?: (providerId: string, body: unknown) => void): Promise<DeploymentConfig> {
  const written = (other: string) => Object.entries(deployment.providers).flatMap(([id, p]) => (id === other ? [] : Object.keys(p.models ?? {})));
  const providers = Object.fromEntries(await Promise.all(Object.entries(deployment.providers).map(async ([id, p]) => {
    const found = !only || only.includes(id) ? await discover(id, p, fetchFn, env, onListed) : {};
    return [id, { ...p, models: merged(p, found, written(id)) }] as const;
  })));
  return { ...deployment, providers };
}

/** discoverModels, then throws when a defaultModel among the discovered providers is not one of their models. */
export async function resolveDeployment(deployment: DeploymentConfig, fetchFn: typeof fetch = fetch, only?: readonly string[], env?: NodeJS.ProcessEnv): Promise<DeploymentConfig> {
  const resolved = await discoverModels(deployment, fetchFn, only, env);
  const ref = resolved.defaultModel;
  const parsed = ref !== undefined ? parseModelRef(ref) : undefined;
  const problem = ref !== undefined && (!only || (parsed && only.includes(parsed.provider))) ? modelProblems(ref, resolved) : [];
  if (problem.length) throw new Error(`invalid deployment config:\n- defaultModel: ${problem.join('; ')}`);
  return resolved;
}

/** The session models a resolved deployment offers, as provider/model, decision models left out. */
export function availableModels(deployment: DeploymentConfig): Array<{ name: string } & ModelLimits> {
  return Object.entries(deployment.providers).flatMap(([id, p]) => {
    const defaultApi = defaultProviderApi(providerApis(p));
    return Object.entries(p.models ?? {}).filter(([, l]) => !isDecisionApi(l.api ?? defaultApi)).map(([m, l]) => ({ name: `${id}/${m}`, ...l }));
  });
}

export type ModelChoice = { session?: string; default?: string };
export const MODEL_FILE = 'model';
export const DEFAULT_MODEL_FILE = 'default-model';
export const PERMISSIONS_FILE = 'permissions';
export const DEFAULT_PERMISSIONS_FILE = 'default-permissions';
export const CURRENT_AGENT_FILE = 'agent-current.json';

const readTrimmed = (path: string): string | undefined => { try { return readFileSync(path, 'utf8').trim() || undefined; } catch { return undefined; } };

export function readPermissionsMode(dir: string): PermissionsMode {
  for (const name of [PERMISSIONS_FILE, DEFAULT_PERMISSIONS_FILE]) {
    const raw = readTrimmed(join(dir, name));
    if (isPermissionsMode(raw)) return raw;
  }
  return 'auto';
}

/** Extracts the configured `judge.decisionModel` reference, if any. */
export function decisionModelOf(extensions: Record<string, unknown>): { provider: string; modelId: string } | undefined {
  const dm = (extensions.judge as { decisionModel?: unknown } | undefined)?.decisionModel;
  return isPlainObject(dm) && typeof dm.provider === 'string' && dm.provider && typeof dm.modelId === 'string' && dm.modelId
    ? { provider: dm.provider, modelId: dm.modelId }
    : undefined;
}

export function readModelChoice(dir: string): ModelChoice {
  const [session, fallback] = [readTrimmed(join(dir, MODEL_FILE)), readTrimmed(join(dir, DEFAULT_MODEL_FILE))];
  return { ...(session && { session }), ...(fallback && { default: fallback }) };
}

/** A session's model: its own pick, the agent's model, the Settings default, the deployment's defaultModel, then the first available. */
export function resolveModel(agentModel: unknown, deployment: DeploymentConfig, choice: ModelChoice = {}): unknown {
  const usable = (what: string, ref: string | undefined) => {
    if (ref === undefined) return false;
    const problems = modelProblems(ref, deployment);
    if (problems.length) console.error(`${what} ${ref} is skipped: ${problems.join('; ')}`);
    return !problems.length;
  };
  if (usable("the session's model", choice.session)) return choice.session;
  if (agentModel !== undefined) return agentModel;
  if (usable('the Settings default model', choice.default)) return choice.default;
  return deployment.defaultModel ?? availableModels(deployment)[0]?.name;
}

const isConfiguredModel = (deployment: Pick<DeploymentConfig, 'providers'>, provider: string, modelId: string): boolean => {
  const limits = deployment.providers[provider]?.models?.[modelId];
  return limits !== undefined && limits.contextWindow !== undefined;
};

function collectUnconfiguredProviders(v: unknown, deployment: Pick<DeploymentConfig, 'providers'>, needed: Set<string>): void {
  if (typeof v === 'string') {
    const ref = parseModelRef(v);
    if (ref && Object.hasOwn(deployment.providers, ref.provider) && !isConfiguredModel(deployment, ref.provider, ref.modelId)) needed.add(ref.provider);
  } else if (Array.isArray(v)) {
    for (const item of v) collectUnconfiguredProviders(item, deployment, needed);
  } else if (isPlainObject(v)) {
    if (typeof v.provider === 'string' && Object.hasOwn(deployment.providers, v.provider)) {
      if (typeof v.modelId !== 'string' || !isConfiguredModel(deployment, v.provider, v.modelId)) needed.add(v.provider);
    }
    for (const child of Object.values(v)) collectUnconfiguredProviders(child, deployment, needed);
  }
}

/** Providers referenced by an agent definition whose needed models are not already explicitly configured in the deployment. */
export function providersNeedingDiscovery(definition: unknown, deployment: Pick<DeploymentConfig, 'providers' | 'defaultModel'>, choice: ModelChoice = {}): string[] {
  const needed = new Set<string>();
  const def = isPlainObject(definition) ? definition : {};
  const below = def.model === undefined ? [choice.default, deployment.defaultModel] : [def.model];
  const named = [choice.session, ...below].filter((m): m is string => typeof m === 'string');
  for (const m of named) collectUnconfiguredProviders(m, deployment, needed);
  if (!named.length) {
    const fallback = availableModels(deployment)[0];
    if (fallback) collectUnconfiguredProviders(fallback.name, deployment, needed);
    else for (const id of Object.keys(deployment.providers)) needed.add(id);
  }
  collectUnconfiguredProviders(def.extensions, deployment, needed);
  return [...needed];
}

/** The deployment's providers an agent definition names. */
export function referencedProviders(definition: unknown, deployment: Pick<DeploymentConfig, 'providers' | 'defaultModel'>, choice: ModelChoice = {}): string[] {
  const found = new Set<string>();
  const note = (id: unknown) => typeof id === 'string' && Object.hasOwn(deployment.providers, id) && found.add(id);
  const def = isPlainObject(definition) ? definition : {};
  const below = def.model === undefined ? [choice.default, deployment.defaultModel] : [def.model];
  const named = [choice.session, ...below].filter((m): m is string => typeof m === 'string');
  for (const m of named) note(parseModelRef(m)?.provider);
  if (!named.length) Object.keys(deployment.providers).forEach(note);
  const walk = (v: unknown): void => {
    if (typeof v === 'string') note(parseModelRef(v)?.provider);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (isPlainObject(v)) { note(v.provider); Object.values(v).forEach(walk); }
  };
  walk(def.extensions);
  return [...found];
}

function modelProblems(model: unknown, deployment: DeploymentConfig): string[] {
  if (model === undefined) return ["no model is available: name one in the agent, on the Settings page or as the deployment's defaultModel, or give a provider a model"];
  if (typeof model !== 'string') return ['model must be "provider/model"'];
  const ref = parseModelRef(model);
  if (!ref) return ['model must be "provider/model"'];
  return deployment.providers[ref.provider]?.models?.[ref.modelId] ? [] : [`model ${model} is not configured in this deployment`];
}

/** What an agent installs: the names it selects plus their `requires` transitively, each after what it needs. */
export function resolveExtensions(selected: readonly string[], catalog: Catalog): { order: string[]; problems: string[] } {
  const order: string[] = [];
  const problems: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (name: string, path: string[]) => {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'visiting') return void problems.push(`extension dependency cycle: ${[...path.slice(path.indexOf(name)), name].join(' -> ')}`);
    state.set(name, 'visiting');
    const entry = catalog[name];
    for (const dep of [...(entry.requires ?? []), ...(entry.optional ?? []).filter((o) => selected.includes(o))]) {
      if (catalog[dep]) visit(dep, [...path, name]);
      else if (entry.requires?.includes(dep)) problems.push(`extension ${name} requires ${dep}, which is not available`);
    }
    state.set(name, 'done');
    order.push(name);
  };
  for (const name of selected) if (catalog[name]) visit(name, []);
  return { order, problems };
}

// Extensions and retired workflows a pinned snapshot may still select after removal; they load nothing.
const REMOVED_EXTENSIONS: Record<string, string> = { lsp: 'cut 2026-11-03 (#2086)', messages: 'removed 2026-12-09 (#2648)', schedules: 'renamed to automations 2026-12-24' };
const REMOVED_WORKFLOWS: Record<string, string> = { 'news.publish': 'replaced by agentic news-curator skill 2026-12-28 (#2838)' };

function withoutRemoved(raw: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(raw.extensions)) return raw;
  const gone = Object.keys(raw.extensions).filter((name) => name in REMOVED_EXTENSIONS);
  for (const name of gone) console.error(`agent ${String(raw.name)}: extension ${name} was removed (${REMOVED_EXTENSIONS[name]}) and is ignored`);
  const wfCfg = isPlainObject(raw.extensions.workflows) ? raw.extensions.workflows : undefined;
  const wfName = typeof wfCfg?.workflow === 'string' ? wfCfg.workflow : undefined;
  if (wfName && wfName in REMOVED_WORKFLOWS) {
    console.error(`agent ${String(raw.name)}: workflow ${wfName} was removed (${REMOVED_WORKFLOWS[wfName]}) and is ignored`);
    gone.push('workflows');
  }
  return gone.length ? { ...raw, extensions: Object.fromEntries(Object.entries(raw.extensions).filter(([name]) => !gone.includes(name))) } : raw;
}

// shortcut: pinned snapshots from before judge contract v10 name the decision model `classifier`; remove one release after it ships.
function withDecisionModel(raw: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(raw.extensions)) return raw;
  const extensions = Object.fromEntries(Object.entries(raw.extensions).map(([name, c]) => {
    if (!isPlainObject(c) || !('classifier' in c) || 'decisionModel' in c) return [name, c];
    const { classifier, ...rest } = c;
    return [name, { ...rest, decisionModel: classifier }];
  }));
  return { ...raw, extensions };
}

// shortcut: snapshots pinned before the judge became an extension (#2060) keep its settings in the feature's config; remove one release after.
function withJudge(raw: Record<string, unknown>, catalog: Catalog): Record<string, unknown> {
  if (!isPlainObject(raw.extensions) || 'judge' in raw.extensions || !catalog.judge) return raw;
  const extensions = raw.extensions;
  const from = ['github', 'research', 'contracts', 'workflows'].find((n) => isPlainObject(extensions[n]) && ('maxRevisions' in extensions[n] || 'decisionModel' in extensions[n]));
  if (!from) return raw;
  const c = extensions[from] as Record<string, unknown>;
  const judge = { maxRevisions: c.maxRevisions ?? (from === 'workflows' ? 1 : 2), decisionModel: c.decisionModel, judgeModel: c.judgeModel };
  return { ...raw, extensions: { ...extensions, judge: JSON.parse(JSON.stringify(judge)) } };
}

// The model and extensions declaring configSource: 'current' follow the agent's current bundle; the prompt and the rest stay pinned.
export function withCurrentExtensions<T>(pinned: T, current: unknown, catalog: Catalog): T {
  if (!isPlainObject(pinned) || !isPlainObject(current)) return pinned;
  const { model: _pinnedModel, ...rest } = pinned;
  const run: Record<string, unknown> = { ...rest, ...(current.model !== undefined && { model: current.model }) };
  if (!isPlainObject(pinned.extensions) || !isPlainObject(current.extensions)) return run as T;
  const live = new Set(Object.entries(catalog).filter(([, e]) => e.configSource === 'current').map(([name]) => name));
  return {
    ...run,
    extensions: Object.fromEntries([
      ...Object.entries(pinned.extensions).filter(([name]) => !live.has(name)),
      ...Object.entries(current.extensions).filter(([name]) => live.has(name)),
    ]),
  } as T;
}

function extensionProblems(extensions: unknown, deployment: DeploymentConfig, catalog: Catalog): string[] {
  if (!isPlainObject(extensions)) return ['extensions must be an object of name to config'];
  const problems = Object.entries(extensions).flatMap(([name, config]) => catalog[name]
    ? (catalog[name].validate?.(config, deployment) ?? [])
    : [`unknown extension ${name}; available: ${Object.keys(catalog).sort().join(', ')}`]);
  return [...problems, ...resolveExtensions(Object.keys(extensions), catalog).problems];
}

/** Validates an agent definition against the deployment and the catalog, reporting every problem at once. */
export function parseDefinition(input: unknown, deployment: DeploymentConfig, catalog: Catalog, current?: unknown, choice?: ModelChoice): AgentDefinition {
  if (!isPlainObject(input)) throw new Error('invalid agent definition:\n- definition must be an object');
  const raw = withCurrentExtensions(withJudge(withDecisionModel(withoutRemoved(input)), catalog), current, catalog);
  const problems: string[] = [];
  if (typeof raw.name !== 'string' || !raw.name) problems.push('name must be a non-empty string');
  if (!positive(raw.version)) problems.push('version must be a positive integer');
  const model = resolveModel(raw.model, deployment, choice);
  problems.push(...modelProblems(model, deployment));
  if (raw.reasoningEffort !== undefined && !validEffort(raw.reasoningEffort)) problems.push(EFFORT_MESSAGE);
  if ('maxTurns' in raw) console.error(`agent ${String(raw.name)}: maxTurns was removed and is ignored`);
  if (raw.exec !== undefined) problems.push(...execProblems('exec', raw.exec, false));
  problems.push(...retentionProblems(raw.retention), ...compactionProblems(raw.compaction));
  if (raw.prompt !== undefined && (typeof raw.prompt !== 'string' || !raw.prompt)) problems.push('prompt must be a file name');
  problems.push(...extensionProblems(raw.extensions, deployment, catalog));
  if (problems.length) throw new Error(`invalid agent definition:\n- ${problems.join('\n- ')}`);
  const { provider, modelId } = parseModelRef(model as string)!;
  const reasoningEffort = (raw.reasoningEffort as ReasoningEffort | undefined) ?? deployment.providers[provider]?.models?.[modelId]?.reasoningEffort;
  return { ...raw, model, ...(reasoningEffort && { reasoningEffort }) } as AgentDefinition;
}

const BUNDLE_KEYS = ['name', 'version', 'status', 'description', 'aliases', 'model', 'reasoningEffort', 'prompt', 'extensions', 'exec', 'retention', 'compaction'];
const NAME = /^[\w-][\w.-]*$/;
const BUNDLE_FIELDS: Array<[string, (v: unknown) => boolean, string]> = [
  ['status', (v) => v === 'draft' || v === 'promoted', 'status must be draft or promoted'],
  ['description', (v) => typeof v === 'string', 'description must be a string'],
  ['aliases', (v) => Array.isArray(v) && v.every((a) => typeof a === 'string' && NAME.test(a)), 'aliases must be a list of valid agent names'],
  ['model', (v) => typeof v === 'string' && Boolean(parseModelRef(v)), 'model must be "provider/model"'],
  ['reasoningEffort', validEffort, EFFORT_MESSAGE],
  ['prompt', (v) => typeof v === 'string' && /^[^/\\]+$/.test(v), 'prompt must be a bare file name'],
];

/** Strict shape of a repo bundle's agent.json (the Agent bundle contract). */
export function bundleProblems(raw: unknown): string[] {
  if (!isPlainObject(raw)) return ['agent.json must be an object'];
  const problems = unknownKeys(raw, BUNDLE_KEYS, (k) => `unknown key ${k}`);
  if (typeof raw.name !== 'string' || !NAME.test(raw.name)) problems.push('name must match ^[\\w-][\\w.-]*$');
  if (!positive(raw.version)) problems.push('version must be a positive integer');
  for (const [key, ok, message] of BUNDLE_FIELDS) if (raw[key] !== undefined && !ok(raw[key])) problems.push(message);
  if (!isPlainObject(raw.extensions) || !Object.entries(raw.extensions).every(([k, v]) => NAME.test(k) && isPlainObject(v))) {
    problems.push('extensions must be an object of name to config object');
  }
  return [...problems, ...(raw.exec === undefined ? [] : execProblems('exec', raw.exec, false)), ...retentionProblems(raw.retention), ...compactionProblems(raw.compaction)];
}

/** The variables the extensions an agent definition selects declare, for the session process to receive (and drop once read). */
export function declaredEnv(extensions: Record<string, unknown>, catalog: Catalog): string[] {
  return resolveExtensions(Object.keys(extensions), catalog).order.flatMap((name) => {
    const env = catalog[name].env;
    return typeof env === 'function' ? env(extensions[name]) : env ?? [];
  });
}

/** The variables a deployment's model providers read their API keys from. */
export const providerEnv = (deployment: Pick<DeploymentConfig, 'providers'>): string[] =>
  Object.entries(deployment.providers).map(([id, p]) => p.apiKeyEnv ?? `QUACK_${id.toUpperCase().replace(/\W/g, '_')}_API_KEY`);

/** The configured price of a `provider/modelId` key, for pricing recorded tokens at today's rates. */
export const priceOf = (d: DeploymentConfig) => (key: string): Partial<Price> | undefined => {
  const ref = parseModelRef(key);
  return ref ? d.providers[ref.provider]?.models?.[ref.modelId]?.price : undefined;
};

const CLASSIFIERS: Record<Exclude<ProviderApi, 'openai-completions'>, { wireId: string; make: () => ProviderClassifier }> = {
  systemone: { wireId: 'typesafe-system-one', make: typesafeSystemOneApi },
  'openai-decisions': { wireId: 'openai-decisions', make: openAIDecisionsApi },
  'llama-cpp-classify': { wireId: 'llama-cpp-classify', make: llamaCppClassifyApi },
  'pi-decision': { wireId: 'pi-decision', make: piDecisionApi },
};

function buildChatModel(id: string, p: ProviderConfig, m: string, l: ModelLimits, cost: Price) {
  return {
    id: m, name: m, api: 'openai-completions', provider: id, baseUrl: p.baseUrl, reasoning: l.reasoning ?? false, input: l.images ? ['text', 'image'] : ['text'], cost, contextWindow: l.contextWindow ?? UNKNOWN_CONTEXT_WINDOW, maxTokens: l.maxTokens ?? l.contextWindow ?? UNKNOWN_MAX_TOKENS,
    compat: { promptCacheKeyMode: 'enabled', sendSessionAffinityHeaders: true },
    ...(l.reasoning && { thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } }),
    ...(l.thinkingBudget !== undefined && { samplingParams: { thinking_token_budget: l.thinkingBudget } }),
  };
}

function buildOneProvider(id: string, p: ProviderConfig) {
  const apis = providerApis(p);
  const defaultApi = defaultProviderApi(apis);
  const auth = { apiKey: envApiKeyAuth(id, [providerEnv({ providers: { [id]: p } })[0]]) };
  const classifiers: Record<string, ProviderClassifier> = {};
  for (const api of apis) if (api !== 'openai-completions') classifiers[CLASSIFIERS[api].wireId] = CLASSIFIERS[api].make();
  const list: unknown[] = [];
  let hasChat = false;
  for (const [m, l] of Object.entries(p.models ?? {})) {
    const cost: Price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...l.price };
    const mApi = l.api ?? defaultApi;
    if (mApi !== 'openai-completions') {
      if (!l.contextWindow) continue;
      const spec = CLASSIFIERS[mApi];
      classifiers[spec.wireId] ??= spec.make();
      list.push({ id: m, name: m, type: 'classifier', api: spec.wireId, provider: id, baseUrl: p.baseUrl, input: l.images ? ['text', 'image'] : ['text'], cost, contextWindow: l.contextWindow });
      continue;
    }
    hasChat = true;
    list.push(buildChatModel(id, p, m, l, cost));
  }
  const useChat = hasChat || apis.includes('openai-completions');
  const created = createProvider({
    id, baseUrl: p.baseUrl, auth, models: list as never,
    ...(useChat ? { api: openAICompletionsApi() } : {}),
    ...(Object.keys(classifiers).length ? { classifiers } : {}),
  });
  return useChat ? retryEngineBusy(created) : created;
}

export function buildModels(deployment: DeploymentConfig, env?: NodeJS.ProcessEnv): MutableModels {
  const models = createModels(env ? {
    authContext: {
      env: async (name) => {
        const trimmed = env[name]?.trim();
        return trimmed || undefined;
      },
      fileExists: async () => false,
    },
  } : undefined);
  for (const [id, p] of Object.entries(deployment.providers)) models.setProvider(buildOneProvider(id, p));
  return models;
}

export type DeploymentExtensions = Array<(() => Extension[]) & { env?: readonly string[] }>;
export const deploymentEnv = (always: DeploymentExtensions): string[] => always.flatMap((e) => e.env ?? []);

export async function agentSpec(def: AgentDefinition, catalog: Catalog, always: DeploymentExtensions = []): Promise<AgentSpec> {
  const extensions: Extension[] = [];
  for (const name of resolveExtensions(Object.keys(def.extensions), catalog).order) extensions.push(...(await catalog[name](def.extensions[name])));
  return {
    model: parseModelRef(def.model)!,
    ...(def.reasoningEffort && { reasoningEffort: def.reasoningEffort }),
    ...(def.exec?.timeoutSeconds && { commandTimeoutSeconds: def.exec.timeoutSeconds }),
    ...(def.compaction && { compaction: def.compaction }),
    extensions: [...extensions, ...always.flatMap((make) => make())],
  };
}

/** Reads an agent definition file and the prompt file it names (resolved beside it) into an agent spec. */
export async function loadAgent(path: string, deployment: DeploymentConfig, catalog: Catalog, always: DeploymentExtensions = [], current?: unknown, choice?: ModelChoice): Promise<AgentSpec> {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (err) {
    throw new Error(`reading ${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const def = parseDefinition(raw, deployment, catalog, current, choice);
  const instructions = def.prompt ? readFileSync(resolve(dirname(path), def.prompt), 'utf8') : undefined;
  return { ...(await agentSpec(def, catalog, always)), instructions };
}
