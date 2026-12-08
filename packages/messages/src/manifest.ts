import type { ExtensionManifest } from '@quack/sdk';
import { createMessagesApp } from './app.ts';
import { settingsProblems } from './settings.ts';
import { messagesSessionExtensions } from './tools.ts';

export const manifest: ExtensionManifest = {
  name: 'messages',
  pages: [
    { method: 'GET', path: '/status' },
    { method: 'POST', path: '/pair/start' },
    { method: 'POST', path: '/pair/cancel' },
    { method: 'POST', path: '/pair/disconnect' },
    { method: 'POST', path: '/sync' },
  ],
  settings: settingsProblems,
  app: (ctx) => createMessagesApp(ctx),
  session: () => messagesSessionExtensions(),
};
