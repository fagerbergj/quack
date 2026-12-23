import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension } from '@earendil-works/pi-durable';
import { openSession } from '@quack/session';
import { checkoutTool, PullRequestDoc } from '../src/index.ts';
import { syncTree } from '../src/checkout.ts';
import { cleanup, fakeService, remotes, sh, tmp } from './fixtures.ts';

after(cleanup);

test('checks out the PR head with its base, records the PR, and is safe to call again', async () => {
  const { base, head } = await remotes();
  const serviceUrl = (await fakeService(head)).url;
  let result = '';
  const faux = fauxProvider({ models: [{ id: 'w' }] });
  const call = () => fauxAssistantMessage(fauxToolCall('checkout_pr', { repository: 'acme/widgets', number: 7 }), { stopReason: 'toolUse' });
  faux.setResponses([call(), call(), (c) => { result = JSON.stringify(c.messages.at(-1)); return fauxAssistantMessage('Checked out.'); }]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const tool = checkoutTool({ serviceUrl, serviceToken: 'svc', gitBaseUrl: base });
  const session = await openSession({ dir: await tmp(), models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [defineExtension({ name: 'gh', tools: [tool] })] } });

  const done = await session.submit('Review acme/widgets#7', 'co-1', true);
  assert.equal(done.status === 'done' && done.answer, 'Checked out.');
  assert.equal(sh(join(session.workspace, 'repo'), 'rev-parse', 'HEAD'), head);
  assert.match(sh(join(session.workspace, 'repo'), 'diff', 'origin/main...HEAD'), /-export const a = 1;\n\+export const a = 2;/);
  assert.match(result, /Fixes #3/);
  assert.match(result, /CI checks: ci=success/);
  assert.match(result, /Linked issue #3: a should be 2/);
  assert.match(result, /Comments stay at two lines/, 'conventions from AGENTS.md');
  const doc = await session.harness.snapshot(PullRequestDoc, session.root.id, BACKGROUND_CONTEXT);
  assert.equal(doc!.pr!.headSha, head);
  await session.close();
});

for (const state of ['closed', 'merged']) {
  test(`a ${state} PR ends at checkout_pr: no checkout, no record, nothing posted`, async () => {
    const { base, head } = await remotes();
    const service = await fakeService(head, { state });
    let result = '';
    const faux = fauxProvider({ models: [{ id: 'w' }] });
    faux.setResponses([fauxAssistantMessage(fauxToolCall('checkout_pr', { repository: 'acme/widgets', number: 7 }), { stopReason: 'toolUse' }), (c) => { result = JSON.stringify(c.messages.at(-1)); return fauxAssistantMessage('Nothing to do.'); }]);
    const models = createModels();
    models.setProvider(faux.provider);
    const m = faux.getModel();
    const tool = checkoutTool({ serviceUrl: service.url, serviceToken: 'svc', gitBaseUrl: base });
    const session = await openSession({ dir: await tmp(), models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [defineExtension({ name: 'gh', tools: [tool] })] } });

    await session.submit('Review acme/widgets#7', 'co-1', true);
    assert.match(result, /the pull request is closed; nothing to do/);
    assert.equal(existsSync(join(session.workspace, 'repo')), false, 'no clone');
    assert.equal((await session.harness.snapshot(PullRequestDoc, session.root.id, BACKGROUND_CONTEXT))?.pr ?? null, null);
    assert.equal(service.posted.length, 0);
    await session.close();
  });
}

test('a pinned base keeps the base branch\'s later history, merges and tags out of the clone', async () => {
  const { base, head } = await remotes();
  const bare = join(fileURLToPath(base), 'acme/widgets.git');
  const baseSha = sh(bare, 'rev-parse', 'main');
  const work = await tmp();
  sh(work, 'clone', '-q', '-b', 'main', bare, '.');
  sh(work, 'commit', '-q', '--allow-empty', '-m', 'later on main');
  sh(work, 'push', '-q', 'origin', 'HEAD:main');
  sh(bare, 'tag', 'v9', 'main');
  const later = sh(bare, 'rev-parse', 'main');
  sh(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const serviceUrl = (await fakeService(head, { baseSha })).url;
  const faux = fauxProvider({ models: [{ id: 'w' }] });
  faux.setResponses([fauxAssistantMessage(fauxToolCall('checkout_pr', { repository: 'acme/widgets', number: 7 }), { stopReason: 'toolUse' }), fauxAssistantMessage('Checked out.')]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const tool = checkoutTool({ serviceUrl, serviceToken: 'svc', gitBaseUrl: base });
  const session = await openSession({ dir: await tmp(), models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [defineExtension({ name: 'gh', tools: [tool] })] } });

  await session.submit('Review acme/widgets#7', 'co-1', true);
  const repo = join(session.workspace, 'repo');
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(sh(repo, 'rev-parse', 'origin/main'), baseSha);
  assert.equal(sh(repo, 'tag'), '');
  assert.equal(sh(repo, 'log', '--all', '--format=%H').includes(later), false, 'no ref in the clone reaches the later commit');
  assert.equal(sh(repo, 'remote'), '', 'pinned review checkout leaves no remote URL that could fetch later live commits');
  assert.match(sh(repo, 'diff', 'origin/main...HEAD'), /-export const a = 1;\n\+export const a = 2;/);
  const doc = await session.harness.snapshot(PullRequestDoc, session.root.id, BACKGROUND_CONTEXT);
  assert.equal(doc!.pr!.baseSha, baseSha);
  await session.close();
});

test('checking out the same head again returns the stored result with no fetch', async () => {
  const { base, head } = await remotes();
  const serviceUrl = (await fakeService(head)).url;
  const texts: string[] = [];
  const seen = (c: { messages: unknown[] }) => texts.push((c.messages.at(-1) as { content: Array<{ text: string }> }).content[0].text);
  const faux = fauxProvider({ models: [{ id: 'w' }] });
  const call = () => fauxAssistantMessage(fauxToolCall('checkout_pr', { repository: 'acme/widgets', number: 7 }), { stopReason: 'toolUse' });
  faux.setResponses([
    call(),
    // With the remote gone, a clone or fetch in the second call would fail it.
    (c) => { seen(c); rmSync(fileURLToPath(base), { recursive: true }); return call(); },
    (c) => { seen(c); return fauxAssistantMessage('done'); },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const extensions = [defineExtension({ name: 'gh', tools: [checkoutTool({ serviceUrl, serviceToken: 'svc', gitBaseUrl: base })] })];
  const session = await openSession({ dir: await tmp(), models, agent: { model: { provider: m.provider, modelId: m.id }, extensions } });
  await session.submit('Review acme/widgets#7', 'co-same', true);
  assert.equal(texts[1], texts[0]);
  await session.close();
});

test('the askpass helper answers git with a fresh token from the service', async () => {
  const serviceUrl = (await fakeService('x')).url;
  const askpass = fileURLToPath(new URL('../src/askpass.mjs', import.meta.url));
  const env = { ...process.env, QUACK_GITHUB_URL: serviceUrl, QUACK_GITHUB_TOKEN: 'svc', QUACK_GH_REMOTE: 'https://github.com/acme/widgets.git' };
  // Async: the fake service runs in this process, so a blocking spawn would deadlock against it.
  const run = async (prompt: string, extra = {}) => (await promisify(execFile)(askpass, [prompt], { env: { ...env, ...extra }, encoding: 'utf8' })).stdout.trim();
  assert.equal(await run("Username for 'https://github.com': "), 'x-access-token');
  assert.equal(await run("Password for 'https://x-access-token@github.com': "), 'ghs_from_service');
  await assert.rejects(run('Password: ', { QUACK_GITHUB_TOKEN: 'wrong' }));
});

test('syncTree strips origin on reused pinnedReadOnly sync and restores it on a subsequent non-pinned branch sync', async () => {
  const { base, head } = await remotes();
  const bare = join(fileURLToPath(base), 'acme/widgets.git');
  const baseSha = sh(bare, 'rev-parse', 'main');
  sh(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const dir = join(await tmp(), 'repo');
  const remote = `${base}/acme/widgets.git`;
  const config = { serviceUrl: (await fakeService(head)).url, serviceToken: 'svc', gitBaseUrl: base };
  const execFileAsync = promisify(execFile);
  const api = {
    env: {
      readTextFile: async (path: string) => (existsSync(path) ? { ok: true, value: '' } : { ok: false }),
      exec: async (argv: string[], opts: { env?: Record<string, string>; onOutput?: (t: string) => void }) => {
        try {
          const { stdout, stderr } = await execFileAsync(argv[0]!, argv.slice(1), { env: { ...process.env, ...opts.env } });
          opts.onOutput?.(stdout + stderr);
          return { ok: true, value: { exitCode: 0 } };
        } catch (e) {
          const err = e as { code?: number; stdout?: string; stderr?: string };
          opts.onOutput?.((err.stdout ?? '') + (err.stderr ?? ''));
          return { ok: true, value: { exitCode: err.code ?? 1 } };
        }
      },
    },
  } as never;
  const pr = { owner: 'acme', repo: 'widgets', number: 7, state: 'open' as const, title: 't', body: '', author: 'alice', url: '', baseRef: 'main', headRef: 'feat', headSha: head, checks: [], feedback: { reviews: [], comments: [] }, linkedIssues: [] };

  // 1) Initial non-pinned clone adds `origin`.
  await syncTree(api, dir, pr, config, remote, BACKGROUND_CONTEXT);
  assert.equal(sh(dir, 'remote'), 'origin');

  // 2) Reused pinned read-only sync strips `origin`.
  await syncTree(api, dir, { ...pr, baseSha }, config, remote, BACKGROUND_CONTEXT);
  assert.equal(sh(dir, 'remote'), '');

  // 3) Subsequent non-pinned branch sync restores `origin` and checks out the branch cleanly.
  await syncTree(api, dir, { ...pr, baseSha }, config, remote, BACKGROUND_CONTEXT, 'feat');
  assert.equal(sh(dir, 'remote'), 'origin');
  assert.equal(sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat');
  assert.equal(sh(dir, 'rev-parse', 'HEAD'), head);
});
