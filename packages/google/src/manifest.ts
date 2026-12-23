import { deferredFromConfig, type ExtensionManifest } from '@quack/sdk';
import { createGoogleApp } from './app.ts';
import { googleEvalAdapter } from './eval.ts';
import { settingsProblems } from './settings.ts';
import { googleSessionExtensions } from './tools.ts';
import { GOOGLE_EMITS } from './watch.ts';

/** Multi-account Google (Gmail + Calendar) extension: credential-isolated OAuth app + read/gated-write tools. */
export const manifest: ExtensionManifest = {
  name: 'google',
  description: 'Google Calendar, Gmail, and Tasks integration',
  settings: settingsProblems,
  pages: [
    { method: 'GET', path: '/status' },
    { method: 'GET', path: '/auth/start' },
    { method: 'GET', path: '/auth/callback' },
    { method: 'PATCH', path: /^\/accounts\/[^/]+$/ },
    { method: 'DELETE', path: /^\/accounts\/[^/]+$/ },
    { method: 'POST', path: '/gmail/modify' },
    { method: 'POST', path: '/gmail/trash' },
    { method: 'POST', path: '/sync' },
  ],
  emits: GOOGLE_EMITS,
  app: (ctx) => createGoogleApp(ctx),
  validate: (config) => {
    if (config === undefined || config === null) return [];
    if (typeof config !== 'object' || Array.isArray(config)) return ['google config must be an object'];
    const rec = config as Record<string, unknown>;
    const problems = Object.keys(rec).filter((k) => k !== 'deferred').map((k) => `google.${k} is not a supported key`);
    if (rec.deferred !== undefined && typeof rec.deferred !== 'boolean') problems.push('google.deferred must be a boolean');
    return problems;
  },
  session: (config) => googleSessionExtensions({ deferred: deferredFromConfig(config) }),
  evalAdapters: [googleEvalAdapter],
};
