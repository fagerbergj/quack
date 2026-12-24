import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  HttpError,
  isDeniedEnvVar,
  openSqlite,
  PROVIDER_APIS,
  validateConfigValue,
  validateSecretWrite,
  type ConfigFieldDef,
  type ConfigSnapshot,
  type DeploymentFile,
  type ExtensionConfigView,
  type ExtensionManifest,
  type MasterKeyStatus,
  type ProviderApi,
  type ProviderConfigView,
  type ProviderModelDef,
  type ProviderTestResult,
  type SecretRef,
  type SecretRegistryEntry,
  type SecretWrite,
} from '@quack/sdk';
import {
  decryptSecret,
  encryptSecret,
  fsyncParentDir,
  loadMasterKey,
  parseMasterKey,
  readKeyFileStrict,
  resolveEnvSecret,
  resolveFileSecret,
  secretHint,
  unwrapDek,
  wrapDek,
  writeKeyFileAtomic,
  type FileSecretOptions,
  type WrappedDek,
} from './secret-crypto.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS general_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  default_model TEXT,
  fallback_model TEXT,
  default_permissions TEXT NOT NULL DEFAULT 'auto',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api TEXT,
  capacity INTEGER,
  models_json TEXT NOT NULL DEFAULT '{}',
  hide_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS extension_settings (
  ext_name TEXT PRIMARY KEY,
  values_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS secrets (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('stored', 'env', 'file')),
  ciphertext BLOB,
  nonce BLOB,
  tag BLOB,
  ref_key TEXT,
  hint TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, key)
);
`;

const PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{0,40}$/i;
const MODEL_REF_RE = /^[^/\s]+\/.+$/;
const SECRET_SCOPE_RE = /^[a-z0-9:._-]{1,80}$/i;
const SECRET_KEY_RE = /^[a-z0-9._-]{1,80}$/i;
const PROVIDER_TEST_TIMEOUT_MS = 8_000;
const MAX_TEST_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_LISTED_MODELS = 2_000;
const MAX_PROVIDER_MODELS = 500;
const MAX_MODEL_ID_LEN = 120;
const ALLOWED_PROVIDER_APIS = new Set<string>(PROVIDER_APIS);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const SAFE_EXTENSION_HOST_ENV = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TZ',
  'NODE_ENV',
  'QUACK_DATA_DIR',
  'QUACK_AGENTS_DIR',
  'QUACK_WEB_DIR',
  'QUACK_SESSION_DRIVER',
  'QUACK_COMMIT',
  'QUACK_BUILT_AT',
  'PORT',
  'QUACK_SESSION_PORT',
] as const;

const EVAL_DOCKER_HOST_ENV = [
  'QUACK_DATA_VOLUME',
  'QUACK_HOST_DATA_DIR',
  'QUACK_SESSION_IMAGE',
  'QUACK_SESSION_RUNTIME',
  'QUACK_SESSION_NETWORK',
  'QUACK_SESSION_DISTRIBUTOR_URL',
  'QUACK_SESSION_EGRESS_PROXY',
  'QUACK_DOCKER_HOST',
  'QUACK_SESSION_PASSTHROUGH',
  'QUACK_ALLOW_RUNC',
  'QUACK_GIT_SHA',
] as const;

export class ConfigError extends HttpError {}

export type ConfigStoreOptions = {
  dataDir: string;
  manifests?: readonly ExtensionManifest[] | (() => readonly ExtensionManifest[]);
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => Date;
};

export type GeneralPatch = {
  defaultModel?: string | null;
  fallbackModel?: string | null;
  defaultPermissions?: 'auto' | 'ask';
};

export type ProviderUpsertInput = {
  name?: string;
  baseUrl: string;
  api?: string | null;
  apis?: ProviderApi[] | null;
  capacity?: number | null;
  models?: Record<string, ProviderModelDef>;
  hide?: string[];
  apiKey?: SecretWrite;
};

export type ProviderTestInput = {
  id?: string;
  baseUrl: string;
  apiKey?: SecretWrite;
};

export type ExtensionConfigPatch = {
  values?: Record<string, unknown>;
  secrets?: Record<string, SecretWrite>;
};

export type SafeConfigExport = {
  version: 1;
  exportedAt: string;
  general: ConfigSnapshot['general'];
  providers: ProviderConfigView[];
  extensions: Record<string, { values: Record<string, unknown>; secrets: Record<string, SecretRef> }>;
};

export type SynthesizedDeployment = DeploymentFile & {
  defaultModel?: string;
  providers: Record<string, {
    baseUrl: string;
    apiKeyEnv?: string;
    api?: ProviderApi;
    apis?: ProviderApi[];
    capacity?: number;
    models?: Record<string, ProviderModelDef>;
    hide?: string[];
  }>;
};

type GeneralRow = {
  default_model: string | null;
  fallback_model: string | null;
  default_permissions: string;
};

type ProviderRow = {
  id: string;
  name: string;
  base_url: string;
  api: string | null;
  capacity: number | null;
  models_json: string;
  hide_json: string;
  updated_at: string;
};

type SecretRow = {
  scope: string;
  key: string;
  source: 'stored' | 'env' | 'file';
  ciphertext: Uint8Array | null;
  nonce: Uint8Array | null;
  tag: Uint8Array | null;
  ref_key: string | null;
  hint: string | null;
  updated_at: string;
};

type SerializedWrappedDek = {
  ciphertext: string;
  nonce: string;
  tag: string;
  keyVersion: number;
};

type SavedCipherRow = {
  scope: string;
  key: string;
  ciphertext: Buffer;
  nonce: Buffer;
  tag: Buffer;
};

/** Synthetic process env var name injected for a provider's resolved API key. */
export const providerApiKeyEnvName = (id: string): string =>
  `QUACK_PROVIDER_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;

function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isReservedKey(key: string): boolean {
  return RESERVED_KEYS.has(key);
}

function sanitizeObjectMap<T>(raw: unknown): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  if (!isPlainObject(raw)) return { ...out };
  for (const [k, v] of Object.entries(raw)) {
    if (!isReservedKey(k)) out[k] = v as T;
  }
  return { ...out };
}

function tightenDbPermissions(dbPath: string): void {
  if (process.platform === 'win32') return;
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!existsSync(p)) continue;
    try {
      chmodSync(p, 0o600);
    } catch {
      // Best-effort permission hardening on SQLite files.
    }
  }
}

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '0.0.0.0' || h === '::' || h === '100.100.100.200' || h === 'metadata.google.internal') return true;
  if (h.startsWith('169.254.') || /^fe[89ab][0-9a-f]:/.test(h)) return true;
  return h.startsWith('::ffff:a9fe:') || h === '::ffff:0:0' || h === '::ffff:6464:64c8';
}

function assertHttpUrl(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ConfigError(400, `${label} must be a valid http or https URL`);
  const trimmed = value.trim();
  if (!URL.canParse(trimmed)) throw new ConfigError(400, `${label} must be a valid URL`);
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(400, `${label} must use http or https`);
  }
  if (parsed.username || parsed.password) throw new ConfigError(400, `${label} must not contain embedded credentials`);
  if (parsed.search || parsed.hash) throw new ConfigError(400, `${label} must not contain query string or fragment`);
  if (isBlockedHost(parsed.hostname)) throw new ConfigError(400, `${label} host is not allowed`);
  return trimmed;
}

function buildModelsUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
  return url.toString();
}

function serializeWrappedDek(wrapped: WrappedDek): string {
  const payload: SerializedWrappedDek = {
    ciphertext: wrapped.ciphertext.toString('base64'),
    nonce: wrapped.nonce.toString('base64'),
    tag: wrapped.tag.toString('base64'),
    keyVersion: wrapped.keyVersion,
  };
  return JSON.stringify(payload);
}

function deserializeWrappedDek(raw: string): WrappedDek {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError(500, 'corrupted wrapped DEK metadata');
  }
  if (!isPlainObject(parsed)) throw new ConfigError(500, 'corrupted wrapped DEK metadata');
  const { ciphertext, nonce, tag, keyVersion } = parsed;
  if (
    typeof ciphertext !== 'string' || !ciphertext
    || typeof nonce !== 'string' || !nonce
    || typeof tag !== 'string' || !tag
    || typeof keyVersion !== 'number' || !Number.isSafeInteger(keyVersion) || keyVersion < 1
  ) {
    throw new ConfigError(500, 'corrupted wrapped DEK metadata');
  }
  return {
    ciphertext: Buffer.from(ciphertext, 'base64'),
    nonce: Buffer.from(nonce, 'base64'),
    tag: Buffer.from(tag, 'base64'),
    keyVersion,
  };
}

function scrubSecretValue(text: string, secret: string, minLen = 4): string {
  let out = text;
  const trimmed = secret.trim();
  const encoded = trimmed ? encodeURIComponent(trimmed) : '';
  for (const candidate of [secret, trimmed, encoded]) {
    if (candidate.length >= minLen && out.includes(candidate)) {
      out = out.split(candidate).join('[REDACTED]');
    }
  }
  return out;
}

function sanitizeDetail(detail: string, secret?: string): string {
  const scrubbed = secret ? scrubSecretValue(detail, secret, 1) : detail;
  return scrubbed.replace(/\bBearer\s+(?!\[REDACTED\])\S+/gi, 'Bearer [REDACTED]');
}

function positiveFinite(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('response body exceeds size limit');
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('response body exceeds size limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function isListedEmbedding(item: Record<string, unknown>): boolean {
  return isPlainObject(item.capabilities) && item.capabilities.embeddings === true;
}

function isListedDecision(item: Record<string, unknown>): boolean {
  if (isPlainObject(item.capabilities) && item.capabilities.decisions === true) return true;
  return isPlainObject(item.architecture)
    && Array.isArray(item.architecture.output_modalities)
    && item.architecture.output_modalities.includes('decisions');
}

function parseListedModels(body: unknown): ProviderTestResult['models'] {
  const data = isPlainObject(body) && Array.isArray(body.data) ? body.data : [];
  const out: ProviderTestResult['models'] = [];
  for (const item of data) {
    if (out.length >= MAX_LISTED_MODELS) break;
    if (!isPlainObject(item) || typeof item.id !== 'string' || isListedEmbedding(item)) continue;
    const metaCtx = isPlainObject(item.meta) ? item.meta.n_ctx : undefined;
    const contextWindow = [item.context_window, item.context_length, item.max_model_len, metaCtx]
      .map(positiveFinite)
      .find((n) => n !== undefined);
    const toolsSupported = typeof item.tools_supported === 'boolean'
      ? item.tools_supported
      : Array.isArray(item.supported_parameters)
        ? item.supported_parameters.includes('tools')
        : undefined;
    const decision = isListedDecision(item);
    out.push({
      id: item.id,
      ...(contextWindow !== undefined && { contextWindow }),
      ...(toolsSupported !== undefined && { toolsSupported }),
      ...(decision && { decision: true }),
    });
  }
  return out;
}

function validatePricingObject(modelId: string, field: string, value: unknown): void {
  if (!isPlainObject(value)) throw new ConfigError(400, `model ${modelId}.${field} must be an object`);
  for (const [k, v] of Object.entries(value)) {
    if (isReservedKey(k)) throw new ConfigError(400, `invalid ${field} field: ${k}`);
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
      throw new ConfigError(400, `model ${modelId}.${field}.${k} must be a non-negative finite number`);
    }
  }
}

function assertModelApiAndCapacity(modelId: string, def: Record<string, unknown>): void {
  if (def.api !== undefined && (typeof def.api !== 'string' || !ALLOWED_PROVIDER_APIS.has(def.api))) {
    throw new ConfigError(400, `model ${modelId}.api must be one of ${PROVIDER_APIS.join(', ')}`);
  }
  if (def.capacity !== undefined && (typeof def.capacity !== 'number' || !Number.isInteger(def.capacity) || def.capacity < 0)) {
    throw new ConfigError(400, `model ${modelId}.capacity must be a non-negative integer`);
  }
}

function validateModelDef(modelId: string, def: unknown): void {
  if (!isPlainObject(def)) throw new ConfigError(400, `model ${modelId} definition must be an object`);
  assertModelApiAndCapacity(modelId, def);
  for (const numField of ['contextWindow', 'maxTokens', 'thinkingBudget'] as const) {
    const v = def[numField];
    if (v !== undefined && positiveFinite(v) === undefined) {
      throw new ConfigError(400, `model ${modelId}.${numField} must be a positive finite number`);
    }
  }
  for (const boolField of ['images', 'reasoning'] as const) {
    if (def[boolField] !== undefined && typeof def[boolField] !== 'boolean') {
      throw new ConfigError(400, `model ${modelId}.${boolField} must be a boolean`);
    }
  }
  if (def.price !== undefined) validatePricingObject(modelId, 'price', def.price);
  if (def.cost !== undefined) validatePricingObject(modelId, 'cost', def.cost);
}

function validateProviderModels(models: unknown): Record<string, ProviderModelDef> {
  if (!isPlainObject(models)) throw new ConfigError(400, 'models must be an object');
  const entries = Object.entries(models);
  if (entries.length > MAX_PROVIDER_MODELS) throw new ConfigError(400, `models exceeds maximum of ${MAX_PROVIDER_MODELS} entries`);
  const clean: Record<string, ProviderModelDef> = Object.create(null);
  for (const [modelId, def] of entries) {
    if (!modelId || modelId.length > MAX_MODEL_ID_LEN || isReservedKey(modelId)) {
      throw new ConfigError(400, `invalid model id: ${modelId}`);
    }
    validateModelDef(modelId, def);
    clean[modelId] = def as ProviderModelDef;
  }
  return { ...clean };
}

function parseStoredApis(raw: string | null): ProviderApi[] {
  if (!raw) return ['openai-completions'];
  const list = raw.split(',').map((s) => s.trim()).filter((s): s is ProviderApi => ALLOWED_PROVIDER_APIS.has(s));
  return list.length ? [...new Set(list)] : ['openai-completions'];
}

function parseApiArray(items: unknown): ProviderApi[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ConfigError(400, `apis must be a non-empty list of ${PROVIDER_APIS.join(', ')}`);
  }
  const clean: ProviderApi[] = [];
  for (const item of items) {
    if (typeof item !== 'string' || !ALLOWED_PROVIDER_APIS.has(item.trim())) {
      throw new ConfigError(400, `apis entries must be one of ${PROVIDER_APIS.join(', ')}`);
    }
    const val = item.trim() as ProviderApi;
    if (!clean.includes(val)) clean.push(val);
  }
  return clean;
}

function parseInputApis(input: ProviderUpsertInput): string | null {
  if (input.apis !== undefined && input.apis !== null) {
    const clean = parseApiArray(input.apis);
    if (typeof input.api === 'string' && input.api.trim() && !clean.includes(input.api.trim() as ProviderApi)) {
      throw new ConfigError(400, 'api conflicts with apis; omit api or include it in apis');
    }
    return clean.join(',');
  }
  if (input.api === undefined || input.api === null) return null;
  if (typeof input.api !== 'string') throw new ConfigError(400, 'api must be a string');
  const parts = input.api.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  for (const p of parts) {
    if (!ALLOWED_PROVIDER_APIS.has(p)) throw new ConfigError(400, `api must be one of ${PROVIDER_APIS.join(', ')}`);
  }
  return [...new Set(parts)].join(',');
}

function assertProviderOptionalFields(input: ProviderUpsertInput): string | null {
  if (input.name !== undefined && typeof input.name !== 'string') throw new ConfigError(400, 'name must be a string');
  const api = parseInputApis(input);
  if (input.capacity !== undefined && input.capacity !== null) {
    if (typeof input.capacity !== 'number' || !Number.isInteger(input.capacity) || input.capacity <= 0) {
      throw new ConfigError(400, 'capacity must be a positive integer');
    }
  }
  return api;
}

function assertProviderCollections(input: ProviderUpsertInput): Record<string, ProviderModelDef> {
  const models = input.models !== undefined ? validateProviderModels(input.models) : {};
  if (input.hide !== undefined) {
    const validHide = Array.isArray(input.hide)
      && input.hide.length <= MAX_PROVIDER_MODELS
      && input.hide.every((x) => typeof x === 'string' && x.length <= MAX_MODEL_ID_LEN);
    if (!validHide) throw new ConfigError(400, `hide must be an array of at most ${MAX_PROVIDER_MODELS} strings`);
  }
  if (input.apiKey !== undefined) {
    const err = validateSecretWrite(input.apiKey);
    if (err) throw new ConfigError(400, err);
  }
  return models;
}

function validateProviderInput(id: string, input: ProviderUpsertInput): {
  name: string;
  baseUrl: string;
  api: string | null;
  capacity: number | null;
  models: Record<string, ProviderModelDef>;
  hide: string[];
} {
  if (!PROVIDER_ID_RE.test(id) || isReservedKey(id) || id === 'test') {
    throw new ConfigError(400, 'provider id must match /^[a-z][a-z0-9_-]{0,40}$/i and not be reserved');
  }
  const baseUrl = assertHttpUrl(input.baseUrl, 'baseUrl');
  const api = assertProviderOptionalFields(input);
  const models = assertProviderCollections(input);
  return {
    name: input.name?.trim() || id,
    baseUrl,
    api,
    capacity: input.capacity ?? null,
    models,
    hide: input.hide ?? [],
  };
}

function validateGeneralPatch(patch: GeneralPatch): void {
  if (patch.defaultPermissions !== undefined && patch.defaultPermissions !== 'auto' && patch.defaultPermissions !== 'ask') {
    throw new ConfigError(400, 'defaultPermissions must be "auto" or "ask"');
  }
  if (patch.defaultModel !== undefined && patch.defaultModel !== null) {
    if (typeof patch.defaultModel !== 'string' || !MODEL_REF_RE.test(patch.defaultModel.trim())) {
      throw new ConfigError(400, 'defaultModel must be "provider/model" or null');
    }
  }
  if (patch.fallbackModel !== undefined && patch.fallbackModel !== null) {
    if (typeof patch.fallbackModel !== 'string' || !MODEL_REF_RE.test(patch.fallbackModel.trim())) {
      throw new ConfigError(400, 'fallbackModel must be "provider/model" or null');
    }
  }
}

function validatePatchEntries(
  extName: string,
  byKey: Map<string, ConfigFieldDef>,
  entries: Record<string, unknown>,
  expectSecret: boolean,
): void {
  for (const [k, val] of Object.entries(entries)) {
    if (isReservedKey(k)) throw new ConfigError(400, `invalid field key ${extName}.${k}`);
    const def = byKey.get(k);
    if (!def) throw new ConfigError(400, `unknown ${expectSecret ? 'secret' : 'config'} field ${extName}.${k}`);
    if (expectSecret ? def.kind !== 'secret' : def.kind === 'secret') {
      throw new ConfigError(400, `field ${extName}.${k} ${expectSecret ? 'is not a secret' : 'is a secret and must be set under secrets'}`);
    }
    const err = expectSecret ? validateSecretWrite(val) : validateConfigValue(def, val);
    if (err) throw new ConfigError(400, err);
  }
}

function validateExtensionPatch(
  extName: string,
  schema: readonly ConfigFieldDef[],
  input: ExtensionConfigPatch,
): void {
  if (input.values !== undefined && !isPlainObject(input.values)) throw new ConfigError(400, 'values must be an object');
  if (input.secrets !== undefined && !isPlainObject(input.secrets)) throw new ConfigError(400, 'secrets must be an object');
  const byKey = new Map(schema.map((f) => [f.key, f]));
  validatePatchEntries(extName, byKey, input.values ?? {}, false);
  validatePatchEntries(extName, byKey, input.secrets ?? {}, true);
}

function envValueString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (Array.isArray(value)) return value.join(',');
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function buildFileSecretOptions(dataDir: string, masterKeyPath: string | undefined, env: NodeJS.ProcessEnv): FileSecretOptions {
  const forbiddenPaths = [dataDir, ...(masterKeyPath ? [masterKeyPath] : [])];
  const rawAllowed = Object.hasOwn(env, 'QUACK_SECRET_FILES_DIR') ? env.QUACK_SECRET_FILES_DIR : undefined;
  const allowedDirs = typeof rawAllowed === 'string'
    ? rawAllowed.split(':').map((d) => d.trim()).filter(Boolean)
    : [];
  return { forbiddenPaths, ...(allowedDirs.length ? { allowedDirs } : {}) };
}

function unwrapDekWithRecovery(parsed: WrappedDek, masterKey: ReturnType<typeof loadMasterKey>): Buffer {
  const nextPath = masterKey.source === 'auto' && masterKey.path ? `${masterKey.path}.next` : undefined;
  try {
    const out = unwrapDek(parsed, masterKey.key);
    if (nextPath && existsSync(nextPath)) rmSync(nextPath, { force: true });
    return out;
  } catch (err) {
    if (!nextPath || !masterKey.path || !existsSync(nextPath)) throw err;
    const nextKey = readKeyFileStrict(nextPath);
    try {
      const out = unwrapDek(parsed, nextKey);
      renameSync(nextPath, masterKey.path);
      fsyncParentDir(masterKey.path);
      masterKey.key.fill(0);
      masterKey.key = nextKey;
      return out;
    } catch {
      nextKey.fill(0);
      throw err;
    }
  }
}

function settingsOnlyValues(schema: readonly ConfigFieldDef[], values: Record<string, unknown>): Record<string, unknown> {
  const excluded = new Set(schema.filter((f) => f.kind === 'secret' || f.envOnly).map((f) => f.key));
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(values)) {
    if (!isReservedKey(k) && !excluded.has(k)) out[k] = v;
  }
  return { ...out };
}

function parseRotationKey(source: MasterKeyStatus['source'], newKeyRaw?: string): Buffer {
  if (source === 'file') {
    throw new ConfigError(400, 'file-backed master keys cannot be rotated via API; replace the key file offline');
  }
  if (newKeyRaw !== undefined) {
    try {
      return parseMasterKey(newKeyRaw);
    } catch (err) {
      throw new ConfigError(400, err instanceof Error ? err.message : 'invalid master key');
    }
  }
  if (source !== 'auto') throw new ConfigError(400, 'newKey is required when master key is managed via env or file');
  return randomBytes(32);
}

/** Opens the encrypted SQLite configuration and secret store in dataDir/config.sqlite. */
export function openConfigStore(opts: ConfigStoreOptions) {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());
  const getManifests = (): readonly ExtensionManifest[] =>
    typeof opts.manifests === 'function' ? opts.manifests() : (opts.manifests ?? []);

  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(opts.dataDir, 'config.sqlite');
  const db = openSqlite(dbPath, SCHEMA);
  tightenDbPermissions(dbPath);
  const masterKey = loadMasterKey(opts.dataDir, env);
  const fileSecretOpts = buildFileSecretOptions(opts.dataDir, masterKey.path, env);
  const readFileSecret = (filePath: string): string | undefined => resolveFileSecret(filePath, fileSecretOpts);

  const getMetaStmt = db.prepare('SELECT value FROM meta WHERE key = ?');
  const setMetaStmt = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
  const insertMetaIgnoreStmt = db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)');
  const getGeneralStmt = db.prepare('SELECT default_model, fallback_model, default_permissions FROM general_settings WHERE id = 1');
  const upsertGeneralStmt = db.prepare(
    'INSERT INTO general_settings (id, default_model, fallback_model, default_permissions, updated_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET default_model = excluded.default_model, fallback_model = excluded.fallback_model, default_permissions = excluded.default_permissions, updated_at = excluded.updated_at',
  );
  const listProvidersStmt = db.prepare('SELECT * FROM providers ORDER BY id');
  const getProviderStmt = db.prepare('SELECT * FROM providers WHERE id = ?');
  const upsertProviderStmt = db.prepare(
    'INSERT INTO providers (id, name, base_url, api, capacity, models_json, hide_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, base_url = excluded.base_url, api = excluded.api, capacity = excluded.capacity, models_json = excluded.models_json, hide_json = excluded.hide_json, updated_at = excluded.updated_at',
  );
  const deleteProviderStmt = db.prepare('DELETE FROM providers WHERE id = ?');
  const getExtStmt = db.prepare('SELECT values_json FROM extension_settings WHERE ext_name = ?');
  const getExtRowStmt = db.prepare('SELECT values_json, updated_at FROM extension_settings WHERE ext_name = ?');
  const listExtStmt = db.prepare('SELECT ext_name, values_json FROM extension_settings ORDER BY ext_name');
  const upsertExtStmt = db.prepare(
    'INSERT INTO extension_settings (ext_name, values_json, updated_at) VALUES (?, ?, ?) ON CONFLICT (ext_name) DO UPDATE SET values_json = excluded.values_json, updated_at = excluded.updated_at',
  );
  const deleteExtStmt = db.prepare('DELETE FROM extension_settings WHERE ext_name = ?');
  const getSecretStmt = db.prepare('SELECT * FROM secrets WHERE scope = ? AND key = ?');
  const listSecretsStmt = db.prepare('SELECT * FROM secrets ORDER BY scope, key');
  const listStoredSecretsStmt = db.prepare("SELECT * FROM secrets WHERE source = 'stored' ORDER BY scope, key");
  const listScopeSecretsStmt = db.prepare('SELECT * FROM secrets WHERE scope = ? ORDER BY key');
  const upsertSecretStmt = db.prepare(
    'INSERT INTO secrets (scope, key, source, ciphertext, nonce, tag, ref_key, hint, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (scope, key) DO UPDATE SET source = excluded.source, ciphertext = excluded.ciphertext, nonce = excluded.nonce, tag = excluded.tag, ref_key = excluded.ref_key, hint = excluded.hint, updated_at = excluded.updated_at',
  );
  const updateSecretCipherStmt = db.prepare('UPDATE secrets SET ciphertext = ?, nonce = ?, tag = ? WHERE scope = ? AND key = ?');
  const deleteSecretStmt = db.prepare('DELETE FROM secrets WHERE scope = ? AND key = ?');
  const deleteScopeSecretsStmt = db.prepare('DELETE FROM secrets WHERE scope = ?');

  const getMeta = (k: string): string | undefined => (getMetaStmt.get(k) as { value: string } | undefined)?.value;
  const setMeta = (k: string, v: string) => { setMetaStmt.run(k, v); };

  // Race-safe DEK initialization and key_version integrity check.
  const initialDek = withTransaction(db, () => {
    if (!getMeta('dek_wrapped')) {
      const fresh = randomBytes(32);
      try {
        const wrapped = wrapDek(fresh, masterKey.key, 1);
        insertMetaIgnoreStmt.run('dek_wrapped', serializeWrappedDek(wrapped));
        insertMetaIgnoreStmt.run('key_version', '1');
      } finally {
        fresh.fill(0);
      }
    }
    const rawWrapped = getMeta('dek_wrapped');
    if (!rawWrapped) throw new ConfigError(500, 'missing wrapped DEK metadata');
    const parsed = deserializeWrappedDek(rawWrapped);
    const storedVersion = getMeta('key_version');
    if (storedVersion !== undefined && storedVersion !== String(parsed.keyVersion)) {
      throw new ConfigError(500, 'key_version metadata mismatch');
    }
    return { dek: unwrapDekWithRecovery(parsed, masterKey), keyVersion: parsed.keyVersion };
  });
  tightenDbPermissions(dbPath);

  let dek: Buffer = initialDek.dek;
  let keyVersion: number = initialDek.keyVersion;

  function masterKeyStatus(): MasterKeyStatus {
    return { source: masterKey.source, keyVersion };
  }

  function toSecretRef(row: SecretRow): SecretRef {
    if (row.source === 'stored') {
      return { source: 'stored', hint: row.hint ?? '••••', updatedAt: row.updated_at };
    }
    const key = row.ref_key ?? '';
    const resolved = row.source === 'env' ? resolveEnvSecret(key, env) !== undefined : readFileSecret(key) !== undefined;
    return { source: row.source, key, resolved, updatedAt: row.updated_at };
  }

  function resolveSecretRow(row: SecretRow | undefined): string | undefined {
    if (!row) return undefined;
    if (row.source === 'stored') {
      if (!row.ciphertext || !row.nonce || !row.tag) throw new ConfigError(500, 'corrupted stored secret row');
      return decryptSecret({ ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag }, dek, row.scope, row.key);
    }
    if (!row.ref_key) return undefined;
    return row.source === 'env' ? resolveEnvSecret(row.ref_key, env) : readFileSecret(row.ref_key);
  }

  function resolveSecret(scope: string, key: string): string | undefined {
    return resolveSecretRow(getSecretStmt.get(scope, key) as SecretRow | undefined);
  }

  function redactSecrets(text: string): string {
    const active: string[] = [];
    for (const row of listSecretsStmt.all() as SecretRow[]) {
      try {
        const val = resolveSecretRow(row);
        if (val) active.push(val);
      } catch {
        // Skip unreadable rows while redacting error text.
      }
    }
    active.sort((a, b) => b.length - a.length);
    let out = text;
    for (const val of active) out = scrubSecretValue(out, val, 4);
    return out.replace(/\bBearer\s+(?!\[REDACTED\])\S+/gi, 'Bearer [REDACTED]');
  }

  function writeSecretUnchecked(scope: string, key: string, write: SecretWrite): SecretRef | null {
    if (write === null) {
      deleteSecretStmt.run(scope, key);
      return null;
    }
    const updatedAt = now().toISOString();
    if (write.source === 'stored') {
      const value = write.value.trim();
      const enc = encryptSecret(value, dek, scope, key);
      const hint = secretHint(value);
      upsertSecretStmt.run(scope, key, 'stored', enc.ciphertext, enc.nonce, enc.tag, null, hint, updatedAt);
      return { source: 'stored', hint, updatedAt };
    }
    const refKey = write.source === 'env' ? write.key.trim() : write.key;
    upsertSecretStmt.run(scope, key, write.source, null, null, null, refKey, null, updatedAt);
    const resolved = write.source === 'env' ? resolveEnvSecret(refKey, env) !== undefined : readFileSecret(refKey) !== undefined;
    return { source: write.source, key: refKey, resolved, updatedAt };
  }

  function setSecret(scope: string, key: string, write: SecretWrite): SecretRef | null {
    if (!SECRET_SCOPE_RE.test(scope) || isReservedKey(scope)) throw new ConfigError(400, 'invalid secret scope');
    if (!SECRET_KEY_RE.test(key) || isReservedKey(key)) throw new ConfigError(400, 'invalid secret key');
    const err = validateSecretWrite(write);
    if (err) throw new ConfigError(400, err);
    return writeSecretUnchecked(scope, key, write);
  }

  function assertSecretNotInUse(scope: string, key: string): void {
    if (scope.startsWith('provider:')) {
      const providerId = scope.slice('provider:'.length);
      if ((key === 'apiKey' || key === 'api_key') && getProviderStmt.get(providerId)) {
        throw new ConfigError(409, `secret "${scope}/${key}" is in use by provider "${providerId}"`, {
          code: 'secret_in_use',
          referencedBy: [`provider:${providerId}`],
        });
      }
      return;
    }
    if (scope.startsWith('ext:')) {
      const extName = scope.slice('ext:'.length);
      const manifest = getManifests().find((m) => m.name === extName);
      const field = manifest?.configSchema?.find((f) => f.key === key && f.kind === 'secret');
      if (field) {
        throw new ConfigError(409, `secret "${scope}/${key}" is in use by extension "${extName}" (${field.key})`, {
          code: 'secret_in_use',
          referencedBy: [`ext:${extName}.${field.key}`],
        });
      }
    }
  }

  function deleteSecret(scope: string, key: string, deleteOpts: { force?: boolean } = {}): boolean {
    return withTransaction(db, () => {
      if (!getSecretStmt.get(scope, key)) return false;
      if (!deleteOpts.force) assertSecretNotInUse(scope, key);
      return Number(deleteSecretStmt.run(scope, key).changes) > 0;
    });
  }

  function getGeneral(): ConfigSnapshot['general'] {
    const row = getGeneralStmt.get() as GeneralRow | undefined;
    const perms = row?.default_permissions === 'ask' ? 'ask' : 'auto';
    return {
      ...(row?.default_model ? { defaultModel: row.default_model } : {}),
      ...(row?.fallback_model ? { fallbackModel: row.fallback_model } : {}),
      defaultPermissions: perms,
    };
  }

  function setGeneral(patch: GeneralPatch): ConfigSnapshot['general'] {
    validateGeneralPatch(patch);
    const current = getGeneral();
    const defaultModel = patch.defaultModel === undefined ? (current.defaultModel ?? null) : (patch.defaultModel?.trim() || null);
    const fallbackModel = patch.fallbackModel === undefined ? (current.fallbackModel ?? null) : (patch.fallbackModel?.trim() || null);
    const defaultPermissions = patch.defaultPermissions ?? current.defaultPermissions;
    upsertGeneralStmt.run(defaultModel, fallbackModel, defaultPermissions, now().toISOString());
    return getGeneral();
  }

  function toProviderView(row: ProviderRow): ProviderConfigView {
    const secretRow = getSecretStmt.get(`provider:${row.id}`, 'apiKey') as SecretRow | undefined;
    const apis = parseStoredApis(row.api);
    return {
      id: row.id,
      name: row.name,
      baseUrl: row.base_url,
      ...(row.api ? { api: apis[0] } : {}),
      apis,
      ...(row.capacity !== null ? { capacity: row.capacity } : {}),
      models: sanitizeObjectMap<ProviderModelDef>(JSON.parse(row.models_json)),
      hide: JSON.parse(row.hide_json) as string[],
      ...(secretRow ? { apiKey: toSecretRef(secretRow) } : {}),
      updatedAt: row.updated_at,
    };
  }

  function upsertProvider(id: string, input: ProviderUpsertInput): ProviderConfigView {
    const v = validateProviderInput(id, input);
    const updatedAt = now().toISOString();
    withTransaction(db, () => {
      upsertProviderStmt.run(id, v.name, v.baseUrl, v.api, v.capacity, JSON.stringify(v.models), JSON.stringify(v.hide), updatedAt);
      if (input.apiKey !== undefined) writeSecretUnchecked(`provider:${id}`, 'apiKey', input.apiKey);
    });
    return toProviderView(getProviderStmt.get(id) as ProviderRow);
  }

  function providerReferences(id: string): string[] {
    const general = getGeneral();
    const refs: string[] = [];
    if (general.defaultModel?.startsWith(`${id}/`)) refs.push('defaultModel');
    if (general.fallbackModel?.startsWith(`${id}/`)) refs.push('fallbackModel');
    return refs;
  }

  function deleteProvider(id: string, deleteOpts: { force?: boolean } = {}): boolean {
    return withTransaction(db, () => {
      if (!getProviderStmt.get(id)) return false;
      if (!deleteOpts.force) {
        const refs = providerReferences(id);
        if (refs.length > 0) {
          throw new ConfigError(409, `provider "${id}" is in use by general.${refs.join(', general.')}`, {
            code: 'provider_in_use',
            referencedBy: refs,
          });
        }
      }
      const removed = Number(deleteProviderStmt.run(id).changes) > 0;
      deleteSecretStmt.run(`provider:${id}`, 'apiKey');
      return removed;
    });
  }

  function resolveCandidateApiKey(input: ProviderTestInput, baseUrl: string): string | undefined {
    if (input.apiKey === undefined) {
      if (!input.id) return undefined;
      const stored = getProviderStmt.get(input.id) as ProviderRow | undefined;
      if (!stored) return undefined;
      if (new URL(baseUrl).origin !== new URL(stored.base_url).origin) {
        throw new ConfigError(400, 'changing baseUrl requires supplying an apiKey');
      }
      return resolveSecret(`provider:${input.id}`, 'apiKey');
    }
    if (input.apiKey === null) return undefined;
    if (input.apiKey.source === 'stored') return input.apiKey.value.trim();
    if (input.apiKey.source === 'env') return resolveEnvSecret(input.apiKey.key, env);
    return readFileSecret(input.apiKey.key);
  }

  async function testProvider(input: ProviderTestInput): Promise<ProviderTestResult> {
    const baseUrl = assertHttpUrl(input.baseUrl, 'baseUrl');
    if (input.apiKey !== undefined) {
      const err = validateSecretWrite(input.apiKey);
      if (err) throw new ConfigError(400, err);
    }
    const apiKey = resolveCandidateApiKey(input, baseUrl);
    if (apiKey !== undefined && /[\r\n\0]/.test(apiKey)) {
      throw new ConfigError(400, 'resolved apiKey contains invalid control characters');
    }
    const startMs = now().getTime();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`timed out after ${PROVIDER_TEST_TIMEOUT_MS}ms`)), PROVIDER_TEST_TIMEOUT_MS);
    timer.unref();
    try {
      const res = await fetchFn(buildModelsUrl(baseUrl), {
        method: 'GET',
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        redirect: 'error',
        signal: ac.signal,
      });
      const latencyMs = Math.max(0, now().getTime() - startMs);
      if (!res.ok) {
        const detail = redactSecrets(sanitizeDetail(`HTTP ${res.status} ${res.statusText}`.trim(), apiKey));
        return { ok: false, latencyMs, detail, models: [] };
      }
      const rawBody = await readBoundedText(res, MAX_TEST_RESPONSE_BYTES);
      const models = parseListedModels(JSON.parse(rawBody));
      return { ok: true, latencyMs, detail: `Connected (${models.length} model${models.length === 1 ? '' : 's'})`, models };
    } catch (err) {
      const latencyMs = Math.max(0, now().getTime() - startMs);
      const raw = err instanceof Error ? err.message : String(err);
      return { ok: false, latencyMs, detail: redactSecrets(sanitizeDetail(raw, apiKey)), models: [] };
    } finally {
      clearTimeout(timer);
    }
  }

  function readStoredExtValues(extName: string): Record<string, unknown> {
    const row = getExtStmt.get(extName) as { values_json: string } | undefined;
    return row ? sanitizeObjectMap<unknown>(JSON.parse(row.values_json)) : {};
  }

  function mergedExtValues(schema: readonly ConfigFieldDef[], stored: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = Object.create(null);
    for (const def of schema) {
      if (def.kind !== 'secret' && def.default !== undefined && !isReservedKey(def.key)) out[def.key] = def.default;
    }
    for (const [k, v] of Object.entries(stored)) {
      if (!isReservedKey(k)) out[k] = v;
    }
    return { ...out };
  }

  function isRequiredFieldMissing(extName: string, field: ConfigFieldDef, values: Record<string, unknown>): boolean {
    if (field.kind === 'secret') {
      const resolved = resolveSecret(`ext:${extName}`, field.key)
        ?? (field.envVar ? resolveEnvSecret(field.envVar, env) : undefined);
      return !resolved;
    }
    const hostVal = field.envVar && Object.hasOwn(env, field.envVar) ? env[field.envVar] : undefined;
    const val = values[field.key] ?? hostVal;
    return val === undefined || val === null || val === '';
  }

  function buildExtensionView(manifest: ExtensionManifest, loadedExtensions: ReadonlySet<string>): ExtensionConfigView {
    const schema = manifest.configSchema ?? [];
    const values = mergedExtValues(schema, readStoredExtValues(manifest.name));
    const secretRows = listScopeSecretsStmt.all(`ext:${manifest.name}`) as SecretRow[];
    const secretsMap: Record<string, SecretRef> = Object.create(null);
    for (const row of secretRows) {
      if (!isReservedKey(row.key)) secretsMap[row.key] = toSecretRef(row);
    }
    const missingRequired = schema
      .filter((f) => f.required && isRequiredFieldMissing(manifest.name, f, values))
      .map((f) => f.key);
    return {
      name: manifest.name,
      description: manifest.description ?? '',
      loaded: loadedExtensions.has(manifest.name),
      schema,
      values,
      secrets: { ...secretsMap },
      missingRequired,
    };
  }

  function computeNextStoredExtValues(extName: string, patchValues?: Record<string, unknown>): Record<string, unknown> {
    const next: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(readStoredExtValues(extName))) {
      if (!isReservedKey(k)) next[k] = v;
    }
    for (const [k, v] of Object.entries(patchValues ?? {})) {
      if (isReservedKey(k)) continue;
      if (v === undefined || v === null) delete next[k];
      else next[k] = v;
    }
    return { ...next };
  }

  function snapshotExtensionConfig(extName: string) {
    const extRow = getExtRowStmt.get(extName) as { values_json: string; updated_at: string } | undefined;
    const secretRows = listScopeSecretsStmt.all(`ext:${extName}`) as SecretRow[];
    return {
      extRow: extRow ? { ...extRow } : undefined,
      secrets: secretRows.map((r) => ({
        ...r,
        ciphertext: r.ciphertext ? Buffer.from(r.ciphertext) : null,
        nonce: r.nonce ? Buffer.from(r.nonce) : null,
        tag: r.tag ? Buffer.from(r.tag) : null,
      })),
    };
  }

  function restoreExtensionConfig(extName: string, snap: ReturnType<typeof snapshotExtensionConfig>): void {
    const scope = `ext:${extName}`;
    withTransaction(db, () => {
      if (snap.extRow) upsertExtStmt.run(extName, snap.extRow.values_json, snap.extRow.updated_at);
      else deleteExtStmt.run(extName);
      deleteScopeSecretsStmt.run(scope);
      for (const r of snap.secrets) {
        upsertSecretStmt.run(r.scope, r.key, r.source, r.ciphertext, r.nonce, r.tag, r.ref_key, r.hint, r.updated_at);
      }
    });
  }

  function setExtensionConfig(
    extName: string,
    input: ExtensionConfigPatch,
    loadedExtensions: ReadonlySet<string> = new Set(),
  ): { settings: Record<string, unknown>; secrets: Record<string, string | undefined>; view: ExtensionConfigView } {
    const manifest = getManifests().find((m) => m.name === extName);
    if (!manifest) throw new ConfigError(404, `unknown extension: ${extName}`);
    const schema = manifest.configSchema ?? [];
    validateExtensionPatch(extName, schema, input);

    const nextStored = computeNextStoredExtValues(extName, input.values);
    const mergedAll = mergedExtValues(schema, nextStored);
    const settingsOnly = settingsOnlyValues(schema, mergedAll);
    if (manifest.settings) {
      const problems = manifest.settings(settingsOnly);
      if (problems.length > 0) throw new ConfigError(400, problems.join('; '));
    }

    const updatedAt = now().toISOString();
    withTransaction(db, () => {
      if (input.values) upsertExtStmt.run(extName, JSON.stringify(nextStored), updatedAt);
      for (const [k, write] of Object.entries(input.secrets ?? {})) {
        writeSecretUnchecked(`ext:${extName}`, k, write);
      }
    });

    const view = buildExtensionView(manifest, loadedExtensions);
    const secretsMap: Record<string, string | undefined> = Object.create(null);
    for (const field of schema) {
      if (field.kind === 'secret' && !isReservedKey(field.key)) {
        secretsMap[field.key] = resolveSecret(`ext:${extName}`, field.key)
          ?? (field.envVar ? resolveEnvSecret(field.envVar, env) : undefined);
      }
    }
    return { settings: view.values, secrets: { ...secretsMap }, view };
  }

  function listSecrets(): SecretRegistryEntry[] {
    const providers = new Map((listProvidersStmt.all() as ProviderRow[]).map((p) => [p.id, p]));
    const manifests = new Map(getManifests().map((m) => [m.name, m]));
    const rows = listSecretsStmt.all() as SecretRow[];
    return rows.map((row) => {
      let usedBy = row.scope;
      let label = `${row.scope}:${row.key}`;
      if (row.scope.startsWith('provider:')) {
        const pid = row.scope.slice('provider:'.length);
        usedBy = providers.get(pid)?.name ?? pid;
        label = row.key === 'apiKey' ? `${usedBy} API Key` : `${usedBy} ${row.key}`;
      } else if (row.scope.startsWith('ext:')) {
        const extName = row.scope.slice('ext:'.length);
        const field = manifests.get(extName)?.configSchema?.find((f) => f.key === row.key);
        usedBy = extName;
        label = field?.label ?? `${extName}.${row.key}`;
      }
      return { scope: row.scope, key: row.key, label, usedBy, ref: toSecretRef(row) };
    });
  }

  function getSnapshot(loadedExtensions: ReadonlySet<string> = new Set()): ConfigSnapshot {
    const providers = (listProvidersStmt.all() as ProviderRow[]).map(toProviderView);
    const onboardingMeta = getMeta('onboarding_completed');
    const onboardingNeeded = onboardingMeta === 'reset' || (providers.length === 0 && onboardingMeta !== '1');
    return {
      onboardingNeeded,
      general: getGeneral(),
      providers,
      extensions: getManifests().map((m) => buildExtensionView(m, loadedExtensions)),
      secrets: listSecrets(),
      masterKey: masterKeyStatus(),
    };
  }

  function reencryptStoredSecrets(nextDek: Buffer, nextWrapped: string, nextVersion: number): SavedCipherRow[] {
    return withTransaction(db, () => {
      const prevRows: SavedCipherRow[] = [];
      for (const row of listStoredSecretsStmt.all() as SecretRow[]) {
        const plaintext = resolveSecretRow(row);
        if (plaintext === undefined || !row.ciphertext || !row.nonce || !row.tag) {
          throw new ConfigError(500, 'corrupted stored secret row');
        }
        prevRows.push({
          scope: row.scope,
          key: row.key,
          ciphertext: Buffer.from(row.ciphertext),
          nonce: Buffer.from(row.nonce),
          tag: Buffer.from(row.tag),
        });
        const enc = encryptSecret(plaintext, nextDek, row.scope, row.key);
        updateSecretCipherStmt.run(enc.ciphertext, enc.nonce, enc.tag, row.scope, row.key);
      }
      setMeta('dek_wrapped', nextWrapped);
      setMeta('key_version', String(nextVersion));
      return prevRows;
    });
  }

  function rollbackRotation(prevRows: readonly SavedCipherRow[], prevWrapped: string, prevVersion: number): void {
    withTransaction(db, () => {
      for (const row of prevRows) {
        updateSecretCipherStmt.run(row.ciphertext, row.nonce, row.tag, row.scope, row.key);
      }
      setMeta('dek_wrapped', prevWrapped);
      setMeta('key_version', String(prevVersion));
    });
  }

  function rotateMasterKey(newKeyRaw?: string): MasterKeyStatus {
    const nextKey = parseRotationKey(masterKey.source, newKeyRaw);
    if (nextKey.equals(masterKey.key)) {
      nextKey.fill(0);
      throw new ConfigError(400, 'new master key must differ from current master key');
    }
    const prevWrapped = getMeta('dek_wrapped')!;
    const prevVersion = keyVersion;
    const nextVersion = keyVersion + 1;
    const nextDek = randomBytes(32);
    const nextWrapped = serializeWrappedDek(wrapDek(nextDek, nextKey, nextVersion));
    const nextPath = masterKey.source === 'auto' && masterKey.path ? `${masterKey.path}.next` : undefined;

    if (nextPath) writeKeyFileAtomic(nextPath, nextKey);
    let prevRows: SavedCipherRow[];
    try {
      prevRows = reencryptStoredSecrets(nextDek, nextWrapped, nextVersion);
    } catch (err) {
      if (nextPath) rmSync(nextPath, { force: true });
      nextDek.fill(0);
      nextKey.fill(0);
      throw err;
    }

    if (nextPath && masterKey.path) {
      try {
        renameSync(nextPath, masterKey.path);
        fsyncParentDir(masterKey.path);
      } catch (err) {
        rollbackRotation(prevRows, prevWrapped, prevVersion);
        rmSync(nextPath, { force: true });
        nextDek.fill(0);
        nextKey.fill(0);
        throw err;
      }
    }

    dek.fill(0);
    masterKey.key.fill(0);
    dek = nextDek;
    masterKey.key = nextKey;
    keyVersion = nextVersion;
    return masterKeyStatus();
  }

  function completeOnboarding(): void {
    setMeta('onboarding_completed', '1');
  }

  function resetOnboarding(): void {
    setMeta('onboarding_completed', 'reset');
  }

  function exportSafeConfig(): SafeConfigExport {
    const snap = getSnapshot(new Set());
    const extensionsMap: SafeConfigExport['extensions'] = Object.create(null);
    for (const e of snap.extensions) {
      if (!isReservedKey(e.name)) extensionsMap[e.name] = { values: e.values, secrets: e.secrets };
    }
    return {
      version: 1,
      exportedAt: now().toISOString(),
      general: snap.general,
      providers: snap.providers,
      extensions: { ...extensionsMap },
    };
  }

  function buildDeploymentProviders(): SynthesizedDeployment['providers'] {
    const providersMap: SynthesizedDeployment['providers'] = Object.create(null);
    for (const row of listProvidersStmt.all() as ProviderRow[]) {
      if (isReservedKey(row.id)) continue;
      const models = sanitizeObjectMap<ProviderModelDef>(JSON.parse(row.models_json));
      const hide = JSON.parse(row.hide_json) as string[];
      const hasKey = resolveSecret(`provider:${row.id}`, 'apiKey') !== undefined;
      const apis = parseStoredApis(row.api);
      providersMap[row.id] = {
        baseUrl: row.base_url,
        ...(apis.length > 1 ? { apis } : row.api ? { api: apis[0] } : {}),
        ...(row.capacity !== null ? { capacity: row.capacity } : {}),
        ...(Object.keys(models).length > 0 ? { models } : {}),
        ...(hide.length > 0 ? { hide } : {}),
        ...(hasKey ? { apiKeyEnv: providerApiKeyEnvName(row.id) } : {}),
      };
    }
    return { ...providersMap };
  }

  function toDeploymentFile(loadedExtensions?: ReadonlySet<string>): SynthesizedDeployment {
    const general = getGeneral();
    const extensionsMap: NonNullable<DeploymentFile['extensions']> = Object.create(null);
    const manifestsByName = new Map(getManifests().map((m) => [m.name, m]));
    const persisted = new Map(
      (listExtStmt.all() as Array<{ ext_name: string; values_json: string }>)
        .map((r) => [r.ext_name, sanitizeObjectMap<unknown>(JSON.parse(r.values_json))]),
    );
    const names = loadedExtensions
      ? [...loadedExtensions]
      : [...new Set([...manifestsByName.values()].filter((m) => Boolean(m.app)).map((m) => m.name))];
    for (const name of names) {
      if (isReservedKey(name)) continue;
      const m = manifestsByName.get(name);
      if (!loadedExtensions && !m?.app) continue;
      const schema = m?.configSchema ?? [];
      const merged = settingsOnlyValues(schema, mergedExtValues(schema, persisted.get(name) ?? {}));
      extensionsMap[name] = Object.keys(merged).length > 0 ? { settings: merged } : {};
    }

    return {
      ...(general.defaultModel ? { defaultModel: general.defaultModel } : {}),
      providers: buildDeploymentProviders(),
      extensions: { ...extensionsMap },
    };
  }

  function resolvedEnv(baseEnv: NodeJS.ProcessEnv = env): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = { ...baseEnv };
    for (const row of listProvidersStmt.all() as ProviderRow[]) {
      const key = resolveSecret(`provider:${row.id}`, 'apiKey');
      if (key !== undefined) out[providerApiKeyEnvName(row.id)] = key;
    }
    for (const manifest of getManifests()) {
      const schema = manifest.configSchema ?? [];
      const values = mergedExtValues(schema, readStoredExtValues(manifest.name));
      for (const field of schema) {
        if (!field.envVar || isDeniedEnvVar(field.envVar)) continue;
        const val = field.kind === 'secret'
          ? resolveSecret(`ext:${manifest.name}`, field.key)
          : envValueString(values[field.key]);
        if (val !== undefined) out[field.envVar] = val;
      }
    }
    return out;
  }

  function appendExtensionFields(out: NodeJS.ProcessEnv, manifest: ExtensionManifest, baseEnv: NodeJS.ProcessEnv): void {
    const schema = manifest.configSchema ?? [];
    const values = mergedExtValues(schema, readStoredExtValues(manifest.name));
    for (const field of schema) {
      if (!field.envVar || isDeniedEnvVar(field.envVar)) continue;
      const val = field.kind === 'secret'
        ? (resolveSecret(`ext:${manifest.name}`, field.key) ?? resolveEnvSecret(field.envVar, baseEnv))
        : (envValueString(values[field.key]) ?? (Object.hasOwn(baseEnv, field.envVar) ? baseEnv[field.envVar] : undefined));
      if (val !== undefined) out[field.envVar] = val;
    }
  }

  function appendProviderKeys(out: NodeJS.ProcessEnv, onlyId?: string): void {
    for (const row of listProvidersStmt.all() as ProviderRow[]) {
      if (onlyId && row.id !== onlyId) continue;
      const key = resolveSecret(`provider:${row.id}`, 'apiKey');
      if (key !== undefined) out[providerApiKeyEnvName(row.id)] = key;
    }
  }

  function copyEnvKeys(out: NodeJS.ProcessEnv, baseEnv: NodeJS.ProcessEnv, keys: readonly string[]): void {
    for (const k of keys) {
      if (Object.hasOwn(baseEnv, k) && baseEnv[k] !== undefined) out[k] = baseEnv[k];
    }
  }

  function appendBuiltinExtras(
    out: NodeJS.ProcessEnv,
    extName: string,
    manifest: ExtensionManifest,
    allManifests: readonly ExtensionManifest[],
    baseEnv: NodeJS.ProcessEnv,
  ): void {
    if (extName === 'memory') {
      const vals = mergedExtValues(manifest.configSchema ?? [], readStoredExtValues('memory'));
      if (typeof vals.embedProvider === 'string') appendProviderKeys(out, vals.embedProvider);
      return;
    }
    if (extName === 'doctor') {
      appendProviderKeys(out);
      for (const m of allManifests) if (m.name !== 'doctor') appendExtensionFields(out, m, baseEnv);
      copyEnvKeys(out, baseEnv, ['QUACK_DOCKER_HOST', 'QUACK_SESSION_EGRESS_PROXY', 'QUACK_SESSION_RUNTIME', 'QUACK_SESSION_NETWORK']);
      return;
    }
    if (extName === 'eval') {
      appendProviderKeys(out);
      for (const extra of ['research', 'traces']) {
        const m = allManifests.find((x) => x.name === extra);
        if (m) appendExtensionFields(out, m, baseEnv);
      }
      copyEnvKeys(out, baseEnv, EVAL_DOCKER_HOST_ENV);
    }
  }

  function resolvedExtensionEnv(extName: string, baseEnv: NodeJS.ProcessEnv = env): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    for (const k of SAFE_EXTENSION_HOST_ENV) {
      if (Object.hasOwn(baseEnv, k) && baseEnv[k] !== undefined) out[k] = baseEnv[k];
    }
    const allManifests = getManifests();
    const manifest = allManifests.find((m) => m.name === extName);
    if (!manifest) return out;
    appendExtensionFields(out, manifest, baseEnv);
    appendBuiltinExtras(out, extName, manifest, allManifests, baseEnv);
    return out;
  }

  function close(): void {
    dek.fill(0);
    masterKey.key.fill(0);
    db.close();
  }

  return {
    getSnapshot,
    setGeneral,
    upsertProvider,
    deleteProvider,
    testProvider,
    setExtensionConfig,
    snapshotExtensionConfig,
    restoreExtensionConfig,
    setSecret,
    deleteSecret,
    resolveSecret,
    listSecrets,
    redactSecrets,
    rotateMasterKey,
    completeOnboarding,
    resetOnboarding,
    exportSafeConfig,
    toDeploymentFile,
    resolvedEnv,
    resolvedExtensionEnv,
    close,
  };
}

export type ConfigStore = ReturnType<typeof openConfigStore>;
