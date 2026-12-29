import { randomUUID } from 'node:crypto';
import { HttpError, isPlainObject, mapLimit, type DomainEvent } from '@quack/sdk';
import type { KomodoClient } from './komodo.ts';
import type {
  ContainerAction,
  HomelabActionResult,
  HomelabCheckUpdatesResult,
  HomelabCheckUpdatesStack,
  HomelabContainer,
  HomelabContainerLogs,
  HomelabOverview,
  HomelabServer,
  HomelabStack,
  HomelabStackCheckResult,
  HomelabStackConfigPatch,
  HomelabStackDetail,
  HomelabUpdateDetail,
  HomelabUpdatesResponse,
  StackAction,
} from './types.ts';

export const UNCONFIGURED_MESSAGE = 'Set KOMODO_URL, KOMODO_API_KEY, and KOMODO_API_SECRET to connect Komodo.';

export type HomelabService = {
  readonly configured: boolean;
  getOverview: () => Promise<HomelabOverview>;
  getStack: (idOrName: string) => Promise<HomelabStackDetail>;
  updateStack: (id: string, patch: HomelabStackConfigPatch) => Promise<HomelabStackDetail>;
  updateStackByNameOrId: (stack: string, patch: HomelabStackConfigPatch) => Promise<HomelabStackDetail>;
  checkStackUpdates: (idOrName: string, opts?: { skipAutoUpdate?: boolean }) => Promise<HomelabStackCheckResult>;
  checkAllUpdates: (opts?: { skipAutoUpdate?: boolean }) => Promise<HomelabCheckUpdatesResult>;
  applySafeUpdate: (idOrName: string, services: string[], reason?: string) => Promise<HomelabActionResult>;
  runStackAction: (action: StackAction, idOrName: string, services?: string[], reason?: string) => Promise<HomelabActionResult>;
  listContainers: (opts?: { server?: string; project?: string; state?: string }) => Promise<HomelabContainer[]>;
  getContainerLogs: (container: string, opts?: { server?: string; tail?: number }) => Promise<HomelabContainerLogs>;
  runContainerAction: (action: ContainerAction, container: string, server?: string) => Promise<HomelabActionResult>;
  listUpdates: (page?: number) => Promise<HomelabUpdatesResponse>;
  getUpdate: (id: string) => Promise<HomelabUpdateDetail>;
  backupDatabase: () => Promise<HomelabActionResult>;
};

export type HomelabServiceDeps = {
  client?: KomodoClient;
  defaultServer?: string;
  emit?: (event: DomainEvent) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  updatePollIntervalMs?: number;
  updateTimeoutMs?: number;
};

function isValidHttpUrl(raw: string): boolean {
  if (!/^https?:\/\//.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const MAX_WEBHOOK_WINDOW_MS = 600_000;

function isValidMsWindow(raw: unknown): boolean {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_WEBHOOK_WINDOW_MS;
}

/** Validates optional `extensions.homelab.settings` (`komodoUrl`, `defaultServer`, webhook timers). */
export function homelabSettingsProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!isPlainObject(raw)) return ['homelab settings must be an object'];
  const problems: string[] = [];
  if (raw.komodoUrl !== undefined && (typeof raw.komodoUrl !== 'string' || !isValidHttpUrl(raw.komodoUrl.trim()))) {
    problems.push('homelab.komodoUrl must be an http(s) URL');
  }
  if (raw.defaultServer !== undefined && (typeof raw.defaultServer !== 'string' || !raw.defaultServer.trim())) {
    problems.push('homelab.defaultServer must be a non-empty string');
  }
  if (raw.webhookDebounceMs !== undefined && !isValidMsWindow(raw.webhookDebounceMs)) {
    problems.push(`homelab.webhookDebounceMs must be an integer between 0 and ${MAX_WEBHOOK_WINDOW_MS}`);
  }
  if (raw.unhealthyGraceMs !== undefined && !isValidMsWindow(raw.unhealthyGraceMs)) {
    problems.push(`homelab.unhealthyGraceMs must be an integer between 0 and ${MAX_WEBHOOK_WINDOW_MS}`);
  }
  return problems;
}

function isOnlineServer(server: HomelabServer): boolean {
  const st = server.state.toLowerCase();
  return st === 'ok' || st === 'online';
}

function selectTargetServers(servers: readonly HomelabServer[], defaultServer?: string): string[] {
  const online = servers.filter(isOnlineServer).map((s) => s.name).filter(Boolean);
  if (online.length) return online;
  if (defaultServer && servers.some((s) => s.name === defaultServer)) return [defaultServer];
  const first = servers.find((s) => s.name)?.name;
  if (first) return [first];
  return defaultServer ? [defaultServer] : [];
}

const UNHEALTHY_CONTAINER_STATES = new Set(['dead', 'restarting', 'removing']);
const UNHEALTHY_STACK_STATES = new Set(['unhealthy', 'dead', 'restarting', 'removing']);

function isUnhealthyContainer(container: HomelabContainer): boolean {
  return container.health === 'unhealthy' || UNHEALTHY_CONTAINER_STATES.has(container.state);
}

function isUnhealthyStack(stack: HomelabStack): boolean {
  return UNHEALTHY_STACK_STATES.has(stack.state);
}

function matchesContainerState(container: HomelabContainer, desired: string): boolean {
  const wanted = desired.toLowerCase();
  if (wanted === 'unhealthy') return isUnhealthyContainer(container);
  return container.state === wanted;
}

function mergeStackSettings(stacks: readonly HomelabStack[], fullStacks: readonly HomelabStackDetail[]): HomelabStack[] {
  if (!fullStacks.length) return [...stacks];
  const byId = new Map(fullStacks.filter((s) => s.id).map((s) => [s.id, s]));
  const byName = new Map(fullStacks.filter((s) => s.name).map((s) => [s.name, s]));
  return stacks.map((stack) => {
    const full = byId.get(stack.id) ?? byName.get(stack.name);
    if (!full) return stack;
    return {
      ...stack,
      autoUpdate: stack.autoUpdate ?? full.autoUpdate,
      pollForUpdates: stack.pollForUpdates ?? full.pollForUpdates,
    };
  });
}

function assertSafeUpdateEligible(
  detail: HomelabStackDetail,
  check: HomelabStackCheckResult,
  services: readonly string[],
): void {
  if (!detail.autoUpdate) {
    throw new HttpError(403, `Stack "${detail.name}" has auto-update disabled in Komodo; use homelab_deploy_stack for approval.`, {
      code: 'homelab_safe_update_disallowed',
    });
  }
  const blocked = new Set([...detail.autoUpdateSkipServices, ...detail.ignoreServices]);
  const byName = new Map(detail.services.map((s) => [s.service, s]));
  for (const s of check.services) byName.set(s.service, s);
  for (const name of services) {
    const svc = byName.get(name);
    if (!svc) {
      throw new HttpError(422, `Service "${name}" was not found in stack "${detail.name}".`, { code: 'homelab_service_not_found' });
    }
    if (blocked.has(name)) {
      throw new HttpError(403, `Service "${name}" in stack "${detail.name}" is excluded from auto-updates; use homelab_deploy_stack for approval.`, {
        code: 'homelab_safe_update_disallowed',
      });
    }
    if (!svc.updateAvailable) {
      throw new HttpError(409, `Service "${name}" in stack "${detail.name}" does not have a pending image update.`, {
        code: 'homelab_no_update_available',
      });
    }
  }
}

function matchesDeployedService(containerName: string, service: string, project: string): boolean {
  const c = containerName.toLowerCase();
  const s = service.toLowerCase();
  const p = project.toLowerCase();
  return c === s || c === `${p}-${s}-1` || c === `${p}_${s}_1`;
}

/** Shared domain operations backing `/apps/homelab/*`, MCP tools, and trigger actions. */
export function createHomelabService(deps: HomelabServiceDeps): HomelabService {
  const now = deps.now ?? Date.now;
  const requireClient = (): KomodoClient => {
    if (!deps.client) throw new HttpError(503, UNCONFIGURED_MESSAGE, { code: 'komodo_unconfigured' });
    return deps.client;
  };

  async function resolveServer(explicit?: string): Promise<string> {
    if (explicit?.trim()) return explicit.trim();
    if (deps.defaultServer?.trim()) return deps.defaultServer.trim();
    const servers = await requireClient().listServers();
    const picked = selectTargetServers(servers, deps.defaultServer)[0];
    if (!picked) throw new HttpError(503, 'No Komodo server is available. Configure defaultServer or connect a Periphery server.', { code: 'komodo_no_server' });
    return picked;
  }

  async function fetchContainersForServers(client: KomodoClient, serverNames: readonly string[]): Promise<HomelabContainer[]> {
    const groups = await mapLimit(serverNames, 4, (name) => client.listContainers(name));
    return groups.flat().sort((a, b) => a.name.localeCompare(b.name));
  }

  async function getOverview(): Promise<HomelabOverview> {
    if (!deps.client) return { configured: false, message: UNCONFIGURED_MESSAGE };
    const client = deps.client;
    const [servers, rawStacks, fullStacks] = await Promise.all([
      client.listServers(),
      client.listStacks(),
      client.listFullStacks().catch(() => [] as HomelabStackDetail[]),
    ]);
    const stacks = mergeStackSettings(rawStacks, fullStacks);
    const sortedServers = [...servers].sort((a, b) => a.name.localeCompare(b.name));
    const targetServers = selectTargetServers(sortedServers, deps.defaultServer);
    const containers = targetServers.length ? await fetchContainersForServers(client, targetServers) : [];
    const stacksRunning = stacks.filter((s) => s.state === 'running').length;
    const stacksUnhealthy = stacks.filter(isUnhealthyStack).length;
    const containersRunning = containers.filter((c) => c.state === 'running').length;
    const containersUnhealthy = containers.filter(isUnhealthyContainer).length;
    return {
      configured: true,
      komodoUrl: client.baseUrl,
      servers: sortedServers,
      stacks,
      containers,
      counts: {
        stacksTotal: stacks.length,
        stacksRunning,
        stacksUnhealthy,
        updatesAvailable: stacks.reduce((sum, s) => sum + s.updatesAvailable, 0),
        containersTotal: containers.length,
        containersRunning,
        containersUnhealthy,
      },
    };
  }

  async function checkAllUpdates(opts?: { skipAutoUpdate?: boolean }): Promise<HomelabCheckUpdatesResult> {
    const client = requireClient();
    const stacks = await client.listStacks();
    const checkedStacks = await mapLimit<typeof stacks[number], HomelabCheckUpdatesStack>(stacks, 4, async (stack) => {
      try {
        const res = await client.checkStackForUpdate(stack.id, opts);
        return { id: stack.id, name: stack.name, services: res.services };
      } catch (err) {
        return { id: stack.id, name: stack.name, services: [], error: err instanceof Error ? err.message : String(err) };
      }
    });
    const updatesAvailable = checkedStacks.reduce((sum, s) => sum + s.services.filter((svc) => svc.updateAvailable).length, 0);
    if (updatesAvailable > 0) {
      const affected = checkedStacks
        .filter((s) => s.services.some((svc) => svc.updateAvailable))
        .map((s) => ({ id: s.id, name: s.name, services: s.services.filter((svc) => svc.updateAvailable).map((svc) => svc.service) }));
      deps.emit?.({
        id: `homelab.updates.available:${randomUUID()}`,
        type: 'homelab.updates.available',
        at: now(),
        data: { checked: stacks.length, updatesAvailable, stacks: affected },
      });
    }
    return { checked: stacks.length, updatesAvailable, stacks: checkedStacks };
  }

  function emitStackDeployed(stack: string, services: readonly string[], result: HomelabActionResult, reason?: string): void {
    deps.emit?.({
      id: `homelab.stack.deployed:${randomUUID()}`,
      type: 'homelab.stack.deployed',
      at: now(),
      data: {
        stack,
        services: [...services],
        updateId: result.updateId,
        status: result.status,
        success: result.success,
        ...(result.timedOut ? { timedOut: true } : {}),
        ...(reason ? { reason } : {}),
      },
    });
  }

  async function refreshDeployedContainers(
    detail: HomelabStackDetail,
    services: readonly string[],
  ): Promise<HomelabContainer[] | undefined> {
    try {
      const project = detail.projectName || detail.name;
      const projectContainers = await listContainers({
        server: detail.serverName || undefined,
        project: project || undefined,
      });
      if (!projectContainers.length) return undefined;
      const matched = projectContainers.filter((c) => services.some((s) => matchesDeployedService(c.name, s, project)));
      return matched.length ? matched : undefined;
    } catch {
      return undefined;
    }
  }

  async function applySafeUpdate(idOrName: string, services: string[], reason?: string): Promise<HomelabActionResult> {
    if (!services.length) {
      throw new HttpError(422, 'At least one service name is required for applySafeUpdate.', { code: 'homelab_services_required' });
    }
    const client = requireClient();
    const [detail, check] = await Promise.all([
      client.getStack(idOrName),
      client.checkStackForUpdate(idOrName, { skipAutoUpdate: true }),
    ]);
    assertSafeUpdateEligible(detail, check, services);
    const stackId = detail.id || idOrName;
    const initial = await client.deployStack(stackId, services);
    const settled = initial.updateId && initial.status.trim().toLowerCase() !== 'complete'
      ? await client.waitForUpdate(initial.updateId, {
          initial,
          pollIntervalMs: deps.updatePollIntervalMs,
          timeoutMs: deps.updateTimeoutMs,
          now,
          sleep: deps.sleep,
        })
      : initial;
    emitStackDeployed(stackId, services, settled, reason);
    const containers = await refreshDeployedContainers(detail, services);
    return containers?.length ? { ...settled, containers } : settled;
  }

  async function runStackAction(action: StackAction, idOrName: string, services?: string[], reason?: string): Promise<HomelabActionResult> {
    const client = requireClient();
    const result = action === 'deploy'
      ? await client.deployStack(idOrName, services)
      : action === 'pull'
        ? await client.pullStack(idOrName, services)
        : await client.restartStack(idOrName, services);
    if (action === 'deploy') emitStackDeployed(idOrName, services ?? [], result, reason);
    return result;
  }

  async function listContainers(opts: { server?: string; project?: string; state?: string } = {}): Promise<HomelabContainer[]> {
    const client = requireClient();
    const servers = opts.server?.trim() ? [opts.server.trim()] : selectTargetServers(await client.listServers(), deps.defaultServer);
    const all = servers.length ? await fetchContainersForServers(client, servers) : [];
    const proj = opts.project?.trim().toLowerCase();
    const st = opts.state?.trim();
    return all.filter((c) => (!proj || c.composeProject?.toLowerCase() === proj) && (!st || matchesContainerState(c, st)));
  }

  return {
    configured: Boolean(deps.client),
    getOverview,
    getStack: (idOrName) => requireClient().getStack(idOrName),
    updateStack: (id, patch) => requireClient().updateStack(id, patch),
    updateStackByNameOrId: async (stack, patch) => {
      const client = requireClient();
      const existing = await client.getStack(stack);
      return client.updateStack(existing.id || stack, patch);
    },
    checkStackUpdates: (idOrName, opts) => requireClient().checkStackForUpdate(idOrName, opts),
    checkAllUpdates,
    applySafeUpdate,
    runStackAction,
    listContainers,
    getContainerLogs: async (container, opts = {}) => {
      const server = await resolveServer(opts.server);
      return requireClient().getContainerLog(server, container, opts.tail ?? 100);
    },
    runContainerAction: async (action, container, server) => {
      const target = await resolveServer(server);
      return requireClient().containerAction(action, target, container);
    },
    listUpdates: (page = 0) => requireClient().listUpdates(page),
    getUpdate: (id) => requireClient().getUpdateDetail(id),
    backupDatabase: () => requireClient().backupCoreDatabase(),
  };
}
