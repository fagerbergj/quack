import {
  fetchJsonSafe,
  getConfigSnapshot,
  getExtensionGraph,
  isExtensionLoaded,
  retestAction,
  runTimedCheck,
  settingsAction,
  type CheckContext,
  type CheckOutcome,
} from './checks-helpers.ts';
import type { CheckItem } from './types.ts';

function skippedOutcome(name: string): CheckOutcome {
  return { status: 'skipped', title: `${name} is not enabled`, passingDetail: 'Not connected' };
}

function failedOutcome(
  id: string,
  title: string,
  whyItMatters: string,
  settingsPath: string,
  settingsLabel: string,
  evidence: Array<{ label: string; value: string }>,
  status: 'failing' | 'warning' = 'failing',
): CheckOutcome {
  return { status, title, whyItMatters, evidence, actions: [settingsAction(settingsLabel, settingsPath), retestAction(id)] };
}

type RmTreeNode = { folder?: boolean; children?: RmTreeNode[] };

function countRemarkableDocuments(entries?: readonly RmTreeNode[]): number {
  if (!Array.isArray(entries)) return 0;
  let total = 0;
  for (const e of entries) {
    total += e.folder ? countRemarkableDocuments(e.children) : 1;
  }
  return total;
}

export const checkGithub = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'integrations.github', 'GitHub App', 'integrations', async () => {
    const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
    const node = graph?.nodes.find((n) => n.name === 'github');
    if (node?.state === 'error' || node?.error) {
      return failedOutcome(
        'integrations.github', 'GitHub App failed to load',
        'Pull request reviews and webhook deliveries cannot run while the GitHub extension is in an error state.',
        '#/settings/extensions/github', 'Fix in settings',
        [{ label: 'Error', value: node.error ?? 'Extension load error' }],
      );
    }
    if (!isExtensionLoaded('github', graph, cfg, ctx.deployment)) return skippedOutcome('GitHub App');
    const extCfg = cfg?.extensions.find((e) => e.name === 'github');
    if (extCfg && extCfg.missingRequired.length > 0) {
      const field = extCfg.missingRequired[0]!;
      return failedOutcome(
        'integrations.github', 'GitHub App credentials are incomplete',
        'Pull request reviews and webhook deliveries cannot run until GitHub App credentials are configured.',
        `#/settings/extensions/github?field=${field}`, 'Fix in settings',
        [{ label: 'Missing', value: extCfg.missingRequired.join(', ') }],
      );
    }
    const unresolved = Object.entries(extCfg?.secrets ?? {}).find(([, ref]) => ref.source !== 'stored' && !ref.resolved);
    if (unresolved) {
      const [key, ref] = unresolved;
      return failedOutcome(
        'integrations.github', 'GitHub App secret could not be resolved',
        'Webhook verification and GitHub API authentication fail when a referenced secret is missing.',
        `#/settings/extensions/github?field=${key}`, 'Fix in settings',
        [{ label: key, value: ref.source === 'stored' ? 'missing' : `${ref.source}: ${ref.key} unresolved` }],
      );
    }
    return { status: 'passing', title: 'GitHub App is connected', passingDetail: 'Loaded · credentials verified' };
  });

type GoogleStatusBody = {
  configured?: boolean;
  missingEnv?: string[];
  accounts?: Array<{ email?: string; label?: string; lastError?: string | null }>;
};

export const checkGoogle = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'integrations.google', 'Google', 'integrations', async () => {
    const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
    if (!isExtensionLoaded('google', graph, cfg, ctx.deployment)) return skippedOutcome('Google');
    const reply = await fetchJsonSafe<GoogleStatusBody>(ctx.peerFetch('google'), 'http://google.local/status');
    if (!reply.ok) {
      return failedOutcome(
        'integrations.google', 'Google integration is unreachable',
        'Gmail and Calendar lookups will fail until the Google extension responds.',
        '#/settings/extensions/google?field=clientId', 'Open Google settings',
        [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      );
    }
    const missingEnv = reply.data?.missingEnv ?? [];
    if (reply.data?.configured === false || missingEnv.length > 0) {
      return failedOutcome(
        'integrations.google', 'Google OAuth credentials are incomplete',
        'Gmail and Calendar cannot authenticate until Google OAuth client credentials are configured.',
        '#/settings/extensions/google?field=clientId', 'Configure Google',
        missingEnv.length > 0 ? [{ label: 'Missing', value: missingEnv.join(', ') }] : [{ label: 'OAuth', value: 'Not configured' }],
      );
    }
    const accounts = reply.data?.accounts ?? [];
    const broken = accounts.filter((a) => typeof a.lastError === 'string' && a.lastError.trim().length > 0);
    if (broken.length > 0) {
      return failedOutcome(
        'integrations.google', 'Google sign-in needs attention',
        'Calendar and Gmail requests fail when an OAuth token expires or is revoked.',
        '#/settings/extensions/google?field=clientId', 'Reconnect Google',
        broken.slice(0, 3).map((a) => ({ label: a.email ?? 'Account', value: a.lastError!.slice(0, 100) })),
      );
    }
    if (accounts.length === 0) {
      return failedOutcome(
        'integrations.google', 'No Google accounts connected',
        'Gmail and Calendar tools cannot read messages or events until an account is linked.',
        '#/settings/extensions/google?field=clientId', 'Connect Google',
        [{ label: 'Accounts', value: '0 connected' }],
        'warning',
      );
    }
    return {
      status: 'passing',
      title: 'Google accounts are connected',
      passingDetail: `Authenticated · ${accounts.length} account${accounts.length === 1 ? '' : 's'}`,
    };
  });

export const checkRemarkable = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'integrations.remarkable', 'reMarkable', 'integrations', async () => {
    const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
    if (!isExtensionLoaded('remarkable', graph, cfg, ctx.deployment)) return skippedOutcome('reMarkable');
    const reply = await fetchJsonSafe<{ tree?: RmTreeNode[] }>(ctx.peerFetch('remarkable'), 'http://remarkable.local/');
    if (!reply.ok) {
      return failedOutcome(
        'integrations.remarkable', 'reMarkable sync service is unreachable',
        'Handwritten notebooks will not sync or transcribe until the connection is restored.',
        '#/settings/extensions/remarkable?field=url', 'Configure reMarkable',
        [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      );
    }
    const count = countRemarkableDocuments(reply.data?.tree);
    return {
      status: 'passing',
      title: 'reMarkable is connected',
      passingDetail: `Connected · ${count} notebook${count === 1 ? '' : 's'}`,
    };
  });

export const checkMemory = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'integrations.memory', 'Memory index', 'integrations', async () => {
    const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
    if (!isExtensionLoaded('memory', graph, cfg, ctx.deployment)) return skippedOutcome('Memory index');
    const reply = await fetchJsonSafe<{ totalSessions?: number; totalChunks?: number }>(ctx.peerFetch('memory'), 'http://memory.local/stats');
    if (!reply.ok) {
      return failedOutcome(
        'integrations.memory', 'Memory index is not responding',
        'Semantic search across past sessions is unavailable until the memory service recovers.',
        '#/settings/extensions/memory', 'Open memory settings',
        [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      );
    }
    const sessions = reply.data?.totalSessions ?? 0;
    const chunks = reply.data?.totalChunks ?? 0;
    return {
      status: 'passing',
      title: 'Memory index is up to date',
      passingDetail: `Index ready · ${sessions} sessions · ${chunks.toLocaleString('en-US')} chunks`,
    };
  });

export const checkSleeper = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'integrations.sleeper', 'Sleeper', 'integrations', async () => {
    const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
    if (!isExtensionLoaded('sleeper', graph, cfg, ctx.deployment)) return skippedOutcome('Sleeper');
    const reply = await fetchJsonSafe<{ league?: string | { name?: string } }>(ctx.peerFetch('sleeper'), 'http://sleeper.local/');
    if (!reply.ok) {
      return failedOutcome(
        'integrations.sleeper', 'Sleeper league service is unreachable',
        'Weekly lineup and waiver briefs cannot refresh while the Sleeper integration is down.',
        '#/settings/extensions/sleeper?field=league', 'Configure Sleeper',
        [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      );
    }
    const rawLeague = reply.data?.league;
    const leagueLabel = typeof rawLeague === 'string' ? rawLeague : rawLeague?.name;
    return {
      status: 'passing',
      title: 'Sleeper is connected',
      passingDetail: leagueLabel ? `Connected · League ${leagueLabel}` : 'Connected',
    };
  });

export const checkAutomations = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'integrations.automations', 'Automations', 'integrations', async () => {
    const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
    if (!isExtensionLoaded('automations', graph, cfg, ctx.deployment)) return skippedOutcome('Automations');
    const reply = await fetchJsonSafe<{ automations?: unknown[] }>(ctx.peerFetch('automations'), 'http://automations.local/');
    if (!reply.ok) {
      return failedOutcome(
        'integrations.automations', 'Automations service is not responding',
        'Scheduled jobs and event-driven triggers will not fire until the automations service recovers.',
        '#/settings/extensions/automations', 'Open automations settings',
        [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      );
    }
    const count = Array.isArray(reply.data?.automations) ? reply.data.automations.length : 0;
    return {
      status: 'passing',
      title: 'Automations are active',
      passingDetail: `Running · ${count} active automation${count === 1 ? '' : 's'}`,
    };
  });

type BrowserStatusBody = {
  configured?: boolean;
  driver?: string;
  reachable?: boolean;
  latencyMs?: number;
  version?: string;
  error?: string;
};

export const checkBrowser = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'integrations.browser', 'Browser', 'integrations', async () => {
    const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
    if (!isExtensionLoaded('browser', graph, cfg, ctx.deployment)) return skippedOutcome('Browser');
    const reply = await fetchJsonSafe<BrowserStatusBody>(ctx.peerFetch('browser'), 'http://browser.local/status?probe=1', 6_000);
    if (!reply.ok) {
      return failedOutcome(
        'integrations.browser', 'Browser integration is unreachable',
        'Headless screenshots and JS-rendered page extraction fail until the browser extension responds.',
        '#/settings/extensions/browser?field=url', 'Configure browser',
        [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      );
    }
    const driver = reply.data?.driver ?? 'crawl4ai';
    if (reply.data?.configured === false) {
      return failedOutcome(
        'integrations.browser', 'Browser backend URL is not configured',
        'Headless screenshots and JS-rendered page extraction are unavailable until a browser backend URL is set.',
        '#/settings/extensions/browser?field=url', 'Configure browser',
        [{ label: 'Driver', value: driver }],
        'warning',
      );
    }
    if (reply.data?.reachable !== true) {
      const probed = reply.data?.reachable === false;
      const reason = probed ? (reply.data?.error ?? 'Health probe failed') : 'Browser driver does not support health probing';
      return failedOutcome(
        'integrations.browser',
        probed ? 'Browser backend is unreachable' : 'Browser health probe unavailable',
        'Headless screenshots and JS-rendered page extraction will fail until the browser service recovers.',
        '#/settings/extensions/browser?field=url', 'Configure browser',
        [{ label: 'Driver', value: driver }, { label: 'Error', value: reason }],
      );
    }
    const parts = [driver];
    if (reply.data?.version) parts.push(`v${reply.data.version.replace(/^v/i, '')}`);
    if (typeof reply.data?.latencyMs === 'number') parts.push(`${reply.data.latencyMs} ms`);
    return {
      status: 'passing',
      title: 'Browser backend is healthy',
      passingDetail: `Connected · ${parts.join(' · ')}`,
    };
  });
