import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, mock, test } from 'node:test';
import { workflowBundles, type ExtensionManifest, type WorkflowBundle } from '@quack/sdk';
import { createDistributor, processDriver, sessionDirName } from '../src/index.ts';
import { pinnedAgentPath, sessionHost } from '../src/process-driver.ts';
import { rubricFrom } from '../src/rubrics.ts';

const cleanups: Array<() => void> = [];
after(() => cleanups.forEach((fn) => fn()));

const write = async (dir: string, def: object, prompt: string) => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'agent.json'), JSON.stringify(def));
  await writeFile(join(dir, 'prompt.md'), prompt);
};
const bundle = (version: number) => ({ name: 'reviewer', version, model: 'local/m', description: 'Reviews PRs.', prompt: 'prompt.md', extensions: { github: {} } });
const rubric = { criteria: [{ id: 'c', checks: [{ id: 'k', label: 'Names a file', weight: 'gate' }] }] };

const tmp = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quack-agents-'));
  cleanups.push(() => void rm(dir, { recursive: true, force: true }));
  return dir;
};

type AgentResponse = {
  name?: string;
  version?: number;
  prompt?: string;
  rubric?: unknown;
  versions: Array<{ version: number; status: string }>;
  agents: Array<{ name: string; status: string; [k: string]: unknown }>;
  workflows: Array<Record<string, unknown>>;
  definition: { retention: { idleDays?: number }; [k: string]: unknown };
};

// A distributor over `dataDir`, serving whatever `agentsDir` holds right now.
async function start(dataDir: string, agentsDir: string, workflows: readonly WorkflowBundle[] = []) {
  const driver = processDriver({ command: [], dataDir, agentsDir, workflows, rubricFor: (names) => (names.includes('github') ? rubric : undefined) });
  const server = createDistributor(driver, {}).listen(0);
  await new Promise((r) => server.once('listening', r));
  cleanups.push(() => server.close());
  const url = (path: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
  const get = async (path: string) => (await (await fetch(url(path))).json()) as AgentResponse;
  const post = (body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) => fetch(url('/agents/reviewer/promote'), { method: 'POST', headers, body: JSON.stringify(body) });
  return { get, post, url };
}

test('requests racing the boot copy all see the stored version', async () => {
  const [dataDir, agentsDir] = [await tmp(), join(await tmp(), 'agents')];
  await write(join(agentsDir, 'reviewer'), bundle(3), 'new prompt');
  const { get } = await start(dataDir, agentsDir);
  const seen = await Promise.all([get('/agents'), ...Array.from({ length: 8 }, () => get('/agents/reviewer'))]);
  for (const r of seen.slice(1)) assert.deepEqual([r.version, r.prompt, r.rubric], [3, 'new prompt', rubric]);
});

test('an agent reads at its current version with its rubric, or one a session pinned', async () => {
  const [dataDir, agentsDir] = [await tmp(), join(await tmp(), 'agents')];
  await write(join(agentsDir, 'reviewer'), bundle(3), 'new prompt');
  await write(join(dataDir, sessionDirName('old'), 'agent-def'), { name: 'reviewer', version: 2, status: 'promoted', prompt: 'prompt.md' }, 'old prompt');
  const { get, url } = await start(dataDir, agentsDir);
  assert.deepEqual((await get('/agents')).agents, [{ name: 'reviewer', version: 3, status: 'draft', model: 'local/m', description: 'Reviews PRs.' }]);
  const now = await get('/agents/reviewer');
  assert.deepEqual([now.version, now.prompt, now.rubric, now.versions], [3, 'new prompt', rubric, [{ version: 3, status: 'draft' }, { version: 2, status: 'promoted' }]]);
  const old = await get('/agents/reviewer?version=2');
  assert.deepEqual([old.version, old.prompt, old.rubric], [2, 'old prompt', undefined]);
  assert.equal((await fetch(url('/agents/reviewer?version=9'))).status, 404);
  assert.equal((await fetch(url('/agents/..%2Fx'))).status, 404);
});

test('a repo bundle with an unknown key is not offered or pinned, while a pinned snapshot of the same shape still reads', async () => {
  const [dataDir, agentsDir] = [await tmp(), join(await tmp(), 'agents')];
  const old = { name: 'reviewer', version: 2, status: 'retired', maxTurns: 80, prompt: 'prompt.md' };
  await write(join(agentsDir, 'reviewer'), { ...bundle(3), ...old, version: 3 }, 'new prompt');
  await write(join(dataDir, sessionDirName('old'), 'agent-def'), old, 'old prompt');
  const quiet = mock.method(console, 'error', () => {});
  try {
    const { get } = await start(dataDir, agentsDir);
    assert.deepEqual((await get('/agents')).agents, []);
    assert.match(String(quiet.mock.calls[0].arguments[0]), /unknown key maxTurns\n- status must be draft or promoted/);
    assert.deepEqual((await get('/agents/reviewer?version=2')).prompt, 'old prompt');
    assert.equal((await fetch(`${(await start(dataDir, agentsDir)).url('/agents/reviewer?version=3')}`)).status, 404);
  } finally {
    quiet.mock.restore();
  }
});

test('a version is kept when first loaded and stays readable after the agents dir moves on', async () => {
  const [dataDir, root] = [await tmp(), await tmp()];
  await write(join(root, 'a', 'reviewer'), bundle(3), 'prompt three');
  await (await start(dataDir, join(root, 'a'))).get('/agents');
  await write(join(root, 'b', 'reviewer'), bundle(4), 'prompt four');
  const { get } = await start(dataDir, join(root, 'b'));
  const v3 = await get('/agents/reviewer?version=3');
  assert.deepEqual([v3.prompt, v3.rubric, (await get('/agents/reviewer')).versions.map((v: { version: number }) => v.version)], ['prompt three', rubric, [4, 3]]);
});

test('promotion survives a restart on a fresh agents dir, and the agents dir is untouched', async () => {
  const [dataDir, root] = [await tmp(), await tmp()];
  await write(join(root, 'a', 'reviewer'), bundle(3), 'p');
  const first = await start(dataDir, join(root, 'a'));
  assert.equal((await first.post({ version: 3 }, {})).status, 415);
  assert.equal((await first.post({ version: 2 })).status, 409);
  assert.equal((await first.post({})).status, 400);
  assert.equal((await first.post({ version: 3 })).status, 200);
  assert.equal(JSON.parse(await readFile(join(root, 'a', 'reviewer', 'agent.json'), 'utf8')).status, undefined);
  await write(join(root, 'b', 'reviewer'), bundle(3), 'p');
  const second = await start(dataDir, join(root, 'b'));
  assert.equal((await second.get('/agents')).agents[0].status, 'promoted');
  assert.equal((await fetch(second.url('/agents/nope/promote'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"version":1}' })).status, 404);
});

test('an agent gets the rubric of the first selected extension whose eval adapter judges', () => {
  const manifest = (name: string, rubric?: unknown): ExtensionManifest => ({ name, evalAdapters: [{ kind: 'k', judge: rubric ? { rubric, declaration: {}, inputs: async () => ({}) } : undefined }] });
  const pick = rubricFrom([manifest('github', rubric), manifest('research')]);
  assert.deepEqual([pick(['coding', 'github']), pick(['research']), pick([])], [rubric, undefined, undefined]);
});

test('agent aliases resolve on bind, existing legacy sessions, GET /agents/<alias>, and retention without cluttering GET /agents', async () => {
  const [dataDir, agentsDir] = [await tmp(), join(await tmp(), 'agents')];
  const quackDef = { name: 'quack', version: 17, aliases: ['daily-briefing', 'mockups'], prompt: 'prompt.md', extensions: { home: {} }, retention: { idleDays: 30 } };
  await write(join(agentsDir, 'quack'), quackDef, 'unified prompt');
  await write(join(agentsDir, 'reviewer'), bundle(3), 'review prompt');

  const { get } = await start(dataDir, agentsDir);
  assert.deepEqual((await get('/agents')).agents.map((a: { name: string }) => a.name).sort(), ['quack', 'reviewer']);
  assert.equal((await get('/agents/daily-briefing')).name, 'quack');

  const launched: Array<{ key: string; agentPath?: string }> = [];
  const host = sessionHost({ dataDir, agentsDir }, async (spec) => {
    launched.push({ key: spec.key, agentPath: spec.agentPath });
    return { url: `http://127.0.0.1:9999/${spec.key}`, pid: 1, token: 't', stop: async () => {}, onExit: () => {} };
  });

  // Brand-new session started by alias binds to canonical `quack`.
  await host.ensure('briefing:new', 'daily-briefing');
  assert.equal(await host.agentOf('briefing:new'), 'quack');

  // Legacy session pinned on disk under retired name `daily-briefing` accepts `quack`, resolves retention, and refuses unrelated `reviewer`.
  const legacyDir = join(dataDir, sessionDirName('briefing:legacy'));
  await write(join(legacyDir, 'agent-def'), { name: 'daily-briefing', version: 1, prompt: 'prompt.md', extensions: {} }, 'old prompt');
  await writeFile(join(legacyDir, 'session-key'), 'briefing:legacy');
  await writeFile(join(legacyDir, 'agent'), 'daily-briefing');

  await host.ensure('briefing:legacy', 'quack');
  assert.equal((await host.pinned('briefing:legacy')).retention?.idleDays, 30);
  // Even after a legacy copy exists on disk under the retired name, unversioned GET /agents/<alias> resolves to canonical quack.
  assert.equal((await get('/agents/daily-briefing')).name, 'quack');
  assert.equal((await get('/agents/daily-briefing?version=1')).name, 'daily-briefing');
  await assert.rejects(() => host.ensure('briefing:legacy', 'reviewer'), /session runs agent daily-briefing, not reviewer/);
  assert.equal(launched.length, 2);
});

test('contributed workflows serve GET /workflows, stay out of GET /agents, bind directly or by legacy alias, and keep legacy sessions working', async () => {
  const [dataDir, agentsDir] = [await tmp(), join(await tmp(), 'agents')];
  await write(join(agentsDir, 'reviewer'), bundle(3), 'review prompt');
  const wfs = workflowBundles([{
    name: 'sleeper',
    workflows: {
      'sleeper.lineup': {
        build: () => ({}),
        env: [],
        spec: {
          prompt: 'Lineup workflow prompt.',
          description: 'Weekly start/sit lineup.',
          retention: { idleDays: 30 },
          aliases: ['sleeper-lineup'],
          extensions: { workflows: {}, subagent: {} },
        },
      },
    },
  }]);

  const { get } = await start(dataDir, agentsDir, wfs);
  assert.deepEqual((await get('/agents')).agents.map((a: { name: string }) => a.name), ['reviewer'], 'workflows do not clutter GET /agents');
  assert.deepEqual((await get('/workflows')).workflows, [{ name: 'sleeper.lineup', description: 'Weekly start/sit lineup.', retention: { idleDays: 30 }, aliases: ['sleeper-lineup'] }]);
  // Retention sweeps and session badges still read GET /agents/<workflow-or-alias>.
  assert.equal((await get('/agents/sleeper.lineup')).definition.retention.idleDays, 30);
  assert.equal((await get('/agents/sleeper-lineup')).name, 'sleeper.lineup');

  const launched: Array<{ key: string; agentPath?: string }> = [];
  const host = sessionHost({ dataDir, agentsDir, workflows: wfs }, async (spec) => {
    launched.push({ key: spec.key, agentPath: spec.agentPath });
    return { url: `http://127.0.0.1:9999/${spec.key}`, pid: 1, token: 't', stop: async () => {}, onExit: () => {} };
  });

  // New session bound directly by workflow id writes synthesized agent-def/agent.json + prompt.md.
  await host.ensure('sleeper:L1:9:lineup', 'sleeper.lineup');
  assert.equal(await host.agentOf('sleeper:L1:9:lineup'), 'sleeper.lineup');
  const pinnedDef = JSON.parse(await readFile(launched[0]!.agentPath!, 'utf8'));
  assert.equal(pinnedDef.extensions.workflows.workflow, 'sleeper.lineup');
  assert.equal(await readFile(join(dataDir, sessionDirName('sleeper:L1:9:lineup'), 'agent-def', 'prompt.md'), 'utf8'), 'Lineup workflow prompt.');

  // New session started via legacy alias binds to canonical workflow id.
  await host.ensure('sleeper:L1:10:lineup', 'sleeper-lineup');
  assert.equal(await host.agentOf('sleeper:L1:10:lineup'), 'sleeper.lineup');

  // Existing legacy session on disk under retired name `sleeper-lineup` reopens cleanly, accepts `sleeper.lineup`, and resolves retention.
  const legacyDir = join(dataDir, sessionDirName('sleeper:L1:8:lineup'));
  await write(join(legacyDir, 'agent-def'), { name: 'sleeper-lineup', version: 13, prompt: 'prompt.md', extensions: { workflows: { workflow: 'sleeper.lineup' } } }, 'old lineup prompt');
  await writeFile(join(legacyDir, 'session-key'), 'sleeper:L1:8:lineup');
  await writeFile(join(legacyDir, 'agent'), 'sleeper-lineup');

  await host.ensure('sleeper:L1:8:lineup', 'sleeper.lineup');
  assert.equal((await host.pinned('sleeper:L1:8:lineup')).retention?.idleDays, 30);
  await assert.rejects(() => host.ensure('sleeper:L1:8:lineup', 'reviewer'), /session runs agent sleeper-lineup, not reviewer/);

  // Distributor routes ?workflow= through sessionPath to the matching workflow bundle.
  const seenInvocations: Array<{ key: string; agent?: string }> = [];
  const fakeDriver = { ...host, ensure: async (k: string, a?: string) => (seenInvocations.push({ key: k, agent: a }), host.ensure(k, a)) };
  const dist = createDistributor(fakeDriver, {}).listen(0);
  await new Promise((r) => dist.once('listening', r));
  cleanups.push(() => dist.close());
  await fetch(`http://127.0.0.1:${(dist.address() as AddressInfo).port}/sessions/sleeper%3AL1%3A11%3Alineup/invocations?workflow=sleeper.lineup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: '{}', requestId: 'r1' }),
  }).catch(() => {});
  assert.deepEqual(seenInvocations, [{ key: 'sleeper:L1:11:lineup', agent: 'sleeper.lineup' }]);
  assert.equal(await host.agentOf('sleeper:L1:11:lineup'), 'sleeper.lineup');
});

test('agent profiles expose isolated bundles with aliases, inherited promotion, and distinct sameAgent boundaries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'quack-profiles-'));
  cleanups.push(() => void rm(root, { recursive: true, force: true }));
  const agentsDir = join(root, 'agents');
  const dataDir = join(root, 'data');
  await mkdir(join(agentsDir, 'quack'), { recursive: true });
  await writeFile(join(agentsDir, 'quack', 'prompt.md'), 'Interactive quack.');
  await writeFile(join(agentsDir, 'quack', 'agent.json'), JSON.stringify({
    name: 'quack',
    version: 2,
    status: 'draft',
    prompt: 'prompt.md',
    extensions: { home: {} },
    profiles: {
      reviewer: { aliases: ['reviewer'], retention: { idleDays: 14 }, extensions: { coding: {}, github: {} } },
      implementer: { aliases: ['implementer'], retention: { idleDays: 14 }, extensions: { coding: {}, github: { role: 'implementer' } } },
    },
  }));

  const host = sessionHost({ dataDir, agentsDir }, async () => ({
    url: 'http://127.0.0.1:1', token: 't', stop: async () => {}, onExit: () => {},
  }));

  // GET /agents lists only the top-level bundle with its profile names.
  const list = await host.agents();
  assert.equal(list.length, 1);
  assert.equal(list[0]!.name, 'quack');
  assert.deepEqual(list[0]!.profiles, ['quack.reviewer', 'quack.implementer']);

  // sameAgent equates alias <-> canonical profile, while keeping parent and sibling profiles distinct.
  assert.equal(await host.sameAgent('reviewer', 'quack.reviewer'), true);
  assert.equal(await host.sameAgent('quack', 'quack.reviewer'), false);
  assert.equal(await host.sameAgent('quack.reviewer', 'quack.implementer'), false);

  // Promoting parent promotes its profiles immediately.
  assert.equal((await host.agent('reviewer'))?.status, 'draft');
  await host.promote('quack', 2);
  const revView = await host.agent('reviewer');
  assert.equal(revView?.name, 'quack.reviewer');
  assert.equal(revView?.status, 'promoted');
  assert.equal(revView?.version, 2);

  // Binding by alias pins the isolated profile definition (no home extension, no parent prompt).
  await host.ensure('github:acme/widgets#7', 'reviewer');
  assert.equal(await host.agentOf('github:acme/widgets#7'), 'quack.reviewer');
  const pinnedDef = JSON.parse(await readFile(pinnedAgentPath(dataDir, 'github:acme/widgets#7'), 'utf8'));
  assert.equal(pinnedDef.name, 'quack.reviewer');
  assert.equal(pinnedDef.prompt, undefined);
  assert.deepEqual(Object.keys(pinnedDef.extensions).sort(), ['coding', 'github']);
  assert.deepEqual(await host.pinned('github:acme/widgets#7'), { version: 2, retention: { idleDays: 14 } });

  // A session bound to reviewer rejects a request for quack or implementer (must rebind explicitly).
  await assert.rejects(() => host.ensure('github:acme/widgets#7', 'quack'), /runs agent quack\.reviewer, not quack/);
  await assert.rejects(() => host.ensure('github:acme/widgets#7', 'implementer'), /runs agent quack\.reviewer, not implementer/);
  await host.rebind('github:acme/widgets#7', 'implementer');
  assert.equal(await host.agentOf('github:acme/widgets#7'), 'quack.implementer');
});

test('registry logs colliding profile/agent target names once and preserves top-level agent precedence', async () => {
  const [dataDir, agentsDir] = [await tmp(), join(await tmp(), 'agents')];
  await write(join(agentsDir, 'reviewer'), bundle(3), 'standalone reviewer');
  await write(join(agentsDir, 'quack'), {
    name: 'quack',
    version: 2,
    prompt: 'prompt.md',
    extensions: { home: {} },
    profiles: { reviewer: { aliases: ['reviewer'], extensions: { coding: {} } } },
  }, 'unified quack');

  const quiet = mock.method(console, 'error', () => {});
  try {
    const host = sessionHost({ dataDir, agentsDir }, async () => ({
      url: 'http://127.0.0.1:1', token: 't', stop: async () => {}, onExit: () => {},
    }));
    await host.agents();
    await host.agents();
    const dupLogs = quiet.mock.calls.map((c) => String(c.arguments[0])).filter((m) => m.includes('duplicate target "reviewer"'));
    assert.equal(dupLogs.length, 1, 'logs the collision once rather than spamming every registry call');
    // Top-level agent bundle keeps precedence over colliding profile alias.
    assert.equal((await host.agent('reviewer'))?.name, 'reviewer');
  } finally {
    quiet.mock.restore();
  }
});

test('public trust strips non-public MCP extensions at pin time and refuses public events targeting private sessions', async () => {
  const [dataDir, agentsDir] = [await tmp(), join(await tmp(), 'agents')];
  await write(join(agentsDir, 'quack'), {
    name: 'quack',
    version: 1,
    prompt: 'prompt.md',
    extensions: { coding: {}, github: {}, google: {}, home: {}, memory: {} },
  }, 'unified quack');
  await write(join(agentsDir, 'other'), {
    name: 'other',
    version: 1,
    prompt: 'prompt.md',
    extensions: { coding: {}, google: {}, memory: {} },
  }, 'other agent');

  const host = sessionHost({ dataDir, agentsDir, publicExtensions: new Set(['coding', 'github']) }, async () => ({
    url: 'http://127.0.0.1:1', token: 't', stop: async () => {}, onExit: () => {},
  }));

  await host.ensure('public:pr-1', 'quack', 'public');
  const pubPinned = JSON.parse(await readFile(pinnedAgentPath(dataDir, 'public:pr-1'), 'utf8'));
  assert.deepEqual(Object.keys(pubPinned.extensions).sort(), ['coding', 'github'], 'private MCPs are stripped from public sessions');

  // Monotonic trust: rebinding a public session to another agent preserves public filtering.
  await host.rebind('public:pr-1', 'other');
  const reboundPinned = JSON.parse(await readFile(pinnedAgentPath(dataDir, 'public:pr-1'), 'utf8'));
  assert.deepEqual(Object.keys(reboundPinned.extensions).sort(), ['coding'], 'rebind preserves public trust filter');
  // A later private/default call targeting the public session does not escalate it.
  await host.ensure('public:pr-1', 'other', 'private');
  const afterPrivateCall = JSON.parse(await readFile(pinnedAgentPath(dataDir, 'public:pr-1'), 'utf8'));
  assert.deepEqual(Object.keys(afterPrivateCall.extensions).sort(), ['coding']);

  await host.ensure('private:home', 'quack', 'private');
  const privPinned = JSON.parse(await readFile(pinnedAgentPath(dataDir, 'private:home'), 'utf8'));
  assert.deepEqual(Object.keys(privPinned.extensions).sort(), ['coding', 'github', 'google', 'home', 'memory']);

  await assert.rejects(() => host.ensure('private:home', 'quack', 'public'), /public event cannot target private session/);
});

test('pre-upgrade sessions recorded as quack.public without a trust file keep agent-current.json filtered', async () => {
  const [dataDir, agentsDir] = [await tmp(), join(await tmp(), 'agents')];
  await write(join(agentsDir, 'quack'), {
    name: 'quack',
    version: 2,
    aliases: ['quack.public'],
    prompt: 'prompt.md',
    extensions: { coding: {}, github: {}, google: {}, home: {}, memory: {} },
  }, 'unified quack');
  const dir = join(dataDir, sessionDirName('github:acme/widgets#1'));
  await mkdir(join(dir, 'agent-def'), { recursive: true });
  await writeFile(join(dir, 'agent'), 'quack.public');
  await writeFile(join(dir, 'agent-def', 'agent.json'), JSON.stringify({ name: 'quack.public', version: 1, prompt: 'prompt.md', extensions: { coding: {}, github: {} } }));

  const host = sessionHost({ dataDir, agentsDir, publicExtensions: new Set(['coding', 'github']) }, async () => ({
    url: 'http://127.0.0.1:1', token: 't', stop: async () => {}, onExit: () => {},
  }));
  await host.ensure('github:acme/widgets#1', 'quack', 'public');
  const current = JSON.parse(await readFile(join(dir, 'agent-current.json'), 'utf8'));
  assert.deepEqual(Object.keys(current.extensions).sort(), ['coding', 'github']);
});
