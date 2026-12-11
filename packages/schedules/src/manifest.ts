import { checkedSettings, type ExtensionManifest } from '@quack/sdk';
import { createSchedulesService } from './service.ts';
import { settingsProblems, type SchedulesSettings } from './settings.ts';
import { schedulesSessionExtensions } from './tools.ts';

/** The schedules app mounts the scheduler service and exposes deferred, gated MCP tools to sessions. */
export const manifest: ExtensionManifest = {
  name: 'schedules',
  settings: settingsProblems,
  // The schedules page lists and deletes; registering and `/mcp` are session/peer-only.
  pages: [{ method: 'GET', path: '/' }, { method: 'DELETE', path: /^\/.+$/ }],
  session: (config) => {
    const deferred = (config as { deferred?: boolean } | undefined)?.deferred;
    return schedulesSessionExtensions({ deferred: deferred ?? true });
  },
  app: ({ settings, dbPath, distributorUrl, fetch, env }) => {
    const cfg = checkedSettings<SchedulesSettings>('schedules', settings, settingsProblems);
    return createSchedulesService({
      distributorUrl,
      fetch,
      dbPath,
      distributorToken: env.QUACK_ADMIN_TOKEN,
      retentionSweep: cfg?.retentionSweep === true,
      jobs: cfg?.jobs,
    });
  },
};
