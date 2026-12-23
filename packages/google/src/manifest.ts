import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createGoogleApp } from './app.ts';
import { googleEvalAdapter } from './eval.ts';
import { settingsProblems } from './settings.ts';
import { googleSessionExtensions } from './tools.ts';
import { GOOGLE_EMITS } from './watch.ts';

const GOOGLE_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'clientId',
    label: 'OAuth client ID',
    description: 'Google Cloud OAuth 2.0 client ID for Gmail and Calendar access.',
    kind: 'string',
    section: 'essential',
    required: true,
    placeholder: '1234567890-abc.apps.googleusercontent.com',
    envVar: 'GOOGLE_CLIENT_ID',
    envOnly: true,
    aliases: ['oauth', 'gmail', 'calendar', 'google client'],
  },
  {
    key: 'clientSecret',
    label: 'OAuth client secret',
    description: 'Google Cloud OAuth 2.0 client secret paired with the client ID.',
    kind: 'secret',
    section: 'essential',
    required: true,
    envVar: 'GOOGLE_CLIENT_SECRET',
    aliases: ['oauth', 'gmail', 'calendar', 'google secret'],
  },
  {
    key: 'publicBaseUrl',
    label: 'Public base URL',
    description: 'Public origin used to build the OAuth callback URL and UI redirects.',
    kind: 'url',
    section: 'essential',
    placeholder: 'https://quack.example.com',
    aliases: ['oauth callback', 'origin'],
  },
  {
    key: 'redirectUri',
    label: 'OAuth redirect URI',
    description: 'Explicit OAuth callback URL overriding the public base URL.',
    kind: 'url',
    section: 'advanced',
    placeholder: 'https://quack.example.com/apps/google/auth/callback',
    envVar: 'GOOGLE_REDIRECT_URI',
    aliases: ['oauth callback', 'redirect'],
  },
  {
    key: 'pollIntervalMs',
    label: 'Polling interval (ms)',
    description: 'Background Gmail and Calendar polling interval in milliseconds (0 disables polling).',
    kind: 'number',
    section: 'advanced',
    default: 0,
    placeholder: '300000',
    aliases: ['gmail sync', 'calendar sync', 'watch'],
  },
  {
    key: 'calendarLookaheadMin',
    label: 'Calendar lookahead (minutes)',
    description: 'Minutes ahead to check for upcoming calendar event hooks (1-1440).',
    kind: 'number',
    section: 'advanced',
    default: 30,
    placeholder: '30',
    aliases: ['upcoming events', 'calendar alerts'],
  },
  {
    key: 'clientIdEnv',
    label: 'Client ID env var name',
    description: 'Custom environment variable name holding the OAuth client ID.',
    kind: 'string',
    section: 'advanced',
    default: 'GOOGLE_CLIENT_ID',
    placeholder: 'GOOGLE_CLIENT_ID',
    aliases: ['oauth env'],
  },
  {
    key: 'clientSecretEnv',
    label: 'Client secret env var name',
    description: 'Custom environment variable name holding the OAuth client secret.',
    kind: 'string',
    section: 'advanced',
    default: 'GOOGLE_CLIENT_SECRET',
    placeholder: 'GOOGLE_CLIENT_SECRET',
    aliases: ['oauth env'],
  },
];

/** Multi-account Google (Gmail + Calendar) extension: credential-isolated OAuth app + read/gated-write tools. */
export const manifest: ExtensionManifest = {
  name: 'google',
  description: 'Google Calendar, Gmail, and Tasks integration',
  settings: settingsProblems,
  configSchema: GOOGLE_CONFIG_SCHEMA,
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
