import { deferredFromConfig, type ExtensionManifest } from '@quack/sdk';
import { createMemoryApp } from './app.ts';
import { settingsProblems } from './settings.ts';
import { memorySessionExtensions } from './tools.ts';

/** Deterministic session & artifact search extension: SQLite L1 index app + 4 read-only agent tools. */
export const manifest: ExtensionManifest = {
  name: 'memory',
  description: 'Long-term facts and semantic search across past sessions',
  listen: ['run.ended'],
  settings: settingsProblems,
  pages: [
    { method: 'GET', path: '/stats' },
    { method: 'GET', path: '/sessions' },
    { method: 'GET', path: /^\/sessions\/[^/]+\/chunks$/ },
    { method: 'DELETE', path: /^\/sessions\/[^/]+$/ },
    { method: 'POST', path: /^\/sessions\/[^/]+\/restore$/ },
    { method: 'POST', path: '/search' },
    { method: 'POST', path: '/backfill' },
  ],
  app: (ctx) => createMemoryApp(ctx),
  session: (config) => memorySessionExtensions({ deferred: deferredFromConfig(config) }),
};
