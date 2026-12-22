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

function workspaceDirs(repoDir: string, patterns: unknown): string[] {
  const list = Array.isArray(patterns) ? patterns : Array.isArray((patterns as { packages?: unknown } | undefined)?.packages) ? (patterns as { packages: unknown[] }).packages : [];
  const dirs: string[] = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || raw.startsWith('!')) continue;
    if (raw.endsWith('/*')) {
      const parent = resolve(repoDir, raw.slice(0, -2));
      if (!inside(repoDir, parent) || !existsSync(parent)) continue;
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.push(join(raw.slice(0, -2), entry.name));
      }
    } else {
      const target = resolve(repoDir, raw);
      if (inside(repoDir, target) && existsSync(join(target, 'package.json'))) dirs.push(raw);
    }
  }
  return dirs;
}

function discoverWorkspaces(repoDir: string): { byScope: Map<string, Array<[string, string]>>; unscoped: Map<string, string> } {
  const pkg = readJson(join(repoDir, 'package.json'));
  const byScope = new Map<string, Array<[string, string]>>();
  const unscoped = new Map<string, string>();
  for (const relDir of workspaceDirs(repoDir, pkg?.workspaces)) {
    const sub = readJson(join(repoDir, relDir, 'package.json'));
    const name = typeof sub?.name === 'string' ? sub.name : '';
    if (!VALID_PKG_NAME.test(name)) continue;
    if (name.startsWith('@')) {
      const [scope, short] = name.split('/') as [string, string];
      byScope.set(scope, [...(byScope.get(scope) ?? []), [short, relDir]]);
    } else {
      unscoped.set(name, relDir);
    }
  }
  return { byScope, unscoped };
}

function linkScopedWorkspaces(repoDir: string, repoNm: string, sourceNm: string, byScope: Map<string, Array<[string, string]>>) {
  for (const [scope, pkgs] of byScope) {
    const scopeDir = join(repoNm, scope);
    mkdirSync(scopeDir, { recursive: true });
    const localNames = new Set(pkgs.map(([short]) => short));
    const sourceScope = join(sourceNm, scope);
    if (existsSync(sourceScope)) {
      for (const entry of readdirSync(sourceScope)) {
        if (!localNames.has(entry)) symlinkSync(join(sourceScope, entry), join(scopeDir, entry));
      }
    }
    for (const [short, relDir] of pkgs) {
      symlinkSync(relative(scopeDir, join(repoDir, relDir)), join(scopeDir, short));
    }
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

  const matches = existsSync(repoLock) && existsSync(sourceLock) && existsSync(sourceNm) && sha256File(repoLock) === sha256File(sourceLock);
  if (!matches) {
    if (existsSync(marker)) rmSync(repoNm, { recursive: true, force: true });
    return false;
  }
  // Never overwrite a manually installed node_modules tree (e.g. from npm ci).
  if (entryExists(repoNm) && !existsSync(marker)) return false;

  const { byScope, unscoped } = discoverWorkspaces(absRepo);
  rmSync(repoNm, { recursive: true, force: true });
  mkdirSync(repoNm, { recursive: true });
  for (const entry of readdirSync(sourceNm)) {
    if (!byScope.has(entry) && !unscoped.has(entry)) symlinkSync(join(sourceNm, entry), join(repoNm, entry));
  }
  linkScopedWorkspaces(absRepo, repoNm, sourceNm, byScope);
  for (const [name, relDir] of unscoped) {
    symlinkSync(relative(repoNm, join(absRepo, relDir)), join(repoNm, name));
  }
  writeFileSync(marker, sha256File(repoLock));
  return true;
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
