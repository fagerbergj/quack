import { fetchJsonSafe, getConfigSnapshot, getExtensionGraph, isExtensionLoaded, makeCheck, retestAction, settingsAction, type CheckContext } from './checks-helpers.ts';
import type { CheckItem } from './types.ts';

function skippedIntegration(id: string, name: string, checkedAt: string, durationMs: number): CheckItem {
  return makeCheck({
    id,
    name,
    group: 'integrations',
    status: 'skipped',
    title: `${name} is not enabled`,
    passingDetail: 'Not connected',
    checkedAt,
    durationMs,
  });
}

function failedIntegration(id: string, name: string, title: string, whyItMatters: string, settingsPath: string, settingsLabel: string, evidence: Array<{ label: string; value: string }>, checkedAt: string, durationMs: number, status: 'failing' | 'warning' = 'failing'): CheckItem {
  return makeCheck({
    id,
    name,
    group: 'integrations',
    status,
    title,
    whyItMatters,
    checkedAt,
    durationMs,
    evidence,
    actions: [settingsAction(settingsLabel, settingsPath), retestAction(id)],
  });
}

export async function checkGithub(ctx: CheckContext): Promise<CheckItem> {
  const t0 = ctx.now();
  const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
  if (!isExtensionLoaded('github', graph, cfg, ctx.deployment)) {
    return skippedIntegration('integrations.github', 'GitHub App', new Date(ctx.now()).toISOString(), ctx.now() - t0);
  }
  const extCfg = cfg?.extensions.find((e) => e.name === 'github');
  if (extCfg && extCfg.missingRequired.length > 0) {
    const field = extCfg.missingRequired[0]!;
    return failedIntegration(
      'integrations.github', 'GitHub App', 'GitHub App credentials are incomplete',
      'Pull request reviews and webhook deliveries cannot run until GitHub App credentials are configured.',
      `#/settings/extensions/github?field=${field}`, 'Fix in settings',
      [{ label: 'Missing', value: extCfg.missingRequired.join(', ') }],
      new Date(ctx.now()).toISOString(), ctx.now() - t0,
    );
  }
  const reply = await fetchJsonSafe<{ pulls?: unknown[] }>(ctx.peerFetch('github'), 'http://github.local/pulls');
  const checkedAt = new Date(ctx.now()).toISOString();
  const durationMs = ctx.now() - t0;
  if (!reply.ok) {
    return failedIntegration(
      'integrations.github', 'GitHub App', 'GitHub App is not responding',
      'Updates and pull request actions from GitHub will stall until the integration recovers.',
      '#/settings/extensions/github?field=webhookSecret', 'Fix in settings',
      [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      checkedAt, durationMs,
    );
  }
  const count = Array.isArray(reply.data?.pulls) ? reply.data.pulls.length : 0;
  return makeCheck({
    id: 'integrations.github', name: 'GitHub App', group: 'integrations', status: 'passing',
    title: 'GitHub App is connected', passingDetail: `Connected · ${count} tracked PR${count === 1 ? '' : 's'}`,
    checkedAt, durationMs, evidence: [{ label: 'Tracked PRs', value: String(count) }],
  });
}

type GoogleStatusBody = {
  configured?: boolean;
  accounts?: Array<{ email?: string; status?: string; error?: string }>;
};

export async function checkGoogle(ctx: CheckContext): Promise<CheckItem> {
  const t0 = ctx.now();
  const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
  if (!isExtensionLoaded('google', graph, cfg, ctx.deployment)) {
    return skippedIntegration('integrations.google', 'Google', new Date(ctx.now()).toISOString(), ctx.now() - t0);
  }
  const reply = await fetchJsonSafe<GoogleStatusBody>(ctx.peerFetch('google'), 'http://google.local/status');
  const checkedAt = new Date(ctx.now()).toISOString();
  const durationMs = ctx.now() - t0;
  if (!reply.ok) {
    return failedIntegration(
      'integrations.google', 'Google', 'Google integration is unreachable',
      'Gmail and Calendar lookups will fail until the Google extension responds.',
      '#/settings/extensions/google?field=clientId', 'Open Google settings',
      [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      checkedAt, durationMs,
    );
  }
  const accounts = reply.data?.accounts ?? [];
  const broken = accounts.filter((a) => a.status && a.status !== 'ok' && a.status !== 'connected' && a.status !== 'active');
  if (broken.length > 0) {
    return failedIntegration(
      'integrations.google', 'Google', 'Google sign-in needs attention',
      'Calendar and Gmail requests fail when an OAuth token expires or is revoked.',
      '#/settings/extensions/google?field=clientId', 'Reconnect Google',
      broken.slice(0, 3).map((a) => ({ label: a.email ?? 'Account', value: a.status ?? 'error' })),
      checkedAt, durationMs,
    );
  }
  if (accounts.length === 0) {
    return failedIntegration(
      'integrations.google', 'Google', 'No Google accounts connected',
      'Gmail and Calendar tools cannot read messages or events until an account is linked.',
      '#/settings/extensions/google?field=clientId', 'Connect Google',
      [{ label: 'Accounts', value: '0 connected' }],
      checkedAt, durationMs, 'warning',
    );
  }
  return makeCheck({
    id: 'integrations.google', name: 'Google', group: 'integrations', status: 'passing',
    title: 'Google accounts are connected',
    passingDetail: `Authenticated · ${accounts.length} account${accounts.length === 1 ? '' : 's'}`,
    checkedAt, durationMs,
  });
}

export async function checkRemarkable(ctx: CheckContext): Promise<CheckItem> {
  const t0 = ctx.now();
  const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
  if (!isExtensionLoaded('remarkable', graph, cfg, ctx.deployment)) {
    return skippedIntegration('integrations.remarkable', 'reMarkable', new Date(ctx.now()).toISOString(), ctx.now() - t0);
  }
  const reply = await fetchJsonSafe<{ documents?: unknown[] }>(ctx.peerFetch('remarkable'), 'http://remarkable.local/');
  const checkedAt = new Date(ctx.now()).toISOString();
  const durationMs = ctx.now() - t0;
  if (!reply.ok) {
    return failedIntegration(
      'integrations.remarkable', 'reMarkable', 'reMarkable sync service is unreachable',
      'Handwritten notebooks will not sync or transcribe until the connection is restored.',
      '#/settings/extensions/remarkable?field=url', 'Configure reMarkable',
      [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      checkedAt, durationMs,
    );
  }
  const count = Array.isArray(reply.data?.documents) ? reply.data.documents.length : 0;
  return makeCheck({
    id: 'integrations.remarkable', name: 'reMarkable', group: 'integrations', status: 'passing',
    title: 'reMarkable is connected', passingDetail: `Connected · ${count} notebook${count === 1 ? '' : 's'}`,
    checkedAt, durationMs,
  });
}

export async function checkMemory(ctx: CheckContext): Promise<CheckItem> {
  const t0 = ctx.now();
  const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
  if (!isExtensionLoaded('memory', graph, cfg, ctx.deployment)) {
    return skippedIntegration('integrations.memory', 'Memory index', new Date(ctx.now()).toISOString(), ctx.now() - t0);
  }
  const reply = await fetchJsonSafe<{ sessions?: number; chunks?: number }>(ctx.peerFetch('memory'), 'http://memory.local/stats');
  const checkedAt = new Date(ctx.now()).toISOString();
  const durationMs = ctx.now() - t0;
  if (!reply.ok) {
    return failedIntegration(
      'integrations.memory', 'Memory index', 'Memory index is not responding',
      'Semantic search across past sessions is unavailable until the memory service recovers.',
      '#/settings/extensions/memory', 'Open memory settings',
      [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      checkedAt, durationMs,
    );
  }
  const sessions = reply.data?.sessions ?? 0;
  const chunks = reply.data?.chunks ?? 0;
  return makeCheck({
    id: 'integrations.memory', name: 'Memory index', group: 'integrations', status: 'passing',
    title: 'Memory index is up to date',
    passingDetail: `Index ready · ${sessions} sessions · ${chunks.toLocaleString('en-US')} chunks`,
    checkedAt, durationMs,
  });
}

export async function checkSleeper(ctx: CheckContext): Promise<CheckItem> {
  const t0 = ctx.now();
  const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
  if (!isExtensionLoaded('sleeper', graph, cfg, ctx.deployment)) {
    return skippedIntegration('integrations.sleeper', 'Sleeper', new Date(ctx.now()).toISOString(), ctx.now() - t0);
  }
  const reply = await fetchJsonSafe<{ league?: { name?: string } }>(ctx.peerFetch('sleeper'), 'http://sleeper.local/');
  const checkedAt = new Date(ctx.now()).toISOString();
  const durationMs = ctx.now() - t0;
  if (!reply.ok) {
    return failedIntegration(
      'integrations.sleeper', 'Sleeper', 'Sleeper league service is unreachable',
      'Weekly lineup and waiver briefs cannot refresh while the Sleeper integration is down.',
      '#/settings/extensions/sleeper?field=league', 'Configure Sleeper',
      [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      checkedAt, durationMs,
    );
  }
  const leagueName = reply.data?.league?.name;
  return makeCheck({
    id: 'integrations.sleeper', name: 'Sleeper', group: 'integrations', status: 'passing',
    title: 'Sleeper is connected', passingDetail: leagueName ? `Connected · ${leagueName}` : 'Connected',
    checkedAt, durationMs,
  });
}

export async function checkAutomations(ctx: CheckContext): Promise<CheckItem> {
  const t0 = ctx.now();
  const [graph, cfg] = await Promise.all([getExtensionGraph(ctx), getConfigSnapshot(ctx)]);
  if (!isExtensionLoaded('automations', graph, cfg, ctx.deployment)) {
    return skippedIntegration('integrations.automations', 'Automations', new Date(ctx.now()).toISOString(), ctx.now() - t0);
  }
  const reply = await fetchJsonSafe<{ automations?: unknown[]; schedules?: unknown[]; jobs?: unknown[] }>(
    ctx.peerFetch('automations'),
    'http://automations.local/',
  );
  const checkedAt = new Date(ctx.now()).toISOString();
  const durationMs = ctx.now() - t0;
  if (!reply.ok) {
    return failedIntegration(
      'integrations.automations', 'Automations', 'Automations service is not responding',
      'Scheduled jobs and event-driven triggers will not fire until the automations service recovers.',
      '#/settings/extensions/automations', 'Open automations settings',
      [{ label: 'Response', value: reply.error ?? `HTTP ${reply.status}` }],
      checkedAt, durationMs,
    );
  }
  const list = reply.data?.automations ?? reply.data?.jobs ?? reply.data?.schedules ?? [];
  const count = Array.isArray(list) ? list.length : 0;
  return makeCheck({
    id: 'integrations.automations', name: 'Automations', group: 'integrations', status: 'passing',
    title: 'Automations are active', passingDetail: `Running · ${count} active automation${count === 1 ? '' : 's'}`,
    checkedAt, durationMs,
  });
}
