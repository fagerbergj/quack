import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';

const HYDRATE_MARKER = '.quack-hydrated';
const SELF_PATH = fileURLToPath(import.meta.url);

const sha256File = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const entryExists = (path: string) => { try { lstatSync(path); return true; } catch { return false; } };
const inside = (root: string, target: string) => { const rel = relative(root, target); return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel); };
const VALID_PKG_NAME = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const SKIP_WORKSPACE_DIRS = new Set(['node_modules', '.git']);

function expandWorkspaceGlob(repoDir: string, base: string, dirs: Set<string>): boolean {
  if (base === '' || isAbsolute(base)) return false;
  const parent = resolve(repoDir, base);
  if ((parent !== repoDir && !inside(repoDir, parent)) || !existsSync(parent)) return true;
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (entry.isDirectory() && !SKIP_WORKSPACE_DIRS.has(entry.name)) {
      dirs.add(relative(repoDir, join(parent, entry.name)));
    }
  }
  return true;
}

function workspaceDirs(repoDir: string, patterns: unknown): string[] | undefined {
  const list = Array.isArray(patterns) ? patterns : Array.isArray((patterns as { packages?: unknown } | undefined)?.packages) ? (patterns as { packages: unknown[] }).packages : [];
  const dirs = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== 'string' || raw.startsWith('!')) continue;
    if (raw.endsWith('/*') && !raw.slice(0, -2).includes('*')) {
      if (!expandWorkspaceGlob(repoDir, raw.slice(0, -2), dirs)) return undefined;
    } else if (raw.includes('*')) {
      // Unsupported wildcard pattern (e.g. `packages/**` or `*`): bail out instead of linking stale source workspaces.
      return undefined;
    } else {
      const target = resolve(repoDir, raw);
      if (inside(repoDir, target) && existsSync(join(target, 'package.json'))) dirs.add(relative(repoDir, target));
    }
  }
  return [...dirs];
}

function discoverWorkspaces(repoDir: string): { byScope: Map<string, Map<string, string>>; unscoped: Map<string, string> } | undefined {
  const pkg = readJson(join(repoDir, 'package.json'));
  const relDirs = workspaceDirs(repoDir, pkg?.workspaces);
  if (!relDirs) return undefined;
  const byScope = new Map<string, Map<string, string>>();
  const unscoped = new Map<string, string>();
  for (const relDir of relDirs) {
    const sub = readJson(join(repoDir, relDir, 'package.json'));
    const name = typeof sub?.name === 'string' ? sub.name : '';
    if (!VALID_PKG_NAME.test(name)) continue;
    if (name.startsWith('@')) {
      const [scope, short] = name.split('/') as [string, string];
      const map = byScope.get(scope) ?? new Map<string, string>();
      if (!map.has(short)) map.set(short, relDir);
      byScope.set(scope, map);
    } else if (!unscoped.has(name)) {
      unscoped.set(name, relDir);
    }
  }
  return { byScope, unscoped };
}

function linkScopedWorkspaces(repoDir: string, repoNm: string, sourceNm: string, byScope: Map<string, Map<string, string>>) {
  for (const [scope, pkgs] of byScope) {
    const scopeDir = join(repoNm, scope);
    mkdirSync(scopeDir, { recursive: true });
    const sourceScope = join(sourceNm, scope);
    if (existsSync(sourceScope)) {
      for (const entry of readdirSync(sourceScope)) {
        if (!pkgs.has(entry)) symlinkSync(join(sourceScope, entry), join(scopeDir, entry));
      }
    }
    for (const [short, relDir] of pkgs) {
      symlinkSync(relative(scopeDir, join(repoDir, relDir)), join(scopeDir, short));
    }
  }
}

function buildSymlinkForest(
  absRepo: string,
  repoNm: string,
  sourceNm: string,
  byScope: Map<string, Map<string, string>>,
  unscoped: Map<string, string>,
  marker: string,
  lockHash: string,
): boolean {
  rmSync(repoNm, { recursive: true, force: true });
  try {
    mkdirSync(repoNm, { recursive: true });
    for (const entry of readdirSync(sourceNm)) {
      if (!byScope.has(entry) && !unscoped.has(entry)) symlinkSync(join(sourceNm, entry), join(repoNm, entry));
    }
    linkScopedWorkspaces(absRepo, repoNm, sourceNm, byScope);
    for (const [name, relDir] of unscoped) {
      symlinkSync(relative(repoNm, join(absRepo, relDir)), join(repoNm, name));
    }
    writeFileSync(marker, lockHash);
    return true;
  } catch {
    rmSync(repoNm, { recursive: true, force: true });
    return false;
  }
}

/** Symlinks repo/node_modules from sourceDir/node_modules when package-lock.json matches, pointing workspace packages to repoDir. */
export function hydrateNodeModules(repoDir: string, sourceDir: string): boolean {
  const absRepo = resolve(repoDir);
  const absSource = resolve(sourceDir);
  if (absRepo === absSource) return false;
  const repoNm = join(absRepo, 'node_modules');
  const marker = join(repoNm, HYDRATE_MARKER);
  const repoLock = join(absRepo, 'package-lock.json');
  const sourceLock = join(absSource, 'package-lock.json');
  const sourceNm = join(absSource, 'node_modules');

  const lockHash = existsSync(repoLock) && existsSync(sourceLock) && existsSync(sourceNm) ? sha256File(repoLock) : undefined;
  if (!lockHash || lockHash !== sha256File(sourceLock)) {
    if (existsSync(marker)) rmSync(repoNm, { recursive: true, force: true });
    return false;
  }
  // Never overwrite a manually installed node_modules tree (e.g. from npm ci).
  if (entryExists(repoNm) && !existsSync(marker)) return false;

  const discovered = discoverWorkspaces(absRepo);
  if (!discovered) {
    if (existsSync(marker)) rmSync(repoNm, { recursive: true, force: true });
    return false;
  }
  return buildSymlinkForest(absRepo, repoNm, sourceNm, discovered.byScope, discovered.unscoped, marker, lockHash);
}

/** Best-effort offline hydration inside a session workspace via api.env.exec so relative paths resolve in the session cwd. */
export async function hydrateInEnv(api: ToolExecutionApi, dir: string, sourceDir: string, ctx: Context): Promise<void> {
  if (!api.env) return;
  await api.env.exec(['node', SELF_PATH, dir, sourceDir], {}, ctx).catch(() => undefined);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SELF_PATH)) {
  const [, , repoArg, sourceArg] = process.argv;
  if (repoArg && sourceArg) hydrateNodeModules(repoArg, sourceArg);
}
