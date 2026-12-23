import { deferredFromConfig, type ExtensionManifest } from '@quack/sdk';
import { designMockup } from './action.ts';
import { MOCKUP_PAGE_ROUTE, mockupsApp } from './app.ts';
import { mockupEvalAdapter } from './eval.ts';
import { mockupsSessionExtensions } from './index.ts';
import { MOCKUP_KIND } from './spec.ts';

export const manifest: ExtensionManifest = {
  name: 'mockups',
  description: 'Interactive HTML UI mockup studio with click-to-comment review',
  // Public planning sessions co-produce mockup.html; the app scopes session calls to the caller's own mockup.
  trust: 'public',
  actions: [designMockup],
  artifactNotifications: [{ kind: MOCKUP_KIND, label: 'Mockup ready' }],
  session: (config) => mockupsSessionExtensions({ deferred: deferredFromConfig(config) }),
  app: (ctx) => mockupsApp(ctx),
  pages: [{ method: 'GET', path: MOCKUP_PAGE_ROUTE }],
  evalAdapters: [mockupEvalAdapter],
};
