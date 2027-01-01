import { HttpError, submitToSession } from '@quack/sdk';
import { parseComputerActions } from './actions.ts';
import type { ComputerDriver } from './driver.ts';
import {
  assertAllowedAndroidTarget,
  assertAllowedTargetUrl,
  normalizeAndroidPackageTarget,
  type ComputerUrlLookup,
} from './policy.ts';
import type {
  ComputerActionInput,
  ComputerActionResult,
  ComputerCloseAllResult,
  ComputerDriverKind,
  ComputerDriverStatus,
  ComputerOpenInput,
  ComputerOpenResult,
  ComputerOverview,
  ComputerSessionSummary,
  PlaytestStartInput,
  PlaytestStartResult,
} from './types.ts';

export const UNCONFIGURED_MESSAGE = 'Set COMPUTER_USE_URL or COMPUTER_USE_ANDROID_URL (or configure Computer Use in Settings -> Extensions -> Computer Use) to connect a sidecar.';

export type ComputerUseServiceDeps = {
  driver?: ComputerDriver;
  drivers?: Partial<Record<ComputerDriverKind, ComputerDriver>>;
  driverReasons?: Partial<Record<ComputerDriverKind, string>>;
  driverKind: ComputerDriverKind;
  unconfiguredReason?: string;
  allowedHosts: readonly string[];
  allowPublicUrls: boolean;
  defaultGrid: boolean;
  lookup?: ComputerUrlLookup;
  distributorUrl?: string;
  distributorFetch?: typeof fetch;
  now?: () => number;
};

export type ComputerUseService = Pick<
  ComputerDriver,
  'listSessions' | 'openSession' | 'runActions' | 'screenshot' | 'screenshotBinary' | 'getLogs' | 'getDomHints' | 'closeSession'
> & {
  readonly configured: boolean;
  readonly driverKind: ComputerDriverKind;
  readonly allowedHosts: readonly string[];
  readonly allowPublicUrls: boolean;
  readonly defaultGrid: boolean;
  getOverview(): Promise<ComputerOverview>;
  closeAllSessions(): Promise<ComputerCloseAllResult>;
  startPlaytest(input: PlaytestStartInput): Promise<PlaytestStartResult>;
};

function sanitizeSlug(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 40) || 'game';
}

/** Derives a friendly game/app name and slug from an optional explicit name or target URL/package. */
export function inferGameLabel(url: string, explicitGame?: string): { game: string; slug: string } {
  const trimmed = explicitGame?.trim();
  if (trimmed) return { game: trimmed, slug: sanitizeSlug(trimmed) };
  if (url.toLowerCase().startsWith('android://')) {
    const pkg = url.slice('android://'.length).split('/')[0] ?? '';
    const lastPart = pkg.split('.').filter(Boolean).at(-1) ?? 'app';
    const slug = sanitizeSlug(lastPart);
    return { game: lastPart.charAt(0).toUpperCase() + lastPart.slice(1), slug };
  }
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments.at(-1) ?? parsed.hostname;
    const slug = sanitizeSlug(last);
    const game = slug
      .split(/[-_.]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    return { game: game || parsed.hostname, slug };
  } catch {
    return { game: 'Game', slug: 'game' };
  }
}

/** Builds the canonical Quack session key `playtest:<slug>` (with optional unique suffix). */
export function playtestSessionKey(slug: string, suffix?: string): string {
  const base = sanitizeSlug(slug);
  return suffix ? `playtest:${base}-${suffix}` : `playtest:${base}`;
}

/** Builds a structured playtest launch prompt for either web games or Android apps. */
export function buildPlaytestPrompt(input: { url: string; game: string; notes?: string; preset?: string; driver?: ComputerDriverKind }): string {
  const isAndroid = input.driver === 'android' || input.url.toLowerCase().startsWith('android://');
  if (isAndroid) {
    return [
      `Playtest the Android app **${input.game}** at \`${input.url}\` using the Android Computer Use driver.`,
      '',
      `- Target: ${input.url} (pass \`driver: "android"\` to \`computer_open\`, testing both \`device: "target"\` and \`device: "min"\` when available)`,
      ...(input.notes?.trim() ? [`- Focus notes: ${input.notes.trim()}`] : []),
      '',
      'Exercise the primary user flows on Android across both targetSdk and minSdk emulators (taps, swipes, text inputs, `Back`/`Home` navigation, light and dark themes), inspect `computer_dom_hint` for UIAutomator bounds and `computer_logs` for `logcat` errors/crashes, close sessions via `computer_close({ all: true })` when done, and seal a `playtest.report` artifact via `deliver_artifact`.',
    ].join('\n');
  }
  const lines = [
    `Playtest **${input.game}** at \`${input.url}\`.`,
    '',
    `- Target URL: ${input.url}`,
    ...(input.preset ? [`- Starting viewport preset: ${input.preset}`] : []),
    ...(input.notes?.trim() ? [`- Focus notes: ${input.notes.trim()}`] : []),
    '',
    'Play through the core game loop on desktop and mobile viewports, inspect console and network logs, close all browser sessions via `computer_close({ all: true })` when done, and seal a `playtest.report` artifact via `deliver_artifact`.',
  ];
  return lines.join('\n');
}

function buildDriverMap(deps: ComputerUseServiceDeps): Partial<Record<ComputerDriverKind, ComputerDriver>> {
  const map: Partial<Record<ComputerDriverKind, ComputerDriver>> = { ...deps.drivers };
  if (deps.driver) map[deps.driver.kind] = deps.driver;
  return map;
}

const isAndroidTarget = (url: string | undefined, pkg: string | undefined): boolean =>
  Boolean(pkg?.trim()) || Boolean(url?.trim().toLowerCase().startsWith('android://'));

async function probeDriverStatus(kind: ComputerDriverKind, drv: ComputerDriver): Promise<{
  status: ComputerDriverStatus;
  sessions: ComputerSessionSummary[];
}> {
  try {
    const [health, list] = await Promise.all([drv.health(), drv.listSessions()]);
    const sessions = (list.sessions ?? []).map((s) => ({ ...s, driver: s.driver ?? kind }));
    const maxSessions = list.maxSessions ?? health.maxSessions ?? 0;
    return {
      status: { kind, reachable: Boolean(health.ok), health, maxSessions },
      sessions,
    };
  } catch (err) {
    return {
      status: { kind, reachable: false, error: err instanceof Error ? err.message : String(err), maxSessions: 0 },
      sessions: [],
    };
  }
}

/** Shared domain service backing `/apps/computer-use/*` routes and session tools. */
export function createComputerUseService(deps: ComputerUseServiceDeps): ComputerUseService {
  const urlPolicy = {
    allowedHosts: deps.allowedHosts,
    allowPublicUrls: deps.allowPublicUrls,
    ...(deps.lookup && { lookup: deps.lookup }),
  };
  const now = deps.now ?? Date.now;
  const driverMap = buildDriverMap(deps);
  const configuredEntries = (['browser', 'android'] as const)
    .map((k) => [k, driverMap[k]] as const)
    .filter((pair): pair is readonly [ComputerDriverKind, ComputerDriver] => Boolean(pair[1]));
  const sessionDrivers = new Map<string, ComputerDriverKind>();
  const unconfiguredMessage = deps.unconfiguredReason ?? UNCONFIGURED_MESSAGE;

  const requireDriverFor = (kind: ComputerDriverKind): ComputerDriver => {
    const drv = driverMap[kind];
    if (!drv) {
      const reason = deps.driverReasons?.[kind] ?? unconfiguredMessage;
      throw new HttpError(503, reason, { code: 'computer_use_unconfigured' });
    }
    return drv;
  };

  async function listAllSessions(): Promise<{ sessions: ComputerSessionSummary[]; maxSessions: number }> {
    if (!configuredEntries.length) {
      throw new HttpError(503, unconfiguredMessage, { code: 'computer_use_unconfigured' });
    }
    const results = await Promise.all(configuredEntries.map(async ([kind, drv]) => {
      try {
        const res = await drv.listSessions();
        const rows = (res.sessions ?? []).map((s) => ({ ...s, driver: s.driver ?? kind }));
        for (const s of rows) sessionDrivers.set(s.id, kind);
        return { rows, max: res.maxSessions ?? 0, ok: true as const };
      } catch (err) {
        return { rows: [] as ComputerSessionSummary[], max: 0, ok: false as const, err };
      }
    }));
    if (results.every((r) => !r.ok)) throw results[0]!.err;
    return {
      sessions: results.flatMap((r) => r.rows),
      maxSessions: results.reduce((sum, r) => sum + r.max, 0),
    };
  }

  async function resolveDriverForSession(id: string): Promise<ComputerDriver> {
    if (!configuredEntries.length) {
      throw new HttpError(503, unconfiguredMessage, { code: 'computer_use_unconfigured' });
    }
    const cached = sessionDrivers.get(id);
    if (cached && driverMap[cached]) return driverMap[cached]!;
    if (configuredEntries.length === 1) return configuredEntries[0]![1];
    await listAllSessions().catch(() => null);
    const refreshed = sessionDrivers.get(id);
    if (refreshed && driverMap[refreshed]) return driverMap[refreshed]!;
    return driverMap[deps.driverKind] ?? configuredEntries[0]![1];
  }

  async function getOverview(): Promise<ComputerOverview> {
    if (!configuredEntries.length) {
      return { configured: false, driver: deps.driverKind, message: unconfiguredMessage };
    }
    const probed = await Promise.all(configuredEntries.map(([kind, drv]) => probeDriverStatus(kind, drv)));
    const drivers = probed.map((p) => p.status);
    const sessions = probed.flatMap((p) => p.sessions);
    for (const s of sessions) {
      if (s.driver) sessionDrivers.set(s.id, s.driver);
    }
    const primary = drivers.find((d) => d.kind === deps.driverKind) ?? drivers[0]!;
    const anyReachable = drivers.some((d) => d.reachable);
    const errorMsg = drivers.filter((d) => !d.reachable && d.error).map((d) => `${d.kind}: ${d.error}`).join('; ') || undefined;
    return {
      configured: true,
      driver: primary.kind,
      reachable: anyReachable,
      ...(errorMsg && { error: errorMsg }),
      ...(primary.health && { health: primary.health }),
      drivers,
      sessions,
      maxSessions: drivers.reduce((sum, d) => sum + d.maxSessions, 0),
      allowedHosts: [...deps.allowedHosts],
      allowPublicUrls: deps.allowPublicUrls,
      defaultGrid: deps.defaultGrid,
    };
  }

  async function openSession(input: ComputerOpenInput): Promise<ComputerOpenResult> {
    const kind: ComputerDriverKind = input.driver ?? (isAndroidTarget(input.url, input.package) ? 'android' : deps.driverKind);
    const drv = requireDriverFor(kind);
    const rawTarget = input.package ? normalizeAndroidPackageTarget(input.package, input.activity) : input.url;
    const validatedUrl = kind === 'android'
      ? await assertAllowedAndroidTarget(rawTarget, urlPolicy)
      : await assertAllowedTargetUrl(rawTarget, urlPolicy);
    const validatedApkUrl = input.apkUrl ? await assertAllowedTargetUrl(input.apkUrl, urlPolicy) : undefined;
    const res = await drv.openSession({
      ...input,
      driver: kind,
      url: validatedUrl,
      ...(validatedApkUrl && { apkUrl: validatedApkUrl }),
      grid: input.grid ?? deps.defaultGrid,
    });
    const tagged = { ...res.session, driver: kind };
    sessionDrivers.set(tagged.id, kind);
    return { ...res, session: tagged };
  }

  async function runActions(id: string, input: ComputerActionInput): Promise<ComputerActionResult> {
    const drv = await resolveDriverForSession(id);
    const actions = await parseComputerActions(input.actions, urlPolicy, drv.kind);
    const res = await drv.runActions(id, {
      ...input,
      actions,
      grid: input.grid ?? deps.defaultGrid,
    });
    return { ...res, session: { ...res.session, driver: drv.kind } };
  }

  async function closeAllSessions(): Promise<ComputerCloseAllResult> {
    if (!configuredEntries.length) {
      throw new HttpError(503, unconfiguredMessage, { code: 'computer_use_unconfigured' });
    }
    const closed: string[] = [];
    const errors: Array<{ id: string; error: string }> = [];
    for (const [kind, drv] of configuredEntries) {
      let list: ComputerSessionSummary[];
      try {
        list = (await drv.listSessions()).sessions ?? [];
      } catch (err) {
        errors.push({ id: kind, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      for (const s of list) {
        try {
          await drv.closeSession(s.id);
          sessionDrivers.delete(s.id);
          closed.push(s.id);
        } catch (err) {
          errors.push({ id: s.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    return { ok: errors.length === 0, closed, errors };
  }

  async function resolveFreshPlaytestKey(slug: string): Promise<string> {
    const baseKey = playtestSessionKey(slug);
    if (!deps.distributorUrl || !deps.distributorFetch) return baseKey;
    const existingRes = await deps.distributorFetch(`${deps.distributorUrl}/sessions/${encodeURIComponent(baseKey)}`).catch(() => null);
    if (!existingRes?.ok) return baseKey;
    const existing = (await existingRes.json().catch(() => null)) as { state?: string } | null;
    if (!existing || existing.state === 'archived') return baseKey;
    return playtestSessionKey(slug, now().toString(36).slice(-5));
  }

  async function startPlaytest(input: PlaytestStartInput): Promise<PlaytestStartResult> {
    const kind: ComputerDriverKind = input.driver ?? (isAndroidTarget(input.url, undefined) ? 'android' : deps.driverKind);
    requireDriverFor(kind);
    const validatedUrl = kind === 'android'
      ? await assertAllowedAndroidTarget(input.url, urlPolicy)
      : await assertAllowedTargetUrl(input.url, urlPolicy);
    if (!deps.distributorUrl || !deps.distributorFetch) {
      throw new HttpError(503, 'Distributor session bridge is unavailable for launching playtests.', {
        code: 'computer_use_playtest_unavailable',
      });
    }
    const { game, slug } = inferGameLabel(validatedUrl, input.game);
    const sessionKey = await resolveFreshPlaytestKey(slug);
    const title = `Playtest: ${game}`.slice(0, 120);
    const submitRes = await submitToSession(
      deps.distributorUrl,
      {
        key: sessionKey,
        agent: 'quack',
        trust: 'private',
        title,
        ...(kind !== 'android' && { skills: ['game-playtest'] }),
        input: buildPlaytestPrompt({ url: validatedUrl, game, notes: input.notes, preset: input.preset, driver: kind }),
        requestId: `computer-use-playtest:${slug}:${now()}`,
      },
      deps.distributorFetch,
    );
    if (!submitRes.ok) {
      const bodyText = await submitRes.text().catch(() => '');
      throw new HttpError(502, `Failed to start playtest session (HTTP ${submitRes.status})${bodyText ? `: ${bodyText}` : ''}`, {
        code: 'computer_use_playtest_failed',
      });
    }
    return { sessionKey, url: validatedUrl, game, created: true };
  }

  return {
    configured: configuredEntries.length > 0,
    driverKind: deps.driverKind,
    allowedHosts: deps.allowedHosts,
    allowPublicUrls: deps.allowPublicUrls,
    defaultGrid: deps.defaultGrid,
    getOverview,
    listSessions: listAllSessions,
    openSession,
    runActions,
    screenshot: async (id, opts) => {
      const drv = await resolveDriverForSession(id);
      const res = await drv.screenshot(id, { ...opts, grid: opts?.grid ?? deps.defaultGrid });
      return { ...res, session: { ...res.session, driver: drv.kind } };
    },
    screenshotBinary: async (id, opts) => {
      const drv = await resolveDriverForSession(id);
      return drv.screenshotBinary(id, { ...opts, grid: opts?.grid ?? deps.defaultGrid });
    },
    getLogs: async (id) => {
      const drv = await resolveDriverForSession(id);
      const res = await drv.getLogs(id);
      return { ...res, session: { ...res.session, driver: drv.kind } };
    },
    getDomHints: async (id) => {
      const drv = await resolveDriverForSession(id);
      const res = await drv.getDomHints(id);
      return { ...res, session: { ...res.session, driver: drv.kind } };
    },
    closeSession: async (id) => {
      const drv = await resolveDriverForSession(id);
      const res = await drv.closeSession(id);
      sessionDrivers.delete(id);
      return res;
    },
    closeAllSessions,
    startPlaytest,
  };
}
