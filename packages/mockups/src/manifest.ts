import { deferredFromConfig, type ConfigFieldDef, type ExtensionManifest } from '@quack/sdk';
import { designMockup } from './action.ts';
import { MOCKUP_PAGE_ROUTE, mockupsApp } from './app.ts';
import { mockupEvalAdapter } from './eval.ts';
import { mockupsSessionExtensions } from './index.ts';
import { mockupSettingsProblems } from './screenshot.ts';
import { MOCKUP_KIND } from './spec.ts';

const MOCKUPS_CONFIG_SCHEMA: readonly ConfigFieldDef[] = [
  {
    key: 'visualRendererUrl',
    label: 'Visual renderer URL',
    description: 'Remote Crawl4AI endpoint used by preview_screenshot to render desktop and mobile UI previews.',
    kind: 'url',
    section: 'advanced',
    placeholder: 'http://crawl4ai:11235',
    aliases: ['crawl4ai', 'screenshots', 'visual', 'preview'],
  },
  {
    key: 'visualRendererToken',
    label: 'Visual renderer API token',
    description: 'Bearer token sent to the remote Crawl4AI visual renderer.',
    kind: 'secret',
    section: 'advanced',
    envVar: 'CRAWL4AI_API_TOKEN',
    envOnly: true,
    aliases: ['crawl4ai', 'visual'],
  },
];

export const manifest: ExtensionManifest = {
  name: 'mockups',
  description: 'Interactive HTML UI mockup studio with click-to-comment review',
  // Public planning sessions co-produce mockup.html; the app scopes session calls to the caller's own mockup.
  trust: 'public',
  settings: mockupSettingsProblems,
  configSchema: MOCKUPS_CONFIG_SCHEMA,
  actions: [designMockup],
  artifactNotifications: [{ kind: MOCKUP_KIND, label: 'Mockup ready' }],
  session: (config) => mockupsSessionExtensions({ deferred: deferredFromConfig(config) }),
  app: (ctx) => mockupsApp(ctx),
  pages: [{ method: 'GET', path: MOCKUP_PAGE_ROUTE }],
  evalAdapters: [mockupEvalAdapter],
};
