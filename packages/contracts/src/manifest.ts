import { deferredFromConfig, type ExtensionManifest } from '@quack/sdk';
import { defineContract } from './action.ts';
import { contractsApp, PAGE } from './app.ts';
import { COMMENT_PAGES } from './comments.ts';
import { contractsSessionExtensions } from './index.ts';
import { contractDeclaration, contractRubric, recordedSpecInputs } from './rubric.ts';
import { CONTRACT_KIND } from './spec.ts';

export const manifest: ExtensionManifest = {
  name: 'contracts',
  description: 'Interactive spec drafting and approval workflow for features',
  // Public planning sessions co-produce contract.spec; the app scopes session calls to the caller's own contract.
  trust: 'public',
  // The judge installs first, so its gate runs before the proposal: only a passed spec is put to the person.
  optional: ['judge'],
  actions: [defineContract],
  evalAdapters: [{ kind: CONTRACT_KIND, judge: { rubric: contractRubric, declaration: contractDeclaration, inputs: recordedSpecInputs } }],
  artifactNotifications: [{ kind: CONTRACT_KIND, label: 'Contract ready' }],
  session: (config) => contractsSessionExtensions(undefined, { deferred: deferredFromConfig(config) }),
  // The page reaches it through the proxy like any page route: it reads the catalog, and writes only review comments to its own database.
  app: (ctx) => contractsApp(ctx),
  pages: [{ method: 'GET', path: PAGE }, ...COMMENT_PAGES],
};
