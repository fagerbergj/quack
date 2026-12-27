import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appEndpoint, primeSessionEndpoint, type ExtensionManifest } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { extensionProblems, validate } from '../src/validate.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const config = {
  defaultModel: 'local/m',
  providers: {
    local: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 1024 } } },
    clef: { baseUrl: 'http://127.0.0.1:1/v1', api: 'systemone', models: { clef: { contextWindow: 8192, maxTokens: 1024 } } },
  },
};
const noList = (async () => ({ ok: false })) as unknown as typeof fetch;
const agent = { name: 'a', version: 1, model: 'local/m', extensions: {} };

function layout(files: Record<string, unknown>) {
  const root = dirs.make('quack-validate-');
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return { config: join(root, 'deployment.json'), agentsDir: join(root, 'agents'), dataDir: join(root, 'data') };
}

const runValidate = (files: Record<string, unknown>, extra: Partial<Parameters<typeof validate>[0]> = {}) =>
  validate({ ...layout(files), fetch: noList, ...extra });

test('a pinned snapshot whose model left the deployment loads against its agent\'s current bundle', async () => {
  const gone = { ...agent, model: 'local/gone' };
  assert.deepEqual(await runValidate({ 'deployment.json': config, 'agents/a/agent.json': agent, 'data/s1/agent-def/agent.json': gone }, { workflows: [] }), { loaded: 2, failures: [] });
  assert.equal((await runValidate({ 'deployment.json': config, 'data/s1/agent-def/agent.json': gone }, { workflows: [] })).failures.length, 1, 'with no current bundle the pinned model is what runs');
});

test('a bundle parse error and a snapshot with an unknown extension fail with their paths', async () => {
  const r = await runValidate({ 'deployment.json': config, 'agents/bad/agent.json': '{', 'data/s1/agent-def/agent.json': { ...agent, extensions: { bogus: {} } }, 'data/s2/agent-def/agent.json': agent }, { workflows: [] });
  assert.equal(r.loaded, 1);
  assert.equal(r.failures.length, 2);
  assert.match(r.failures[0], /agents\/bad\/agent\.json/);
  assert.match(r.failures[1], /data\/s1\/agent-def\/agent\.json.*unknown extension bogus/s);
});

test('the validator holds a repo bundle to the bundle contract but loads an old-shaped pinned snapshot', async () => {
  const old = { ...agent, maxTurns: 80, status: 'retired', prompt: 'prompts/p.md' };
  const r = await runValidate({ 'deployment.json': config, 'agents/a/agent.json': old, 'agents/a/prompts/p.md': 'x', 'data/s1/agent-def/agent.json': old, 'data/s1/agent-def/prompts/p.md': 'x' }, { workflows: [] });
  assert.equal(r.loaded, 1);
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0], /agents\/a\/agent\.json.*unknown key maxTurns/s);
});

test('the repo agents load without their service env set', async () => {
  const agentsDir = fileURLToPath(new URL('../../../agents', import.meta.url));
  const r = await runValidate({ 'deployment.json': config }, { agentsDir });
  assert.deepEqual(r.failures, []);
  assert.equal(r.loaded, 10, '1 repo agent + 9 contributed workflow specs');
});

test('a placeholder session endpoint is primed, so the capacity gate is built', async () => {
  primeSessionEndpoint(undefined);
  assert.deepEqual((await runValidate({ 'deployment.json': config })).failures, []);
  assert.deepEqual(appEndpoint('capacity'), { url: 'http://placeholder/apps/capacity', token: 'placeholder' });
});

test('a defaultModel no provider can serve fails validation before any agent loads', async () => {
  await assert.rejects(runValidate({ 'deployment.json': { ...config, defaultModel: 'local/ghost' } }), /defaultModel: model local\/ghost is not configured/);
});

test('extension settings are checked by the settings check each extension publishes, and a name nothing mounts is refused', async () => {
  const check = (extensions: object) => runValidate({ 'deployment.json': { ...config, extensions } });
  const ok = { sleeper: { settings: { league: '1', owner: 'me' } }, automations: { settings: { retentionSweep: true } }, capacity: {} };
  assert.deepEqual((await check(ok)).failures, []);
  for (const [ext, pat] of [
    [{ sleeper: {} }, /extensions\.sleeper\.settings: league must be a non-empty string/],
    [{ automations: { settings: { retentionSwep: true } } }, /extensions\.automations\.settings: retentionSwep is not an automations setting/],
    [{ capacity: { settings: { x: 1 } } }, /extensions\.capacity\.settings: capacity takes no settings/],
    [{ ghost: {} }, /extensions\.ghost: no extension named ghost mounts an app/],
  ] as const) {
    await assert.rejects(check(ext), pat);
  }
});

test('a deployment file that still has a services section is rejected, naming the key', async () => {
  await assert.rejects(runValidate({ 'deployment.json': { ...config, services: { sleeper: { url: 'http://x' } } } }), /unknown top-level key services: it was renamed extensions/);
});

test('validate checks contributed workflow specs and resolves legacy workflow snapshots against them', async () => {
  const wfs = [{
    name: 'sleeper.lineup',
    prompt: 'Lineup prompt.',
    aliases: ['sleeper-lineup'],
    definition: {
      name: 'sleeper.lineup', version: 1, status: 'promoted', prompt: 'prompt.md',
      extensions: { workflows: { workflow: 'sleeper.lineup', decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 } } },
    },
  }];
  const legacySnap = { name: 'sleeper-lineup', version: 13, model: 'local/gone', prompt: 'prompt.md', extensions: { workflows: { workflow: 'sleeper.lineup' } } };
  const r = await runValidate({ 'deployment.json': config, 'data/s1/agent-def/agent.json': legacySnap, 'data/s1/agent-def/prompt.md': 'old' }, { workflows: wfs });
  assert.deepEqual(r.failures, []);
  assert.equal(r.loaded, 2, 'validates both the contributed workflow bundle and the legacy pinned snapshot');

  const badWf = [{ ...wfs[0]!, name: 'bad.wf', definition: { ...wfs[0]!.definition, name: 'bad.wf', extensions: { bogus: {} } } }];
  const bad = await runValidate({ 'deployment.json': config }, { workflows: badWf });
  assert.equal(bad.failures.length, 1);
  assert.match(bad.failures[0]!, /workflow:bad\.wf.*unknown extension bogus/s);
});

test('a legacy workflow snapshot carrying a retired visionModel follows its current workflow bundle', async () => {
  const retired = {
    name: 'remarkable-ingest', version: 4, model: 'local/gone', prompt: 'prompt.md',
    extensions: { workflows: { workflow: 'remarkable.ingest', visionModel: { provider: 'local', modelId: 'retired-vision' } }, subagent: {} },
  };
  const o = layout({ 'deployment.json': config, 'data/s1/agent-def/agent.json': retired, 'data/s1/agent-def/prompt.md': 'old' });
  assert.deepEqual((await validate({ ...o, fetch: noList })).failures, []);
  const orphan = await validate({ ...o, fetch: noList, workflows: [] });
  assert.equal(orphan.failures.length, 1);
  assert.match(orphan.failures[0]!, /workflows\.visionModel local\/retired-vision/);
});

test('validate resolves legacy pinned snapshots against agent aliases and checks skills and target collisions', async () => {
  const parent = {
    name: 'quack', version: 20, status: 'promoted', prompt: 'prompt.md',
    aliases: ['reviewer'],
    extensions: { coding: {}, skills: { only: ['research'], preload: ['research'] } },
  };
  const legacyReviewer = { name: 'reviewer', version: 10, model: 'local/gone', prompt: 'prompt.md', extensions: { coding: {} } };
  const r = await runValidate({
    'deployment.json': config,
    'agents/quack/agent.json': parent,
    'agents/quack/prompt.md': 'Generalist.',
    'data/s1/agent-def/agent.json': legacyReviewer,
    'data/s1/agent-def/prompt.md': 'Old reviewer.',
  }, { workflows: [] });
  assert.deepEqual(r.failures, []);
  assert.equal(r.loaded, 2, 'validates parent agent and the legacy pinned snapshot');

  const badSkill = { ...parent, extensions: { coding: {}, skills: { preload: ['nonexistent-skill'] } } };
  const skillRes = await runValidate({ 'deployment.json': config, 'agents/quack/agent.json': badSkill, 'agents/quack/prompt.md': 'x' }, { workflows: [] });
  assert.equal(skillRes.failures.length, 1);
  assert.match(skillRes.failures[0]!, /skills\.preload references unknown skill "nonexistent-skill"/);

  const dupRes = await runValidate({
    'deployment.json': config,
    'agents/quack/agent.json': parent,
    'agents/quack/prompt.md': 'x',
    'agents/reviewer/agent.json': { name: 'reviewer', version: 1, extensions: { coding: {} } },
  }, { workflows: [] });
  assert.equal(dupRes.failures.length, 1);
  assert.match(dupRes.failures[0]!, /duplicate target "reviewer"/);
});

test('extensionProblems ignores absent optional dependencies and unlisted extensions with missing dependencies', () => {
  const mk = (name: string, extra: Partial<ExtensionManifest> = {}): ExtensionManifest => ({ name, app: () => ({ handle: async () => {} }), ...extra });
  const list = [mk('healthy', { optional: ['missing-opt'] }), mk('unlisted', { peers: ['missing-peer'], requires: ['missing-req'] })];
  assert.deepEqual(extensionProblems({ healthy: {} }, list), []);
  assert.ok(extensionProblems({ unlisted: {} }, list).some((p) => p.includes('unlisted requires missing-req')));
});
