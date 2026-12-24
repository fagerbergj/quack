import { checkConfigExtensions, checkMasterKey, checkRequiredSettings, checkSecretReferences } from './checks-config.ts';
import type { CheckContext } from './checks-helpers.ts';
import { checkAutomations, checkGithub, checkGoogle, checkMemory, checkRemarkable, checkSleeper } from './checks-integrations.ts';
import { checkDefaultModel, checkEmbedder, checkFallbackModel, checkModelProviders } from './checks-models.ts';
import { checkDisk, checkDocker, checkEgress, checkRuntimeExtensions } from './checks-runtime.ts';
import type { CheckItem } from './types.ts';

type CheckRunner = (ctx: CheckContext) => Promise<CheckItem>;

const CHECK_RUNNERS: ReadonlyArray<readonly [string, CheckRunner]> = [
  ['config.master-key', checkMasterKey],
  ['config.required-settings', checkRequiredSettings],
  ['config.secret-references', checkSecretReferences],
  ['config.extensions', checkConfigExtensions],
  ['integrations.github', checkGithub],
  ['integrations.google', checkGoogle],
  ['integrations.remarkable', checkRemarkable],
  ['integrations.memory', checkMemory],
  ['integrations.sleeper', checkSleeper],
  ['integrations.automations', checkAutomations],
  ['models.providers', checkModelProviders],
  ['models.default', checkDefaultModel],
  ['models.fallback', checkFallbackModel],
  ['models.embedder', checkEmbedder],
  ['runtime.extensions', checkRuntimeExtensions],
  ['runtime.docker', checkDocker],
  ['runtime.egress', checkEgress],
  ['runtime.disk', checkDisk],
];

const RUNNER_MAP = new Map<string, CheckRunner>(CHECK_RUNNERS);

export const ALL_CHECK_IDS: readonly string[] = CHECK_RUNNERS.map(([id]) => id);

export const isKnownCheckId = (checkId: string): boolean => RUNNER_MAP.has(checkId);

/** Runs every deterministic live check across config, integrations, models, and runtime. */
export async function runAllChecks(ctx: CheckContext): Promise<CheckItem[]> {
  return Promise.all(CHECK_RUNNERS.map(([, fn]) => fn(ctx)));
}

/** Runs a single deterministic live check by stable id; returns undefined for unknown ids. */
export async function runSingleCheck(checkId: string, ctx: CheckContext): Promise<CheckItem | undefined> {
  const fn = RUNNER_MAP.get(checkId);
  return fn ? fn(ctx) : undefined;
}
