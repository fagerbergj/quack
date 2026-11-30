import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { BlobStore } from './blobs.ts';
import type { WorkspaceFixture } from './types.ts';

export type PreparedWorkspace = {
  /** Local directory for `QUACK_GITHUB_GIT_BASE_URL` so `git clone` runs 100% offline. */
  gitBaseUrl?: string;
  close: () => void;
};

/** Materializes a case's git bundle into a bare mirror inside `sessionDir` (mounted in containers) and writes seeded workspace files. */
export function prepareWorkspace(fixture: WorkspaceFixture | undefined, sessionDir: string, blobs: BlobStore): PreparedWorkspace {
  if (!fixture) return { close: () => {} };
  let mirrorRoot: string | undefined;
  if (fixture.gitBundleBlob && fixture.owner && fixture.repo) {
    const bundle = blobs.get(fixture.gitBundleBlob);
    if (!bundle) throw new Error(`missing git bundle blob ${fixture.gitBundleBlob}`);
    mirrorRoot = join(sessionDir, '.git-mirror');
    rmSync(mirrorRoot, { recursive: true, force: true });
    mkdirSync(mirrorRoot, { recursive: true });
    const bundleFile = join(mirrorRoot, 'source.bundle');
    writeFileSync(bundleFile, bundle);
    const bareDir = join(mirrorRoot, fixture.owner, `${fixture.repo}.git`);
    mkdirSync(dirname(bareDir), { recursive: true });
    execFileSync('git', ['clone', '--bare', '-q', bundleFile, bareDir], { stdio: 'pipe' });
    rmSync(bundleFile, { force: true });
  }
  if (fixture.seedFilesBlob) {
    const raw = blobs.getText(fixture.seedFilesBlob);
    if (!raw) throw new Error(`missing seed files blob ${fixture.seedFilesBlob}`);
    const files = JSON.parse(raw) as Record<string, string>;
    const wsRoot = resolve(join(sessionDir, 'workspace'));
    mkdirSync(wsRoot, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const dest = resolve(wsRoot, rel);
      const check = relative(wsRoot, dest);
      if (check.startsWith('..') || isAbsolute(check)) throw new Error(`seed file escapes workspace: ${rel}`);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, 'utf8');
    }
  }
  return {
    gitBaseUrl: mirrorRoot,
    close: () => { if (mirrorRoot) rmSync(mirrorRoot, { recursive: true, force: true }); },
  };
}
