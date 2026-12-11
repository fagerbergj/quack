import { fileURLToPath } from 'node:url';
import { loadSkillsDir, skillsExtension, type ExtensionManifest } from '@quack/sdk';

const DEFAULT_SKILLS_DIR = fileURLToPath(new URL('../../../../skills', import.meta.url));

export const manifest: ExtensionManifest = {
  name: 'skills',
  env: ['QUACK_SKILLS_DIR'],
  session: () => {
    const dir = process.env.QUACK_SKILLS_DIR?.trim() || DEFAULT_SKILLS_DIR;
    return [skillsExtension(loadSkillsDir(dir))];
  },
};
