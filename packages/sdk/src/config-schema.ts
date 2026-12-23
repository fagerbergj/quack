export type ConfigCategory = 'general' | 'models' | 'extensions' | 'permissions' | 'secrets' | 'system';

export type ConfigFieldKind = 'string' | 'number' | 'boolean' | 'url' | 'select' | 'secret' | 'string_list' | 'json';

export type SecretSource = 'stored' | 'env' | 'file';

/** Public metadata for a configured secret; plaintext is never included. */
export type SecretRef =
  | { source: 'stored'; hint: string; updatedAt: string }
  | { source: 'env'; key: string; resolved: boolean; updatedAt: string }
  | { source: 'file'; key: string; resolved: boolean; updatedAt: string };

/** Write-only payload accepted when setting or updating a secret; `null` clears it. */
export type SecretWrite =
  | { source: 'stored'; value: string }
  | { source: 'env'; key: string }
  | { source: 'file'; key: string }
  | null;

/** Declarative schema entry for one extension setting or secret field. */
export type ConfigFieldDef = {
  key: string;
  label: string;
  description?: string;
  kind: ConfigFieldKind;
  section?: 'essential' | 'advanced';
  required?: boolean;
  default?: unknown;
  placeholder?: string;
  options?: readonly { value: string; label: string }[];
  /** Runtime process env var populated from this field (e.g. `QUACK_EXA_API_KEY`). */
  envVar?: string;
  /** True when this field feeds `envVar` only and must not be passed inside `extensions.<name>.settings`. */
  envOnly?: boolean;
  /** Extra search terms indexed by global Settings search. */
  aliases?: readonly string[];
};

export type ExtensionConfigHookContext = {
  settings: Record<string, unknown>;
  secrets: Record<string, string | undefined>;
  reload: () => Promise<void>;
};

/** Supported wire protocols for model providers (chat + decision/classifier endpoints). */
export const PROVIDER_APIS = [
  'openai-completions',
  'systemone',
  'openai-decisions',
  'llama-cpp-classify',
  'pi-decision',
] as const;

export type ProviderApi = (typeof PROVIDER_APIS)[number];

const DECISION_APIS: ReadonlySet<ProviderApi> = new Set([
  'systemone',
  'openai-decisions',
  'llama-cpp-classify',
  'pi-decision',
]);

/** Returns true when `api` is a decision/classifier protocol rather than a chat generation protocol. */
export function isDecisionApi(api: string | undefined): boolean {
  return Boolean(api && DECISION_APIS.has(api as ProviderApi));
}

/** Canonical default protocol for a model lacking an explicit `api` on a provider: chat if supported, else first decision protocol. */
export function defaultProviderApi(apis: readonly ProviderApi[] | undefined, fallback?: string): ProviderApi {
  const list = apis?.length ? apis : fallback ? [fallback as ProviderApi] : [];
  if (list.includes('openai-completions')) return 'openai-completions';
  return list.find((a) => isDecisionApi(a)) ?? 'openai-completions';
}

export type ProviderModelDef = {
  api?: ProviderApi;
  /** Per-model concurrency limit overriding provider capacity (0 = explicitly ungated, omitted = inherit provider). */
  capacity?: number;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  images?: boolean;
  thinkingBudget?: number;
  price?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number };
};

export type ProviderConfigView = {
  id: string;
  name: string;
  baseUrl: string;
  api?: string;
  apis?: ProviderApi[];
  capacity?: number;
  models: Record<string, ProviderModelDef>;
  hide: string[];
  apiKey?: SecretRef;
  updatedAt: string;
};

export type ProviderTestResult = {
  ok: boolean;
  latencyMs: number;
  detail: string;
  models: Array<{ id: string; contextWindow?: number; toolsSupported?: boolean; decision?: boolean }>;
};

export type ExtensionConfigView = {
  name: string;
  description: string;
  loaded: boolean;
  schema: readonly ConfigFieldDef[];
  values: Record<string, unknown>;
  secrets: Record<string, SecretRef>;
  missingRequired: string[];
};

export type SecretRegistryEntry = {
  scope: string;
  key: string;
  label: string;
  usedBy: string;
  ref: SecretRef;
};

export type MasterKeyStatus = {
  source: 'file' | 'env' | 'auto';
  keyVersion: number;
  path?: string;
};

export type ConfigSnapshot = {
  onboardingNeeded: boolean;
  general: {
    defaultModel?: string;
    fallbackModel?: string;
    defaultPermissions: 'auto' | 'ask';
  };
  providers: ProviderConfigView[];
  extensions: ExtensionConfigView[];
  secrets: SecretRegistryEntry[];
  masterKey: MasterKeyStatus;
};

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const DENIED_ENV_EXACT = new Set([
  'QUACK_MASTER_KEY',
  'QUACK_MASTER_KEY_FILE',
  'QUACK_PROXY_SECRET',
  'QUACK_ADMIN_TOKEN',
  'QUACK_VAPID_PRIVATE_KEY',
  'QUACK_VAPID_PUBLIC_KEY',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'PATH',
  'HOME',
]);
const DENIED_ENV_PREFIXES = ['QUACK_MASTER_', 'QUACK_PROVIDER_', 'QUACK_ADMIN_', 'QUACK_PROXY_'];
const MAX_STRING_LEN = 4096;
const MAX_LIST_ITEMS = 200;

/** Returns true if an env var name is reserved/sensitive and must not be read or overwritten via config. */
export function isDeniedEnvVar(name: string): boolean {
  const upper = name.trim().toUpperCase();
  if (RESERVED_KEYS.has(name.trim())) return true;
  if (DENIED_ENV_EXACT.has(upper)) return true;
  return DENIED_ENV_PREFIXES.some((p) => upper.startsWith(p));
}

function validateStoredSecret(w: Record<string, unknown>): string | undefined {
  if (typeof w.value !== 'string' || !w.value.trim()) return 'stored secret value must be a non-empty string';
  return w.value.length > 65_536 ? 'stored secret value exceeds 64 KiB limit' : undefined;
}

function validateEnvSecret(w: Record<string, unknown>): string | undefined {
  if (typeof w.key !== 'string') return 'env var name must be a string';
  const name = w.key.trim();
  if (!ENV_NAME_RE.test(name)) return 'env var name must match /^[A-Z_][A-Z0-9_]*$/i';
  return isDeniedEnvVar(name) ? `env var ${name} is reserved and cannot be referenced as a secret` : undefined;
}

function validateFileSecret(w: Record<string, unknown>): string | undefined {
  if (typeof w.key !== 'string' || !w.key.startsWith('/') || w.key.includes('\0')) {
    return 'file secret path must be a normalized absolute path';
  }
  const segs = w.key.split('/');
  if (w.key.includes('//') || segs.includes('..') || segs.includes('.') || (w.key.length > 1 && w.key.endsWith('/'))) {
    return 'file secret path must be a normalized absolute path';
  }
  if (/^\/(proc|sys|dev)(\/|$)/.test(w.key) || w.key === '/etc/shadow' || w.key === '/etc/gshadow') {
    return 'file secret path points to a forbidden system location';
  }
  return undefined;
}

/** Validates a SecretWrite payload before persistence; returns an error string or undefined. */
export function validateSecretWrite(write: unknown): string | undefined {
  if (write === null) return undefined;
  if (!write || typeof write !== 'object' || Array.isArray(write)) return 'secret must be an object or null';
  const w = write as Record<string, unknown>;
  if (w.source === 'stored') return validateStoredSecret(w);
  if (w.source === 'env') return validateEnvSecret(w);
  if (w.source === 'file') return validateFileSecret(w);
  return 'secret source must be stored, env, or file';
}

function validateUrlField(label: string, value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_STRING_LEN) return `${label} must be a URL string`;
  try {
    const u = new URL(value);
    if (u.username || u.password) return `${label} must not contain embedded credentials`;
    return u.protocol === 'http:' || u.protocol === 'https:' ? undefined : `${label} must use http or https`;
  } catch {
    return `${label} must be a valid URL`;
  }
}

function validateListField(label: string, value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) return `${label} must be an array of at most ${MAX_LIST_ITEMS} strings`;
  return value.every((x) => typeof x === 'string' && x.length <= MAX_STRING_LEN) ? undefined : `${label} must be an array of strings`;
}

type ValueCheck = (def: ConfigFieldDef, value: unknown) => string | undefined;

const KIND_CHECKS: Partial<Record<ConfigFieldKind, ValueCheck>> = {
  boolean: (def, v) => (typeof v === 'boolean' ? undefined : `${def.label} must be a boolean`),
  number: (def, v) => (typeof v === 'number' && Number.isFinite(v) ? undefined : `${def.label} must be a finite number`),
  url: (def, v) => validateUrlField(def.label, v),
  select: (def, v) => {
    const allowed = (def.options ?? []).map((o) => o.value);
    return typeof v === 'string' && allowed.includes(v) ? undefined : `${def.label} must be one of ${allowed.join(', ')}`;
  },
  string_list: (def, v) => validateListField(def.label, v),
  string: (def, v) => (typeof v === 'string' && v.length <= MAX_STRING_LEN ? undefined : `${def.label} must be a string`),
  json: (def, v) => (typeof v === 'object' ? undefined : `${def.label} must be a JSON object or array`),
};

/** Validates one non-secret field value against its declarative schema definition. */
export function validateConfigValue(def: ConfigFieldDef, value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return def.required ? `${def.label} is required` : undefined;
  return KIND_CHECKS[def.kind]?.(def, value);
}
