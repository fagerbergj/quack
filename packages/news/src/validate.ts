import { isIP } from 'node:net';
import { isPublicAddress } from '@quack/sdk';
import type {
  Category,
  DockerTagsSourceConfig,
  FieldError,
  GitReleasesSourceConfig,
  HuggingFaceSourceConfig,
  InterestProfileUpdate,
  ItemFeedback,
  ItemState,
  ItemUpdate,
  MuteCreate,
  MuteScope,
  RssSourceConfig,
  RunCreate,
  SourceConfig,
  SourceCreate,
  SourceKind,
  SourceUpdate,
} from './types.ts';

export const SOURCE_KINDS = new Set<SourceKind>(['rss', 'huggingface', 'git_releases', 'docker_tags']);
export const ITEM_STATES = new Set<ItemState>(['unread', 'read', 'dismissed']);
export const ITEM_FEEDBACKS = new Set<ItemFeedback>(['none', 'thumbs_up', 'thumbs_down']);
export const MUTE_SCOPES = new Set<MuteScope>(['source', 'author', 'topic', 'keyword']);

const CATEGORY_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SECRET_KEYS = new Set(['token', 'apiKey', 'api_key', 'password', 'secret', 'authorization', 'credentials', 'headers']);
const PRIVATE_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);
const PRIVATE_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home.arpa', '.corp'];
const GIT_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const DOCKER_REPO = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*){1,3}$/i;
const HF_SORT = new Set(['last_modified', 'downloads', 'likes', 'created_at']);
const HF_QUERY_TYPE = new Set(['models', 'authors', 'collections']);
const FEED_FORMAT = new Set(['auto', 'rss', 'atom']);

export const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function checkIntRange(val: unknown, field: string, min: number, max: number, errors: FieldError[]): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    errors.push({ field, message: `must be an integer between ${min} and ${max}`, code: 'out_of_range' });
    return undefined;
  }
  return val;
}

function checkNoSecrets(obj: Record<string, unknown>, prefix: string, errors: FieldError[]): void {
  for (const key of Object.keys(obj)) {
    if (SECRET_KEYS.has(key)) {
      errors.push({ field: `${prefix}.${key}`, message: 'per-source credentials are not accepted in v1', code: 'source_credentials_forbidden' });
    }
  }
}

/** Validates that a URL is public HTTPS with no embedded credentials and no private/loopback/link-local target. */
export function validatePublicHttpsUrl(raw: unknown, field: string): FieldError | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return { field, message: 'URL is required', code: 'required' };
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { field, message: 'must be a valid URL', code: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:') return { field, message: 'URL must use https://', code: 'source_url_not_https' };
  if (parsed.username || parsed.password) return { field, message: 'URL must not contain embedded credentials', code: 'source_credentials_forbidden' };
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || PRIVATE_HOSTNAMES.has(host) || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) {
    return { field, message: 'URL host must be a public address', code: 'source_url_private' };
  }
  if (isIP(host) !== 0 && !isPublicAddress(host)) {
    return { field, message: 'URL IP must be globally routable', code: 'source_url_private' };
  }
  return undefined;
}

function validateRssConfig(cfg: Record<string, unknown>, errors: FieldError[]): RssSourceConfig {
  const urlErr = validatePublicHttpsUrl(cfg.url, 'config.url');
  if (urlErr) errors.push(urlErr);
  if (cfg.feedFormat !== undefined && (typeof cfg.feedFormat !== 'string' || !FEED_FORMAT.has(cfg.feedFormat))) {
    errors.push({ field: 'config.feedFormat', message: 'must be auto, rss, or atom', code: 'invalid_enum' });
  }
  const maxItemsPerPoll = checkIntRange(cfg.maxItemsPerPoll, 'config.maxItemsPerPoll', 1, 500, errors);
  return {
    url: typeof cfg.url === 'string' ? cfg.url.trim() : '',
    feedFormat: (cfg.feedFormat as RssSourceConfig['feedFormat']) ?? 'auto',
    maxItemsPerPoll: maxItemsPerPoll ?? 100,
  };
}

const optTrim = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function checkEnum(val: unknown, valid: ReadonlySet<string>, field: string, msg: string, errors: FieldError[]): void {
  if (val !== undefined && (typeof val !== 'string' || !valid.has(val))) {
    errors.push({ field, message: msg, code: 'invalid_enum' });
  }
}

function checkOptText(val: unknown, field: string, maxLen: number, errors: FieldError[]): string | null {
  if (val === undefined || val === null) return null;
  if (typeof val !== 'string' || val.length > maxLen) {
    errors.push({ field, message: `must be a string up to ${maxLen} characters or null`, code: 'invalid_length' });
    return null;
  }
  return val.trim() || null;
}

function validateHfConfig(cfg: Record<string, unknown>, errors: FieldError[]): HuggingFaceSourceConfig {
  checkEnum(cfg.queryType, HF_QUERY_TYPE, 'config.queryType', 'must be models, authors, or collections', errors);
  checkEnum(cfg.sort, HF_SORT, 'config.sort', 'must be last_modified, downloads, likes, or created_at', errors);
  const limit = checkIntRange(cfg.limit, 'config.limit', 1, 200, errors);
  const fields: Partial<HuggingFaceSourceConfig> = {};
  for (const key of ['search', 'author', 'modelId', 'fileExtension', 'filePattern'] as const) {
    const val = optTrim(cfg[key]);
    if (val) fields[key] = val;
  }
  if (Object.keys(fields).length === 0) {
    errors.push({ field: 'config', message: 'provide at least one of search, author, modelId, fileExtension, or filePattern', code: 'hf_query_empty' });
  }
  return {
    queryType: (cfg.queryType as HuggingFaceSourceConfig['queryType']) ?? 'models',
    ...fields,
    sort: (cfg.sort as HuggingFaceSourceConfig['sort']) ?? 'last_modified',
    limit: limit ?? 50,
  };
}

function validateGitConfig(cfg: Record<string, unknown>, errors: FieldError[]): GitReleasesSourceConfig {
  const provider = cfg.provider;
  if (provider !== 'github' && provider !== 'codeberg') {
    errors.push({ field: 'config.provider', message: 'must be github or codeberg', code: 'invalid_enum' });
  }
  const owner = optTrim(cfg.owner) ?? '';
  const repo = optTrim(cfg.repo) ?? '';
  if (!GIT_SEGMENT.test(owner)) errors.push({ field: 'config.owner', message: 'valid repository owner is required', code: 'invalid_owner' });
  if (!GIT_SEGMENT.test(repo)) errors.push({ field: 'config.repo', message: 'valid repository name is required', code: 'invalid_repo' });
  const limit = checkIntRange(cfg.limit, 'config.limit', 1, 100, errors);
  const tagPattern = optTrim(cfg.tagPattern);
  return {
    provider: provider === 'codeberg' ? 'codeberg' : 'github',
    owner,
    repo,
    includeReleases: cfg.includeReleases !== false,
    includeTags: Boolean(cfg.includeTags),
    includePrereleases: Boolean(cfg.includePrereleases),
    ...(tagPattern && { tagPattern }),
    limit: limit ?? 20,
  };
}

function validateDockerConfig(cfg: Record<string, unknown>, errors: FieldError[]): DockerTagsSourceConfig {
  const registry = cfg.registry;
  if (registry !== 'docker_hub' && registry !== 'oci') {
    errors.push({ field: 'config.registry', message: 'must be docker_hub or oci', code: 'invalid_enum' });
  }
  const repository = typeof cfg.repository === 'string' ? cfg.repository.trim() : '';
  if (!repository || !DOCKER_REPO.test(repository)) {
    errors.push({ field: 'config.repository', message: 'repository must be namespace/image or registry/namespace/image', code: 'invalid_repository' });
  }
  if (registry === 'oci' && repository.includes('/')) {
    const host = repository.split('/')[0]!;
    const err = validatePublicHttpsUrl(`https://${host}`, 'config.repository');
    if (err) errors.push(err);
  }
  const limit = checkIntRange(cfg.limit, 'config.limit', 1, 100, errors);
  const tagPattern = typeof cfg.tagPattern === 'string' && cfg.tagPattern.trim() ? cfg.tagPattern.trim() : undefined;
  return {
    registry: registry === 'oci' ? 'oci' : 'docker_hub',
    repository,
    ...(tagPattern && { tagPattern }),
    includeDigestChanges: cfg.includeDigestChanges === undefined ? true : Boolean(cfg.includeDigestChanges),
    limit: limit ?? 20,
  };
}

/** Validates kind + config together, rejecting mismatched config shapes, private URLs, and credentials. */
export function validateSourceConfig(kind: SourceKind, rawConfig: unknown): { config: SourceConfig; errors: FieldError[] } {
  const errors: FieldError[] = [];
  if (!isRecord(rawConfig)) {
    return { config: {} as SourceConfig, errors: [{ field: 'config', message: 'config must be an object', code: 'invalid_type' }] };
  }
  checkNoSecrets(rawConfig, 'config', errors);
  if (kind === 'rss') return { config: validateRssConfig(rawConfig, errors), errors };
  if (kind === 'huggingface') return { config: validateHfConfig(rawConfig, errors), errors };
  if (kind === 'git_releases') return { config: validateGitConfig(rawConfig, errors), errors };
  return { config: validateDockerConfig(rawConfig, errors), errors };
}

export function validateSourceCreate(raw: Record<string, unknown>): { value?: SourceCreate; errors: FieldError[] } {
  const errors: FieldError[] = [];
  checkNoSecrets(raw, 'body', errors);
  const kind = raw.kind;
  if (typeof kind !== 'string' || !SOURCE_KINDS.has(kind as SourceKind)) {
    errors.push({ field: 'kind', message: 'must be rss, huggingface, git_releases, or docker_tags', code: 'invalid_enum' });
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 200) errors.push({ field: 'name', message: 'must be 1 to 200 characters', code: 'invalid_length' });
  if (raw.description !== undefined && raw.description !== null && (typeof raw.description !== 'string' || raw.description.length > 1000)) {
    errors.push({ field: 'description', message: 'must be a string up to 1000 characters or null', code: 'invalid_length' });
  }
  const pollIntervalMinutes = checkIntRange(raw.pollIntervalMinutes, 'pollIntervalMinutes', 15, 10080, errors);
  const cfgCheck = SOURCE_KINDS.has(kind as SourceKind) ? validateSourceConfig(kind as SourceKind, raw.config) : { config: {} as SourceConfig, errors: [] };
  errors.push(...cfgCheck.errors);
  if (errors.length) return { errors };
  return {
    errors: [],
    value: {
      kind: kind as SourceKind,
      name,
      description: raw.description === undefined ? null : (raw.description as string | null),
      config: cfgCheck.config,
      pollIntervalMinutes: pollIntervalMinutes ?? 60,
    },
  };
}

export function validateSourceUpdate(existingKind: SourceKind, raw: Record<string, unknown>): { value?: SourceUpdate; errors: FieldError[] } {
  const errors: FieldError[] = [];
  checkNoSecrets(raw, 'body', errors);
  if ('kind' in raw) errors.push({ field: 'kind', message: 'kind cannot be changed after creation', code: 'immutable_field' });
  if ('status' in raw) errors.push({ field: 'status', message: 'use pause or resume endpoints to change status', code: 'use_action_endpoint' });
  const out: SourceUpdate = {};
  if ('name' in raw) {
    const name = optTrim(raw.name) ?? '';
    if (!name || name.length > 200) errors.push({ field: 'name', message: 'must be 1 to 200 characters', code: 'invalid_length' });
    else out.name = name;
  }
  if ('description' in raw) out.description = checkOptText(raw.description, 'description', 1000, errors);
  if ('pollIntervalMinutes' in raw) {
    const v = checkIntRange(raw.pollIntervalMinutes, 'pollIntervalMinutes', 15, 10080, errors);
    if (v !== undefined) out.pollIntervalMinutes = v;
  }
  if ('config' in raw) {
    const cfg = validateSourceConfig(existingKind, raw.config);
    errors.push(...cfg.errors);
    out.config = cfg.config;
  }
  if (!errors.length && Object.keys(out).length === 0) {
    errors.push({ field: 'body', message: 'at least one updatable field is required', code: 'empty_patch' });
  }
  return errors.length ? { errors } : { value: out, errors: [] };
}

function validateStringArray(val: unknown, field: string, errors: FieldError[]): string[] {
  if (val === undefined) return [];
  if (!Array.isArray(val)) {
    errors.push({ field, message: 'must be an array of non-empty strings', code: 'invalid_type' });
    return [];
  }
  const out: string[] = [];
  val.forEach((item, i) => {
    if (typeof item !== 'string' || !item.trim()) errors.push({ field: `${field}[${i}]`, message: 'must be a non-empty string', code: 'invalid_value' });
    else out.push(item.trim());
  });
  return out;
}

function validateCategory(raw: unknown, i: number, seen: Set<string>, errors: FieldError[]): Category | undefined {
  if (!isRecord(raw)) {
    errors.push({ field: `categories[${i}]`, message: 'must be an object', code: 'invalid_type' });
    return undefined;
  }
  const id = optTrim(raw.id) ?? '';
  if (!CATEGORY_SLUG.test(id)) errors.push({ field: `categories[${i}].id`, message: 'must be a lowercase slug (a-z, 0-9, hyphens)', code: 'invalid_slug' });
  else if (seen.has(id)) errors.push({ field: `categories[${i}].id`, message: `duplicate category id "${id}"`, code: 'duplicate_category' });
  else seen.add(id);
  const name = optTrim(raw.name) ?? '';
  if (!name || name.length > 120) errors.push({ field: `categories[${i}].name`, message: 'must be 1 to 120 characters', code: 'invalid_length' });
  const description = checkOptText(raw.description, `categories[${i}].description`, 1000, errors);
  const guidance = checkOptText(raw.guidance, `categories[${i}].guidance`, 2000, errors);
  return { id, name, description, guidance, enabled: raw.enabled !== false };
}

export function validateProfileUpdate(raw: Record<string, unknown>): { value?: InterestProfileUpdate; errors: FieldError[] } {
  const errors: FieldError[] = [];
  const interests = validateStringArray(raw.interests, 'interests', errors);
  const exclusions = validateStringArray(raw.exclusions, 'exclusions', errors);
  const categories: Category[] = [];
  if (raw.categories !== undefined) {
    if (!Array.isArray(raw.categories)) errors.push({ field: 'categories', message: 'must be an array', code: 'invalid_type' });
    else {
      const seen = new Set<string>();
      raw.categories.forEach((c, i) => {
        const parsed = validateCategory(c, i, seen, errors);
        if (parsed) categories.push(parsed);
      });
    }
  }
  return errors.length ? { errors } : { value: { interests, exclusions, categories }, errors: [] };
}

export function validateRunCreate(raw: Record<string, unknown>): { value?: RunCreate; errors: FieldError[] } {
  const errors: FieldError[] = [];
  let sourceIds: string[] | undefined;
  if (raw.sourceIds !== undefined) {
    if (!Array.isArray(raw.sourceIds) || !raw.sourceIds.every((x) => typeof x === 'string' && x.trim().length > 0)) {
      errors.push({ field: 'sourceIds', message: 'must be an array of source IDs', code: 'invalid_type' });
    } else sourceIds = raw.sourceIds.map((x) => x.trim());
  }
  if (raw.forceAllSources !== undefined && typeof raw.forceAllSources !== 'boolean') {
    errors.push({ field: 'forceAllSources', message: 'must be a boolean', code: 'invalid_type' });
  }
  if (raw.note !== undefined && raw.note !== null && (typeof raw.note !== 'string' || raw.note.length > 500)) {
    errors.push({ field: 'note', message: 'must be a string up to 500 characters or null', code: 'invalid_length' });
  }
  if (errors.length) return { errors };
  return { errors: [], value: { sourceIds, forceAllSources: Boolean(raw.forceAllSources), note: (raw.note as string | null) ?? null } };
}

export function validateItemUpdate(raw: Record<string, unknown>): { value?: ItemUpdate; errors: FieldError[] } {
  const errors: FieldError[] = [];
  const out: ItemUpdate = {};
  if ('state' in raw) {
    if (typeof raw.state !== 'string' || !ITEM_STATES.has(raw.state as ItemState)) {
      errors.push({ field: 'state', message: 'must be unread, read, or dismissed', code: 'invalid_enum' });
    } else out.state = raw.state as ItemState;
  }
  if ('feedback' in raw) {
    if (typeof raw.feedback !== 'string' || !ITEM_FEEDBACKS.has(raw.feedback as ItemFeedback)) {
      errors.push({ field: 'feedback', message: 'must be none, thumbs_up, or thumbs_down', code: 'invalid_enum' });
    } else out.feedback = raw.feedback as ItemFeedback;
  }
  if ('saved' in raw) {
    if (typeof raw.saved !== 'boolean') errors.push({ field: 'saved', message: 'must be a boolean', code: 'invalid_type' });
    else out.saved = raw.saved;
  }
  if (!errors.length && Object.keys(out).length === 0) {
    errors.push({ field: 'body', message: 'at least one of state, feedback, or saved is required', code: 'empty_patch' });
  }
  return errors.length ? { errors } : { value: out, errors: [] };
}

export function validateMuteCreate(raw: Record<string, unknown>): { value?: MuteCreate; errors: FieldError[] } {
  const errors: FieldError[] = [];
  const scope = raw.scope;
  const validScope = typeof scope === 'string' && MUTE_SCOPES.has(scope as MuteScope);
  if (!validScope) errors.push({ field: 'scope', message: 'must be source, author, topic, or keyword', code: 'invalid_enum' });
  const sourceId = optTrim(raw.sourceId) ?? null;
  const value = optTrim(raw.value) ?? null;
  const reason = checkOptText(raw.reason, 'reason', 500, errors);
  if (validScope && scope === 'source' && !sourceId) errors.push({ field: 'sourceId', message: 'sourceId is required when scope is source', code: 'required' });
  if (validScope && scope !== 'source' && !value) errors.push({ field: 'value', message: 'value is required for author, topic, or keyword mutes', code: 'required' });
  return errors.length ? { errors } : { errors: [], value: { scope: scope as MuteScope, sourceId, value, reason } };
}
