import { CodingTools } from '@earendil-works/pi-durable/tools';
import type { ExtensionManifest } from '@quack/sdk';

export const manifest: ExtensionManifest = {
  name: 'coding',
  description: 'Core file editing, search, and shell tools for coding sessions',
  trust: 'public',
  session: () => [CodingTools],
};
