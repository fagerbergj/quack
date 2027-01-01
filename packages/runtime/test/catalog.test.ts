import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { declaredEnv, deploymentEnv, resolveExtensions } from '@quack/session';
import { catalog, crossSession, declaredApps, deploymentExtensions, loadManifests, loadManifestsFor, neededExtensionNames, buildCatalog, manifests } from '../src/catalog.ts';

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
  assert.deepEqual(Object.keys(catalog).sort(), ['automations', 'browser', 'codemode', 'coding', 'computer-use', 'contracts', 'delivery', 'doctor', 'github', 'google', 'home', 'homelab', 'judge', 'memory', 'mockups', 'news', 'remarkable', 'research', 'sentry', 'skills', 'sleeper', 'subagent', 'tool-search', 'workflows']);
  assert.equal(catalog.judge.configSource, 'current');
  assert.equal(catalog.workflows.configSource, 'current');
  assert.equal(catalog.coding.configSource, undefined);
  assert.deepEqual(deploymentEnv(deploymentExtensions), ['LANGFUSE_BASE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY']);
});

const shippedDefs = () => readdirSync(agentsDir).map((dir) => ({
  name: dir,
  def: JSON.parse(readFileSync(fileURLToPath(new URL(`${dir}/agent.json`, agentsDir)), 'utf8')) as Record<string, unknown>,
}));

// Gates run in install order, so an agent whose judged work a later gate delivers must install the judge first.
test('every shipped agent that enables the judge installs it before the extensions that deliver what it judges', () => {
  const judged = shippedDefs().filter(({ def }) => 'judge' in ((def.extensions as Record<string, unknown>) ?? {}));
  const names = judged.map((j) => j.name);
  assert.ok(names.includes('quack'), `judged agents: ${names.join(', ')}`);
  for (const { name, def } of judged) {
    // Selected with the judge last, so only the manifests' optional entries can put it first.
    const extNames = Object.keys(def.extensions as Record<string, unknown>);
    const selected = [...extNames.filter((n) => n !== 'judge'), 'judge'];
    const order = resolveExtensions(selected, catalog).order;
    for (const feature of ['github', 'contracts', 'research', 'workflows'].filter((f) => order.includes(f))) assert.ok(order.indexOf('judge') < order.indexOf(feature), `${name}: ${order.join(' -> ')}`);
  }
});

for (const { name, def } of shippedDefs()) {
  test(`${name}: the manifest-built catalog declares the env a session reaches an app with`, () => {
    const extensions = (def.extensions as Record<string, unknown>) ?? {};
    const expected = Object.entries(extensions).flatMap(([extName, config]) => {
      const env = OLD_ENV[extName];
      return typeof env === 'function' ? env(config) : env ?? [];
    });
    for (const extName of Object.keys(extensions)) assert.ok(extName in catalog, `${extName} in catalog`);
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
  // Filtering quack's extensions by manifest.trust === 'public' strips every personal service grant and disables crossSession.
  const quackDef = JSON.parse(readFileSync(fileURLToPath(new URL('quack/agent.json', agentsDir)), 'utf8')) as Record<string, unknown>;
  const pubNames = new Set(manifests.filter((m) => m.trust === 'public').map((m) => m.name));
  const publicDef = { ...quackDef, extensions: Object.fromEntries(Object.entries(quackDef.extensions as Record<string, unknown>).filter(([k]) => pubNames.has(k))) };
  const apps = declaredApps(publicDef, manifests);
  assert.equal(crossSession(publicDef, manifests), false, 'public-environment quack must never be crossSession');
  for (const personal of ['automations', 'computer-use', 'doctor', 'google', 'home', 'homelab', 'memory', 'news', 'sentry', 'sleeper', 'remarkable']) {
    assert.equal(apps.has(personal), false, `public-environment quack must not have grant for ${personal}`);
  }
  // Public planning sessions co-produce contract.spec and mockup.html, so both stay granted; their apps scope session calls to the caller.
  for (const coArtifact of ['contracts', 'mockups']) {
    assert.equal(apps.has(coArtifact), true, `public-environment quack must have grant for ${coArtifact}`);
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

test('loadManifestsFor imports only selected extensions, deployment extensions, transitive requires, and workflow/action contributors', async () => {
  const bySpec = new Map<string, { name: string; deployment?: boolean; session?: () => []; requires?: string[]; crossSession?: boolean; workflows?: Record<string, { build: () => null; env: string[] }>; actions?: Array<{ name: string; summary: string; params: never; start: () => Promise<{ session: string; title: string }> }> }>([
    ['./src/extensions/coding.ts', { name: 'coding', session: () => [] }],
    ['@quack/github', { name: 'github', session: () => [], actions: [{ name: 'review_pr', summary: 's', params: {} as never, start: async () => ({ session: 'k', title: 't' }) }] }],
    ['@quack/judge', { name: 'judge', session: () => [] }],
    ['@quack/browser', { name: 'browser', session: () => [] }],
    ['@quack/eval', { name: 'eval' }],
    ['@quack/workflows', { name: 'workflows', session: () => [] }],
    ['@quack/sleeper', { name: 'sleeper', session: () => [], workflows: { 'sleeper.lineup': { build: () => null, env: [] } } }],
    ['@quack/home', { name: 'home', session: () => [], crossSession: true }],
    ['@quack/custom-dep', { name: 'custom-dep', session: () => [] }],
    ['@quack/needs-dep', { name: 'needs-dep', session: () => [], requires: ['custom-dep'] }],
    ['@quack/capacity', { name: 'capacity', deployment: true, session: () => [] }],
    ['@quack/traces', { name: 'traces', deployment: true, session: () => [] }],
  ]);
  const list = [...bySpec.keys()];
  const tracked = () => {
    const imported: string[] = [];
    const importSpec = async (spec: string) => (imported.push(spec), bySpec.get(spec)! as never);
    return { imported, importSpec };
  };

  // Minimal agent loads only its 3 extensions + 2 deployment extensions, skipping browser/eval/sleeper/home/etc.
  const t1 = tracked();
  const m1 = await loadManifestsFor(['coding', 'github', 'judge'], { list, importSpec: t1.importSpec });
  assert.deepEqual(m1.map((m) => m.name), ['coding', 'github', 'judge', 'capacity', 'traces']);
  assert.equal(t1.imported.includes('@quack/browser'), false);
  assert.equal(t1.imported.includes('@quack/eval'), false);

  // Workflow binding automatically loads the contributing package (sleeper) without importing unrelated packages.
  const t2 = tracked();
  const m2 = await loadManifestsFor(['workflows'], { list, workflow: 'sleeper.lineup', importSpec: t2.importSpec });
  assert.deepEqual(m2.map((m) => m.name), ['workflows', 'sleeper', 'capacity', 'traces']);

  // Transitive `requires` and `peers` dependencies are loaded automatically so buildCatalog succeeds.
  const t3 = tracked();
  const m3 = await loadManifestsFor(['needs-dep'], { list, importSpec: t3.importSpec });
  assert.deepEqual(m3.map((m) => m.name), ['custom-dep', 'needs-dep', 'capacity', 'traces']);

  const peerList = [...list, '@quack/automations'];
  bySpec.set('@quack/automations', { name: 'automations', session: () => [] });
  bySpec.set('@quack/sleeper', { name: 'sleeper', session: () => [], peers: ['automations'], workflows: { 'sleeper.lineup': { build: () => null, env: [] } } } as never);
  const tPeer = tracked();
  const mPeer = await loadManifestsFor(['workflows'], { list: peerList, workflow: 'sleeper.lineup', importSpec: tPeer.importSpec });
  assert.deepEqual(mPeer.map((m) => m.name), ['workflows', 'sleeper', 'capacity', 'traces', 'automations']);
  assert.doesNotThrow(() => buildCatalog(mPeer));

  // Real runtime manifests: sleeper workflow loads its automations peer and builds a valid catalog without unrelated extensions.
  const realSleeper = await loadManifestsFor(['workflows'], { workflow: 'sleeper.lineup' });
  assert.ok(realSleeper.some((m) => m.name === 'sleeper'));
  assert.ok(realSleeper.some((m) => m.name === 'automations'));
  assert.equal(realSleeper.some((m) => m.name === 'browser'), false);
  assert.doesNotThrow(() => buildCatalog(realSleeper));

  // A cross-session extension (`home`) falls back to loading all specs so it receives every contributed action.
  const t4 = tracked();
  const m4 = await loadManifestsFor(['home'], { list, importSpec: t4.importSpec });
  assert.equal(m4.length, list.length);

  // neededExtensionNames merges pinned + current, lifts legacy judge hosts, and prefers current workflow.
  assert.deepEqual(
    neededExtensionNames(
      { extensions: { coding: {}, github: { maxRevisions: 2 }, workflows: { workflow: 'sleeper.old' } } },
      { extensions: { workflows: { workflow: 'sleeper.lineup' } } },
    ),
    { names: ['coding', 'github', 'workflows', 'judge'], workflow: 'sleeper.lineup' },
  );
});
