import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { declaredEnv, deploymentEnv, resolveExtensions } from '@quack/session';
import { catalog, crossSession, declaredApps, deploymentExtensions, loadManifests, buildCatalog, manifests } from '../src/catalog.ts';

// The hard-coded catalog this one replaced: its entry names, per-extension env, and the workflow env table; app endpoints come primed, never declared.
const SLEEPER = ['QUACK_EXA_API_KEY'];
const WORKFLOW_ENV: Record<string, string[]> = {
  ...Object.fromEntries(['lineup', 'waivers', 'trade-finder', 'trade', 'trends', 'history', 'digest', 'retro'].map((w) => [`sleeper.${w}`, SLEEPER])),
  'remarkable.ingest': [],
};
const OLD_ENV: Record<string, string[] | ((config: unknown) => string[])> = {
  github: [],
  research: ['QUACK_EXA_API_KEY'],
  home: [],
  skills: ['QUACK_SKILLS_DIR'],
  workflows: (config) => WORKFLOW_ENV[(config as { workflow?: string })?.workflow ?? ''] ?? [],
};

const agentsDir = new URL('../../../agents/', import.meta.url);

test('the manifest-built catalog has the old entry names and deployment env', () => {
  assert.deepEqual(Object.keys(catalog).sort(), ['codemode', 'coding', 'contracts', 'delivery', 'github', 'google', 'home', 'judge', 'memory', 'mockups', 'remarkable', 'research', 'schedules', 'skills', 'sleeper', 'subagent', 'tool-search', 'workflows']);
  assert.equal(catalog.judge.configSource, 'current');
  assert.equal(catalog.coding.configSource, undefined);
  assert.deepEqual(deploymentEnv(deploymentExtensions), ['LANGFUSE_BASE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY']);
});

// Gates run in install order, so an agent whose judged work a later gate delivers must install the judge first.
test('every shipped agent that enables the judge installs it before the extensions that deliver what it judges', () => {
  const judged = readdirSync(agentsDir).filter((dir) => 'judge' in (JSON.parse(readFileSync(fileURLToPath(new URL(`${dir}/agent.json`, agentsDir)), 'utf8')).extensions ?? {}));
  assert.ok(judged.includes('reviewer') && judged.includes('contracts'), `judged agents: ${judged.join(', ')}`);
  for (const dir of judged) {
    // Selected with the judge last, so only the manifests' optional entries can put it first.
    const names = Object.keys(JSON.parse(readFileSync(fileURLToPath(new URL(`${dir}/agent.json`, agentsDir)), 'utf8')).extensions);
    const selected = [...names.filter((n) => n !== 'judge'), 'judge'];
    const order = resolveExtensions(selected, catalog).order;
    for (const feature of ['github', 'contracts', 'research', 'workflows'].filter((f) => order.includes(f))) assert.ok(order.indexOf('judge') < order.indexOf(feature), `${dir}: ${order.join(' -> ')}`);
  }
});

for (const dir of readdirSync(agentsDir)) {
  test(`${dir}: the manifest-built catalog declares the env a session reaches an app with`, () => {
    const extensions = JSON.parse(readFileSync(fileURLToPath(new URL(`${dir}/agent.json`, agentsDir)), 'utf8')).extensions ?? {};
    const expected = Object.entries(extensions).flatMap(([name, config]) => {
      const env = OLD_ENV[name];
      return typeof env === 'function' ? env(config) : env ?? [];
    });
    for (const name of Object.keys(extensions)) assert.ok(name in catalog, `${name} in catalog`);
    assert.deepEqual(declaredEnv(extensions, catalog), expected);
  });
}

test('every loaded manifest\'s actions reach the home extension, and a name two extensions declare is refused', async () => {
  const manifests = await loadManifests();
  assert.deepEqual(manifests.flatMap((m) => m.actions ?? []).map((a) => a.name).sort(), ['define_contract', 'design_mockup', 'research_question', 'review_pull_request', 'run_job']);
  const dup = { name: 'dup', actions: [{ name: 'run_job', summary: 's', params: {} as never, start: async () => ({ session: 'k', title: 't' }) }] };
  assert.throws(() => buildCatalog([...manifests, dup]), /action run_job is declared by two extensions/);
  const seen: string[][] = [];
  const probe = { name: 'probe', session: (_c: unknown, _w: unknown, actions: Array<{ name: string }>) => (seen.push(actions.map((a) => a.name)), []) };
  await buildCatalog([...manifests, probe]).catalog.probe({});
  assert.deepEqual(seen[0].sort(), ['define_contract', 'design_mockup', 'research_question', 'review_pull_request', 'run_job']);
});

test('the workflows entry refuses a vision model not declared with images: true', () => {
  const deployment = (images?: boolean) => ({ defaultModel: 'local/omni', providers: { local: { baseUrl: 'http://x/v1', models: { omni: { contextWindow: 8192, maxTokens: 512, ...(images && { images }) } } } } });
  const config = (modelId: string) => ({ visionModel: { provider: 'local', modelId } });
  const validate = catalog.workflows.validate!;
  assert.deepEqual(validate(config('omni'), deployment(true)), []);
  assert.match(validate(config('omni'), deployment())[0], /visionModel local\/omni must be configured .* images: true/);
  assert.match(validate(config('missing'), deployment(true))[0], /visionModel local\/missing/);
  assert.deepEqual(validate({ workflow: 'x' }, deployment()), []);
});

test('an agent declares the apps it selects by name or by workflow, every session gets the deployment ones, and home reaches the actionable ones', () => {
  assert.deepEqual([...declaredApps({ extensions: { coding: {}, github: {} } }, manifests)].sort(), ['capacity', 'github']);
  assert.deepEqual([...declaredApps({ extensions: { workflows: { workflow: 'sleeper.lineup' } } }, manifests)].sort(), ['capacity', 'sleeper'].sort());
  assert.deepEqual([...declaredApps({ extensions: { home: {} } }, manifests)].sort(), ['capacity', 'contracts', 'github', 'home', 'mockups', 'sleeper']);
  assert.deepEqual([...declaredApps(null, manifests)], ['capacity']);
  assert.equal(crossSession({ extensions: { home: {} } }), true);
  assert.equal(crossSession({ extensions: { coding: {} } }), false);
  // Unattended GitHub agents never receive personal service grants (google, home, memory, schedules, sleeper, remarkable).
  for (const name of ['reviewer', 'implementer']) {
    const def = JSON.parse(readFileSync(fileURLToPath(new URL(`${name}/agent.json`, agentsDir)), 'utf8'));
    const apps = declaredApps(def, manifests);
    for (const personal of ['google', 'home', 'memory', 'schedules', 'sleeper', 'remarkable']) {
      assert.equal(apps.has(personal), false, `${name} must not have grant for ${personal}`);
    }
  }
});

test('crossSession and declaredApps follow manifest declarations rather than hardcoded names or prefixes', () => {
  const app = () => ({ handle: async () => {} });
  const action = { name: 'do_thing', summary: 's', params: {} as never, start: async () => ({ session: 'k', title: 't' }) };
  const custom = [
    { name: 'hub', crossSession: true, app },
    { name: 'home', app },
    { name: 'tool', app, actions: [action] },
    { name: 'svc', app, workflows: { 'custom.job': { build: () => null, env: [] } } },
  ];
  assert.equal(crossSession({ extensions: { hub: {} } }, custom), true);
  assert.equal(crossSession({ extensions: { home: {} } }, custom), false);
  assert.deepEqual([...declaredApps({ extensions: { hub: {} } }, custom)].sort(), ['hub', 'tool']);
  assert.deepEqual([...declaredApps({ extensions: { home: {} } }, custom)], ['home']);
  assert.deepEqual([...declaredApps({ extensions: { workflows: { workflow: 'custom.job' } } }, custom)], ['svc']);
  assert.deepEqual([...declaredApps({ extensions: { workflows: { workflow: 'svc.unregistered' } } }, custom)], []);
});
