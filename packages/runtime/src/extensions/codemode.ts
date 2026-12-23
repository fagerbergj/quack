import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import type { ExtensionManifest } from '@quack/sdk';

export const manifest: ExtensionManifest = {
  name: 'codemode',
  description: 'Runs small scripts to batch multiple tool calls at once',
  trust: 'public',
  session: () => [createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false })],
};
