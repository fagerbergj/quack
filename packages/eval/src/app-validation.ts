import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sessionDirName } from '@quack/distributor/containers';
import { badRequest, defaultProviderApi, isPlainObject, notFound, safeDecode, serviceHttp, unprocessable, type AppContext, type ProviderApi } from '@quack/sdk';
import type { EvalStore } from './store.ts';
import type { EnvironmentProfile, EvalSubject, EvalTrack, ModelRate } from './types.ts';

const http = serviceHttp();
export const { send } = http;
export const readJson = (req: IncomingMessage) => http.jsonObject(req, { optional: true });

export type JsonBody = Record<string, unknown>;
export type RouteCtx = { method: string; url: URL; match: RegExpExecArray; req: IncomingMessage; res: ServerResponse };
export type Route = [RegExp, (c: RouteCtx) => Promise<void> | void];

export const requireString = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw badRequest(`${name} must be a non-empty string`);
  return v.trim();
};

export const requireTrack = (v: unknown): EvalTrack => {
  if (v !== 'agent' && v !== 'judge') throw badRequest('track must be "agent" or "judge"');
  return v;
};

export const decodeParam = (raw: string | undefined) => safeDecode(raw ?? '') ?? '';

export function langfuseFromEnv(env: NodeJS.ProcessEnv) {
  const [baseUrl, publicKey, secretKey] = [env.LANGFUSE_BASE_URL, env.LANGFUSE_PUBLIC_KEY, env.LANGFUSE_SECRET_KEY];
  return baseUrl && publicKey && secretKey ? { baseUrl, publicKey, secretKey } : undefined;
}

type ModelPrice = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number };

export function deploymentRateOf(ctx: AppContext, provider: string, modelId: string): ModelRate | undefined {
  const providers = (ctx.deployment.providers ?? {}) as Record<string, { models?: Record<string, { price?: ModelPrice }> }>;
  const p = providers[provider]?.models?.[modelId]?.price;
  if (!p) return undefined;
  return {
    provider, modelId, inputPerMillion: p.input ?? 0, cacheReadPerMillion: p.cacheRead ?? 0,
    cacheWritePerMillion: p.cacheWrite ?? 0, outputPerMillion: p.output ?? 0, reasoningPerMillion: p.reasoning ?? 0,
    localEquivalent: provider === 'local' || provider === 'clef',
  };
}

export type ProviderMap = Record<string, { api?: string; apis?: ProviderApi[]; models?: Record<string, { api?: string; contextWindow?: number }> }>;

export function formatDeploymentModels(ctx: AppContext, store: EvalStore, providers: ProviderMap) {
  const rates = new Map(store.listRates().map((r) => [`${r.provider}/${r.modelId}`, r]));
  const models: Array<{ provider: string; modelId: string; api?: string; contextWindow?: number; rate?: ModelRate }> = [];
  for (const [provider, cfg] of Object.entries(providers)) {
    const providerApi = cfg.apis?.length ? defaultProviderApi(cfg.apis, cfg.api) : cfg.api;
    for (const [modelId, meta] of Object.entries(cfg.models ?? {})) {
      const api = meta?.api ?? providerApi;
      models.push({ provider, modelId, ...(api && { api }), ...(meta?.contextWindow && { contextWindow: meta.contextWindow }), rate: rates.get(`${provider}/${modelId}`) ?? deploymentRateOf(ctx, provider, modelId) });
    }
  }
  return { models, rates: store.listRates() };
}

export const isModelRef = (v: unknown): boolean =>
  isPlainObject(v) && typeof v.provider === 'string' && Boolean(v.provider) && typeof v.modelId === 'string' && Boolean(v.modelId);

const MAX_TIMEOUT_MS = 4 * 60 * 60_000;
const NETWORK_MODES = new Set(['strict-offline', 'record', 'live']);

export function validateEnvironment(raw: unknown): EnvironmentProfile | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) throw badRequest('environment must be an object');
  const mode = raw.networkMode ?? 'strict-offline';
  if (typeof mode !== 'string' || !NETWORK_MODES.has(mode)) throw badRequest('environment.networkMode must be "strict-offline", "record", or "live"');
  if (raw.sleeperMode !== undefined && raw.sleeperMode !== 'pinned-facts') throw badRequest('environment.sleeperMode must be "pinned-facts"');
  if (raw.timeoutMs !== undefined && (!Number.isInteger(raw.timeoutMs) || (raw.timeoutMs as number) < 1000 || (raw.timeoutMs as number) > MAX_TIMEOUT_MS)) {
    throw badRequest(`environment.timeoutMs must be an integer between 1000 and ${MAX_TIMEOUT_MS}`);
  }
  return { ...(raw as EnvironmentProfile), networkMode: mode as EnvironmentProfile['networkMode'] };
}

export function validateSubject(track: EvalTrack, raw: unknown): EvalSubject {
  if (!isPlainObject(raw)) throw badRequest('subject must be an object');
  if (raw.track !== track) throw badRequest(`subject.track must be "${track}"`);
  if (track === 'judge') {
    if (typeof raw.artifactKind !== 'string' || !raw.artifactKind.trim()) throw badRequest('judge subject.artifactKind is required');
    if (!isModelRef(raw.judgeModel)) throw badRequest('judge subject.judgeModel must have provider and modelId');
    if (raw.decisionModel != null && !isModelRef(raw.decisionModel)) throw badRequest('judge subject.decisionModel must have provider and modelId');
    return raw as EvalSubject;
  }
  if (typeof raw.agent !== 'string' || !raw.agent.trim()) throw badRequest('agent subject.agent is required');
  if (raw.model !== undefined && !isModelRef(raw.model)) throw badRequest('agent subject.model must have provider and modelId');
  return raw as EvalSubject;
}

const sameOrigin = (a: string, b: string) => { try { return new URL(a).origin === new URL(b).origin; } catch { return false; } };

export function resolveAllowedUrl(requested: unknown, configured: string | undefined, allowHostPaths: boolean | undefined, field: string): string | undefined {
  if (requested === undefined || requested === '') return configured;
  if (typeof requested !== 'string' || !URL.canParse(requested)) throw badRequest(`${field} must be a valid URL`);
  if (allowHostPaths || (configured && sameOrigin(requested, configured))) return requested;
  throw badRequest(`${field} requires matching eval.settings.upstreamUrl or eval.settings.allowHostPaths`);
}

function validateWebSearchFixture(raw: unknown): void {
  if (raw === undefined) return;
  if (!isPlainObject(raw)) throw badRequest('agent case body.fixture.webSearch must be an object');
  if (raw.corpusBlob !== undefined && (typeof raw.corpusBlob !== 'string' || !raw.corpusBlob.trim())) {
    throw badRequest('agent case body.fixture.webSearch.corpusBlob must be a non-empty string');
  }
  if (raw.docs === undefined) return;
  if (!Array.isArray(raw.docs)) throw badRequest('agent case body.fixture.webSearch.docs must be an array');
  for (const doc of raw.docs) {
    if (!isPlainObject(doc) || typeof doc.url !== 'string' || typeof doc.text !== 'string') throw badRequest('each webSearch doc must have string url and text');
  }
}

export function validateCaseBody(track: EvalTrack, body: unknown) {
  if (!isPlainObject(body)) throw badRequest('body must be an object');
  if (track === 'judge') {
    if (typeof body.artifactKind !== 'string' || !body.artifactKind.trim()) throw badRequest('judge case body.artifactKind is required');
    if (!Array.isArray(body.versions) || !body.versions.length) throw badRequest('judge case body.versions must be non-empty');
    return;
  }
  if (typeof body.agentKind !== 'string' || !body.agentKind.trim()) throw badRequest('agent case body.agentKind is required');
  if (!Array.isArray(body.inputs)) throw badRequest('agent case body.inputs must be an array');
  if (!isPlainObject(body.fixture) || typeof body.fixture.docs !== 'object') throw badRequest('agent case body.fixture.docs is required');
  validateWebSearchFixture(body.fixture.webSearch);
}

function parseRateNumber(raw: unknown, field: string): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) throw unprocessable(`${field} must be a non-negative finite number`);
  return raw;
}

export function validateRateInput(provider: string, modelId: string, b: JsonBody): ModelRate {
  if (!provider.trim() || !modelId.trim()) throw unprocessable('provider and modelId must be non-empty');
  let effectiveFrom: string | undefined;
  if (b.effectiveFrom !== undefined) {
    if (typeof b.effectiveFrom !== 'string' || !Number.isFinite(Date.parse(b.effectiveFrom))) throw unprocessable('effectiveFrom must be a valid ISO timestamp');
    effectiveFrom = new Date(Date.parse(b.effectiveFrom)).toISOString();
  }
  return {
    provider, modelId,
    inputPerMillion: parseRateNumber(b.inputPerMillion, 'inputPerMillion'),
    cacheReadPerMillion: parseRateNumber(b.cacheReadPerMillion, 'cacheReadPerMillion'),
    cacheWritePerMillion: parseRateNumber(b.cacheWritePerMillion, 'cacheWritePerMillion'),
    outputPerMillion: parseRateNumber(b.outputPerMillion, 'outputPerMillion'),
    reasoningPerMillion: parseRateNumber(b.reasoningPerMillion, 'reasoningPerMillion'),
    localEquivalent: Boolean(b.localEquivalent),
    ...(effectiveFrom && { effectiveFrom }),
  };
}

export function resolveRunInputs(store: EvalStore, raw: JsonBody) {
  const track = requireTrack(raw.track);
  const datasetId = requireString(raw.datasetId, 'datasetId');
  const ds = store.getDataset(datasetId);
  if (!ds) throw notFound(`no such dataset: ${datasetId}`);
  if (ds.track !== track) throw badRequest(`dataset ${ds.name} is track "${ds.track}", not "${track}"`);
  const version = raw.datasetVersion === 'latest' || raw.datasetVersion === undefined ? ds.latestVersion : Number(raw.datasetVersion);
  if (!Number.isInteger(version) || version < 1) throw badRequest(`dataset ${ds.name} has no pinned version ${version}`);
  const cases = store.getVersionCases(ds.id, version);
  if (!cases.length) throw badRequest(`dataset ${ds.name}@v${version} has no cases`);
  return { track, ds, version, cases };
}

export function localSessionLookup(dbPath: string): ((sessionKey: string) => string | undefined) | undefined {
  if (dbPath === ':memory:') return undefined;
  const dataDir = dirname(dbPath);
  return (sessionKey: string) => {
    const dir = join(dataDir, sessionDirName(sessionKey));
    return existsSync(join(dir, 'session.sqlite')) ? dir : undefined;
  };
}
