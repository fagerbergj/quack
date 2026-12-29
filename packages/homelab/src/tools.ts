import type { Extension } from '@earendil-works/pi-durable';
import { arr, bool, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { appMcpExtension, artifactsExtension, type McpToolDef, type McpToolInfo } from '@quack/sdk';
import { homelabUpdateDigestKind } from './digest.ts';
import type { HomelabService } from './service.ts';
import type { ContainerAction, HomelabStackConfigPatch } from './types.ts';

const READ_ONLY = { readOnlyHint: true } as const;
const MUTATING = { destructiveHint: true } as const;
const CONTAINER_ACTIONS = ['start', 'stop', 'restart'] as const;

const EMPTY_SCHEMA = obj({}, { open: true }) as unknown as Record<string, unknown>;
const STACK_ONLY_SCHEMA = obj({ stack: str({ minLength: 1, description: 'Komodo stack ID or name' }) }, { open: true }) as unknown as Record<string, unknown>;
const STACK_ACTION_SCHEMA = obj({
  stack: str({ minLength: 1, description: 'Komodo stack ID or name' }),
  services: opt(arr(str({ minLength: 1 }), { description: 'Optional subset of compose service names' })),
}, { open: true }) as unknown as Record<string, unknown>;
const CONTAINERS_SCHEMA = obj({
  project: opt(str({ description: 'Filter by Docker Compose project name' })),
  state: opt(str({ description: 'Filter by container state (e.g. running, exited, unhealthy)' })),
  server: opt(str({ description: 'Optional Komodo server name' })),
}, { open: true }) as unknown as Record<string, unknown>;
const CONTAINER_LOGS_SCHEMA = obj({
  container: str({ minLength: 1, description: 'Container name or ID' }),
  server: opt(str({ description: 'Optional Komodo server name' })),
  tail: opt(int({ minimum: 1, maximum: 500, description: 'Number of log lines to fetch (1-500, default 80)' })),
}, { open: true }) as unknown as Record<string, unknown>;
const UPDATES_SCHEMA = obj({
  page: opt(int({ minimum: 0, description: 'Zero-based page index (default 0)' })),
}, { open: true }) as unknown as Record<string, unknown>;
const UPDATE_ID_SCHEMA = obj({
  id: str({ minLength: 1, description: 'Komodo update ID from homelab_updates or a deploy result' }),
}, { open: true }) as unknown as Record<string, unknown>;
const CHECK_UPDATES_SCHEMA = obj({
  stack: opt(str({ minLength: 1, description: 'Optional stack ID or name; omit to check all stacks (read-only dry check, never auto-deploys)' })),
}, { open: true }) as unknown as Record<string, unknown>;
const SAFE_UPDATE_SCHEMA = obj({
  stack: str({ minLength: 1, description: 'Komodo stack ID or name with autoUpdate enabled' }),
  services: arr(str({ minLength: 1 }), { description: 'Non-empty list of eligible services with pending updates to deploy' }),
  reason: opt(str({ description: 'Concise release-note safety rationale for applying this update' })),
}, { open: true }) as unknown as Record<string, unknown>;
const CONTAINER_ACTION_SCHEMA = obj({
  container: str({ minLength: 1, description: 'Container name or ID' }),
  action: oneOf(CONTAINER_ACTIONS),
  server: opt(str({ description: 'Optional Komodo server name' })),
}, { open: true }) as unknown as Record<string, unknown>;
const UPDATE_STACK_CONFIG_SCHEMA = obj({
  stack: str({ minLength: 1, description: 'Komodo stack ID or name' }),
  file_contents: opt(str({ description: 'Updated docker-compose YAML contents' })),
  auto_update: opt(bool({ description: 'Enable or disable Komodo auto-update for this stack' })),
  poll_for_updates: opt(bool({ description: 'Enable or disable update polling for this stack' })),
  auto_update_skip_services: opt(arr(str({ minLength: 1 }), { description: 'Services excluded from auto-update' })),
}, { open: true }) as unknown as Record<string, unknown>;

/** Pre-declared MCP tool descriptors shared between `/apps/homelab/mcp` and session extensions. */
export const HOMELAB_TOOL_INFOS: readonly McpToolInfo[] = [
  { name: 'homelab_overview', description: 'Return Komodo servers, Docker Compose stacks (including autoUpdate and pollForUpdates flags), containers, and health/update counts.', inputSchema: EMPTY_SCHEMA, annotations: READ_ONLY },
  { name: 'homelab_get_stack', description: 'Inspect a Komodo stack including compose file, services, update settings, and environment variable names (secret values are never returned).', inputSchema: STACK_ONLY_SCHEMA, annotations: READ_ONLY },
  { name: 'homelab_containers', description: 'List Docker containers across Komodo servers with optional project, state, or server filters.', inputSchema: CONTAINERS_SCHEMA, annotations: READ_ONLY },
  { name: 'homelab_container_logs', description: 'Fetch recent stdout/stderr logs for a Docker container on a Komodo server.', inputSchema: CONTAINER_LOGS_SCHEMA, annotations: READ_ONLY },
  { name: 'homelab_updates', description: 'List recent Komodo operation and deployment history.', inputSchema: UPDATES_SCHEMA, annotations: READ_ONLY },
  { name: 'homelab_get_update', description: 'Inspect a Komodo update or deploy by ID including stage stdout/stderr logs (resolved compose config output is redacted).', inputSchema: UPDATE_ID_SCHEMA, annotations: READ_ONLY },
  { name: 'homelab_check_updates', description: 'Dry-check one stack or all Komodo stacks for available container image updates without deploying.', inputSchema: CHECK_UPDATES_SCHEMA, annotations: READ_ONLY },
  { name: 'homelab_apply_safe_update', description: 'Deploy verified safe image updates for services explicitly opted into Komodo auto-update, wait for Komodo deploy completion, and return refreshed container status (refuses stacks with autoUpdate=false, skipped services, or services without a pending update).', inputSchema: SAFE_UPDATE_SCHEMA },
  { name: 'homelab_deploy_stack', description: 'Deploy a Komodo Docker Compose stack (optionally scoped to specific services).', inputSchema: STACK_ACTION_SCHEMA, annotations: MUTATING },
  { name: 'homelab_pull_stack', description: 'Pull container images for a Komodo Docker Compose stack.', inputSchema: STACK_ACTION_SCHEMA, annotations: MUTATING },
  { name: 'homelab_restart_stack', description: 'Restart a Komodo Docker Compose stack (optionally scoped to specific services).', inputSchema: STACK_ACTION_SCHEMA, annotations: MUTATING },
  { name: 'homelab_container_action', description: 'Start, stop, or restart a single Docker container on a Komodo server.', inputSchema: CONTAINER_ACTION_SCHEMA, annotations: MUTATING },
  { name: 'homelab_update_stack_config', description: 'Update a Komodo stack compose file or auto-update settings.', inputSchema: UPDATE_STACK_CONFIG_SCHEMA, annotations: MUTATING },
];

const jsonText = (value: unknown) => ({ text: JSON.stringify(value, null, 2) });
const errText = (message: string) => ({ text: message, isError: true });

function reqString(args: Record<string, unknown>, field: string): string | undefined {
  const val = args[field];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function optString(args: Record<string, unknown>, field: string): string | undefined {
  const val = args[field];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function parseServicesArg(raw: unknown): { ok: true; value?: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string' || !x.trim())) {
    return { ok: false, error: 'services must be an array of non-empty strings' };
  }
  return { ok: true, value: raw.map((x) => (x as string).trim()) };
}

function parseTailArg(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: 80 };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 500) {
    return { ok: false, error: 'tail must be an integer between 1 and 500' };
  }
  return { ok: true, value: raw };
}

function parsePageArg(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: 0 };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    return { ok: false, error: 'page must be a non-negative integer' };
  }
  return { ok: true, value: raw };
}

function parseStackConfigPatchArgs(args: Record<string, unknown>): { ok: true; patch: HomelabStackConfigPatch } | { ok: false; error: string } {
  const patch: HomelabStackConfigPatch = {};
  if (args.file_contents !== undefined) {
    if (typeof args.file_contents !== 'string') return { ok: false, error: 'file_contents must be a string' };
    patch.fileContents = args.file_contents;
  }
  if (args.auto_update !== undefined) {
    if (typeof args.auto_update !== 'boolean') return { ok: false, error: 'auto_update must be a boolean' };
    patch.autoUpdate = args.auto_update;
  }
  if (args.poll_for_updates !== undefined) {
    if (typeof args.poll_for_updates !== 'boolean') return { ok: false, error: 'poll_for_updates must be a boolean' };
    patch.pollForUpdates = args.poll_for_updates;
  }
  if (args.auto_update_skip_services !== undefined) {
    const parsed = parseServicesArg(args.auto_update_skip_services);
    if (!parsed.ok) return { ok: false, error: 'auto_update_skip_services must be an array of non-empty strings' };
    patch.autoUpdateSkipServices = parsed.value ?? [];
  }
  if (!Object.keys(patch).length) return { ok: false, error: 'at least one config field must be provided' };
  return { ok: true, patch };
}

function formatContainerLogs(logs: { server: string; container: string; stdout: string; stderr: string }): string {
  const sections = [`Container logs (${logs.server}/${logs.container}):`];
  if (logs.stdout) sections.push(`--- stdout ---\n${logs.stdout}`);
  if (logs.stderr) sections.push(`--- stderr ---\n${logs.stderr}`);
  if (!logs.stdout && !logs.stderr) sections.push('(no log output)');
  return sections.join('\n');
}

/** Builds executable MCP tool definitions for `/apps/homelab/mcp`. */
export function homelabMcpTools(service: HomelabService): McpToolDef[] {
  const execStackAction = (action: 'deploy' | 'pull' | 'restart') => async (args: Record<string, unknown>) => {
    const stack = reqString(args, 'stack');
    if (!stack) return errText('stack is required');
    const services = parseServicesArg(args.services);
    if (!services.ok) return errText(services.error);
    return jsonText(await service.runStackAction(action, stack, services.value));
  };

  const info = new Map(HOMELAB_TOOL_INFOS.map((t) => [t.name, t]));
  const def = (name: string) => info.get(name)!;

  return [
    { ...def('homelab_overview'), execute: async () => jsonText(await service.getOverview()) },
    {
      ...def('homelab_get_stack'),
      execute: async (args) => {
        const stack = reqString(args, 'stack');
        if (!stack) return errText('stack is required');
        return jsonText(await service.getStack(stack));
      },
    },
    {
      ...def('homelab_containers'),
      execute: async (args) =>
        jsonText(await service.listContainers({ project: optString(args, 'project'), state: optString(args, 'state'), server: optString(args, 'server') })),
    },
    {
      ...def('homelab_container_logs'),
      execute: async (args) => {
        const container = reqString(args, 'container');
        if (!container) return errText('container is required');
        const tail = parseTailArg(args.tail);
        if (!tail.ok) return errText(tail.error);
        return { text: formatContainerLogs(await service.getContainerLogs(container, { server: optString(args, 'server'), tail: tail.value })) };
      },
    },
    {
      ...def('homelab_updates'),
      execute: async (args) => {
        const page = parsePageArg(args.page);
        if (!page.ok) return errText(page.error);
        return jsonText(await service.listUpdates(page.value));
      },
    },
    {
      ...def('homelab_get_update'),
      execute: async (args) => {
        const id = reqString(args, 'id');
        if (!id) return errText('id is required');
        return jsonText(await service.getUpdate(id));
      },
    },
    {
      ...def('homelab_check_updates'),
      execute: async (args) => {
        const stack = optString(args, 'stack');
        const opts = { skipAutoUpdate: true };
        return jsonText(stack ? await service.checkStackUpdates(stack, opts) : await service.checkAllUpdates(opts));
      },
    },
    {
      ...def('homelab_apply_safe_update'),
      execute: async (args) => {
        const stack = reqString(args, 'stack');
        if (!stack) return errText('stack is required');
        const services = parseServicesArg(args.services);
        if (!services.ok || !services.value?.length) return errText(services.ok ? 'services must be a non-empty array' : services.error);
        return jsonText(await service.applySafeUpdate(stack, services.value, optString(args, 'reason')));
      },
    },
    { ...def('homelab_deploy_stack'), execute: execStackAction('deploy') },
    { ...def('homelab_pull_stack'), execute: execStackAction('pull') },
    { ...def('homelab_restart_stack'), execute: execStackAction('restart') },
    {
      ...def('homelab_container_action'),
      execute: async (args) => {
        const container = reqString(args, 'container');
        if (!container) return errText('container is required');
        const action = reqString(args, 'action') as ContainerAction | undefined;
        if (!action || !CONTAINER_ACTIONS.includes(action)) return errText('action must be start, stop, or restart');
        return jsonText(await service.runContainerAction(action, container, optString(args, 'server')));
      },
    },
    {
      ...def('homelab_update_stack_config'),
      execute: async (args) => {
        const stack = reqString(args, 'stack');
        if (!stack) return errText('stack is required');
        const parsed = parseStackConfigPatchArgs(args);
        if (!parsed.ok) return errText(parsed.error);
        return jsonText(await service.updateStackByNameOrId(stack, parsed.patch));
      },
    },
  ];
}

/** Session extension exposing homelab MCP tools (read-only + policy-enforced safe update ungated; manual mutations gated) and `homelab.update_digest` artifact support. */
export function homelabSessionExtensions(
  opts: { deferred?: boolean; endpoint?: { url: string; token: string }; fetch?: typeof fetch } = {},
): Extension[] {
  const deferred = opts.deferred ?? true;
  return [
    ...appMcpExtension('homelab', HOMELAB_TOOL_INFOS, {
      deferred,
      endpoint: opts.endpoint,
      fetch: opts.fetch,
      gate: (t) => Boolean(t.annotations?.destructiveHint),
    }),
    artifactsExtension([homelabUpdateDigestKind], { deferred }),
  ];
}
