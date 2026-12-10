import type { ExtensionManifest } from '@quack/sdk';
import { createGoogleApp } from './app.ts';
import { settingsProblems } from './settings.ts';
import { googleSessionExtensions } from './tools.ts';

/** Multi-account Google (Gmail + Calendar) extension: credential-isolated OAuth app + read/gated-write tools. */
export const manifest: ExtensionManifest = {
  name: 'google',
  settings: settingsProblems,
  pages: [
    { method: 'GET', path: '/status' },
    { method: 'GET', path: '/auth/start' },
    { method: 'GET', path: '/auth/callback' },
    { method: 'PATCH', path: /^\/accounts\/[^/]+$/ },
    { method: 'DELETE', path: /^\/accounts\/[^/]+$/ },
    { method: 'POST', path: '/gmail/modify' },
    { method: 'POST', path: '/gmail/trash' },
  ],
  app: (ctx) => createGoogleApp(ctx),
  session: () => googleSessionExtensions(),
};
