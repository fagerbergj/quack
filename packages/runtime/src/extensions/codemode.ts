import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import type { ExtensionManifest } from '@quack/sdk';

export const manifest: ExtensionManifest = {
  name: 'codemode',
  description: 'Sandboxed JavaScript execution for batching tool calls',
  trust: 'public',
  session: () => [createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false })],
};
