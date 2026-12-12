import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentSpec, buildModels, loadAgent, openSession, parseDefinition, parseDeployment } from '@quack/session';
import { catalog, manifests } from '../src/catalog.ts';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LiveDoc, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { Artifacts, expandProfiles, latestSealed, loadSkillsDir, primeSessionEndpoint, resolveWorkflowBundle, workflowBundles } from '@quack/sdk';
import { capacityFromEnv } from '@quack/capacity';
import { sessionEnv } from '../src/session-env.ts';

const deployment = parseDeployment({
  defaultModel: 'local/qwen3.8-flash-next',
  providers: {
    local: { baseUrl: 'http://127.0.0.1:11436/v1', models: { 'qwen3.8-27b': { contextWindow: 262144, maxTokens: 16384 }, 'qwen3.8-flash-next': { images: true, contextWindow: 262144, maxTokens: 32768 } } },
    clef: { baseUrl: 'http://127.0.0.1:11436/upstream/clef/v1', api: 'systemone', models: { clef: { contextWindow: 8192 } } },
  },
});

// Extensions reach their apps through the distributor, so loading an agent needs the endpoint the runtime primes at boot.
beforeEach(() => primeSessionEndpoint({ url: 'http://127.0.0.1:8080', token: 'x' }));
afterEach(() => primeSessionEndpoint(undefined));

const quackBundle = () => JSON.parse(readFileSync(fileURLToPath(new URL('../../../agents/quack/agent.json', import.meta.url)), 'utf8')) as Record<string, unknown>;
const profileDef = (alias: string) => resolveWorkflowBundle(expandProfiles(quackBundle()), alias)!.definition;

test('the shipped reviewer and implementer profiles load isolated with preloaded skills, eager tools, and no parent prompt', async () => {
  const reviewer = await agentSpec(parseDefinition(profileDef('reviewer'), deployment, catalog), catalog);
  const revSections = reviewer.extensions!.flatMap((e) => (e.sections ?? []) as Array<{ key: string; render: () => string }>);
  assert.match(revSections.find((s) => s.key === 'skill_pr-review')!.render(), /^You review one pull request/);
  assert.ok(!revSections.some((s) => s.key === 'skills'), 'single preloaded skill omits Available skills index');
  const revTools = reviewer.extensions!.flatMap((e) => e.tools ?? []);
  const revNames = revTools.map((t) => t.name);
  for (const name of ['checkout_pr', 'submit_review', 'web_search', 'web_fetch', 'read_source', 'bash', 'write']) {
    assert.ok(revNames.includes(name), `${name} in ${revNames.join(', ')}`);
    assert.equal(revTools.find((t) => t.name === name)?.deferred, undefined, `${name} must be eager on reviewer profile`);
  }
  assert.ok(!revNames.includes('submit_report'), 'reviewer enables research in tools-only mode without submit_report');
  assert.ok(!revNames.includes('load_skill'), 'isolated profile with sole preloaded skill omits load_skill');
  for (const forbidden of ['gmail_search', 'start', 'read_session', 'schedules_list']) assert.ok(!revNames.includes(forbidden));

  const implementer = await agentSpec(parseDefinition(profileDef('implementer'), deployment, catalog), catalog);
  const impSections = implementer.extensions!.flatMap((e) => (e.sections ?? []) as Array<{ key: string; render: () => string }>);
  assert.match(impSections.find((s) => s.key === 'skill_implementer')!.render(), /^You make one change to a pull request/);
  const impTools = implementer.extensions!.flatMap((e) => e.tools ?? []);
  for (const name of ['checkout_task', 'deliver', 'submit_plan', 'deliver_artifact', 'bash', 'write']) {
    assert.ok(impTools.some((t) => t.name === name && t.deferred === undefined), `${name} must be eager on implementer profile`);
  }
  assert.ok(impTools.some((t) => t.name === 'load_skill'), 'implementer profile loads implementation-plan skill on demand');

  // Installing both isolated profiles into a real pi-durable session validates all extension section keys and tools.
  for (const spec of [reviewer, implementer]) {
    const dir = mkdtempSync(join(tmpdir(), 'quack-profile-open-'));
    try {
      const session = await openSession({ dir, models: buildModels(deployment), agent: spec });
      await session.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('contributed workflow specs load their prompts, bind their workflows, and keep legacy aliases', async () => {
  const bundles = workflowBundles(manifests);
  const expected: Array<[string, string, RegExp]> = [
    ['sleeper.lineup', 'sleeper-lineup', /^You are the lineup analyst/],
    ['sleeper.trade-finder', 'sleeper-trade-finder', /^You are the trade finder/],
    ['sleeper.history', 'sleeper-history', /^You are the history analyst/],
    ['sleeper.waivers', 'sleeper-waivers', /^You are the waiver scout/],
    ['sleeper.digest', 'sleeper-digest', /^You are the league reporter/],
    ['sleeper.retro', 'sleeper-retro', /^You are the league reporter/],
    ['sleeper.trends', 'sleeper-trends', /^You are the daily fantasy scout/],
    ['remarkable.ingest', 'remarkable-ingest', /^You transcribe one page/],
  ];
  for (const [id, alias, promptMatch] of expected) {
    const wf = resolveWorkflowBundle(bundles, alias);
    assert.ok(wf && wf.name === id, `expected alias ${alias} to resolve to ${id}`);
    assert.match(wf.prompt, promptMatch);
    const spec = await agentSpec(parseDefinition(wf.definition, deployment, catalog), catalog);
    assert.ok(spec.extensions!.some((e) => e.name === 'quack.workflows' && (e as { dispatch?: unknown }).dispatch), `${id} binds quack.workflows`);
  }
});

test('a session process inherits the deployment-level Langfuse variables whatever its agent selects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-lf-'));
  const reviewerFile = join(dir, 'reviewer.json');
  writeFileSync(reviewerFile, JSON.stringify(profileDef('reviewer')));
  const host = { PATH: '/bin', LANGFUSE_BASE_URL: 'http://lf', LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' };
  const env = sessionEnv(reviewerFile, host);
  assert.deepEqual(Object.keys(env).sort(), ['LANGFUSE_BASE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'PATH']);
});

test('a session process gets only its extensions\' declared env, the host defaults and the deployment file path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-env-'));
  const reviewerFile = join(dir, 'reviewer.json');
  const implementerFile = join(dir, 'implementer.json');
  writeFileSync(reviewerFile, JSON.stringify(profileDef('reviewer')));
  writeFileSync(implementerFile, JSON.stringify(profileDef('implementer')));
  writeFileSync(join(dir, 'deployment.json'), JSON.stringify(deployment));
  const host = { PATH: '/bin', HOME: '/h', QUACK_CONFIG: join(dir, 'deployment.json'), QUACK_EXA_API_KEY: 'exa', QUACK_ADMIN_TOKEN: 'admin', QUACK_OTHER_SECRET: 'l' };
  assert.deepEqual(Object.keys(sessionEnv(implementerFile, host)).sort(), ['HOME', 'PATH', 'QUACK_CONFIG']);
  assert.deepEqual(Object.keys(sessionEnv(reviewerFile, host)).sort(), ['HOME', 'PATH', 'QUACK_CONFIG', 'QUACK_EXA_API_KEY']);
});

test('the gate is on for a session that was handed the distributor and its launch credential, and off otherwise', () => {
  assert.equal(capacityFromEnv({}).length, 1);
  primeSessionEndpoint(undefined);
  assert.equal(capacityFromEnv({}).length, 0);
});

test('the shipped quack definition loads with the home tools, offering every extension\'s actions', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/quack/agent.json', import.meta.url)), deployment, catalog);
  assert.match(agent.instructions!, /^You are Quack, a generalist assistant/);
  const tools = agent.extensions!.flatMap((e) => (e.tools ?? []));
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'artifact_schema', 'ask_design_question', 'ask_question', 'bash',
    'calendar_create_event', 'calendar_delete_event', 'calendar_events', 'calendar_freebusy', 'calendar_list', 'calendar_update_event',
    'deliver_artifact', 'discard_draft', 'edit', 'extract_contract', 'find_sessions', 'gmail_create_draft', 'gmail_list_labels', 'gmail_modify_labels', 'gmail_read', 'gmail_search', 'gmail_trash',
    'google_accounts', 'list_sessions', 'load_skill', 'propose_contract',
    'read', 'read_archive', 'read_guide', 'read_session', 'read_source', 'remarkable_ingest', 'remarkable_list', 'render_ui', 'reply_comment', 'run_again',
    'schedules_delete', 'schedules_list', 'schedules_upsert', 'search_artifacts', 'search_sessions', 'send_message',
    'sleeper_info', 'sleeper_run_job', 'sleeper_snapshots', 'start', 'stop_session', 'subagent', 'submit_contract', 'submit_mockup', 'submit_report', 'tool_search',
    'web_fetch', 'web_search', 'write',
  ]);
  for (const name of ['review_pull_request', 'research_question', 'run_job']) assert.match(tools.find((t) => t.name === 'start')!.description, new RegExp(`- ${name}:`));
  // Service MCP and domain tools are deferred on quack so they load on demand via load_skill or tool_search.
  for (const name of [
    'gmail_search', 'gmail_trash', 'list_sessions', 'search_sessions', 'schedules_list', 'schedules_upsert',
    'sleeper_info', 'sleeper_run_job', 'remarkable_list', 'remarkable_ingest',
    'web_search', 'ask_design_question', 'ask_question', 'read_guide', 'extract_contract', 'submit_report', 'submit_mockup', 'submit_contract',
  ]) {
    assert.equal(tools.find((t) => t.name === name)?.deferred, true, `expected ${name} to be deferred on quack`);
  }
  assert.equal(tools.find((t) => t.name === 'tool_search')?.deferred, undefined);
  // Every tool declared by an interactive skill must exist on quack; excluded isolated skills stay off quack.
  const available = new Set(tools.map((t) => t.name));
  const skills = loadSkillsDir(fileURLToPath(new URL('../../../skills', import.meta.url)));
  const excluded = new Set(['implementer', 'implementation-plan', 'pr-review']);
  const interactive = skills.filter((s) => !excluded.has(s.name));
  assert.ok(interactive.length >= 7, `expected at least 7 interactive skills, got ${interactive.length}`);
  for (const skill of interactive) {
    for (const toolName of skill.tools) assert.ok(available.has(toolName), `skill ${skill.name} references unknown tool ${toolName}`);
  }
  const skillIndex = agent.extensions!.flatMap((e) => (e.sections ?? []) as Array<{ key: string; render: () => string }>).find((s) => s.key === 'skills')!.render();
  assert.doesNotMatch(skillIndex, /\b(?:pr-review|implementer|implementation-plan):/);
  // Confirm `delivery` on the shipped quack bundle lists every registered artifact kind and seals a2ui.surface.
  const schemaTool = tools.find((t) => t.name === 'artifact_schema')!;
  const listRes = await schemaTool.execute({} as never, {} as never, BACKGROUND_CONTEXT);
  for (const k of ['a2ui.surface', 'mockup.html', 'contract.spec', 'research.report']) {
    assert.match(JSON.stringify(listRes.output), new RegExp(k));
  }
  const schemaRes = await schemaTool.execute({ type: 'a2ui.surface' } as never, {} as never, BACKGROUND_CONTEXT);
  assert.equal(schemaRes.isError, undefined);
  assert.match(JSON.stringify(schemaRes.output), /EmailRow/);
  const deliverTool = tools.find((t) => t.name === 'deliver_artifact')!;
  const doc = { kinds: {} as Record<string, { versions: Array<{ kind: string; version: number; hash: string; content: string; sealedAt: number; verdict: null; summary?: string }> }> };
  const memo = new Map<string, unknown>();
  const deliverApi = {
    conversationId: ROOT_CONVERSATION_ID,
    now: () => 0,
    snapshot: async (token: unknown) => (token === LiveDoc ? { run: { inputs: ['in-1'] } } : token === Artifacts ? structuredClone(doc) : undefined),
    commit: async (change: (tx: unknown) => unknown) => change({ doc: async () => doc }),
    memo: async (key: string, ...rest: unknown[]) => {
      if (rest.length === 2 && !memo.has(key)) memo.set(key, rest[0]);
      return memo.get(key);
    },
  };
  const deliverRes = await deliverTool.execute({ type: 'a2ui.surface', content: { title: 'Morning', components: [{ id: 'root', component: 'Text', text: 'Ready' }] } } as never, deliverApi as never, BACKGROUND_CONTEXT);
  assert.equal(deliverRes.isError, undefined);
  assert.equal(latestSealed(doc, 'a2ui.surface')?.summary, 'Morning');
});

test('agents/quack without home loads cleanly with no primed session listener while home still refuses unprimed launches', async () => {
  primeSessionEndpoint(undefined);
  await assert.rejects(() => loadAgent(fileURLToPath(new URL('../../../agents/quack/agent.json', import.meta.url)), deployment, catalog), /home app/);
  const dir = mkdtempSync(join(tmpdir(), 'quack-eval-bundle-'));
  const raw = JSON.parse(readFileSync(fileURLToPath(new URL('../../../agents/quack/agent.json', import.meta.url)), 'utf8'));
  delete raw.extensions.home;
  writeFileSync(join(dir, 'agent.json'), JSON.stringify(raw));
  writeFileSync(join(dir, 'prompt.md'), 'Generalist.');
  const agent = await loadAgent(join(dir, 'agent.json'), deployment, catalog);
  const names = agent.extensions!.flatMap((e) => (e.tools ?? []).map((t) => t.name));
  assert.ok(names.includes('load_skill') && names.includes('web_search') && names.includes('deliver_artifact'));
});
