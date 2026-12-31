import { checkedSettings, deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createAutomationsService } from './service.ts';
import { settingsProblems, type AutomationsSettings } from './settings.ts';
import { automationsSessionExtensions } from './tools.ts';

const AUTOMATIONS_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'retentionSweep',
    label: 'Daily retention sweep',
    description: 'Automatically clean up idle sessions on a daily schedule.',
    kind: 'boolean',
    section: 'essential',
    default: false,
    aliases: ['cleanup', 'idle sessions', 'retention'],
  },
  {
    key: 'autoArchive',
    label: 'Hourly auto-archive sweep',
    description: 'Automatically archive sessions with completed deliverables and idle ephemeral threads.',
    kind: 'boolean',
    section: 'essential',
    aliases: ['archive', 'cleanup', 'lifecycle'],
  },
  {
    key: 'aiTriage',
    label: 'AI label suggestions (opt-in)',
    description: 'Generate non-destructive label suggestions for sessions using a model. Deterministic rules always run.',
    kind: 'boolean',
    section: 'essential',
    default: false,
    aliases: ['triage', 'labels', 'ai', 'suggestions'],
  },
  {
    key: 'jobs',
    label: 'Static scheduled jobs',
    description: 'JSON map of static cron schedules and event triggers synced on boot.',
    kind: 'json',
    section: 'advanced',
    placeholder: '{}',
    aliases: ['cron', 'triggers', 'automation'],
  },
];

/** The automations app mounts the time + event trigger service and exposes deferred, gated MCP tools to sessions. */
export const manifest: ExtensionManifest = {
  name: 'automations',
  description: 'Cron schedules and event-driven triggers across apps',
  settings: settingsProblems,
  configSchema: AUTOMATIONS_CONFIG_SCHEMA,
  listen: ['*'],
  triggerActions: [
    { name: 'archive_session', description: 'Archive one non-running, non-pinned session with no pending asks', params: ['sessionKey'] },
  ],
  // Browser UI lists, creates/updates, deletes schedules/triggers, and inspects/resets links and round counters; `/mcp` and `/events` stay non-page.
  pages: [
    { method: 'GET', path: '/' },
    { method: 'GET', path: '/catalog' },
    { method: 'GET', path: '/links' },
    { method: 'GET', path: '/rounds' },
    { method: 'GET', path: '/runs' },
    { method: 'GET', path: '/pending' },
    { method: 'GET', path: '/state' },
    { method: 'GET', path: '/triage' },
    { method: 'PUT', path: '/triage' },
    { method: 'POST', path: '/triage/suggest' },
    { method: 'POST', path: '/pause' },
    { method: 'POST', path: '/resume' },
    { method: 'GET', path: /^\/(?!mcp$|events$)[^/]+$/ },
    { method: 'PUT', path: /^\/(?!mcp$|events$)[^/]+$/ },
    { method: 'PATCH', path: /^\/(?!mcp$|events$)[^/]+$/ },
    { method: 'POST', path: /^\/(?!mcp\/|events\/)[^/]+\/run$/ },
    { method: 'DELETE', path: /^\/.+$/ },
  ],
  session: (config) => automationsSessionExtensions({ deferred: deferredFromConfig(config) }),
  app: (ctx) => {
    const cfg = checkedSettings<AutomationsSettings>('automations', ctx.settings, settingsProblems);
    return createAutomationsService({
      distributorUrl: ctx.distributorUrl,
      fetch: ctx.fetch,
      dbPath: ctx.dbPath,
      distributorToken: ctx.env.QUACK_ADMIN_TOKEN,
      retentionSweep: cfg?.retentionSweep === true,
      autoArchive: cfg?.autoArchive,
      aiTriage: cfg?.aiTriage,
      jobs: cfg?.jobs,
      subscribe: (on) => ctx.subscribe(on),
      invokeAction: ctx.invokeAction ? (a, p, c) => ctx.invokeAction!(a, p, c) : undefined,
      manifests: ctx.manifests,
    });
  },
};
