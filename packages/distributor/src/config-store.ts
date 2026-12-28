import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  HttpError, isDeniedEnvVar, isPlainObject, openSqlite, parseModelRef, prepareCache, PROVIDER_APIS,
  validateConfigValue, validateSecretWrite, withTransaction,
  type ConfigFieldDef, type ConfigSnapshot, type DeploymentFile, type ExtensionConfigView,
  type ExtensionManifest, type MasterKeyStatus, type ProviderApi, type ProviderConfigView,
  type ProviderModelDef, type ProviderTestResult, type SecretRef, type SecretRegistryEntry, type SecretWrite,
} from '@quack/sdk';
import { isDecisionModel, isEmbeddingModel } from '@quack/session';
import { readBoundedText } from './http-utils.ts';
import {
  decryptSecret, encryptSecret, fsyncParentDir, loadMasterKey, parseMasterKey, readKeyFileStrict,
  resolveEnvSecret, resolveFileSecret, secretHint, unwrapDek, wrapDek, writeKeyFileAtomic,
  type FileSecretOptions, type WrappedDek,
} from './secret-crypto.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS general_settings (id INTEGER PRIMARY KEY CHECK (id = 1), default_model TEXT, fallback_model TEXT, default_permissions TEXT NOT NULL DEFAULT 'auto', updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL, api TEXT, capacity INTEGER, models_json TEXT NOT NULL DEFAULT '{}', hide_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS extension_settings (ext_name TEXT PRIMARY KEY, values_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS secrets (scope TEXT NOT NULL, key TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('stored', 'env', 'file')), ciphertext BLOB, nonce BLOB, tag BLOB, ref_key TEXT, hint TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (scope, key));
`;

const PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{0,40}$/i;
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
  'PATH', 'HOME', 'TMPDIR', 'TZ', 'NODE_ENV', 'QUACK_DATA_DIR', 'QUACK_AGENTS_DIR',
  'QUACK_WEB_DIR', 'QUACK_SESSION_DRIVER', 'QUACK_COMMIT', 'QUACK_BUILT_AT', 'PORT', 'QUACK_SESSION_PORT',
] as const;
const EVAL_DOCKER_HOST_ENV = [
  'QUACK_DATA_VOLUME', 'QUACK_HOST_DATA_DIR', 'QUACK_SESSION_IMAGE', 'QUACK_SESSION_RUNTIME',
  'QUACK_SESSION_NETWORK', 'QUACK_SESSION_DISTRIBUTOR_URL', 'QUACK_SESSION_EGRESS_PROXY',
  'QUACK_DOCKER_HOST', 'QUACK_SESSION_PASSTHROUGH', 'QUACK_ALLOW_RUNC', 'QUACK_GIT_SHA',
] as const;

export class ConfigError extends HttpError {}

export type ConfigStoreOptions = { dataDir: string; manifests?: readonly ExtensionManifest[] | (() => readonly ExtensionManifest[]); env?: NodeJS.ProcessEnv; fetch?: typeof fetch; now?: () => Date };
export type GeneralPatch = { defaultModel?: string | null; fallbackModel?: string | null; defaultPermissions?: 'auto' | 'ask' };
export type ProviderUpsertInput = { name?: string; baseUrl: string; api?: string | null; apis?: ProviderApi[] | null; capacity?: number | null; models?: Record<string, ProviderModelDef>; hide?: string[]; apiKey?: SecretWrite };
export type ProviderTestInput = { id?: string; baseUrl: string; apiKey?: SecretWrite };
export type ExtensionConfigPatch = { values?: Record<string, unknown>; secrets?: Record<string, SecretWrite> };
export type SafeConfigExport = { version: 1; exportedAt: string; general: ConfigSnapshot['general']; providers: ProviderConfigView[]; extensions: Record<string, { values: Record<string, unknown>; secrets: Record<string, SecretRef> }> };
export type SynthesizedDeployment = DeploymentFile & {
  defaultModel?: string;
  providers: Record<string, { baseUrl: string; apiKeyEnv?: string; api?: ProviderApi; apis?: ProviderApi[]; capacity?: number; models?: Record<string, ProviderModelDef>; hide?: string[] }>;
};

type GeneralRow = { default_model: string | null; fallback_model: string | null; default_permissions: string };
type ProviderRow = { id: string; name: string; base_url: string; api: string | null; capacity: number | null; models_json: string; hide_json: string; updated_at: string };
type SecretRow = { scope: string; key: string; source: 'stored' | 'env' | 'file'; ciphertext: Uint8Array | null; nonce: Uint8Array | null; tag: Uint8Array | null; ref_key: string | null; hint: string | null; updated_at: string };
type SavedCipherRow = { scope: string; key: string; ciphertext: Buffer; nonce: Buffer; tag: Buffer };

/** Synthetic process env var name injected for a provider's resolved API key. */
export const providerApiKeyEnvName = (id: string): string =>
  `QUACK_PROVIDER_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;

const isReservedKey = (key: string) => RESERVED_KEYS.has(key);
const positiveFinite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

function sanitizeObjectMap<T>(raw: unknown): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  if (isPlainObject(raw)) {
    for (const [k, v] of Object.entries(raw)) if (!isReservedKey(k)) out[k] = v as T;
  }
  return { ...out };
}

function tightenDbPermissions(dbPath: string): void {
  if (process.platform === 'win32') return;
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!existsSync(p)) continue;
    try { chmodSync(p, 0o600); } catch { /* best-effort hardening */ }
  }
}

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '0.0.0.0' || h === '::' || h === '100.100.100.200' || h === 'metadata.google.internal'
    || h.startsWith('169.254.') || /^fe[89ab][0-9a-f]:/.test(h)
    || h.startsWith('::ffff:a9fe:') || h === '::ffff:0:0' || h === '::ffff:6464:64c8';
}

function assertHttpUrl(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ConfigError(400, `${label} must be a valid http or https URL`);
  const trimmed = value.trim();
  if (!URL.canParse(trimmed)) throw new ConfigError(400, `${label} must be a valid URL`);
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ConfigError(400, `${label} must use http or https`);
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

const serializeWrappedDek = (w: WrappedDek): string => JSON.stringify({
  ciphertext: w.ciphertext.toString('base64'), nonce: w.nonce.toString('base64'),
  tag: w.tag.toString('base64'), keyVersion: w.keyVersion,
});

function deserializeWrappedDek(raw: string): WrappedDek {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new ConfigError(500, 'corrupted wrapped DEK metadata'); }
  if (!isPlainObject(parsed)) throw new ConfigError(500, 'corrupted wrapped DEK metadata');
  const { ciphertext, nonce, tag, keyVersion } = parsed;
  const badKey = typeof keyVersion !== 'number' || !Number.isSafeInteger(keyVersion) || keyVersion < 1;
  if (typeof ciphertext !== 'string' || !ciphertext || typeof nonce !== 'string' || !nonce || typeof tag !== 'string' || !tag || badKey) {
    throw new ConfigError(500, 'corrupted wrapped DEK metadata');
  }
  return { ciphertext: Buffer.from(ciphertext, 'base64'), nonce: Buffer.from(nonce, 'base64'), tag: Buffer.from(tag, 'base64'), keyVersion };
}

function scrubSecretValue(text: string, secret: string, minLen = 4): string {
  let out = text;
  const trimmed = secret.trim();
  for (const candidate of [secret, trimmed, trimmed ? encodeURIComponent(trimmed) : '']) {
    if (candidate.length >= minLen && out.includes(candidate)) out = out.split(candidate).join('[REDACTED]');
  }
  return out;
}

const sanitizeDetail = (detail: string, secret?: string): string =>
  (secret ? scrubSecretValue(detail, secret, 1) : detail).replace(/\bBearer\s+(?!\[REDACTED\])\S+/gi, 'Bearer [REDACTED]');

function parseListedModels(body: unknown): ProviderTestResult['models'] {
  const data = isPlainObject(body) && Array.isArray(body.data) ? body.data : [];
  const out: ProviderTestResult['models'] = [];
  for (const item of data) {
    if (out.length >= MAX_LISTED_MODELS) break;
    if (!isPlainObject(item) || typeof item.id !== 'string' || isEmbeddingModel(item)) continue;
    const metaCtx = isPlainObject(item.meta) ? item.meta.n_ctx : undefined;
    const contextWindow = [item.context_window, item.context_length, item.max_model_len, metaCtx].map(positiveFinite).find((n) => n !== undefined);
    const toolsSupported = typeof item.tools_supported === 'boolean'
      ? item.tools_supported
      : Array.isArray(item.supported_parameters) ? item.supported_parameters.includes('tools') : undefined;
    out.push({
      id: item.id,
      ...(contextWindow !== undefined && { contextWindow }),
      ...(toolsSupported !== undefined && { toolsSupported }),
      ...(isDecisionModel(item) && { decision: true }),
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

function validateModelDef(modelId: string, def: unknown): void {
  if (!isPlainObject(def)) throw new ConfigError(400, `model ${modelId} definition must be an object`);
  assertModelApiAndCapacity(modelId, def);
  for (const f of ['contextWindow', 'maxTokens', 'thinkingBudget'] as const) {
    if (def[f] !== undefined && positiveFinite(def[f]) === undefined) throw new ConfigError(400, `model ${modelId}.${f} must be a positive finite number`);
  }
  for (const f of ['images', 'reasoning'] as const) {
    if (def[f] !== undefined && typeof def[f] !== 'boolean') throw new ConfigError(400, `model ${modelId}.${f} must be a boolean`);
  }
  if (def.price !== undefined) validatePricingObject(modelId, 'price', def.price);
  if (def.cost !== undefined) validatePricingObject(modelId, 'cost', def.cost);
}

function assertModelApiAndCapacity(modelId: string, def: Record<string, unknown>): void {
  if (def.api !== undefined && (typeof def.api !== 'string' || !ALLOWED_PROVIDER_APIS.has(def.api))) {
    throw new ConfigError(400, `model ${modelId}.api must be one of ${PROVIDER_APIS.join(', ')}`);
  }
  if (def.capacity !== undefined && (typeof def.capacity !== 'number' || !Number.isInteger(def.capacity) || def.capacity < 0)) {
    throw new ConfigError(400, `model ${modelId}.capacity must be a non-negative integer`);
  }
}

function validateProviderModels(models: unknown): Record<string, ProviderModelDef> {
  if (!isPlainObject(models)) throw new ConfigError(400, 'models must be an object');
  const entries = Object.entries(models);
  if (entries.length > MAX_PROVIDER_MODELS) throw new ConfigError(400, `models exceeds maximum of ${MAX_PROVIDER_MODELS} entries`);
  const clean: Record<string, ProviderModelDef> = Object.create(null);
  for (const [modelId, def] of entries) {
    if (!modelId || modelId.length > MAX_MODEL_ID_LEN || isReservedKey(modelId)) throw new ConfigError(400, `invalid model id: ${modelId}`);
    validateModelDef(modelId, def);
    clean[modelId] = def as ProviderModelDef;
  }
  return { ...clean };
}

function parseStoredApis(raw: string | null): ProviderApi[] {
  const list = (raw ?? '').split(',').map((s) => s.trim()).filter((s): s is ProviderApi => ALLOWED_PROVIDER_APIS.has(s));
  return list.length ? [...new Set(list)] : ['openai-completions'];
}

function parseApiList(items: unknown): ProviderApi[] {
  if (!Array.isArray(items) || !items.length) throw new ConfigError(400, `apis must be a non-empty list of ${PROVIDER_APIS.join(', ')}`);
  const clean: ProviderApi[] = [];
  for (const item of items) {
    const val = typeof item === 'string' ? item.trim() : '';
    if (!ALLOWED_PROVIDER_APIS.has(val)) throw new ConfigError(400, `apis entries must be one of ${PROVIDER_APIS.join(', ')}`);
    if (!clean.includes(val as ProviderApi)) clean.push(val as ProviderApi);
  }
  return clean;
}

function parseInputApis(input: ProviderUpsertInput): string | null {
  if (input.apis !== undefined && input.apis !== null) {
    const clean = parseApiList(input.apis);
    if (typeof input.api === 'string' && input.api.trim() && !clean.includes(input.api.trim() as ProviderApi)) {
      throw new ConfigError(400, 'api conflicts with apis; omit api or include it in apis');
    }
    return clean.join(',');
  }
  if (input.api === undefined || input.api === null) return null;
  if (typeof input.api !== 'string') throw new ConfigError(400, 'api must be a string');
  const parts = input.api.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  for (const p of parts) if (!ALLOWED_PROVIDER_APIS.has(p)) throw new ConfigError(400, `api must be one of ${PROVIDER_APIS.join(', ')}`);
  return [...new Set(parts)].join(',');
}

function validateProviderExtras(input: ProviderUpsertInput): void {
  if (input.capacity !== undefined && input.capacity !== null && (typeof input.capacity !== 'number' || !Number.isInteger(input.capacity) || input.capacity <= 0)) {
    throw new ConfigError(400, 'capacity must be a positive integer');
  }
  if (input.hide !== undefined) {
    const valid = Array.isArray(input.hide) && input.hide.length <= MAX_PROVIDER_MODELS && input.hide.every((x) => typeof x === 'string' && x.length <= MAX_MODEL_ID_LEN);
    if (!valid) throw new ConfigError(400, `hide must be an array of at most ${MAX_PROVIDER_MODELS} strings`);
  }
  if (input.apiKey !== undefined) {
    const err = validateSecretWrite(input.apiKey);
    if (err) throw new ConfigError(400, err);
  }
}

function validateProviderInput(id: string, input: ProviderUpsertInput) {
  if (!PROVIDER_ID_RE.test(id) || isReservedKey(id) || id === 'test') {
    throw new ConfigError(400, 'provider id must match /^[a-z][a-z0-9_-]{0,40}$/i and not be reserved');
  }
  const baseUrl = assertHttpUrl(input.baseUrl, 'baseUrl');
  if (input.name !== undefined && typeof input.name !== 'string') throw new ConfigError(400, 'name must be a string');
  const api = parseInputApis(input);
  validateProviderExtras(input);
  const models = input.models !== undefined ? validateProviderModels(input.models) : {};
  return { name: input.name?.trim() || id, baseUrl, api, capacity: input.capacity ?? null, models, hide: input.hide ?? [] };
}

function validateGeneralPatch(patch: GeneralPatch): void {
  if (patch.defaultPermissions !== undefined && patch.defaultPermissions !== 'auto' && patch.defaultPermissions !== 'ask') {
    throw new ConfigError(400, 'defaultPermissions must be "auto" or "ask"');
  }
  for (const field of ['defaultModel', 'fallbackModel'] as const) {
    const val = patch[field];
    if (val === undefined || val === null) continue;
    const parsed = typeof val === 'string' ? parseModelRef(val.trim()) : undefined;
    if (!parsed || /\s/.test(parsed.provider)) throw new ConfigError(400, `${field} must be "provider/model" or null`);
  }
}

function validatePatchEntries(extName: string, byKey: Map<string, ConfigFieldDef>, entries: Record<string, unknown>, expectSecret: boolean): void {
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

function validateExtensionPatch(extName: string, schema: readonly ConfigFieldDef[], input: ExtensionConfigPatch): void {
  if (input.values !== undefined && !isPlainObject(input.values)) throw new ConfigError(400, 'values must be an object');
  if (input.secrets !== undefined && !isPlainObject(input.secrets)) throw new ConfigError(400, 'secrets must be an object');
  const byKey = new Map(schema.map((f) => [f.key, f]));
  validatePatchEntries(extName, byKey, input.values ?? {}, false);
  validatePatchEntries(extName, byKey, input.secrets ?? {}, true);
}

function envValueString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (Array.isArray(value)) return value.join(',');
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value);
}

function buildFileSecretOptions(dataDir: string, masterKeyPath: string | undefined, env: NodeJS.ProcessEnv): FileSecretOptions {
  const forbiddenPaths = [dataDir, ...(masterKeyPath ? [masterKeyPath] : [])];
  const rawAllowed = Object.hasOwn(env, 'QUACK_SECRET_FILES_DIR') ? env.QUACK_SECRET_FILES_DIR : undefined;
  const allowedDirs = typeof rawAllowed === 'string' ? rawAllowed.split(':').map((d) => d.trim()).filter(Boolean) : [];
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
  for (const [k, v] of Object.entries(values)) if (!isReservedKey(k) && !excluded.has(k)) out[k] = v;
  return { ...out };
}

function parseRotationKey(source: MasterKeyStatus['source'], newKeyRaw?: string): Buffer {
  if (source === 'file') throw new ConfigError(400, 'file-backed master keys cannot be rotated via API; replace the key file offline');
  if (newKeyRaw !== undefined) {
    try { return parseMasterKey(newKeyRaw); } catch (err) {
      throw new ConfigError(400, err instanceof Error ? err.message : 'invalid master key');
    }
  }
  if (source !== 'auto') throw new ConfigError(400, 'newKey is required when master key is managed via env or file');
  return randomBytes(32);
}

function copyEnvKeys(out: NodeJS.ProcessEnv, baseEnv: NodeJS.ProcessEnv, keys: readonly string[]): void {
  for (const k of keys) {
    if (!Object.hasOwn(baseEnv, k)) continue;
    const val = baseEnv[k]?.trim();
    if (val) out[k] = val;
  }
}

/** Opens the encrypted SQLite configuration and secret store in dataDir/config.sqlite. */
export function openConfigStore(opts: ConfigStoreOptions) {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());
  const getManifests = (): readonly ExtensionManifest[] => (typeof opts.manifests === 'function' ? opts.manifests() : (opts.manifests ?? []));

  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(opts.dataDir, 'config.sqlite');
  const db = openSqlite(dbPath, SCHEMA);
  tightenDbPermissions(dbPath);
  const q = prepareCache(db);
  const tx = <T>(fn: () => T) => withTransaction(db, fn, 'IMMEDIATE');
  const masterKey = loadMasterKey(opts.dataDir, env);
  const fileSecretOpts = buildFileSecretOptions(opts.dataDir, masterKey.path, env);
  const resolveRef = (source: 'env' | 'file', key: string) =>
    source === 'env' ? resolveEnvSecret(key, env) : resolveFileSecret(key, fileSecretOpts);

  const getMeta = (k: string): string | undefined => (q('SELECT value FROM meta WHERE key = ?').get(k) as { value: string } | undefined)?.value;
  const setMeta = (k: string, v: string) => { q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(k, v); };
  const upsertSecret = (scope: string, key: string, source: string, ct: Uint8Array | null, nonce: Uint8Array | null, tag: Uint8Array | null, refKey: string | null, hint: string | null, updatedAt: string) =>
    q('INSERT INTO secrets (scope, key, source, ciphertext, nonce, tag, ref_key, hint, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (scope, key) DO UPDATE SET source = excluded.source, ciphertext = excluded.ciphertext, nonce = excluded.nonce, tag = excluded.tag, ref_key = excluded.ref_key, hint = excluded.hint, updated_at = excluded.updated_at')
      .run(scope, key, source, ct, nonce, tag, refKey, hint, updatedAt);

  // Race-safe DEK initialization and key_version integrity check.
  const initialDek = tx(() => {
    if (!getMeta('dek_wrapped')) {
      const fresh = randomBytes(32);
      try {
        q('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('dek_wrapped', serializeWrappedDek(wrapDek(fresh, masterKey.key, 1)));
        q('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('key_version', '1');
      } finally {
        fresh.fill(0);
      }
    }
    const rawWrapped = getMeta('dek_wrapped');
    if (!rawWrapped) throw new ConfigError(500, 'missing wrapped DEK metadata');
    const parsed = deserializeWrappedDek(rawWrapped);
    const storedVersion = getMeta('key_version');
    if (storedVersion !== undefined && storedVersion !== String(parsed.keyVersion)) throw new ConfigError(500, 'key_version metadata mismatch');
    return { dek: unwrapDekWithRecovery(parsed, masterKey), keyVersion: parsed.keyVersion };
  });
  tightenDbPermissions(dbPath);

  let dek: Buffer = initialDek.dek;
  let keyVersion: number = initialDek.keyVersion;
  const masterKeyStatus = (): MasterKeyStatus => ({ source: masterKey.source, keyVersion });

  function toSecretRef(row: SecretRow): SecretRef {
    if (row.source === 'stored') return { source: 'stored', hint: row.hint ?? '••••', updatedAt: row.updated_at };
    const key = row.ref_key ?? '';
    return { source: row.source, key, resolved: resolveRef(row.source, key) !== undefined, updatedAt: row.updated_at };
  }

  function resolveSecretRow(row: SecretRow | undefined): string | undefined {
    if (!row) return undefined;
    if (row.source === 'stored') {
      if (!row.ciphertext || !row.nonce || !row.tag) throw new ConfigError(500, 'corrupted stored secret row');
      return decryptSecret({ ciphertext: row.ciphertext, nonce: row.nonce, tag: row.tag }, dek, row.scope, row.key);
    }
    return row.ref_key ? resolveRef(row.source, row.ref_key) : undefined;
  }

  const resolveSecret = (scope: string, key: string): string | undefined =>
    resolveSecretRow(q('SELECT * FROM secrets WHERE scope = ? AND key = ?').get(scope, key) as SecretRow | undefined);

  function redactSecrets(text: string): string {
    const active: string[] = [];
    for (const row of q('SELECT * FROM secrets ORDER BY scope, key').all() as SecretRow[]) {
      try { const val = resolveSecretRow(row); if (val) active.push(val); } catch { /* skip unreadable rows */ }
    }
    let out = text;
    for (const val of active.sort((a, b) => b.length - a.length)) out = scrubSecretValue(out, val, 4);
    return out.replace(/\bBearer\s+(?!\[REDACTED\])\S+/gi, 'Bearer [REDACTED]');
  }

  function writeSecretUnchecked(scope: string, key: string, write: SecretWrite): SecretRef | null {
    if (write === null) { q('DELETE FROM secrets WHERE scope = ? AND key = ?').run(scope, key); return null; }
    const updatedAt = now().toISOString();
    if (write.source === 'stored') {
      const value = write.value.trim();
      const enc = encryptSecret(value, dek, scope, key);
      const hint = secretHint(value);
      upsertSecret(scope, key, 'stored', enc.ciphertext, enc.nonce, enc.tag, null, hint, updatedAt);
      return { source: 'stored', hint, updatedAt };
    }
    const refKey = write.source === 'env' ? write.key.trim() : write.key;
    upsertSecret(scope, key, write.source, null, null, null, refKey, null, updatedAt);
    return { source: write.source, key: refKey, resolved: resolveRef(write.source, refKey) !== undefined, updatedAt };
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
      if ((key === 'apiKey' || key === 'api_key') && q('SELECT * FROM providers WHERE id = ?').get(providerId)) {
        throw new ConfigError(409, `secret "${scope}/${key}" is in use by provider "${providerId}"`, { code: 'secret_in_use', referencedBy: [`provider:${providerId}`] });
      }
      return;
    }
    if (!scope.startsWith('ext:')) return;
    const extName = scope.slice('ext:'.length);
    const field = getManifests().find((m) => m.name === extName)?.configSchema?.find((f) => f.key === key && f.kind === 'secret');
    if (field) {
      throw new ConfigError(409, `secret "${scope}/${key}" is in use by extension "${extName}" (${field.key})`, { code: 'secret_in_use', referencedBy: [`ext:${extName}.${field.key}`] });
    }
  }

  function deleteSecret(scope: string, key: string, deleteOpts: { force?: boolean } = {}): boolean {
    return tx(() => {
      if (!q('SELECT * FROM secrets WHERE scope = ? AND key = ?').get(scope, key)) return false;
      if (!deleteOpts.force) assertSecretNotInUse(scope, key);
      return Number(q('DELETE FROM secrets WHERE scope = ? AND key = ?').run(scope, key).changes) > 0;
    });
  }

  function getGeneral(): ConfigSnapshot['general'] {
    const row = q('SELECT default_model, fallback_model, default_permissions FROM general_settings WHERE id = 1').get() as GeneralRow | undefined;
    return {
      ...(row?.default_model ? { defaultModel: row.default_model } : {}),
      ...(row?.fallback_model ? { fallbackModel: row.fallback_model } : {}),
      defaultPermissions: row?.default_permissions === 'ask' ? 'ask' : 'auto',
    };
  }

  function setGeneral(patch: GeneralPatch): ConfigSnapshot['general'] {
    validateGeneralPatch(patch);
    const current = getGeneral();
    const pick = (k: 'defaultModel' | 'fallbackModel') => (patch[k] === undefined ? (current[k] ?? null) : (patch[k]?.trim() || null));
    q('INSERT INTO general_settings (id, default_model, fallback_model, default_permissions, updated_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET default_model = excluded.default_model, fallback_model = excluded.fallback_model, default_permissions = excluded.default_permissions, updated_at = excluded.updated_at')
      .run(pick('defaultModel'), pick('fallbackModel'), patch.defaultPermissions ?? current.defaultPermissions, now().toISOString());
    return getGeneral();
  }

  function toProviderView(row: ProviderRow): ProviderConfigView {
    const secretRow = q('SELECT * FROM secrets WHERE scope = ? AND key = ?').get(`provider:${row.id}`, 'apiKey') as SecretRow | undefined;
    const apis = parseStoredApis(row.api);
    return {
      id: row.id, name: row.name, baseUrl: row.base_url,
      ...(row.api ? { api: apis[0] } : {}), apis,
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
    tx(() => {
      q('INSERT INTO providers (id, name, base_url, api, capacity, models_json, hide_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, base_url = excluded.base_url, api = excluded.api, capacity = excluded.capacity, models_json = excluded.models_json, hide_json = excluded.hide_json, updated_at = excluded.updated_at')
        .run(id, v.name, v.baseUrl, v.api, v.capacity, JSON.stringify(v.models), JSON.stringify(v.hide), updatedAt);
      if (input.apiKey !== undefined) writeSecretUnchecked(`provider:${id}`, 'apiKey', input.apiKey);
    });
    return toProviderView(q('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow);
  }

  function deleteProvider(id: string, deleteOpts: { force?: boolean } = {}): boolean {
    return tx(() => {
      if (!q('SELECT * FROM providers WHERE id = ?').get(id)) return false;
      if (!deleteOpts.force) {
        const general = getGeneral();
        const refs = (['defaultModel', 'fallbackModel'] as const).filter((k) => general[k]?.startsWith(`${id}/`));
        if (refs.length) throw new ConfigError(409, `provider "${id}" is in use by general.${refs.join(', general.')}`, { code: 'provider_in_use', referencedBy: refs });
      }
      const removed = Number(q('DELETE FROM providers WHERE id = ?').run(id).changes) > 0;
      q('DELETE FROM secrets WHERE scope = ? AND key = ?').run(`provider:${id}`, 'apiKey');
      return removed;
    });
  }

  function resolveCandidateApiKey(input: ProviderTestInput, baseUrl: string): string | undefined {
    if (input.apiKey === undefined) {
      if (!input.id) return undefined;
      const stored = q('SELECT * FROM providers WHERE id = ?').get(input.id) as ProviderRow | undefined;
      if (!stored) return undefined;
      if (new URL(baseUrl).origin !== new URL(stored.base_url).origin) throw new ConfigError(400, 'changing baseUrl requires supplying an apiKey');
      return resolveSecret(`provider:${input.id}`, 'apiKey');
    }
    if (input.apiKey === null) return undefined;
    return input.apiKey.source === 'stored' ? input.apiKey.value.trim() : resolveRef(input.apiKey.source, input.apiKey.key);
  }

  async function testProvider(input: ProviderTestInput): Promise<ProviderTestResult> {
    const baseUrl = assertHttpUrl(input.baseUrl, 'baseUrl');
    if (input.apiKey !== undefined) {
      const err = validateSecretWrite(input.apiKey);
      if (err) throw new ConfigError(400, err);
    }
    const apiKey = resolveCandidateApiKey(input, baseUrl);
    if (apiKey !== undefined && /[\r\n\0]/.test(apiKey)) throw new ConfigError(400, 'resolved apiKey contains invalid control characters');
    const startMs = now().getTime();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`timed out after ${PROVIDER_TEST_TIMEOUT_MS}ms`)), PROVIDER_TEST_TIMEOUT_MS);
    timer.unref();
    try {
      const res = await fetchFn(buildModelsUrl(baseUrl), {
        method: 'GET', headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {}, redirect: 'error', signal: ac.signal,
      });
      const latencyMs = Math.max(0, now().getTime() - startMs);
      if (!res.ok) return { ok: false, latencyMs, detail: redactSecrets(sanitizeDetail(`HTTP ${res.status} ${res.statusText}`.trim(), apiKey)), models: [] };
      const models = parseListedModels(JSON.parse(await readBoundedText(res, MAX_TEST_RESPONSE_BYTES)));
      return { ok: true, latencyMs, detail: `Connected (${models.length} model${models.length === 1 ? '' : 's'})`, models };
    } catch (err) {
      const latencyMs = Math.max(0, now().getTime() - startMs);
      return { ok: false, latencyMs, detail: redactSecrets(sanitizeDetail(err instanceof Error ? err.message : String(err), apiKey)), models: [] };
    } finally {
      clearTimeout(timer);
    }
  }

  function readStoredExtValues(extName: string): Record<string, unknown> {
    const row = q('SELECT values_json FROM extension_settings WHERE ext_name = ?').get(extName) as { values_json: string } | undefined;
    return row ? sanitizeObjectMap<unknown>(JSON.parse(row.values_json)) : {};
  }

  function mergedExtValues(schema: readonly ConfigFieldDef[], stored: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = Object.create(null);
    for (const def of schema) if (def.kind !== 'secret' && def.default !== undefined && !isReservedKey(def.key)) out[def.key] = def.default;
    for (const [k, v] of Object.entries(stored)) if (!isReservedKey(k)) out[k] = v;
    return { ...out };
  }

  function isRequiredFieldMissing(extName: string, field: ConfigFieldDef, values: Record<string, unknown>): boolean {
    if (field.kind === 'secret') {
      return !(resolveSecret(`ext:${extName}`, field.key) ?? (field.envVar ? resolveEnvSecret(field.envVar, env) : undefined));
    }
    const val = values[field.key] ?? (field.envVar && Object.hasOwn(env, field.envVar) ? env[field.envVar] : undefined);
    return val === undefined || val === null || val === '';
  }

  function buildExtensionView(manifest: ExtensionManifest, loadedExtensions: ReadonlySet<string>): ExtensionConfigView {
    const schema = manifest.configSchema ?? [];
    const values = mergedExtValues(schema, readStoredExtValues(manifest.name));
    const secretsMap: Record<string, SecretRef> = Object.create(null);
    for (const row of q('SELECT * FROM secrets WHERE scope = ? ORDER BY key').all(`ext:${manifest.name}`) as SecretRow[]) {
      if (!isReservedKey(row.key)) secretsMap[row.key] = toSecretRef(row);
    }
    return {
      name: manifest.name, description: manifest.description ?? '', loaded: loadedExtensions.has(manifest.name),
      schema, values, secrets: { ...secretsMap },
      missingRequired: schema.filter((f) => f.required && isRequiredFieldMissing(manifest.name, f, values)).map((f) => f.key),
    };
  }

  function snapshotExtensionConfig(extName: string) {
    const extRow = q('SELECT values_json, updated_at FROM extension_settings WHERE ext_name = ?').get(extName) as { values_json: string; updated_at: string } | undefined;
    const secretRows = q('SELECT * FROM secrets WHERE scope = ? ORDER BY key').all(`ext:${extName}`) as SecretRow[];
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
    tx(() => {
      if (snap.extRow) {
        q('INSERT INTO extension_settings (ext_name, values_json, updated_at) VALUES (?, ?, ?) ON CONFLICT (ext_name) DO UPDATE SET values_json = excluded.values_json, updated_at = excluded.updated_at')
          .run(extName, snap.extRow.values_json, snap.extRow.updated_at);
      } else {
        q('DELETE FROM extension_settings WHERE ext_name = ?').run(extName);
      }
      q('DELETE FROM secrets WHERE scope = ?').run(`ext:${extName}`);
      for (const r of snap.secrets) upsertSecret(r.scope, r.key, r.source, r.ciphertext, r.nonce, r.tag, r.ref_key, r.hint, r.updated_at);
    });
  }

  function setExtensionConfig(extName: string, input: ExtensionConfigPatch, loadedExtensions: ReadonlySet<string> = new Set()) {
    const manifest = getManifests().find((m) => m.name === extName);
    if (!manifest) throw new ConfigError(404, `unknown extension: ${extName}`);
    const schema = manifest.configSchema ?? [];
    validateExtensionPatch(extName, schema, input);
    const next: Record<string, unknown> = Object.assign(Object.create(null), readStoredExtValues(extName));
    for (const [k, v] of Object.entries(input.values ?? {})) {
      if (isReservedKey(k)) continue;
      if (v === undefined || v === null) delete next[k];
      else next[k] = v;
    }
    const nextStored = { ...next };
    const problems = manifest.settings?.(settingsOnlyValues(schema, mergedExtValues(schema, nextStored))) ?? [];
    if (problems.length) throw new ConfigError(400, problems.join('; '));
    const updatedAt = now().toISOString();
    tx(() => {
      if (input.values) {
        q('INSERT INTO extension_settings (ext_name, values_json, updated_at) VALUES (?, ?, ?) ON CONFLICT (ext_name) DO UPDATE SET values_json = excluded.values_json, updated_at = excluded.updated_at')
          .run(extName, JSON.stringify(nextStored), updatedAt);
      }
      for (const [k, write] of Object.entries(input.secrets ?? {})) writeSecretUnchecked(`ext:${extName}`, k, write);
    });
    const view = buildExtensionView(manifest, loadedExtensions);
    const secretsMap: Record<string, string | undefined> = Object.create(null);
    for (const field of schema) {
      if (field.kind === 'secret' && !isReservedKey(field.key)) {
        secretsMap[field.key] = resolveSecret(`ext:${extName}`, field.key) ?? (field.envVar ? resolveEnvSecret(field.envVar, env) : undefined);
      }
    }
    return { settings: view.values, secrets: { ...secretsMap }, view };
  }

  function listSecrets(): SecretRegistryEntry[] {
    const providers = new Map((q('SELECT * FROM providers ORDER BY id').all() as ProviderRow[]).map((p) => [p.id, p]));
    const manifests = new Map(getManifests().map((m) => [m.name, m]));
    return (q('SELECT * FROM secrets ORDER BY scope, key').all() as SecretRow[]).map((row) => {
      let usedBy = row.scope;
      let label = `${row.scope}:${row.key}`;
      if (row.scope.startsWith('provider:')) {
        const pid = row.scope.slice('provider:'.length);
        usedBy = providers.get(pid)?.name ?? pid;
        label = row.key === 'apiKey' ? `${usedBy} API Key` : `${usedBy} ${row.key}`;
      } else if (row.scope.startsWith('ext:')) {
        const extName = row.scope.slice('ext:'.length);
        usedBy = extName;
        label = manifests.get(extName)?.configSchema?.find((f) => f.key === row.key)?.label ?? `${extName}.${row.key}`;
      }
      return { scope: row.scope, key: row.key, label, usedBy, ref: toSecretRef(row) };
    });
  }

  function getSnapshot(loadedExtensions: ReadonlySet<string> = new Set()): ConfigSnapshot {
    const providers = (q('SELECT * FROM providers ORDER BY id').all() as ProviderRow[]).map(toProviderView);
    const onboardingMeta = getMeta('onboarding_completed');
    return {
      onboardingNeeded: onboardingMeta === 'reset' || (providers.length === 0 && onboardingMeta !== '1'),
      general: getGeneral(),
      providers,
      extensions: getManifests().map((m) => buildExtensionView(m, loadedExtensions)),
      secrets: listSecrets(),
      masterKey: masterKeyStatus(),
    };
  }

  function reencryptStoredSecrets(nextDek: Buffer, nextWrapped: string, nextVersion: number): SavedCipherRow[] {
    return tx(() => {
      const prevRows: SavedCipherRow[] = [];
      for (const row of q("SELECT * FROM secrets WHERE source = 'stored' ORDER BY scope, key").all() as SecretRow[]) {
        const plaintext = resolveSecretRow(row);
        if (plaintext === undefined || !row.ciphertext || !row.nonce || !row.tag) throw new ConfigError(500, 'corrupted stored secret row');
        prevRows.push({ scope: row.scope, key: row.key, ciphertext: Buffer.from(row.ciphertext), nonce: Buffer.from(row.nonce), tag: Buffer.from(row.tag) });
        const enc = encryptSecret(plaintext, nextDek, row.scope, row.key);
        q('UPDATE secrets SET ciphertext = ?, nonce = ?, tag = ? WHERE scope = ? AND key = ?').run(enc.ciphertext, enc.nonce, enc.tag, row.scope, row.key);
      }
      setMeta('dek_wrapped', nextWrapped);
      setMeta('key_version', String(nextVersion));
      return prevRows;
    });
  }

  function rotateMasterKey(newKeyRaw?: string): MasterKeyStatus {
    const nextKey = parseRotationKey(masterKey.source, newKeyRaw);
    if (nextKey.equals(masterKey.key)) { nextKey.fill(0); throw new ConfigError(400, 'new master key must differ from current master key'); }
    const prevWrapped = getMeta('dek_wrapped')!;
    const prevVersion = keyVersion;
    const nextVersion = keyVersion + 1;
    const nextDek = randomBytes(32);
    const nextWrapped = serializeWrappedDek(wrapDek(nextDek, nextKey, nextVersion));
    const nextPath = masterKey.source === 'auto' && masterKey.path ? `${masterKey.path}.next` : undefined;
    const cleanupNew = () => { if (nextPath) rmSync(nextPath, { force: true }); nextDek.fill(0); nextKey.fill(0); };

    if (nextPath) writeKeyFileAtomic(nextPath, nextKey);
    let prevRows: SavedCipherRow[];
    try { prevRows = reencryptStoredSecrets(nextDek, nextWrapped, nextVersion); } catch (err) { cleanupNew(); throw err; }
    if (nextPath && masterKey.path) {
      try {
        renameSync(nextPath, masterKey.path);
        fsyncParentDir(masterKey.path);
      } catch (err) {
        tx(() => {
          for (const r of prevRows) q('UPDATE secrets SET ciphertext = ?, nonce = ?, tag = ? WHERE scope = ? AND key = ?').run(r.ciphertext, r.nonce, r.tag, r.scope, r.key);
          setMeta('dek_wrapped', prevWrapped);
          setMeta('key_version', String(prevVersion));
        });
        cleanupNew();
        throw err;
      }
    }
    dek.fill(0); masterKey.key.fill(0);
    dek = nextDek; masterKey.key = nextKey; keyVersion = nextVersion;
    return masterKeyStatus();
  }

  function exportSafeConfig(): SafeConfigExport {
    const snap = getSnapshot(new Set());
    const extensionsMap: SafeConfigExport['extensions'] = Object.create(null);
    for (const e of snap.extensions) if (!isReservedKey(e.name)) extensionsMap[e.name] = { values: e.values, secrets: e.secrets };
    return { version: 1, exportedAt: now().toISOString(), general: snap.general, providers: snap.providers, extensions: { ...extensionsMap } };
  }

  function buildDeploymentProviders(): SynthesizedDeployment['providers'] {
    const providersMap: SynthesizedDeployment['providers'] = Object.create(null);
    for (const row of q('SELECT * FROM providers ORDER BY id').all() as ProviderRow[]) {
      if (isReservedKey(row.id)) continue;
      const models = sanitizeObjectMap<ProviderModelDef>(JSON.parse(row.models_json));
      const hide = JSON.parse(row.hide_json) as string[];
      const apis = parseStoredApis(row.api);
      providersMap[row.id] = {
        baseUrl: row.base_url,
        ...(apis.length > 1 ? { apis } : row.api ? { api: apis[0] } : {}),
        ...(row.capacity !== null ? { capacity: row.capacity } : {}),
        ...(Object.keys(models).length ? { models } : {}),
        ...(hide.length ? { hide } : {}),
        ...(resolveSecret(`provider:${row.id}`, 'apiKey') !== undefined ? { apiKeyEnv: providerApiKeyEnvName(row.id) } : {}),
      };
    }
    return { ...providersMap };
  }

  function toDeploymentFile(loadedExtensions?: ReadonlySet<string>): SynthesizedDeployment {
    const general = getGeneral();
    const extensionsMap: NonNullable<DeploymentFile['extensions']> = Object.create(null);
    const manifestsByName = new Map(getManifests().map((m) => [m.name, m]));
    const persisted = new Map((q('SELECT ext_name, values_json FROM extension_settings ORDER BY ext_name').all() as Array<{ ext_name: string; values_json: string }>)
      .map((r) => [r.ext_name, sanitizeObjectMap<unknown>(JSON.parse(r.values_json))]));
    const names = loadedExtensions ? [...loadedExtensions] : [...new Set([...manifestsByName.values()].filter((m) => Boolean(m.app)).map((m) => m.name))];
    for (const name of names) {
      if (isReservedKey(name)) continue;
      const m = manifestsByName.get(name);
      if (!loadedExtensions && !m?.app) continue;
      const schema = m?.configSchema ?? [];
      const merged = settingsOnlyValues(schema, mergedExtValues(schema, persisted.get(name) ?? {}));
      extensionsMap[name] = Object.keys(merged).length ? { settings: merged } : {};
    }
    return { ...(general.defaultModel ? { defaultModel: general.defaultModel } : {}), providers: buildDeploymentProviders(), extensions: { ...extensionsMap } };
  }

  function appendProviderKeys(out: NodeJS.ProcessEnv, onlyId?: string): void {
    for (const row of q('SELECT * FROM providers ORDER BY id').all() as ProviderRow[]) {
      if (onlyId && row.id !== onlyId) continue;
      const key = resolveSecret(`provider:${row.id}`, 'apiKey');
      if (key !== undefined) out[providerApiKeyEnvName(row.id)] = key;
    }
  }

  function appendExtensionFields(out: NodeJS.ProcessEnv, manifest: ExtensionManifest, baseEnv?: NodeJS.ProcessEnv): void {
    const schema = manifest.configSchema ?? [];
    const values = mergedExtValues(schema, readStoredExtValues(manifest.name));
    for (const field of schema) {
      if (!field.envVar || isDeniedEnvVar(field.envVar)) continue;
      const val = field.kind === 'secret'
        ? (resolveSecret(`ext:${manifest.name}`, field.key) ?? (baseEnv ? resolveEnvSecret(field.envVar, baseEnv) : undefined))
        : (envValueString(values[field.key]) ?? (baseEnv && Object.hasOwn(baseEnv, field.envVar) ? baseEnv[field.envVar] : undefined));
      if (val !== undefined) out[field.envVar] = val;
    }
  }

  function resolvedEnv(baseEnv: NodeJS.ProcessEnv = env): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = { ...baseEnv };
    appendProviderKeys(out);
    for (const manifest of getManifests()) appendExtensionFields(out, manifest);
    return out;
  }

  function resolvedExtensionEnv(extName: string, baseEnv: NodeJS.ProcessEnv = env): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    copyEnvKeys(out, baseEnv, SAFE_EXTENSION_HOST_ENV);
    const allManifests = getManifests();
    const manifest = allManifests.find((m) => m.name === extName);
    if (!manifest) return out;
    appendExtensionFields(out, manifest, baseEnv);
    if (extName === 'memory') {
      const vals = mergedExtValues(manifest.configSchema ?? [], readStoredExtValues('memory'));
      if (typeof vals.embedProvider === 'string') appendProviderKeys(out, vals.embedProvider);
    } else if (extName === 'doctor') {
      appendProviderKeys(out);
      for (const m of allManifests) if (m.name !== 'doctor') appendExtensionFields(out, m, baseEnv);
      copyEnvKeys(out, baseEnv, ['QUACK_DOCKER_HOST', 'QUACK_SESSION_EGRESS_PROXY']);
    } else if (extName === 'eval') {
      appendProviderKeys(out);
      for (const m of allManifests) if (m.name === 'research' || m.name === 'traces') appendExtensionFields(out, m, baseEnv);
      copyEnvKeys(out, baseEnv, EVAL_DOCKER_HOST_ENV);
    }
    return out;
  }

  return {
    getSnapshot, setGeneral, upsertProvider, deleteProvider, testProvider,
    setExtensionConfig, snapshotExtensionConfig, restoreExtensionConfig,
    setSecret, deleteSecret, resolveSecret, listSecrets, redactSecrets, rotateMasterKey,
    completeOnboarding: () => setMeta('onboarding_completed', '1'),
    resetOnboarding: () => setMeta('onboarding_completed', 'reset'),
    exportSafeConfig, toDeploymentFile, resolvedEnv, resolvedExtensionEnv,
    close: () => { dek.fill(0); masterKey.key.fill(0); db.close(); },
  };
}

export type ConfigStore = ReturnType<typeof openConfigStore>;
