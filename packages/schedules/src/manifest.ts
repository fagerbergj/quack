import { checkedSettings, deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createSchedulesService } from './service.ts';
import { settingsProblems, type SchedulesSettings } from './settings.ts';
import { schedulesSessionExtensions } from './tools.ts';

const SCHEDULES_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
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
    key: 'jobs',
    label: 'Static scheduled jobs',
    description: 'JSON map of static cron schedules and event triggers synced on boot.',
    kind: 'json',
    section: 'advanced',
    placeholder: '{}',
    aliases: ['cron', 'triggers', 'automation'],
  },
];

/** The schedules app mounts the time + event trigger service and exposes deferred, gated MCP tools to sessions. */
export const manifest: ExtensionManifest = {
  name: 'schedules',
  description: 'Cron schedules and event-driven triggers across apps',
  settings: settingsProblems,
  configSchema: SCHEDULES_CONFIG_SCHEMA,
  listen: ['*'],
  // Browser UI lists, creates/updates, deletes schedules/triggers, and inspects/resets links and round counters; `/mcp` and `/events` stay non-page.
  pages: [
    { method: 'GET', path: '/' },
    { method: 'GET', path: '/catalog' },
    { method: 'GET', path: '/links' },
    { method: 'GET', path: '/rounds' },
    { method: 'GET', path: '/runs' },
    { method: 'GET', path: /^\/(?!mcp$|events$)[^/]+$/ },
    { method: 'PUT', path: /^\/(?!mcp$|events$)[^/]+$/ },
    { method: 'PATCH', path: /^\/(?!mcp$|events$)[^/]+$/ },
    { method: 'DELETE', path: /^\/.+$/ },
  ],
  session: (config) => schedulesSessionExtensions({ deferred: deferredFromConfig(config) }),
  app: (ctx) => {
    const cfg = checkedSettings<SchedulesSettings>('schedules', ctx.settings, settingsProblems);
    return createSchedulesService({
      distributorUrl: ctx.distributorUrl,
      fetch: ctx.fetch,
      dbPath: ctx.dbPath,
      distributorToken: ctx.env.QUACK_ADMIN_TOKEN,
      retentionSweep: cfg?.retentionSweep === true,
      jobs: cfg?.jobs,
      subscribe: (on) => ctx.subscribe(on),
      invokeAction: ctx.invokeAction ? (a, p, c) => ctx.invokeAction!(a, p, c) : undefined,
      manifests: ctx.manifests,
    });
  },
};
