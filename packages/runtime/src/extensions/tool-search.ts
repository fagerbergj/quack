import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import type { ExtensionManifest } from '@quack/sdk';

export const manifest: ExtensionManifest = {
  name: 'tool-search',
  description: 'Finds and loads extra tools on demand when a task needs them',
  trust: 'public',
  session: () => [createToolSearchExtension()],
};
