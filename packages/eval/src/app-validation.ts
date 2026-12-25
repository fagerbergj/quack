import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sessionDirName } from '@quack/distributor/containers';
import { safeDecode, serviceHttp, tooLarge, type AppContext } from '@quack/sdk';
import type { EvalStore } from './store.ts';
import type { EnvironmentProfile, EvalSubject, EvalTrack, ModelRate } from './types.ts';

export class EvalHttpError extends Error {
  readonly code?: string;
  constructor(message = '', code?: string) {
    super(message);
    this.code = code;
  }
}
export class BadRequest extends EvalHttpError {}
export class NotFound extends EvalHttpError {}
export class Conflict extends EvalHttpError {}
export class Gone extends EvalHttpError {}
export class UnprocessableEntity extends EvalHttpError {}
export class TooLarge extends EvalHttpError {}

const http = serviceHttp();
export const { send } = http;

export type JsonBody = Record<string, unknown>;
export type RouteCtx = { method: string; url: URL; match: RegExpExecArray; req: IncomingMessage; res: ServerResponse };
export type Route = [RegExp, (c: RouteCtx) => Promise<void> | void];

export async function readJson(req: IncomingMessage): Promise<JsonBody> {
  const raw = await http.readBody(req).catch((err) => { throw tooLarge(err) ? new TooLarge() : new BadRequest((err as Error).message); });
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8')) as JsonBody;
  } catch {
    throw new BadRequest('body is not JSON');
  }
}

export const requireString = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new BadRequest(`${name} must be a non-empty string`);
  return v.trim();
};

export const requireTrack = (v: unknown): EvalTrack => {
  if (v !== 'agent' && v !== 'judge') throw new BadRequest('track must be "agent" or "judge"');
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
    provider, modelId,
    inputPerMillion: p.input ?? 0, cacheReadPerMillion: p.cacheRead ?? 0,
    cacheWritePerMillion: p.cacheWrite ?? 0, outputPerMillion: p.output ?? 0, reasoningPerMillion: p.reasoning ?? 0,
    localEquivalent: provider === 'local' || provider === 'clef',
  };
}

export type ProviderMap = Record<string, { api?: string; models?: Record<string, { api?: string; contextWindow?: number }> }>;

export function formatDeploymentModels(ctx: AppContext, store: EvalStore, providers: ProviderMap) {
  const rates = new Map(store.listRates().map((r) => [`${r.provider}/${r.modelId}`, r]));
  const models: Array<{ provider: string; modelId: string; api?: string; contextWindow?: number; rate?: ModelRate }> = [];
  for (const [provider, cfg] of Object.entries(providers)) {
    for (const [modelId, meta] of Object.entries(cfg.models ?? {})) {
      const api = meta?.api ?? cfg.api;
      models.push({ provider, modelId, ...(api && { api }), ...(meta?.contextWindow && { contextWindow: meta.contextWindow }), rate: rates.get(`${provider}/${modelId}`) ?? deploymentRateOf(ctx, provider, modelId) });
    }
  }
  return { models, rates: store.listRates() };
}

export const isModelRef = (v: unknown): boolean =>
  Boolean(v && typeof v === 'object' && typeof (v as Record<string, unknown>).provider === 'string' && (v as Record<string, unknown>).provider && typeof (v as Record<string, unknown>).modelId === 'string' && (v as Record<string, unknown>).modelId);

const MAX_TIMEOUT_MS = 4 * 60 * 60_000;
const NETWORK_MODES = new Set(['strict-offline', 'record', 'live']);
const SLEEPER_MODES = new Set(['pinned-facts']);

export function validateEnvironment(raw: unknown): EnvironmentProfile | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequest('environment must be an object');
  const e = raw as Record<string, unknown>;
  const mode = e.networkMode ?? 'strict-offline';
  if (typeof mode !== 'string' || !NETWORK_MODES.has(mode)) throw new BadRequest('environment.networkMode must be "strict-offline", "record", or "live"');
  if (e.sleeperMode !== undefined && (typeof e.sleeperMode !== 'string' || !SLEEPER_MODES.has(e.sleeperMode))) {
    throw new BadRequest('environment.sleeperMode must be "pinned-facts"');
  }
  if (e.timeoutMs !== undefined && (!Number.isInteger(e.timeoutMs) || (e.timeoutMs as number) < 1000 || (e.timeoutMs as number) > MAX_TIMEOUT_MS)) {
    throw new BadRequest(`environment.timeoutMs must be an integer between 1000 and ${MAX_TIMEOUT_MS}`);
  }
  return { ...(e as EnvironmentProfile), networkMode: mode as EnvironmentProfile['networkMode'] };
}

export function validateSubject(track: EvalTrack, raw: unknown): EvalSubject {
  if (!raw || typeof raw !== 'object') throw new BadRequest('subject must be an object');
  const s = raw as Record<string, unknown>;
  if (s.track !== track) throw new BadRequest(`subject.track must be "${track}"`);
  if (track === 'judge') {
    if (typeof s.artifactKind !== 'string' || !s.artifactKind.trim()) throw new BadRequest('judge subject.artifactKind is required');
    if (!isModelRef(s.judgeModel)) throw new BadRequest('judge subject.judgeModel must have provider and modelId');
    if (s.decisionModel != null && !isModelRef(s.decisionModel)) throw new BadRequest('judge subject.decisionModel must have provider and modelId');
    return raw as EvalSubject;
  }
  if (typeof s.agent !== 'string' || !s.agent.trim()) throw new BadRequest('agent subject.agent is required');
  if (s.model !== undefined && !isModelRef(s.model)) throw new BadRequest('agent subject.model must have provider and modelId');
  return raw as EvalSubject;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export function resolveAllowedUrl(requested: unknown, configured: string | undefined, allowHostPaths: boolean | undefined, field: string): string | undefined {
  if (requested === undefined || requested === '') return configured;
  if (typeof requested !== 'string' || !URL.canParse(requested)) throw new BadRequest(`${field} must be a valid URL`);
  if (allowHostPaths || (configured && sameOrigin(requested, configured))) return requested;
  throw new BadRequest(`${field} requires matching eval.settings.upstreamUrl or eval.settings.allowHostPaths`);
}

function validateWebSearchFixture(raw: unknown): void {
  if (raw === undefined) return;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequest('agent case body.fixture.webSearch must be an object');
  const ws = raw as Record<string, unknown>;
  if (ws.corpusBlob !== undefined && (typeof ws.corpusBlob !== 'string' || !ws.corpusBlob.trim())) {
    throw new BadRequest('agent case body.fixture.webSearch.corpusBlob must be a non-empty string');
  }
  if (ws.docs === undefined) return;
  if (!Array.isArray(ws.docs)) throw new BadRequest('agent case body.fixture.webSearch.docs must be an array');
  for (const doc of ws.docs) {
    if (!doc || typeof doc !== 'object' || typeof (doc as Record<string, unknown>).url !== 'string' || typeof (doc as Record<string, unknown>).text !== 'string') {
      throw new BadRequest('each webSearch doc must have string url and text');
    }
  }
}

export function validateCaseBody(track: EvalTrack, body: unknown) {
  if (!body || typeof body !== 'object') throw new BadRequest('body must be an object');
  const b = body as Record<string, unknown>;
  if (track === 'judge') {
    if (typeof b.artifactKind !== 'string' || !b.artifactKind.trim()) throw new BadRequest('judge case body.artifactKind is required');
    if (!Array.isArray(b.versions) || b.versions.length === 0) throw new BadRequest('judge case body.versions must be non-empty');
    return;
  }
  if (typeof b.agentKind !== 'string' || !b.agentKind.trim()) throw new BadRequest('agent case body.agentKind is required');
  if (!Array.isArray(b.inputs)) throw new BadRequest('agent case body.inputs must be an array');
  if (!b.fixture || typeof b.fixture !== 'object' || typeof (b.fixture as Record<string, unknown>).docs !== 'object') {
    throw new BadRequest('agent case body.fixture.docs is required');
  }
  validateWebSearchFixture((b.fixture as Record<string, unknown>).webSearch);
}

function parseRateNumber(raw: unknown, field: string): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new UnprocessableEntity(`${field} must be a non-negative finite number`);
  }
  return raw;
}

export function validateRateInput(provider: string, modelId: string, b: JsonBody): ModelRate {
  if (!provider.trim() || !modelId.trim()) throw new UnprocessableEntity('provider and modelId must be non-empty');
  let effectiveFrom: string | undefined;
  if (b.effectiveFrom !== undefined) {
    if (typeof b.effectiveFrom !== 'string' || !Number.isFinite(Date.parse(b.effectiveFrom))) {
      throw new UnprocessableEntity('effectiveFrom must be a valid ISO timestamp');
    }
    effectiveFrom = new Date(Date.parse(b.effectiveFrom)).toISOString();
  }
  return {
    provider,
    modelId,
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
  if (!ds) throw new NotFound(`no such dataset: ${datasetId}`);
  if (ds.track !== track) throw new BadRequest(`dataset ${ds.name} is track "${ds.track}", not "${track}"`);
  const version = raw.datasetVersion === 'latest' || raw.datasetVersion === undefined ? ds.latestVersion : Number(raw.datasetVersion);
  if (!Number.isInteger(version) || version < 1) throw new BadRequest(`dataset ${ds.name} has no pinned version ${version}`);
  const cases = store.getVersionCases(ds.id, version);
  if (!cases.length) throw new BadRequest(`dataset ${ds.name}@v${version} has no cases`);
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
