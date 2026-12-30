import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { browserApp } from './app.ts';
import { browserSettingsProblems } from './policy.ts';
import { browserSessionExtensions } from './tools.ts';

const BROWSER_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'driver',
    label: 'Browser backend',
    description: 'Headless browser backend used for screenshots and JS-rendered page extraction.',
    kind: 'select',
    section: 'essential',
    default: 'crawl4ai',
    options: [{ value: 'crawl4ai', label: 'Crawl4AI' }],
    aliases: ['crawl4ai', 'browser', 'playwright'],
  },
  {
    key: 'url',
    label: 'Browser service URL',
    description: 'Base URL of the Crawl4AI service (for example http://crawl4ai:11235).',
    kind: 'url',
    section: 'essential',
    placeholder: 'http://crawl4ai:11235',
    envVar: 'CRAWL4AI_URL',
    aliases: ['crawl4ai', 'screenshots', 'visual', 'browser'],
  },
  {
    key: 'apiToken',
    label: 'Browser API token',
    description: 'Bearer token sent to the Crawl4AI backend.',
    kind: 'secret',
    section: 'essential',
    envVar: 'CRAWL4AI_API_TOKEN',
    envOnly: true,
    aliases: ['crawl4ai', 'browser token'],
  },
  {
    key: 'allowInternalUrls',
    label: 'Allow internal URLs',
    description: 'Permit live URL captures against private or tailnet hosts. Keep disabled (and keep Crawl4AI SSRF protection enabled) for untrusted public sessions.',
    kind: 'boolean',
    section: 'advanced',
    default: false,
    aliases: ['ssrf', 'private network', 'tailnet'],
  },
];

/** First-class Quack Browser extension mounted at `/apps/browser`. */
export const manifest: ExtensionManifest = {
  name: 'browser',
  description: 'Headless browser screenshots, JS-rendered extraction, and interactive actions backed by Crawl4AI',
  trust: 'public',
  settings: browserSettingsProblems,
  configSchema: BROWSER_CONFIG_SCHEMA,
  pages: [{ method: 'GET', path: '/status' }],
  session: (config) => browserSessionExtensions({ deferred: deferredFromConfig(config) }),
  app: (ctx) => browserApp(ctx),
};
