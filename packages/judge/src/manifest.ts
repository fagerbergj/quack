import type { ExtensionManifest } from '@quack/sdk';
import { configProblems, judgeSession, type JudgeConfig } from './extension.ts';

// An agent that selects the judge has its registered kinds judged on every seal; one that does not seals them unchecked.
export const manifest: ExtensionManifest = {
  name: 'judge',
  // Public-safe: keeps review/PR quality gates active in public sessions without accessing personal data.
  trust: 'public',
  configSource: 'current',
  validate: configProblems,
  session: (config) => judgeSession((config ?? {}) as JudgeConfig),
};
