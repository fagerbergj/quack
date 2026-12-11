import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadAgent, parseDeployment } from '@quack/session';
import { catalog } from '../src/catalog.ts';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LiveDoc, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { Artifacts, latestSealed, loadSkillsDir, primeSessionEndpoint } from '@quack/sdk';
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

test('the shipped reviewer definition loads with its prompt, the GitHub tools, and tools-only web research', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/reviewer/agent.json', import.meta.url)), deployment, catalog);
  assert.match(agent.instructions!, /^You review one pull request/);
  const tools = agent.extensions!.flatMap((e) => (e.tools ?? []).map((t) => t.name));
  for (const name of ['checkout_pr', 'submit_review', 'web_search', 'web_fetch', 'read_source', 'bash', 'write']) assert.ok(tools.includes(name), `${name} in ${tools.join(', ')}`);
  assert.ok(!tools.includes('submit_report'), 'reviewer enables research in tools-only mode without submit_report');
});

test('the shipped researcher definition loads with the research tools and the report judge', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/researcher/agent.json', import.meta.url)), deployment, catalog);
  assert.match(agent.instructions!, /^You answer one question with a sourced report/);
  const tools = agent.extensions!.flatMap((e) => (e.tools ?? []).map((t) => t.name));
  for (const name of ['web_search', 'web_fetch', 'submit_report', 'write']) assert.ok(tools.includes(name), `${name} in ${tools.join(', ')}`);
});

test('the shipped sleeper-lineup definition loads its prompt and binds the lineup workflow', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/sleeper-lineup/agent.json', import.meta.url)), deployment, catalog);
  assert.match(agent.instructions!, /^You are the lineup analyst/);
  assert.ok(agent.extensions!.some((e) => e.name === 'quack.workflows' && (e as { dispatch?: unknown }).dispatch));
});

test('the shipped sleeper-trade-finder definition loads its prompt and binds its workflow', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/sleeper-trade-finder/agent.json', import.meta.url)), deployment, catalog);
  assert.match(agent.instructions!, /^You are the trade finder/);
  assert.ok(agent.extensions!.some((e) => e.name === 'quack.workflows' && (e as { dispatch?: unknown }).dispatch));
});

test('the shipped sleeper-history definition loads its prompt and binds the history workflow', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/sleeper-history/agent.json', import.meta.url)), deployment, catalog);
  assert.match(agent.instructions!, /^You are the history analyst/);
  assert.ok(agent.extensions!.some((e) => e.name === 'quack.workflows' && (e as { dispatch?: unknown }).dispatch));
});

test('the shipped sleeper-waivers definition loads its prompt and binds the waivers workflow', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/sleeper-waivers/agent.json', import.meta.url)), deployment, catalog);
  assert.match(agent.instructions!, /^You are the waiver scout/);
  assert.ok(agent.extensions!.some((e) => e.name === 'quack.workflows' && (e as { dispatch?: unknown }).dispatch));
});

test('the shipped sleeper-digest definition loads its prompt and binds the digest workflow', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/sleeper-digest/agent.json', import.meta.url)), deployment, catalog);
  assert.match(agent.instructions!, /^You are the league reporter/);
  assert.ok(agent.extensions!.some((e) => e.name === 'quack.workflows' && (e as { dispatch?: unknown }).dispatch));
});

test('the shipped sleeper-retro definition loads its prompt and binds the retro workflow', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/sleeper-retro/agent.json', import.meta.url)), deployment, catalog);
  assert.match(agent.instructions!, /^You are the league reporter/);
  assert.ok(agent.extensions!.some((e) => e.name === 'quack.workflows' && (e as { dispatch?: unknown }).dispatch));
});

test('the shipped sleeper-trends definition loads its prompt and binds the trends workflow', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/sleeper-trends/agent.json', import.meta.url)), deployment, catalog);
  assert.match(agent.instructions!, /^You are the daily fantasy scout/);
  assert.ok(agent.extensions!.some((e) => e.name === 'quack.workflows' && (e as { dispatch?: unknown }).dispatch));
});

test('a session process inherits the deployment-level Langfuse variables whatever its agent selects', () => {
  const host = { PATH: '/bin', LANGFUSE_BASE_URL: 'http://lf', LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' };
  const env = sessionEnv(fileURLToPath(new URL('../../../agents/reviewer/agent.json', import.meta.url)), host);
  assert.deepEqual(Object.keys(env).sort(), ['LANGFUSE_BASE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'PATH']);
});

const reviewer = fileURLToPath(new URL('../../../agents/reviewer/agent.json', import.meta.url));
const implementer = fileURLToPath(new URL('../../../agents/implementer/agent.json', import.meta.url));

test('a session process gets only its extensions\' declared env, the host defaults and the deployment file path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-env-'));
  writeFileSync(join(dir, 'deployment.json'), JSON.stringify(deployment));
  const host = { PATH: '/bin', HOME: '/h', QUACK_CONFIG: join(dir, 'deployment.json'), QUACK_EXA_API_KEY: 'exa', QUACK_ADMIN_TOKEN: 'admin', QUACK_OTHER_SECRET: 'l' };
  assert.deepEqual(Object.keys(sessionEnv(implementer, host)).sort(), ['HOME', 'PATH', 'QUACK_CONFIG']);
  assert.deepEqual(Object.keys(sessionEnv(reviewer, host)).sort(), ['HOME', 'PATH', 'QUACK_CONFIG', 'QUACK_EXA_API_KEY']);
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
    'artifact_schema', 'ask_design_question', 'ask_question',
    'calendar_create_event', 'calendar_delete_event', 'calendar_events', 'calendar_freebusy', 'calendar_list', 'calendar_update_event',
    'deliver_artifact', 'discard_draft', 'extract_contract', 'find_sessions', 'gmail_create_draft', 'gmail_list_labels', 'gmail_modify_labels', 'gmail_read', 'gmail_search', 'gmail_trash',
    'google_accounts', 'list_sessions', 'load_skill', 'propose_contract',
    'read_archive', 'read_guide', 'read_session', 'read_source', 'remarkable_ingest', 'remarkable_list', 'render_ui', 'reply_comment', 'run_again',
    'schedules_delete', 'schedules_list', 'schedules_upsert', 'search_artifacts', 'search_sessions', 'send_message',
    'sleeper_info', 'sleeper_run_job', 'sleeper_snapshots', 'start', 'stop_session', 'subagent', 'submit_contract', 'submit_mockup', 'submit_report', 'tool_search',
    'web_fetch', 'web_search',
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
  // Every tool declared by a shipped skill in skills/ must exist on the shipped quack bundle.
  const available = new Set(tools.map((t) => t.name));
  const skills = loadSkillsDir(fileURLToPath(new URL('../../../skills', import.meta.url)));
  assert.ok(skills.length >= 7, `expected at least 7 shipped skills, got ${skills.length}`);
  for (const skill of skills) {
    for (const toolName of skill.tools) assert.ok(available.has(toolName), `skill ${skill.name} references unknown tool ${toolName}`);
  }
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

test('the shipped daily-briefing definition loads with google and memory tools', async () => {
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/daily-briefing/agent.json', import.meta.url)), deployment, catalog);
  const names = agent.extensions!.flatMap((e) => (e.tools ?? [])).map((t) => t.name);
  assert.ok(names.includes('calendar_events') && names.includes('gmail_search') && names.includes('render_ui') && names.includes('search_sessions'));
});
