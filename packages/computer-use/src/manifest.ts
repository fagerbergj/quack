import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { createComputerUseApp } from './app.ts';
import { computerUseSettingsProblems, DEFAULT_ALLOWED_HOSTS } from './policy.ts';
import { PLAYTEST_REPORT_KIND } from './report.ts';
import { computerUseSessionExtensions } from './tools.ts';

const COMPUTER_USE_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'driver',
    label: 'Default Computer Use driver',
    description: 'Default visual automation backend when a session does not specify one. Both Browser and Android can run side-by-side when both sidecar URLs are configured.',
    kind: 'select',
    section: 'essential',
    default: 'browser',
    options: [
      { value: 'browser', label: 'Playwright Browser' },
      { value: 'android', label: 'Android (ADB)' },
    ],
    aliases: ['playwright', 'android', 'adb', 'playtest'],
  },
  {
    key: 'url',
    label: 'Browser sidecar URL',
    description: 'Base URL of the Playwright Browser Computer Use sidecar service.',
    kind: 'url',
    section: 'essential',
    envVar: 'COMPUTER_USE_URL',
    placeholder: 'http://computer-use:3010',
    aliases: ['computer use', 'playwright', 'playtest'],
  },
  {
    key: 'androidUrl',
    label: 'Android sidecar URL',
    description: 'Base URL of the Android (ADB) Computer Use sidecar service (runs side-by-side with the Browser sidecar).',
    kind: 'url',
    section: 'essential',
    envVar: 'COMPUTER_USE_ANDROID_URL',
    placeholder: 'http://computer-use-android:3011',
    aliases: ['android', 'adb', 'emulator', 'mobile'],
  },
  {
    key: 'apiToken',
    label: 'API token',
    description: 'Bearer token authenticating requests to the Computer Use sidecar.',
    kind: 'secret',
    section: 'essential',
    envVar: 'COMPUTER_USE_API_TOKEN',
    envOnly: true,
    aliases: ['computer use token', 'bearer'],
  },
  {
    key: 'allowedHosts',
    label: 'Allowed target hosts',
    description: 'Comma- or newline-separated hostnames or host:port entries permitted for navigation (e.g. `games, games:3000, games.jasonfagerberg.duckdns.org`).',
    kind: 'string',
    section: 'essential',
    envVar: 'COMPUTER_USE_ALLOWED_HOSTS',
    default: DEFAULT_ALLOWED_HOSTS,
    placeholder: 'games, games:3000, games.jasonfagerberg.duckdns.org',
    aliases: ['allowlist', 'hosts', 'games'],
  },
  {
    key: 'allowPublicUrls',
    label: 'Allow public URLs',
    description: 'Permit navigating to arbitrary public internet hosts beyond allowedHosts. Private networks and cloud metadata remain blocked.',
    kind: 'boolean',
    section: 'advanced',
    default: false,
    aliases: ['public', 'internet', 'ssrf'],
  },
  {
    key: 'defaultGrid',
    label: 'Default coordinate grid overlay',
    description: 'Draw a translucent pixel coordinate grid on agent screenshots by default. Leave disabled for standard playtesting (per Anthropic computer-use benchmarks) and enable `grid: true` on demand when inspecting missed clicks or `<canvas>` coordinates.',
    kind: 'boolean',
    section: 'advanced',
    default: false,
    aliases: ['grid', 'overlay', 'coordinates'],
  },
];

/** Private Computer Use extension providing stateful visual browser automation and game playtesting. */
export const manifest: ExtensionManifest = {
  name: 'computer-use',
  description: 'Stateful visual computer use and interactive game playtesting via Playwright sidecar',
  configSchema: COMPUTER_USE_CONFIG_SCHEMA,
  settings: computerUseSettingsProblems,
  artifactNotifications: [
    {
      kind: PLAYTEST_REPORT_KIND,
      label: () => 'Game Playtest Report',
    },
  ],
  pages: [
    { method: 'GET', path: '/overview' },
    { method: 'GET', path: '/sessions' },
    { method: 'POST', path: '/sessions' },
    { method: 'DELETE', path: '/sessions' },
    { method: 'GET', path: /^\/sessions\/[^/]+\/frame$/ },
    { method: 'GET', path: /^\/sessions\/[^/]+\/screenshot$/ },
    { method: 'GET', path: /^\/sessions\/[^/]+\/logs$/ },
    { method: 'GET', path: /^\/sessions\/[^/]+\/dom-hint$/ },
    { method: 'POST', path: /^\/sessions\/[^/]+\/action$/ },
    { method: 'DELETE', path: /^\/sessions\/[^/]+$/ },
    { method: 'POST', path: '/playtest' },
  ],
  app: (ctx) => createComputerUseApp(ctx),
  session: (config) => computerUseSessionExtensions({ deferred: deferredFromConfig(config) }),
};
