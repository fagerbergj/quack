import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import type { ExtensionManifest } from '@quack/sdk';

export const manifest: ExtensionManifest = {
  name: 'tool-search',
  description: 'Discovers and loads deferred tools by semantic query',
  trust: 'public',
  session: () => [createToolSearchExtension()],
};
