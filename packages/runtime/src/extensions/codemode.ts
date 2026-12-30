import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import type { ExtensionManifest } from '@quack/sdk';

const DEFAULT_INLINE_BUDGET = 2500;

export const manifest: ExtensionManifest = {
  name: 'codemode',
  description: 'Runs small scripts to batch multiple tool calls at once',
  trust: 'public',
  session: (config) => {
    const budget = (config as { inlineBudget?: unknown } | undefined)?.inlineBudget;
    const inlineBudget = typeof budget === 'number' && Number.isInteger(budget) && budget >= 0 ? budget : DEFAULT_INLINE_BUDGET;
    return [createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false, inlineBudget })];
  },
};
