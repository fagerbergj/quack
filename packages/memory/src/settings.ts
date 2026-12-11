export const DEFAULT_ELIGIBLE_AGENTS: readonly string[] = [
  'quack',
  'researcher',
  'remarkable-ingest',
  'remarkable.ingest',
  'sleeper-lineup',
  'sleeper.lineup',
  'sleeper-waivers',
  'sleeper.waivers',
  'sleeper-trends',
  'sleeper.trends',
  'sleeper-digest',
  'sleeper.digest',
  'sleeper-retro',
  'sleeper.retro',
  'sleeper-trade-finder',
  'sleeper.trade-finder',
  'sleeper-history',
  'sleeper.history',
];

export const DEFAULT_EMBED_PROVIDER = 'local';
export const DEFAULT_EMBED_MODEL = 'qwen3-embed';
export const DEFAULT_MAX_CONCURRENCY = 2;

export type MemorySettings = {
  embedProvider?: string;
  embedModel?: string;
  agents?: string[];
  maxConcurrency?: number;
};

export type ResolvedMemorySettings = {
  embedProvider: string;
  embedModel: string;
  agents: ReadonlySet<string>;
  maxConcurrency: number;
};

const KNOWN_KEYS = new Set(['embedProvider', 'embedModel', 'agents', 'maxConcurrency']);

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isStringArray = (v: unknown): boolean => Array.isArray(v) && v.every(isNonEmptyString);
const isValidConcurrency = (v: unknown): boolean => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 2;

const FIELD_CHECKS: ReadonlyArray<[keyof MemorySettings, (v: unknown) => boolean, string]> = [
  ['embedProvider', isNonEmptyString, 'embedProvider must be a non-empty string'],
  ['embedModel', isNonEmptyString, 'embedModel must be a non-empty string'],
  ['agents', isStringArray, 'agents must be an array of non-empty strings'],
  ['maxConcurrency', isValidConcurrency, 'maxConcurrency must be an integer between 1 and 2'],
];

/** Validates `extensions.memory.settings` from the deployment file. */
export function settingsProblems(settings: unknown): string[] {
  if (settings === undefined) return [];
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return ['settings must be an object'];
  const s = settings as Record<string, unknown>;
  const unknown = Object.keys(s).filter((k) => !KNOWN_KEYS.has(k)).map((k) => `${k} is not a memory setting`);
  const invalid = FIELD_CHECKS.flatMap(([key, ok, msg]) => (s[key] !== undefined && !ok(s[key]) ? [msg] : []));
  return [...unknown, ...invalid];
}

/** Applies defaults to validated memory settings. */
export function resolveSettings(settings: MemorySettings | undefined): ResolvedMemorySettings {
  return {
    embedProvider: settings?.embedProvider?.trim() || DEFAULT_EMBED_PROVIDER,
    embedModel: settings?.embedModel?.trim() || DEFAULT_EMBED_MODEL,
    agents: new Set(settings?.agents ?? DEFAULT_ELIGIBLE_AGENTS),
    maxConcurrency: Math.min(2, Math.max(1, settings?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)),
  };
}
