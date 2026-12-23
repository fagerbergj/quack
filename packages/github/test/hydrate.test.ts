import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension } from '@earendil-works/pi-durable';
import { openSession } from '@quack/session';
import { hydrateNodeModules } from '../src/hydrate.ts';
import { checkoutTool } from '../src/index.ts';
import { cleanup, fakeService, sh, tmp } from './fixtures.ts';

after(cleanup);

function makeFakeApp(root: string, lockContent: string) {
  mkdirSync(join(root, 'node_modules/fake-dep'), { recursive: true });
  mkdirSync(join(root, 'node_modules/@acme/ext-dep'), { recursive: true });
  mkdirSync(join(root, 'node_modules/@acme/local-pkg'), { recursive: true });
  mkdirSync(join(root, 'packages/local-pkg'), { recursive: true });
  writeFileSync(join(root, 'package-lock.json'), lockContent);
  writeFileSync(join(root, 'node_modules/fake-dep/package.json'), JSON.stringify({ name: 'fake-dep', type: 'module', exports: './index.js' }));
  writeFileSync(join(root, 'node_modules/fake-dep/index.js'), 'export const dep = "from-app";\n');
  writeFileSync(join(root, 'node_modules/@acme/ext-dep/package.json'), JSON.stringify({ name: '@acme/ext-dep', type: 'module', exports: './index.js' }));
  writeFileSync(join(root, 'node_modules/@acme/ext-dep/index.js'), 'export const ext = "from-app-scope";\n');
  writeFileSync(join(root, 'packages/local-pkg/package.json'), JSON.stringify({ name: '@acme/local-pkg', type: 'module', exports: './index.js' }));
  writeFileSync(join(root, 'packages/local-pkg/index.js'), 'export const who = "stale-app-pkg";\n');
  symlinkSync('../../packages/local-pkg', join(root, 'node_modules/@acme/local-pkg-link'));
}

function makeFakeRepo(root: string, lockContent: string, localVal = 'from-pr-repo') {
  mkdirSync(join(root, 'packages/local-pkg'), { recursive: true });
  mkdirSync(join(root, 'packages/unscoped-pkg'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fake', private: true, type: 'module', workspaces: ['packages/*'] }));
  writeFileSync(join(root, 'package-lock.json'), lockContent);
  writeFileSync(join(root, 'packages/local-pkg/package.json'), JSON.stringify({ name: '@acme/local-pkg', type: 'module', exports: './index.js' }));
  writeFileSync(join(root, 'packages/local-pkg/index.js'), `export const who = ${JSON.stringify(localVal)};\n`);
  writeFileSync(join(root, 'packages/unscoped-pkg/package.json'), JSON.stringify({ name: 'unscoped-pkg', type: 'module', exports: './index.js' }));
  writeFileSync(join(root, 'packages/unscoped-pkg/index.js'), 'export const u = "unscoped-local";\n');
}

test('hydrateNodeModules links third-party deps from source and workspace packages to the checked-out repo', async () => {
  const lock = JSON.stringify({ name: 'fake', lockfileVersion: 3, packages: {} });
  const appDir = await tmp();
  const repoDir = await tmp();
  makeFakeApp(appDir, lock);
  makeFakeRepo(repoDir, lock, 'from-pr-repo');

  assert.equal(hydrateNodeModules(repoDir, appDir), true);
  assert.equal(existsSync(join(repoDir, 'node_modules/.quack-hydrated')), true);
  assert.equal(realpathSync(join(repoDir, 'node_modules/fake-dep')), realpathSync(join(appDir, 'node_modules/fake-dep')));
  assert.equal(realpathSync(join(repoDir, 'node_modules/@acme/ext-dep')), realpathSync(join(appDir, 'node_modules/@acme/ext-dep')));
  assert.equal(realpathSync(join(repoDir, 'node_modules/@acme/local-pkg')), realpathSync(join(repoDir, 'packages/local-pkg')));
  assert.equal(realpathSync(join(repoDir, 'node_modules/unscoped-pkg')), realpathSync(join(repoDir, 'packages/unscoped-pkg')));

  const out = execFileSync(
    'node',
    ['-e', 'import("fake-dep").then(async d => { const e = await import("@acme/ext-dep"); const l = await import("@acme/local-pkg"); const u = await import("unscoped-pkg"); console.log(JSON.stringify([d.dep, e.ext, l.who, u.u])); })'],
    { cwd: repoDir, encoding: 'utf8' },
  ).trim();
  assert.deepEqual(JSON.parse(out), ['from-app', 'from-app-scope', 'from-pr-repo', 'unscoped-local']);
});

test('hydrateNodeModules removes stale hydrated node_modules on lockfile mismatch and preserves manual node_modules', async () => {
  const lockV1 = JSON.stringify({ name: 'fake', lockfileVersion: 3, v: 1 });
  const lockV2 = JSON.stringify({ name: 'fake', lockfileVersion: 3, v: 2 });
  const appDir = await tmp();
  const repoDir = await tmp();
  makeFakeApp(appDir, lockV1);
  makeFakeRepo(repoDir, lockV1);

  assert.equal(hydrateNodeModules(repoDir, appDir), true);
  assert.equal(existsSync(join(repoDir, 'node_modules')), true);

  // Lockfile changed (e.g. Dependabot bump): stale hydrated tree must be cleaned up.
  writeFileSync(join(repoDir, 'package-lock.json'), lockV2);
  assert.equal(hydrateNodeModules(repoDir, appDir), false);
  assert.equal(existsSync(join(repoDir, 'node_modules')), false);

  // Manual node_modules (without marker) must never be deleted or overwritten.
  mkdirSync(join(repoDir, 'node_modules/custom'), { recursive: true });
  writeFileSync(join(repoDir, 'node_modules/custom/keep.txt'), 'keep');
  assert.equal(hydrateNodeModules(repoDir, appDir), false);
  assert.equal(existsSync(join(repoDir, 'node_modules/custom/keep.txt')), true);

  // Even if lockfiles match again, manual node_modules stays untouched.
  writeFileSync(join(repoDir, 'package-lock.json'), lockV1);
  assert.equal(hydrateNodeModules(repoDir, appDir), false);
  assert.equal(existsSync(join(repoDir, 'node_modules/custom/keep.txt')), true);
});

test('hydrateNodeModules is a no-op for non-Node repos without package-lock.json', async () => {
  const appDir = await tmp();
  const repoDir = await tmp();
  makeFakeApp(appDir, '{}');
  writeFileSync(join(repoDir, 'go.mod'), 'module example.com/app\n');

  assert.equal(hydrateNodeModules(repoDir, appDir), false);
  assert.equal(existsSync(join(repoDir, 'node_modules')), false);
});

test('hydrateNodeModules ignores workspace patterns and package names that escape repoDir', async () => {
  const lock = JSON.stringify({ name: 'fake', lockfileVersion: 3 });
  const appDir = await tmp();
  const repoDir = await tmp();
  makeFakeApp(appDir, lock);
  mkdirSync(join(repoDir, 'packages/bad'), { recursive: true });
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'fake', workspaces: ['../*', 'packages/*'] }));
  writeFileSync(join(repoDir, 'package-lock.json'), lock);
  writeFileSync(join(repoDir, 'packages/bad/package.json'), JSON.stringify({ name: '../escape' }));

  assert.equal(hydrateNodeModules(repoDir, appDir), true);
  assert.equal(existsSync(join(repoDir, 'node_modules/escape')), false);
});

test('hydrateNodeModules dedupes overlapping workspace patterns and bails out on unsupported globs', async () => {
  const lock = JSON.stringify({ name: 'fake', lockfileVersion: 3 });
  const appDir = await tmp();
  const repoDir = await tmp();
  makeFakeApp(appDir, lock);
  makeFakeRepo(repoDir, lock, 'deduped-local');
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'fake', workspaces: ['packages/*', 'packages/local-pkg', 'packages/unscoped-pkg'] }));

  assert.equal(hydrateNodeModules(repoDir, appDir), true);
  assert.equal(realpathSync(join(repoDir, 'node_modules/@acme/local-pkg')), realpathSync(join(repoDir, 'packages/local-pkg')));

  // Unsupported deep glob must bail out cleanly (removing stale hydrated dir) instead of silently linking stale source workspaces.
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'fake', workspaces: ['packages/**'] }));
  assert.equal(hydrateNodeModules(repoDir, appDir), false);
  assert.equal(existsSync(join(repoDir, 'node_modules')), false);

  // Absolute root wildcard `/*` must bail out; relative `./*` expands top-level workspace directories cleanly.
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'fake', workspaces: ['/*'] }));
  assert.equal(hydrateNodeModules(repoDir, appDir), false);

  mkdirSync(join(repoDir, 'top-pkg'), { recursive: true });
  writeFileSync(join(repoDir, 'top-pkg/package.json'), JSON.stringify({ name: 'top-pkg' }));
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  writeFileSync(join(repoDir, '.git/package.json'), JSON.stringify({ name: 'fake-git-pkg' }));
  mkdirSync(join(repoDir, 'node_modules'), { recursive: true });
  writeFileSync(join(repoDir, 'node_modules/.quack-hydrated'), 'stale');
  writeFileSync(join(repoDir, 'node_modules/package.json'), JSON.stringify({ name: 'fake-nm-pkg' }));
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'fake', workspaces: ['./*'] }));
  assert.equal(hydrateNodeModules(repoDir, appDir), true);
  assert.equal(realpathSync(join(repoDir, 'node_modules/top-pkg')), realpathSync(join(repoDir, 'top-pkg')));
  assert.equal(existsSync(join(repoDir, 'node_modules/fake-git-pkg')), false);
  assert.equal(existsSync(join(repoDir, 'node_modules/fake-nm-pkg')), false);
});

test('checkout_pr hydrates repo/node_modules from hydrateFrom while keeping git status clean', async () => {
  const lock = JSON.stringify({ name: 'fake', lockfileVersion: 3, packages: {} });
  const appDir = await tmp();
  makeFakeApp(appDir, lock);

  // Create a bare remote repo with matching package-lock.json and .gitignore.
  const base = await tmp();
  const bare = join(base, 'acme/quack.git');
  mkdirSync(bare, { recursive: true });
  sh(bare, 'init', '-q', '--bare', '-b', 'main');
  const work = await tmp();
  sh(work, 'clone', '-q', bare, '.');
  sh(work, 'config', 'user.email', 'test@example.com');
  sh(work, 'config', 'user.name', 'Test');
  writeFileSync(join(work, '.gitignore'), 'node_modules/\n');
  makeFakeRepo(work, lock, 'from-base');
  sh(work, 'add', '.');
  sh(work, 'commit', '-q', '-m', 'base');
  sh(work, 'push', '-q', 'origin', 'HEAD:main');
  sh(work, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(work, 'packages/local-pkg/index.js'), 'export const who = "from-pr-branch";\n');
  sh(work, 'commit', '-q', '-am', 'pr change');
  sh(work, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
  const head = sh(work, 'rev-parse', 'HEAD');

  const serviceUrl = (await fakeService(head, { owner: 'acme', repo: 'quack' })).url;
  const faux = fauxProvider({ models: [{ id: 'w' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('checkout_pr', { repository: 'acme/quack', number: 7 }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Checked out.'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const tool = checkoutTool({ serviceUrl, serviceToken: 'svc', gitBaseUrl: `file://${base}`, hydrateFrom: appDir });
  const session = await openSession({ dir: await tmp(), models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [defineExtension({ name: 'gh', tools: [tool] })] } });

  await session.submit('Review acme/quack#7', 'co-hyd', true);
  const checkedOut = join(session.workspace, 'repo');
  assert.equal(existsSync(join(checkedOut, 'node_modules/.quack-hydrated')), true);
  assert.equal(sh(checkedOut, 'status', '--porcelain'), '', 'hydrated node_modules must stay gitignored');
  const val = execFileSync('node', ['-e', 'import("@acme/local-pkg").then(m => console.log(m.who))'], { cwd: checkedOut, encoding: 'utf8' }).trim();
  assert.equal(val, 'from-pr-branch');
  await session.close();
});
