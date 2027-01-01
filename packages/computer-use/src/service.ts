import { HttpError, submitToSession } from '@quack/sdk';
import { parseComputerActions } from './actions.ts';
import type { ComputerDriver } from './driver.ts';
import { assertAllowedTargetUrl, type ComputerUrlLookup } from './policy.ts';
import type {
  ComputerActionInput,
  ComputerActionResult,
  ComputerCloseAllResult,
  ComputerDriverKind,
  ComputerOpenInput,
  ComputerOpenResult,
  ComputerOverview,
  PlaytestStartInput,
  PlaytestStartResult,
} from './types.ts';

export const UNCONFIGURED_MESSAGE = 'Set COMPUTER_USE_URL (or configure Computer Use in Settings -> Extensions -> Computer Use) to connect the Playwright sidecar.';

export type ComputerUseServiceDeps = {
  driver?: ComputerDriver;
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

/** Derives a friendly game name and slug from an optional explicit game name or target URL. */
export function inferGameLabel(url: string, explicitGame?: string): { game: string; slug: string } {
  const trimmed = explicitGame?.trim();
  if (trimmed) return { game: trimmed, slug: sanitizeSlug(trimmed) };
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

/** Builds a structured playtest launch prompt that activates the `game-playtest` skill. */
export function buildPlaytestPrompt(input: { url: string; game: string; notes?: string; preset?: string }): string {
  const lines = [
    `Load the \`game-playtest\` skill and playtest **${input.game}** at \`${input.url}\`.`,
    '',
    `- Target URL: ${input.url}`,
    ...(input.preset ? [`- Starting viewport preset: ${input.preset}`] : []),
    ...(input.notes?.trim() ? [`- Focus notes: ${input.notes.trim()}`] : []),
    '',
    'Play through the core game loop on desktop and mobile viewports, inspect console and network logs, close all browser sessions via `computer_close({ all: true })` when done, and seal a `playtest.report` artifact via `deliver_artifact`.',
  ];
  return lines.join('\n');
}

/** Shared domain service backing `/apps/computer-use/*` routes and session tools. */
export function createComputerUseService(deps: ComputerUseServiceDeps): ComputerUseService {
  const urlPolicy = {
    allowedHosts: deps.allowedHosts,
    allowPublicUrls: deps.allowPublicUrls,
    ...(deps.lookup && { lookup: deps.lookup }),
  };
  const now = deps.now ?? Date.now;
  const unconfiguredMessage = deps.unconfiguredReason ?? UNCONFIGURED_MESSAGE;

  const requireDriver = (): ComputerDriver => {
    if (!deps.driver) {
      throw new HttpError(503, unconfiguredMessage, { code: 'computer_use_unconfigured' });
    }
    return deps.driver;
  };

  async function getOverview(): Promise<ComputerOverview> {
    if (!deps.driver) {
      return { configured: false, driver: deps.driverKind, message: unconfiguredMessage };
    }
    try {
      const [health, list] = await Promise.all([deps.driver.health(), deps.driver.listSessions()]);
      return {
        configured: true,
        driver: deps.driverKind,
        reachable: Boolean(health.ok),
        health,
        sessions: list.sessions ?? [],
        maxSessions: list.maxSessions ?? health.maxSessions ?? 0,
        allowedHosts: [...deps.allowedHosts],
        allowPublicUrls: deps.allowPublicUrls,
        defaultGrid: deps.defaultGrid,
      };
    } catch (err) {
      return {
        configured: true,
        driver: deps.driverKind,
        reachable: false,
        error: err instanceof Error ? err.message : String(err),
        sessions: [],
        maxSessions: 0,
        allowedHosts: [...deps.allowedHosts],
        allowPublicUrls: deps.allowPublicUrls,
        defaultGrid: deps.defaultGrid,
      };
    }
  }

  async function openSession(input: ComputerOpenInput): Promise<ComputerOpenResult> {
    const validatedUrl = await assertAllowedTargetUrl(input.url, urlPolicy);
    return requireDriver().openSession({
      ...input,
      url: validatedUrl,
      grid: input.grid ?? deps.defaultGrid,
    });
  }

  async function runActions(id: string, input: ComputerActionInput): Promise<ComputerActionResult> {
    const actions = await parseComputerActions(input.actions, urlPolicy);
    return requireDriver().runActions(id, {
      ...input,
      actions,
      grid: input.grid ?? deps.defaultGrid,
    });
  }

  async function closeAllSessions(): Promise<ComputerCloseAllResult> {
    const driver = requireDriver();
    const { sessions } = await driver.listSessions();
    const closed: string[] = [];
    const errors: Array<{ id: string; error: string }> = [];
    for (const s of sessions) {
      try {
        await driver.closeSession(s.id);
        closed.push(s.id);
      } catch (err) {
        errors.push({ id: s.id, error: err instanceof Error ? err.message : String(err) });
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
    requireDriver();
    const validatedUrl = await assertAllowedTargetUrl(input.url, urlPolicy);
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
        input: buildPlaytestPrompt({ url: validatedUrl, game, notes: input.notes, preset: input.preset }),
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
    configured: Boolean(deps.driver),
    driverKind: deps.driverKind,
    allowedHosts: deps.allowedHosts,
    allowPublicUrls: deps.allowPublicUrls,
    defaultGrid: deps.defaultGrid,
    getOverview,
    listSessions: () => requireDriver().listSessions(),
    openSession,
    runActions,
    screenshot: (id, opts) => requireDriver().screenshot(id, { ...opts, grid: opts?.grid ?? deps.defaultGrid }),
    screenshotBinary: (id, opts) => requireDriver().screenshotBinary(id, { ...opts, grid: opts?.grid ?? deps.defaultGrid }),
    getLogs: (id) => requireDriver().getLogs(id),
    getDomHints: (id) => requireDriver().getDomHints(id),
    closeSession: (id) => requireDriver().closeSession(id),
    closeAllSessions,
    startPlaytest,
  };
}
