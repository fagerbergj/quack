import { fileURLToPath } from 'node:url';
import { loadSkillsDir, skillsExtension, type ExtensionManifest, type SkillsExtensionOptions } from '@quack/sdk';

const DEFAULT_SKILLS_DIR = fileURLToPath(new URL('../../../../skills', import.meta.url));
const KEYS = ['only', 'exclude', 'preload'] as const;
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

function parseOptions(config: unknown): SkillsExtensionOptions {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {};
  const raw = config as Record<string, unknown>;
  return {
    ...(isStrList(raw.only) && { only: raw.only }),
    ...(isStrList(raw.exclude) && { exclude: raw.exclude }),
    ...(isStrList(raw.preload) && { preload: raw.preload }),
  };
}

function validateConfig(config: unknown): string[] {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return ['skills config must be an object'];
  const raw = config as Record<string, unknown>;
  const problems = Object.keys(raw).filter((k) => !(KEYS as readonly string[]).includes(k)).map((k) => `skills.${k} is not a skills key`);
  for (const k of KEYS) if (raw[k] !== undefined && !isStrList(raw[k])) problems.push(`skills.${k} must be a list of skill names`);
  return problems;
}

export const manifest: ExtensionManifest = {
  name: 'skills',
  env: ['QUACK_SKILLS_DIR'],
  validate: validateConfig,
  session: (config) => {
    const dir = process.env.QUACK_SKILLS_DIR?.trim() || DEFAULT_SKILLS_DIR;
    return [skillsExtension(loadSkillsDir(dir), parseOptions(config))];
  },
};
