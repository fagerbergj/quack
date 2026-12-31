// Session models: what the deployment's providers offer, the Settings default, and each session's own pick, all kept in the data dir.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { isModelRef } from '@quack/catalog';
import { isPermissionsMode, principalName, sendProblem, serviceHttp, type PermissionsMode, type Principal } from '@quack/sdk';
import { availableModels, DEFAULT_PERMISSIONS_FILE, discoverModels, findTranscriptionModel, MODEL_FILE, PERMISSIONS_FILE, providerEnv, resolveModel, type DeploymentConfig } from '@quack/session';
import { sessionDirName } from './process-driver.ts';
import { inTurn } from './session-io.ts';

/** Runtime settings a person changes on the Settings page, in the data dir so they outlive restarts and need no deployment edit. */
export type Settings = { defaultModel?: string; defaultPermissions?: PermissionsMode };
const SETTINGS_FILE = 'settings.json';
// Long enough that a page of pickers and a burst of writes share one round of provider calls, short enough that a model swap shows within a minute.
const DISCOVERY_TTL_MS = 60_000;
// A round in which a provider could not list is kept only this long, so one hiccup does not hide its listed models for a minute.
const FAILED_TTL_MS = 5_000;

/** One model a session may run, as provider/model with the limits its provider states or the deployment writes; no `contextWindow` when neither states one. */
export type ModelInfo = { name: string; contextWindow?: number; images?: boolean; reasoning?: boolean };

/** Discovered speech-to-text endpoint and model resolved from provider `/models` metadata. */
export type TranscriptionTarget = { providerId: string; baseUrl: string; model: string; apiKey?: string };

export type SessionModels = ReturnType<typeof sessionModels>;

// Written aside with a unique temp name and renamed, so concurrent writes never race on the same temp file.
async function writeAside(path: string, text: string) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** `fetch` is the seam discovery calls each provider's `GET /models` through, `now` the clock its cache reads; a provider that cannot list falls back to its hand-written models. */
export function sessionModels(opts: { dataDir: string; deployment: DeploymentConfig; getEnv?: () => NodeJS.ProcessEnv; fetch?: typeof fetch; now?: () => number }) {
  const now = opts.now ?? Date.now;
  let currentDeployment = opts.deployment;
  const settingsPath = join(opts.dataDir, SETTINGS_FILE);
  const settingsLocks = new Map<string, Promise<unknown>>();
  const sessionDir = (key: string) => join(opts.dataDir, sessionDirName(key));
  let cachedSettings: { mtimeMs: number; value: Settings } | undefined;
  const settings = async (): Promise<Settings> => {
    const info = await stat(settingsPath).catch(() => undefined);
    if (!info) return (cachedSettings = undefined), {};
    if (cachedSettings && cachedSettings.mtimeMs === info.mtimeMs) return { ...cachedSettings.value };
    const parsed = await readFile(settingsPath, 'utf8').then((t) => JSON.parse(t) as Settings, () => ({}));
    cachedSettings = { mtimeMs: info.mtimeMs, value: parsed };
    return { ...parsed };
  };
  const updateSettings = (patch: Partial<Settings>) =>
    inTurn(settingsLocks, 'settings', async () => {
      await mkdir(opts.dataDir, { recursive: true });
      const next = { ...(await settings()), ...patch };
      await writeAside(settingsPath, JSON.stringify(next));
      cachedSettings = undefined;
    });
  // Callers within the TTL share one discovery, one in flight included; discovery never rejects, a failing provider falls back instead.
  type DiscoveryResult = { deployment: DeploymentConfig; transcription?: { providerId: string; model: string } };
  let cached: { at: number; failed?: boolean; value: Promise<DiscoveryResult> } | undefined;
  const discovered = () => {
    if (cached && now() - cached.at < (cached.failed ? FAILED_TTL_MS : DISCOVERY_TTL_MS)) return cached.value;
    const snap = currentDeployment;
    const round: NonNullable<typeof cached> = { at: now(), value: Promise.resolve({ deployment: snap }) };
    const fetchFn = opts.fetch ?? fetch;
    const watched = (async (...args: Parameters<typeof fetch>) => {
      const res = await fetchFn(...args).catch((err: unknown) => { round.failed = true; throw err; });
      round.failed ||= !res.ok;
      return res;
    }) as typeof fetch;
    const asrByProvider = new Map<string, string>();
    const onListed = (providerId: string, body: unknown) => {
      const id = findTranscriptionModel(body);
      if (id) asrByProvider.set(providerId, id);
    };
    round.value = discoverModels(snap, watched, undefined, opts.getEnv?.() ?? process.env, onListed).then((deployment) => {
      const providerId = Object.keys(snap.providers).find((id) => asrByProvider.has(id));
      const transcription = providerId ? { providerId, model: asrByProvider.get(providerId)! } : undefined;
      return { deployment, transcription };
    });
    return (cached = round).value;
  };
  // A refusal names what is available, so the caller can correct it.
  async function refusal(model: string): Promise<string | undefined> {
    const names = availableModels((await discovered()).deployment).map((m) => m.name);
    return names.includes(model) ? undefined : `model ${model} is not available; available: ${names.join(', ') || 'none'}`;
  }
  return {
    settings,
    /** Updates the live provider deployment snapshot and invalidates cached model discovery. */
    updateDeployment(next: DeploymentConfig) {
      currentDeployment = next;
      cached = undefined;
    },
    /** Every available model, and the default a session runs when neither it nor its agent names one. */
    async list(): Promise<{ models: ModelInfo[]; defaultModel?: string; transcription?: boolean }> {
      const { deployment: resolved, transcription } = await discovered();
      const fallback = resolveModel(undefined, resolved, { default: (await settings()).defaultModel });
      const models = availableModels(resolved).map(({ name, contextWindow, images, reasoning }) => ({ name, ...(contextWindow && { contextWindow }), ...(images && { images }), ...(reasoning && { reasoning }) }));
      return { models, ...(typeof fallback === 'string' && { defaultModel: fallback }), ...(transcription && { transcription: true }) };
    },
    /** First discovered speech-to-text provider target, or undefined when no provider advertises an ASR model. */
    async transcriptionTarget(): Promise<TranscriptionTarget | undefined> {
      const { transcription } = await discovered();
      if (!transcription) return undefined;
      const p = currentDeployment.providers[transcription.providerId];
      if (!p) return undefined;
      const env = opts.getEnv?.() ?? process.env;
      const apiKey = env[providerEnv({ providers: { [transcription.providerId]: p } })[0]]?.trim() || undefined;
      return { providerId: transcription.providerId, baseUrl: p.baseUrl, model: transcription.model, ...(apiKey && { apiKey }) };
    },
    /** The model a session's next run resolves to, as the runtime resolves it from the same inputs. */
    async resolved(pick: string | undefined, agentModel: string | undefined): Promise<string | undefined> {
      const model = resolveModel(agentModel, (await discovered()).deployment, { session: pick, default: (await settings()).defaultModel });
      return typeof model === 'string' ? model : undefined;
    },
    /** Sets the Settings default (null clears it); a string is why the model is refused. */
    async setDefault(model: string | null): Promise<string | undefined> {
      const why = model === null ? undefined : await refusal(model);
      if (why) return why;
      await updateSettings({ defaultModel: model ?? undefined });
    },
    async defaultPermissions(): Promise<PermissionsMode> {
      const mode = (await settings()).defaultPermissions;
      return isPermissionsMode(mode) ? mode : 'auto';
    },
    /** Sets the Settings default permissions mode (null resets to 'auto') and optionally syncs running session dirs. */
    async setDefaultPermissions(mode: PermissionsMode | null, runningKeys: readonly string[] = []): Promise<void> {
      await updateSettings({ defaultPermissions: mode ?? undefined });
      const eff: PermissionsMode = mode ?? 'auto';
      await Promise.all(runningKeys.map((k) =>
        writeAside(join(sessionDir(k), DEFAULT_PERMISSIONS_FILE), eff).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') console.error(`sync default-permissions for ${k}:`, err instanceof Error ? err.message : err);
        }),
      ));
    },
    sessionModel: (key: string): Promise<string | undefined> => readFile(join(sessionDir(key), MODEL_FILE), 'utf8').then((t) => t.trim() || undefined, () => undefined),
    /** Records the session's pick for its next run (null clears it); a string is why the model is refused. */
    async setSessionModel(key: string, model: string | null, options?: { createDir?: boolean }): Promise<string | undefined> {
      const dir = sessionDir(key);
      if (model === null) {
        if (!(await stat(dir).catch(() => null))) return `session ${key} has no directory on this host, so it has nowhere to keep a model`;
        await rm(join(dir, MODEL_FILE), { force: true });
        return undefined;
      }
      const why = await refusal(model);
      if (why) return why;
      if (!(await stat(dir).catch(() => null))) {
        if (!options?.createDir) return `session ${key} has no directory on this host, so it has nowhere to keep a model`;
        await mkdir(dir, { recursive: true });
      }
      await writeAside(join(dir, MODEL_FILE), model);
    },
    /** Removes a pre-created model pick if session creation fails before binding an agent. */
    async discardUnboundModel(key: string): Promise<void> {
      const dir = sessionDir(key);
      await rm(join(dir, MODEL_FILE), { force: true }).catch(() => {});
      await rmdir(dir).catch(() => {});
    },
    sessionPermissions: (key: string): Promise<PermissionsMode | undefined> =>
      readFile(join(sessionDir(key), PERMISSIONS_FILE), 'utf8').then((t) => (isPermissionsMode(t.trim()) ? (t.trim() as PermissionsMode) : undefined), () => undefined),
    /** Records the session's permissions mode live (null clears it to follow Settings); a string is why it is refused. */
    async setSessionPermissions(key: string, mode: PermissionsMode | null): Promise<string | undefined> {
      if (!(await stat(sessionDir(key)).catch(() => null))) return `session ${key} has no directory on this host, so it has nowhere to keep permissions`;
      if (mode === null) { await rm(join(sessionDir(key), PERMISSIONS_FILE), { force: true }); return undefined; }
      await writeAside(join(sessionDir(key), PERMISSIONS_FILE), mode);
    },
  };
}

const { send, json } = serviceHttp({ maxBody: 16 * 1024 });

type SettingsPatch = { hasModel: boolean; model?: string | null; hasPerms: boolean; perms?: PermissionsMode | null };

function parseSettingsPatch(body: { defaultModel?: unknown; defaultPermissions?: unknown } | null): SettingsPatch | string {
  const hasModel = body !== null && 'defaultModel' in body;
  const hasPerms = body !== null && 'defaultPermissions' in body;
  if (!hasModel && !hasPerms) return 'the body must set defaultModel or defaultPermissions';
  if (hasModel && body.defaultModel !== null && !isModelRef(body.defaultModel)) return 'the body must be { defaultModel: "provider/model" | null }';
  if (hasPerms && body.defaultPermissions !== null && !isPermissionsMode(body.defaultPermissions)) return 'defaultPermissions must be "ask", "auto", or null';
  return {
    hasModel,
    model: hasModel ? (body.defaultModel as string | null) : undefined,
    hasPerms,
    perms: hasPerms ? (body.defaultPermissions as PermissionsMode | null) : undefined,
  };
}

/** `GET /models`, `GET /settings` and `PATCH /settings`; false for any other request. `who` is the caller a change is logged under. */
export function modelRoutes(models: SessionModels, runningKeys?: () => string[]) {
  async function patch(req: IncomingMessage, res: ServerResponse, who: Principal | undefined) {
    if (!req.headers['content-type']?.startsWith('application/json')) return sendProblem(res, 415, 'send application/json');
    const parsed = parseSettingsPatch((await json(req).catch(() => null)) as { defaultModel?: unknown; defaultPermissions?: unknown } | null);
    if (typeof parsed === 'string') return sendProblem(res, 400, parsed);
    const actor = who ? principalName(who) : 'tailnet';
    if (parsed.hasModel) {
      const why = await models.setDefault(parsed.model!);
      if (why) return sendProblem(res, 400, why);
      console.log(`default model ${parsed.model === null ? 'cleared' : `set to ${parsed.model!}`} by ${actor}`);
    }
    if (parsed.hasPerms) {
      await models.setDefaultPermissions(parsed.perms!, runningKeys?.() ?? []);
      console.log(`default permissions ${parsed.perms === null ? 'cleared' : `set to ${parsed.perms!}`} by ${actor}`);
    }
    send(res, 200, await models.settings());
  }
  return async (req: IncomingMessage, res: ServerResponse, who?: Principal): Promise<boolean> => {
    const { pathname } = new URL(req.url ?? '', 'http://distributor');
    if (pathname === '/models' && req.method === 'GET') send(res, 200, await models.list());
    else if (pathname === '/settings' && req.method === 'GET') send(res, 200, await models.settings());
    else if (pathname === '/settings' && req.method === 'PATCH') await patch(req, res, who);
    else return false;
    return true;
  };
}
