import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createModels, createProvider, envApiKeyAuth, type MutableModels, type ProviderClassifier, type ThinkingLevel } from '@earendil-works/pi-ai';
import { llamaCppClassifyApi } from '@earendil-works/pi-ai/api/llama-cpp-classify.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIDecisionsApi } from '@earendil-works/pi-ai/api/openai-decisions.lazy';
import { piDecisionApi } from '@earendil-works/pi-ai/api/pi-decision.lazy';
import { typesafeSystemOneApi } from '@earendil-works/pi-ai/api/typesafe-system-one.lazy';
import type { Extension } from '@earendil-works/pi-durable';
import { defaultProviderApi, isDecisionApi, isPermissionsMode, PROVIDER_APIS, retryEngineBusy, type ExtensionEntry, type PermissionsMode, type ProviderApi, type StoreEntry } from '@quack/sdk';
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

/** `images` declares image input; without it pi-ai replaces image blocks with a text placeholder before the request. A model with no `contextWindow` runs with UNKNOWN_CONTEXT_WINDOW. */
export type ModelLimits = { /** Protocol override when a multi-protocol provider serves both chat and decision models. */ api?: ProviderApi; /** Optional per-model capacity override (0 = explicitly ungated, positive = dedicated slots, omitted = inherit provider). */ capacity?: number; contextWindow?: number; maxTokens?: number; /** Caps per-request thinking tokens via `thinking_token_budget` (Strata / vLLM). */ thinkingBudget?: number; /** Default client-side `reasoning_effort` for this model; an agent's own `reasoningEffort` overrides it. */ reasoningEffort?: ReasoningEffort; reasoning?: boolean; images?: boolean; /** A notional price per million tokens (power, say); omitted parts are free. pi-ai turns it into each call's `usage.cost`. */ price?: Partial<Price> };
type Price = { input: number; output: number; cacheRead: number; cacheWrite: number };
const PRICE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];
/** Providers speak one or more protocols (`openai-completions` for chat; `systemone`, `openai-decisions`, `llama-cpp-classify`, `pi-decision` for classifiers). */
type ProviderConfig = { baseUrl: string; api?: ProviderApi; apis?: ProviderApi[]; apiKeyEnv?: string; /** How many sessions the capacity gate lets this provider serve at once. */ capacity?: number; /** Hand-written entries; `resolveDeployment` merges them over what `GET {baseUrl}/models` states. */ models?: Record<string, ModelLimits>; /** Listed ids that are not session models, such as embedding models; matched as hand-written names are (see sameModel). */ hide?: string[] };

/** Per deployment: the OpenAI-compatible providers sessions may use. */
export type DeploymentConfig = { providers: Record<string, ProviderConfig>; /** The provider/model of agents that name none, below the Settings default; absent, the first available model. */ defaultModel?: string; timeZone?: string; /** Named stores consumers reference by name. */ stores?: Record<string, StoreEntry>; /** The core session catalog's store, a stores name; absent is a sqlite file in the data dir. */ catalog?: { store?: string }; /** Extensions mounted in-process under /apps/<name>; the shape of each one's `settings` is the extension's own. */ extensions?: Record<string, ExtensionEntry>; /** How agent shells are confined; see ExecPolicy. */ exec?: ExecPolicy; /** How long a run waits out a failing model endpoint before it ends in error; default 6. */ modelOutageHours?: number };

/** Per agent: its model as provider/model (parseDefinition resolves it with resolveModel), a prompt file beside it, and the extensions it selects by name with their config. */
export type AgentDefinition = { name: string; version: number; model: string; reasoningEffort?: ReasoningEffort; prompt?: string; extensions: Record<string, unknown>; /** The longest one shell command may run for this agent. */ exec?: { timeoutSeconds?: number }; /** How long an idle session keeps its log and workspace; absent keeps it forever. A retention sweep enforces it. */ retention?: { idleDays: number }; /** Optional idle compaction settings: threshold is a fraction of the model's contextWindow in (0, 1). */ compaction?: CompactionConfig };

/** An entry turns an agent's config into installed extensions; `env` names what it reads from the session process, which only agents selecting it receive. */
export type CatalogEntry = ((config: unknown) => Extension[] | Promise<Extension[]>) & { env?: readonly string[] | ((config: unknown) => readonly string[]); validate?: (config: unknown, deployment: DeploymentConfig) => string[]; requires?: readonly string[]; optional?: readonly string[]; configSource?: 'pinned' | 'current' };
/** Extensions compiled into the runtime image, by name. */
export type Catalog = Record<string, CatalogEntry>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const positive = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v > 0;

const idList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((h) => typeof h === 'string'));

function providerApiProblems(id: string, p: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (p.api !== undefined && !isProviderApi(p.api)) out.push(`providers.${id}.api must be one of ${PROVIDER_APIS.join(', ')}`);
  if (p.apis !== undefined && (!Array.isArray(p.apis) || p.apis.length === 0 || !p.apis.every(isProviderApi))) {
    out.push(`providers.${id}.apis must be a non-empty list of ${PROVIDER_APIS.join(', ')}`);
  }
  return out;
}

function providerProblems(id: string, p: unknown): string[] {
  if (!isObject(p)) return [`providers.${id} must be an object`];
  const problems: string[] = [...providerApiProblems(id, p)];
  if (typeof p.baseUrl !== 'string' || !/^https?:\/\//.test(p.baseUrl)) problems.push(`providers.${id}.baseUrl must be an http(s) URL`);
  if (p.apiKeyEnv !== undefined && typeof p.apiKeyEnv !== 'string') problems.push(`providers.${id}.apiKeyEnv must be a string`);
  if (p.capacity !== undefined && !positive(p.capacity)) problems.push(`providers.${id}.capacity must be a positive integer`);
  if (!idList(p.hide)) problems.push(`providers.${id}.hide must be a list of model ids`);
  if (p.models === undefined) return problems;
  if (!isObject(p.models)) return [...problems, `providers.${id}.models must be an object`];
  return [...problems, ...Object.entries(p.models).flatMap(([m, l]) => limitProblems(`providers.${id}.models.${m}`, l))];
}

function limitProblems(at: string, l: unknown): string[] {
  if (!isObject(l)) return [`${at} must be an object`];
  const problems = ['contextWindow', 'maxTokens', 'thinkingBudget'].filter((k) => l[k] !== undefined && !positive(l[k])).map((k) => `${at}.${k} must be a positive integer`);
  problems.push(...['reasoning', 'images'].filter((k) => l[k] !== undefined && typeof l[k] !== 'boolean').map((k) => `${at}.${k} must be a boolean`));
  if (l.api !== undefined && !isProviderApi(l.api)) problems.push(`${at}.api must be one of ${PROVIDER_APIS.join(', ')}`);
  if (l.capacity !== undefined && (typeof l.capacity !== 'number' || !Number.isInteger(l.capacity) || l.capacity < 0)) {
    problems.push(`${at}.capacity must be a non-negative integer`);
  }
  if (l.reasoningEffort !== undefined && !validEffort(l.reasoningEffort)) problems.push(`${at}.${EFFORT_MESSAGE}`);
  return [...problems, ...priceProblems(`${at}.price`, l.price)];
}

function priceProblems(at: string, p: unknown): string[] {
  if (p === undefined) return [];
  const ok = isObject(p) && Object.entries(p).every(([k, v]) => PRICE_KEYS.includes(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0);
  return ok ? [] : [`${at} must map ${PRICE_KEYS.join(', ')} to non-negative numbers (per million tokens)`];
}

function execProblems(at: string, e: unknown, deployment: boolean): string[] {
  if (!isObject(e)) return [`${at} must be an object`];
  const problems: string[] = [];
  if (e.timeoutSeconds !== undefined && !positive(e.timeoutSeconds)) problems.push(`${at}.timeoutSeconds must be a positive integer`);
  if (!deployment) {
    for (const key of Object.keys(e)) if (key !== 'timeoutSeconds') problems.push(`${at}.${key} is set by the deployment, not an agent`);
    return problems;
  }
  if (e.env !== undefined && !(Array.isArray(e.env) && e.env.every((n) => typeof n === 'string'))) problems.push(`${at}.env must be a list of variable names`);
  const limits = e.limits;
  const known = ['addressSpaceMb', 'maxProcs', 'maxFileSizeMb'];
  if (limits !== undefined && !(isObject(limits) && Object.entries(limits).every(([k, v]) => known.includes(k) && Number.isInteger(v) && (v as number) >= 0))) problems.push(`${at}.limits must map ${known.join(', ')} to non-negative integers`);
  return problems;
}

function retentionProblems(r: unknown): string[] {
  return r === undefined || (isObject(r) && positive(r.idleDays) && Object.keys(r).length === 1) ? [] : ['retention must be { idleDays: positive integer }'];
}

function compactionProblems(c: unknown): string[] {
  if (c === undefined) return [];
  if (!isObject(c)) return ['compaction must be an object'];
  const problems = Object.keys(c).filter((k) => k !== 'idle').map((k) => `compaction.${k} is not a compaction key`);
  if (c.idle === undefined) return problems;
  if (!isObject(c.idle)) return [...problems, 'compaction.idle must be an object'];
  for (const k of Object.keys(c.idle)) if (k !== 'enabled' && k !== 'threshold') problems.push(`compaction.idle.${k} is not an idle compaction key`);
  if (typeof c.idle.enabled !== 'boolean') problems.push('compaction.idle.enabled must be a boolean');
  if (c.idle.threshold !== undefined && !(typeof c.idle.threshold === 'number' && Number.isFinite(c.idle.threshold) && c.idle.threshold > 0 && c.idle.threshold < 1)) {
    problems.push('compaction.idle.threshold must be a number between 0 and 1 (exclusive)');
  }
  return problems;
}

function validZone(z: unknown): boolean {
  try {
    return typeof z === 'string' && !!new Intl.DateTimeFormat('en', { timeZone: z });
  } catch {
    return false;
  }
}

function storeProblems(stores: unknown): string[] {
  if (stores === undefined) return [];
  if (!isObject(stores)) return ['stores must be an object'];
  return Object.entries(stores).flatMap(([name, s]) => {
    if (!isObject(s) || (s.kind !== 'sqlite' && s.kind !== 'postgres')) return [`stores.${name}.kind must be sqlite or postgres`];
    const kind = s.kind;
    const extra = Object.keys(s).filter((k) => k !== 'kind' && !(kind === 'postgres' && k === 'urlEnv')).map((k) => `stores.${name}.${k} is not a ${kind} store key`);
    return kind === 'postgres' && typeof s.urlEnv !== 'string' ? [...extra, `stores.${name}.urlEnv must name the variable holding the postgres URL`] : extra;
  });
}

function deployedExtensionProblems(extensions: unknown, stores: unknown): string[] {
  if (extensions === undefined) return [];
  if (!isObject(extensions)) return ['extensions must be an object'];
  return Object.entries(extensions).flatMap(([name, e]) => {
    if (!isObject(e)) return [`extensions.${name} must be an object`];
    const problems = Object.keys(e).filter((k) => !['store', 'settings'].includes(k)).map((k) => `extensions.${name}.${k} is not an extension key`);
    if (e.store !== undefined && !(typeof e.store === 'string' && isObject(stores) && Object.hasOwn(stores, e.store))) problems.push(`extensions.${name}.store ${typeof e.store === 'string' ? e.store : JSON.stringify(e.store)} is not in stores`);
    if (e.settings !== undefined && !isObject(e.settings)) problems.push(`extensions.${name}.settings must be an object`);
    return problems;
  });
}

const ROOT_KEYS = ['providers', 'defaultModel', 'timeZone', 'exec', 'stores', 'extensions', 'catalog', 'modelOutageHours'];

// The catalog is core: its store is named at the root, checked against stores like an extension's.
function catalogProblems(catalog: unknown, stores: unknown, extensions: unknown): string[] {
  const problems = isObject(extensions) && Object.hasOwn(extensions, 'index') ? ['extensions.index is refused: the catalog is core, so name its store at catalog.store'] : [];
  if (catalog === undefined) return problems;
  if (!isObject(catalog)) return [...problems, 'catalog must be an object'];
  problems.push(...Object.keys(catalog).filter((k) => k !== 'store').map((k) => `catalog.${k} is not a catalog key`));
  if (catalog.store !== undefined && !(typeof catalog.store === 'string' && isObject(stores) && Object.hasOwn(stores, catalog.store))) problems.push(`catalog.store ${typeof catalog.store === 'string' ? catalog.store : JSON.stringify(catalog.store)} is not in stores`);
  return problems;
}

function rootProblems(raw: Record<string, unknown>): string[] {
  const problems = Object.keys(raw).filter((k) => !ROOT_KEYS.includes(k)).map((k) => (k === 'services' ? 'unknown top-level key services: it was renamed extensions, and an entry takes only store and settings' : `unknown top-level key ${k}`));
  if (!isObject(raw.providers) || Object.keys(raw.providers).length === 0) problems.push('providers must be an object naming at least one provider');
  else problems.push(...Object.entries(raw.providers).flatMap(([id, p]) => providerProblems(id, p)));
  if (raw.defaultModel !== undefined && (typeof raw.defaultModel !== 'string' || !/^[^/]+\/.+$/.test(raw.defaultModel))) problems.push('defaultModel must be "provider/model"');
  if (raw.exec !== undefined) problems.push(...execProblems('exec', raw.exec, true));
  problems.push(...storeProblems(raw.stores), ...deployedExtensionProblems(raw.extensions, raw.stores), ...catalogProblems(raw.catalog, raw.stores, raw.extensions));
  if (raw.timeZone !== undefined && !validZone(raw.timeZone)) problems.push('timeZone must be an IANA zone such as America/New_York');
  if (raw.modelOutageHours !== undefined && !(typeof raw.modelOutageHours === 'number' && raw.modelOutageHours > 0 && raw.modelOutageHours <= 168)) problems.push('modelOutageHours must be a number of hours above 0 and at most 168');
  return problems;
}

/** Validates the deployment file's shape, reporting every problem at once. Model limits are not complete until `resolveDeployment` merges what the providers state. */
export function parseDeployment(raw: unknown): DeploymentConfig {
  const problems = isObject(raw) ? rootProblems(raw) : ['config must be an object'];
  if (problems.length) throw new Error(`invalid deployment config:\n- ${problems.join('\n- ')}`);
  return raw as DeploymentConfig;
}

const splitRef = (ref: string) => [ref.slice(0, ref.indexOf('/')), ref.slice(ref.indexOf('/') + 1)] as const;

/** The context window a model whose provider states none runs with: small, so compaction starts early on any real window, and an overflow compacts too. */
const UNKNOWN_CONTEXT_WINDOW = 32_768;
// A quarter of that window, so a completion's budget leaves room for the prompt on a window smaller than the guess.
const UNKNOWN_MAX_TOKENS = 8_192;

// The context field names llama.cpp (`meta.n_ctx`), OpenRouter and llama-swap (`context_length`) and vLLM (`max_model_len`) list.
const statedContext = (m: Record<string, unknown>) => [isObject(m.meta) ? m.meta.n_ctx : undefined, m.context_length, m.max_model_len].find(positive) as number | undefined;
const isEmbeddingModel = (m: Record<string, unknown>) => isObject(m.capabilities) && m.capabilities.embeddings === true;
const isDecisionModel = (m: Record<string, unknown>) =>
  (isObject(m.capabilities) && m.capabilities.decisions === true)
  || (isObject(m.architecture) && Array.isArray(m.architecture.output_modalities) && m.architecture.output_modalities.includes('decisions'));
// A model whose stated outputs leave out text (an embedding model, say) writes no chat replies.
const chats = (m: Record<string, unknown>) => !isEmbeddingModel(m) && !isDecisionModel(m) && (!isObject(m.architecture) || !Array.isArray(m.architecture.output_modalities) || m.architecture.output_modalities.includes('text'));

function listedModelLimits(m: Record<string, unknown>, allowChat: boolean, decisionApi: ProviderApi | undefined): ModelLimits | undefined {
  const decision = isDecisionModel(m);
  if (decision ? !decisionApi : !allowChat || !chats(m)) return undefined;
  const context = statedContext(m);
  const modalities = isObject(m.architecture) && Array.isArray(m.architecture.input_modalities) ? m.architecture.input_modalities : undefined;
  return {
    ...(decision && decisionApi ? { api: decisionApi } : {}),
    ...(context && { contextWindow: context }),
    ...(modalities && { images: modalities.includes('image') }),
  };
}

/** What `GET {baseUrl}/models` states: ids always, a context window, input modalities, and decision protocol where listed. */
function listed(body: unknown, apis: readonly ProviderApi[] = ['openai-completions']): Record<string, ModelLimits> {
  const data = isObject(body) && Array.isArray(body.data) ? body.data : [];
  const allowChat = apis.includes('openai-completions');
  const decisionApi = apis.find((a) => isDecisionApi(a));
  const out: Record<string, ModelLimits> = Object.create(null) as Record<string, ModelLimits>;
  for (const m of data) {
    if (!isObject(m) || typeof m.id !== 'string' || RESERVED_MODEL_KEYS.has(m.id)) continue;
    const limits = listedModelLimits(m, allowChat, decisionApi);
    if (limits) out[m.id] = limits;
  }
  return { ...out };
}

/** A listed id is a hand-written model when it is that name or ends in `/<name>`, as a proxy lists a peer's model (`peer/qwen`). */
const sameModel = (id: string, name: string) => id === name || id.endsWith(`/${name}`);

const RESERVED_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function modelsEndpoint(baseUrl: string): string {
  const u = new URL(baseUrl);
  u.search = '';
  u.hash = '';
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/models`;
  return u.toString();
}

async function discover(id: string, p: ProviderConfig, fetchFn: typeof fetch, env: NodeJS.ProcessEnv = process.env): Promise<Record<string, ModelLimits>> {
  const apis = providerApis(p);
  // Dedicated decision-only endpoints (no openai-completions) list no models; their limits are hand-written.
  if (!apis.includes('openai-completions')) return {};
  const key = env[providerEnv({ providers: { [id]: p } })[0]];
  try {
    const res = await fetchFn(modelsEndpoint(p.baseUrl), { signal: AbortSignal.timeout(10_000), redirect: 'error', headers: key ? { authorization: `Bearer ${key}` } : {} });
    if (res.ok) return listed(await res.json(), apis);
    console.error(`providers.${id}: listing models failed with ${res.status}, using the hand-written ones`);
    return {};
  } catch (err) {
    console.error(`providers.${id}: could not list models, using the hand-written ones: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
}

// Hand-written models first, each over what its listed id states, then the listed ids left: none in `hide`, and none another provider writes (Clef on the same proxy).
function merged(p: ProviderConfig, found: Record<string, ModelLimits>, elsewhere: string[]): Record<string, ModelLimits> {
  const models: Record<string, ModelLimits> = Object.create(null) as Record<string, ModelLimits>;
  const listedAs = (m: string) => (Object.hasOwn(found, m) ? m : Object.keys(found).find((id) => sameModel(id, m)));
  for (const [m, l] of Object.entries(p.models ?? {})) {
    if (!RESERVED_MODEL_KEYS.has(m)) models[m] = { ...found[listedAs(m) ?? m], ...l };
  }
  const taken = [...Object.keys(models), ...(p.hide ?? []), ...elsewhere];
  for (const [id, l] of Object.entries(found)) if (!RESERVED_MODEL_KEYS.has(id) && !taken.some((name) => sameModel(id, name))) models[id] = l;
  return { ...models };
}

/** Fills each provider's models with the merge rule above; a provider that cannot list keeps its hand-written ones.
 * `only` limits discovery to those provider ids (see referencedProviders): the rest keep their hand-written models. */
export async function discoverModels(deployment: DeploymentConfig, fetchFn: typeof fetch = fetch, only?: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<DeploymentConfig> {
  const wanted = (id: string) => !only || only.includes(id);
  const written = (other: string) => Object.entries(deployment.providers).flatMap(([id, p]) => (id === other ? [] : Object.keys(p.models ?? {})));
  const providers = Object.fromEntries(await Promise.all(Object.entries(deployment.providers).map(async ([id, p]) => {
    const found = wanted(id) ? await discover(id, p, fetchFn, env) : {};
    return [id, { ...p, models: merged(p, found, written(id)) }] as const;
  })));
  return { ...deployment, providers };
}

/** discoverModels, then throws when a defaultModel among the discovered providers is not one of their models. */
export async function resolveDeployment(deployment: DeploymentConfig, fetchFn: typeof fetch = fetch, only?: readonly string[]): Promise<DeploymentConfig> {
  const resolved = await discoverModels(deployment, fetchFn, only);
  const ref = resolved.defaultModel;
  const problem = ref !== undefined && (!only || only.includes(splitRef(ref)[0])) ? modelProblems(ref, resolved) : [];
  if (problem.length) throw new Error(`invalid deployment config:\n- defaultModel: ${problem.join('; ')}`);
  return resolved;
}

/** The session models a resolved deployment offers, as provider/model, decision models left out. */
export function availableModels(deployment: DeploymentConfig): Array<{ name: string } & ModelLimits> {
  return Object.entries(deployment.providers).flatMap(([id, p]) => {
    const defaultApi = defaultProviderApi(providerApis(p));
    return Object.entries(p.models ?? {})
      .filter(([, l]) => !isDecisionApi(l.api ?? defaultApi))
      .map(([m, l]) => ({ name: `${id}/${m}`, ...l }));
  });
}

/** What a person chose outside the agent's bundle: the session's own pick and the Settings default, which the distributor writes into the session dir. */
export type ModelChoice = { session?: string; default?: string };
/** The session's pick, beside `agent` in the session dir and outside the pinned snapshot, so a pick never changes the pin. */
export const MODEL_FILE = 'model';
/** The Settings default as of the process's start; the distributor rewrites it before each start. */
export const DEFAULT_MODEL_FILE = 'default-model';
/** The session's permissions mode (`ask` or `auto`), read live on each gated approval without restarting the process. */
export const PERMISSIONS_FILE = 'permissions';
/** The Settings default permissions mode, kept in sync by the distributor. */
export const DEFAULT_PERMISSIONS_FILE = 'default-permissions';

export function readPermissionsMode(dir: string): PermissionsMode {
  for (const name of [PERMISSIONS_FILE, DEFAULT_PERMISSIONS_FILE]) {
    try {
      const raw = readFileSync(join(dir, name), 'utf8').trim();
      if (isPermissionsMode(raw)) return raw;
    } catch { /* absent */ }
  }
  return 'auto';
}

/** Extracts the configured `judge.decisionModel` reference, if any. */
export function decisionModelOf(extensions: Record<string, unknown>): { provider: string; modelId: string } | undefined {
  const judge = extensions.judge as { decisionModel?: unknown } | undefined;
  const dm = judge?.decisionModel;
  if (dm && typeof dm === 'object') {
    const { provider, modelId } = dm as { provider?: unknown; modelId?: unknown };
    if (typeof provider === 'string' && provider && typeof modelId === 'string' && modelId) return { provider, modelId };
  }
  return undefined;
}

export function readModelChoice(dir: string): ModelChoice {
  const read = (name: string) => {
    try {
      return readFileSync(join(dir, name), 'utf8').trim() || undefined;
    } catch {
      return undefined;
    }
  };
  const [session, fallback] = [read(MODEL_FILE), read(DEFAULT_MODEL_FILE)];
  return { ...(session && { session }), ...(fallback && { default: fallback }) };
}

/** A session's model: its own pick, the agent's model, the Settings default, the deployment's defaultModel, then the first available.
 * A pick or Settings default no longer available is skipped with a warning, so a model that left its provider never strands a session. */
export function resolveModel(agentModel: unknown, deployment: DeploymentConfig, choice: ModelChoice = {}): unknown {
  const usable = (what: string, ref: string | undefined) => {
    if (ref === undefined) return false;
    const problems = modelProblems(ref, deployment);
    if (problems.length) console.error(`${what} ${ref} is skipped: ${problems.join('; ')}`);
    return !problems.length;
  };
  if (usable('the session\'s model', choice.session)) return choice.session;
  if (agentModel !== undefined) return agentModel;
  if (usable('the Settings default model', choice.default)) return choice.default;
  return deployment.defaultModel ?? availableModels(deployment)[0]?.name;
}

/** The deployment's providers an agent definition names: every model resolveModel may pick (all providers when none is named, for the first available),
 * and any "provider/model" string or `{ provider }` object in its extension config. */
export function referencedProviders(definition: unknown, deployment: Pick<DeploymentConfig, 'providers' | 'defaultModel'>, choice: ModelChoice = {}): string[] {
  const found = new Set<string>();
  const note = (id: unknown) => typeof id === 'string' && Object.hasOwn(deployment.providers, id) && found.add(id);
  const def = isObject(definition) ? definition : {};
  // The defaults below an agent's own model are never reached, so they are not asked.
  const below = def.model === undefined ? [choice.default, deployment.defaultModel] : [def.model];
  const named = [choice.session, ...below].filter((m): m is string => typeof m === 'string');
  for (const m of named) note(splitRef(m)[0]);
  if (!named.length) Object.keys(deployment.providers).forEach(note);
  const walk = (v: unknown): void => {
    if (typeof v === 'string' && v.includes('/')) note(splitRef(v)[0]);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (isObject(v)) {
      note(v.provider);
      Object.values(v).forEach(walk);
    }
  };
  walk(def.extensions);
  return [...found];
}

function modelProblems(model: unknown, deployment: DeploymentConfig): string[] {
  if (model === undefined) return ['no model is available: name one in the agent, on the Settings page or as the deployment\'s defaultModel, or give a provider a model'];
  if (typeof model !== 'string' || !model.includes('/')) return ['model must be "provider/model"'];
  const limits = deployment.providers[splitRef(model)[0]]?.models?.[splitRef(model)[1]];
  return limits ? [] : [`model ${model} is not configured in this deployment`];
}

/** What an agent installs: the names it selects plus their `requires` transitively, each after what it needs (selected `optional` ones too); problems name a missing requirement or a cycle. */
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
  // Unknown selected names are reported by parseDefinition, not here.
  for (const name of selected) if (catalog[name]) visit(name, []);
  return { order, problems };
}

// Extensions a pinned snapshot may still select after they were removed; they load nothing.
const REMOVED_EXTENSIONS: Record<string, string> = { lsp: 'cut 2026-11-03 (#2086)', messages: 'removed 2026-12-09 (#2648)', schedules: 'renamed to automations 2026-12-24' };

function withoutRemoved(raw: Record<string, unknown>): Record<string, unknown> {
  if (!isObject(raw.extensions)) return raw;
  const gone = Object.keys(raw.extensions).filter((name) => name in REMOVED_EXTENSIONS);
  for (const name of gone) console.error(`agent ${String(raw.name)}: extension ${name} was removed (${REMOVED_EXTENSIONS[name]}) and is ignored`);
  return gone.length ? { ...raw, extensions: Object.fromEntries(Object.entries(raw.extensions).filter(([name]) => !gone.includes(name))) } : raw;
}

// shortcut: pinned snapshots from before judge contract v10 name the decision model `classifier`; remove one release after it ships.
function withDecisionModel(raw: Record<string, unknown>): Record<string, unknown> {
  if (!isObject(raw.extensions)) return raw;
  const extensions = Object.fromEntries(Object.entries(raw.extensions).map(([name, c]) => {
    if (!isObject(c) || !('classifier' in c) || 'decisionModel' in c) return [name, c];
    const { classifier, ...rest } = c;
    return [name, { ...rest, decisionModel: classifier }];
  }));
  return { ...raw, extensions };
}

// shortcut: snapshots pinned before the judge became an extension (#2060) keep its settings in the feature's config; remove one release after.
// Workflow cards were judged with one revision, the rest with two.
function withJudge(raw: Record<string, unknown>, catalog: Catalog): Record<string, unknown> {
  if (!isObject(raw.extensions) || 'judge' in raw.extensions || !catalog.judge) return raw;
  const extensions = raw.extensions;
  const from = ['github', 'research', 'contracts', 'workflows'].find((n) => isObject(extensions[n]) && ('maxRevisions' in extensions[n] || 'decisionModel' in extensions[n]));
  if (!from) return raw;
  const c = extensions[from] as Record<string, unknown>;
  const judge = { maxRevisions: c.maxRevisions ?? (from === 'workflows' ? 1 : 2), decisionModel: c.decisionModel, judgeModel: c.judgeModel };
  return { ...raw, extensions: { ...extensions, judge: JSON.parse(JSON.stringify(judge)) } };
}

/** The current bundle's agent.json of a session's agent, which the distributor writes into the session dir before each start. */
export const CURRENT_AGENT_FILE = 'agent-current.json';

// The model and extensions declaring configSource: 'current' follow the agent's current bundle; the prompt and the rest stay pinned.
export function withCurrentExtensions<T>(pinned: T, current: unknown, catalog: Catalog): T {
  if (!isObject(pinned) || !isObject(current)) return pinned;
  // A current bundle without a model drops the pin so the deployment default applies, as it does for the bundle itself.
  const { model: _pinnedModel, ...rest } = pinned;
  const run: Record<string, unknown> = { ...rest, ...(current.model !== undefined && { model: current.model }) };
  if (!isObject(pinned.extensions) || !isObject(current.extensions)) return run as T;
  const live = new Set(Object.entries(catalog).filter(([, e]) => e.configSource === 'current').map(([name]) => name));
  const kept = Object.entries(pinned.extensions).filter(([name]) => !live.has(name));
  const fromCurrent = Object.entries(current.extensions).filter(([name]) => live.has(name));
  return { ...run, extensions: Object.fromEntries([...kept, ...fromCurrent]) } as T;
}

function extensionProblems(extensions: unknown, deployment: DeploymentConfig, catalog: Catalog): string[] {
  if (!isObject(extensions)) return ['extensions must be an object of name to config'];
  const problems = Object.entries(extensions).flatMap(([name, config]) => catalog[name]
    ? (catalog[name].validate?.(config, deployment) ?? [])
    : [`unknown extension ${name}; available: ${Object.keys(catalog).sort().join(', ')}`]);
  return [...problems, ...resolveExtensions(Object.keys(extensions), catalog).problems];
}

/** Validates an agent definition against the deployment and the catalog, reporting every problem at once; `current` is its agent's current bundle (see withCurrentExtensions), `choice` the person's (see resolveModel). */
export function parseDefinition(input: unknown, deployment: DeploymentConfig, catalog: Catalog, current?: unknown, choice?: ModelChoice): AgentDefinition {
  if (!isObject(input)) throw new Error('invalid agent definition:\n- definition must be an object');
  const raw = withCurrentExtensions(withJudge(withDecisionModel(withoutRemoved(input)), catalog), current, catalog);
  const problems: string[] = [];
  if (typeof raw.name !== 'string' || raw.name.length === 0) problems.push('name must be a non-empty string');
  if (!positive(raw.version)) problems.push('version must be a positive integer');
  const model = resolveModel(raw.model, deployment, choice);
  problems.push(...modelProblems(model, deployment));
  if (raw.reasoningEffort !== undefined && !validEffort(raw.reasoningEffort)) problems.push(EFFORT_MESSAGE);
  // Pinned snapshots are immutable history and may still carry the removed key, so it is ignored, not rejected.
  if ('maxTurns' in raw) console.error(`agent ${String(raw.name)}: maxTurns was removed and is ignored`);
  if (raw.exec !== undefined) problems.push(...execProblems('exec', raw.exec, false));
  problems.push(...retentionProblems(raw.retention), ...compactionProblems(raw.compaction));
  if (raw.prompt !== undefined && (typeof raw.prompt !== 'string' || !raw.prompt)) problems.push('prompt must be a file name');
  problems.push(...extensionProblems(raw.extensions, deployment, catalog));
  if (problems.length) throw new Error(`invalid agent definition:\n- ${problems.join('\n- ')}`);
  const [providerId, modelId] = splitRef(model as string);
  const reasoningEffort = (raw.reasoningEffort as ReasoningEffort | undefined) ?? deployment.providers[providerId]?.models?.[modelId]?.reasoningEffort;
  return { ...raw, model, ...(reasoningEffort && { reasoningEffort }) } as AgentDefinition;
}

const BUNDLE_KEYS = ['name', 'version', 'status', 'description', 'aliases', 'model', 'reasoningEffort', 'prompt', 'extensions', 'exec', 'retention', 'compaction'];
const NAME = /^[\w-][\w.-]*$/;
const validExtensionsMap = (ext: unknown) => isObject(ext) && Object.entries(ext).every(([k, v]) => NAME.test(k) && isObject(v));
const validAliases = (v: unknown) => Array.isArray(v) && v.every((a) => typeof a === 'string' && NAME.test(a));

const BUNDLE_FIELDS: Array<[string, (v: unknown) => boolean, string]> = [
  ['status', (v) => v === 'draft' || v === 'promoted', 'status must be draft or promoted'],
  ['description', (v) => typeof v === 'string', 'description must be a string'],
  ['aliases', validAliases, 'aliases must be a list of valid agent names'],
  ['model', (v) => typeof v === 'string' && /^[^/]+\/.+$/.test(v), 'model must be "provider/model"'],
  ['reasoningEffort', validEffort, EFFORT_MESSAGE],
  ['prompt', (v) => typeof v === 'string' && /^[^/\\]+$/.test(v), 'prompt must be a bare file name'],
];

/** Strict shape of a repo bundle's agent.json (the Agent bundle contract). Only repo bundles are checked: pinned snapshots are immutable history and go through parseDefinition's shims alone. */
export function bundleProblems(raw: unknown): string[] {
  if (!isObject(raw)) return ['agent.json must be an object'];
  const problems = Object.keys(raw).filter((k) => !BUNDLE_KEYS.includes(k)).map((k) => `unknown key ${k}`);
  if (typeof raw.name !== 'string' || !NAME.test(raw.name)) problems.push('name must match ^[\\w-][\\w.-]*$');
  if (!positive(raw.version)) problems.push('version must be a positive integer');
  for (const [key, ok, message] of BUNDLE_FIELDS) if (raw[key] !== undefined && !ok(raw[key])) problems.push(message);
  if (!validExtensionsMap(raw.extensions)) problems.push('extensions must be an object of name to config object');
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
export function providerEnv(deployment: Pick<DeploymentConfig, 'providers'>): string[] {
  return Object.entries(deployment.providers).map(([id, p]) => p.apiKeyEnv ?? `QUACK_${id.toUpperCase().replace(/\W/g, '_')}_API_KEY`);
}

/** The configured price of a `provider/modelId` key, for pricing recorded tokens at today's rates. */
export const priceOf = (d: DeploymentConfig) => (key: string): Partial<Price> | undefined => {
  const i = key.indexOf('/');
  return d.providers[key.slice(0, i)]?.models?.[key.slice(i + 1)]?.price;
};

const CLASSIFIER_WIRE_ID: Record<Exclude<ProviderApi, 'openai-completions'>, string> = {
  systemone: 'typesafe-system-one',
  'openai-decisions': 'openai-decisions',
  'llama-cpp-classify': 'llama-cpp-classify',
  'pi-decision': 'pi-decision',
};

function makeClassifier(api: Exclude<ProviderApi, 'openai-completions'>): ProviderClassifier {
  if (api === 'systemone') return typesafeSystemOneApi();
  if (api === 'openai-decisions') return openAIDecisionsApi();
  if (api === 'llama-cpp-classify') return llamaCppClassifyApi();
  return piDecisionApi();
}

function buildChatModel(id: string, p: ProviderConfig, m: string, l: ModelLimits, cost: Price) {
  // pi-ai clamps xhigh/max down to high unless thinkingLevelMap declares them; leave thinkingTokenBudgetField unset so effort never injects a default budget cap.
  return {
    id: m, name: m, api: 'openai-completions', provider: id, baseUrl: p.baseUrl, reasoning: l.reasoning ?? false, input: l.images ? ['text', 'image'] : ['text'], cost, contextWindow: l.contextWindow ?? UNKNOWN_CONTEXT_WINDOW, maxTokens: l.maxTokens ?? l.contextWindow ?? UNKNOWN_MAX_TOKENS,
    ...(l.reasoning && { thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } }),
    ...(l.thinkingBudget !== undefined && { samplingParams: { thinking_token_budget: l.thinkingBudget } }),
  };
}

function buildOneProvider(id: string, p: ProviderConfig) {
  const apis = providerApis(p);
  const defaultApi = defaultProviderApi(apis);
  const auth = { apiKey: envApiKeyAuth(id, [providerEnv({ providers: { [id]: p } })[0]]) };
  const classifiers: Record<string, ProviderClassifier> = {};
  for (const api of apis) if (api !== 'openai-completions') classifiers[CLASSIFIER_WIRE_ID[api]] = makeClassifier(api);
  const list: unknown[] = [];
  let hasChat = false;
  for (const [m, l] of Object.entries(p.models ?? {})) {
    const cost: Price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...l.price };
    const mApi = l.api ?? defaultApi;
    if (mApi !== 'openai-completions') {
      if (!l.contextWindow) continue;
      const wireApi = CLASSIFIER_WIRE_ID[mApi];
      classifiers[wireApi] ??= makeClassifier(mApi);
      list.push({ id: m, name: m, type: 'classifier', api: wireApi, provider: id, baseUrl: p.baseUrl, input: l.images ? ['text', 'image'] : ['text'], cost, contextWindow: l.contextWindow });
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

export function buildModels(deployment: DeploymentConfig): MutableModels {
  const models = createModels();
  for (const [id, p] of Object.entries(deployment.providers)) models.setProvider(buildOneProvider(id, p));
  return models;
}

/** Extensions a deployment installs for every session, whatever its agent selects (a limit only works if every session obeys it). */
export type DeploymentExtensions = Array<(() => Extension[]) & { env?: readonly string[] }>;

/** The variables deployment-level extensions read, for the session process to receive (and drop once read). */
export const deploymentEnv = (always: DeploymentExtensions): string[] => always.flatMap((e) => e.env ?? []);

export async function agentSpec(def: AgentDefinition, catalog: Catalog, always: DeploymentExtensions = []): Promise<AgentSpec> {
  const slash = def.model.indexOf('/');
  // One after another, never in parallel: a dependency registers its gates before the extension naming it in requires or optional.
  const extensions: Extension[] = [];
  for (const name of resolveExtensions(Object.keys(def.extensions), catalog).order) extensions.push(...(await catalog[name](def.extensions[name])));
  return {
    model: { provider: def.model.slice(0, slash), modelId: def.model.slice(slash + 1) },
    ...(def.reasoningEffort && { reasoningEffort: def.reasoningEffort }),
    ...(def.exec?.timeoutSeconds && { commandTimeoutSeconds: def.exec.timeoutSeconds }),
    ...(def.compaction && { compaction: def.compaction }),
    extensions: [...extensions, ...always.flatMap((make) => make())],
  };
}

/** Reads an agent definition file and the prompt file it names (resolved beside it) into an agent spec. */
export async function loadAgent(path: string, deployment: DeploymentConfig, catalog: Catalog, always: DeploymentExtensions = [], current?: unknown, choice?: ModelChoice): Promise<AgentSpec> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`reading ${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const def = parseDefinition(raw, deployment, catalog, current, choice);
  const instructions = def.prompt ? readFileSync(resolve(dirname(path), def.prompt), 'utf8') : undefined;
  return { ...(await agentSpec(def, catalog, always)), instructions };
}
