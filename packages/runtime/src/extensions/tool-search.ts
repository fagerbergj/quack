import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import type { ExtensionManifest } from '@quack/sdk';

export const manifest: ExtensionManifest = {
  name: 'tool-search',
  trust: 'public',
  session: () => [createToolSearchExtension()],
};
