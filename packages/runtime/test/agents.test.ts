import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentSpec, buildModels, loadAgent, openSession, parseDefinition, parseDeployment } from '@quack/session';
import { catalog, manifests } from '../src/catalog.ts';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LiveDoc, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { Artifacts, latestSealed, loadSkillsDir, primeSessionEndpoint, resolveWorkflowBundle, workflowBundles } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { capacityFromEnv } from '@quack/capacity';
import { sessionEnv } from '../src/session-env.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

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

const quackDir = fileURLToPath(new URL('../../../agents/quack', import.meta.url));
const quackFile = join(quackDir, 'agent.json');
const quackBundle = () => JSON.parse(readFileSync(quackFile, 'utf8')) as Record<string, unknown>;
const publicExtensions = new Set(manifests.filter((m) => m.trust === 'public').map((m) => m.name));
const publicQuackDef = () => {
  const def = quackBundle();
  return { ...def, extensions: Object.fromEntries(Object.entries(def.extensions as Record<string, unknown>).filter(([k]) => publicExtensions.has(k))) };
};

test('the single shipped quack bundle runs in public trust environment with zero private tools and resolves all legacy aliases', async () => {
  const def = quackBundle();
  assert.equal(def.profiles, undefined, 'no specialized agent profiles');
  const aliases = def.aliases as string[];
  for (const alias of ['public', 'private', 'reviewer', 'implementer', 'quack.public', 'quack.private', 'quack.reviewer', 'quack.implementer']) {
    assert.ok(aliases.includes(alias), `quack alias ${alias}`);
  }
  const pub = await agentSpec(parseDefinition(publicQuackDef(), deployment, catalog), catalog);
  const pubNames = pub.extensions!.flatMap((e) => (e.tools ?? []).map((t) => t.name));
  // Public planning sessions co-produce contract.spec and mockup.html, so the contracts and mockups tools mount publicly (deferred).
  for (const name of [
    'checkout_pr', 'submit_review', 'checkout_task', 'deliver', 'submit_plan', 'deliver_artifact', 'load_skill', 'web_search', 'web_fetch', 'read_source', 'bash', 'write',
    'submit_contract', 'propose_contract', 'read_guide', 'ask_design_question', 'submit_mockup',
  ]) {
    assert.ok(pubNames.includes(name), `${name} in ${pubNames.join(', ')}`);
  }
  for (const forbidden of ['gmail_search', 'homelab_deploy_stack', 'sentry_list_issues', 'sentry_update_issue', 'computer_open', 'computer_action', 'start', 'read_session', 'automations_list', 'sessions_list', 'sessions_organize', 'remarkable_list']) assert.ok(!pubNames.includes(forbidden));

  const session = await openSession({ dir: dirs.make('quack-public-env-open-'), models: buildModels(deployment), agent: pub });
  await session.close();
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
  const file = join(dirs.make('quack-lf-'), 'agent.json');
  writeFileSync(file, JSON.stringify(publicQuackDef()));
  const host = { PATH: '/bin', LANGFUSE_BASE_URL: 'http://lf', LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' };
  assert.deepEqual(Object.keys(sessionEnv(file, host)).sort(), ['LANGFUSE_BASE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'PATH']);
});

test('a session process gets only its extensions\' declared env, the host defaults and the deployment file path', () => {
  const dir = dirs.make('quack-env-');
  const publicFile = join(dir, 'public.json');
  const minimalFile = join(dir, 'minimal.json');
  writeFileSync(publicFile, JSON.stringify(publicQuackDef()));
  writeFileSync(minimalFile, JSON.stringify({ ...publicQuackDef(), extensions: { coding: {} } }));
  writeFileSync(join(dir, 'deployment.json'), JSON.stringify(deployment));
  const host = { PATH: '/bin', HOME: '/h', QUACK_CONFIG: join(dir, 'deployment.json'), QUACK_EXA_API_KEY: 'exa', QUACK_ADMIN_TOKEN: 'admin', QUACK_OTHER_SECRET: 'l' };
  assert.deepEqual(Object.keys(sessionEnv(minimalFile, host)).sort(), ['HOME', 'PATH', 'QUACK_CONFIG']);
  assert.deepEqual(Object.keys(sessionEnv(publicFile, host)).sort(), ['HOME', 'PATH', 'QUACK_CONFIG', 'QUACK_EXA_API_KEY']);
});

test('the gate is on for a session that was handed the distributor and its launch credential, and off otherwise', () => {
  assert.equal(capacityFromEnv({}).length, 1);
  primeSessionEndpoint(undefined);
  assert.equal(capacityFromEnv({}).length, 0);
});

test('the shipped quack definition loads with the home tools, offering every extension\'s actions', async () => {
  const agent = await loadAgent(quackFile, deployment, catalog);
  assert.match(agent.instructions!, /^You are Quack, a generalist assistant/);
  // Every extension must have a unique name so pi-durable's registry does not drop sibling artifact extensions.
  const extNames = agent.extensions!.map((e) => e.name);
  assert.equal(new Set(extNames).size, extNames.length, `duplicate extension names: ${extNames.join(', ')}`);
  const tools = agent.extensions!.flatMap((e) => e.tools ?? []);
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'artifact_schema', 'ask_design_question', 'ask_question', 'automations_delete', 'automations_list', 'automations_run_now', 'automations_set_paused', 'automations_upsert', 'bash',
    'browser_fetch', 'browser_interact', 'browser_screenshot',
    'calendar_create_event', 'calendar_delete_event', 'calendar_events', 'calendar_freebusy', 'calendar_list', 'calendar_respond_event', 'calendar_update_event',
    'checkout_pr', 'checkout_repo', 'checkout_task', 'codemode', 'computer_action', 'computer_close', 'computer_dom_hint', 'computer_list', 'computer_logs', 'computer_open', 'computer_screenshot', 'deliver', 'deliver_artifact', 'dependabot_alerts', 'discard_draft', 'dismiss_dependabot_alert', 'doctor_dismiss_signal', 'doctor_record_diagnosis', 'doctor_run_checks', 'doctor_signals', 'doctor_status', 'edit', 'extract_contract', 'find_sessions', 'gmail_create_draft', 'gmail_create_filter', 'gmail_create_label', 'gmail_delete_filter', 'gmail_list_filters', 'gmail_list_labels', 'gmail_modify_labels', 'gmail_read', 'gmail_search', 'gmail_trash', 'gmail_unsubscribe',
    'google_accounts', 'homelab_apply_safe_update', 'homelab_check_updates', 'homelab_container_action', 'homelab_container_logs', 'homelab_containers', 'homelab_deploy_stack', 'homelab_get_stack', 'homelab_get_update', 'homelab_overview', 'homelab_pull_stack', 'homelab_restart_stack', 'homelab_update_stack_config', 'homelab_updates', 'list_repos', 'list_sessions', 'load_skill', 'news_add_source', 'news_latest_report', 'news_list_sources', 'news_poll_candidates', 'news_publish_report', 'news_run', 'news_update_interests', 'propose_contract',
    'read', 'read_archive', 'read_guide', 'read_session', 'read_source', 'remarkable_ingest', 'remarkable_list', 'render_ui', 'reply_comment', 'run_again',
    'search_artifacts', 'search_sessions', 'search_tool_results', 'send_message', 'sentry_get_issue', 'sentry_list_issues', 'sentry_list_projects', 'sentry_update_issue', 'sessions_list', 'sessions_organize',
    'sleeper_info', 'sleeper_run_job', 'sleeper_snapshots', 'start', 'stop_session', 'subagent', 'submit_contract', 'submit_mockup', 'submit_plan', 'submit_report', 'submit_review', 'tool_search',
    'web_fetch', 'web_search', 'write',
  ]);
  for (const name of ['review_pull_request', 'research_question', 'run_job']) assert.match(tools.find((t) => t.name === 'start')!.description, new RegExp(`- ${name}:`));
  // Service MCP and domain tools are deferred on quack so they load on demand via load_skill or tool_search.
  for (const name of [
    'checkout_pr', 'checkout_repo', 'checkout_task', 'deliver', 'dependabot_alerts', 'dismiss_dependabot_alert', 'doctor_status', 'doctor_run_checks', 'doctor_signals', 'doctor_dismiss_signal', 'doctor_record_diagnosis', 'list_repos', 'submit_review', 'submit_plan',
    'gmail_search', 'gmail_list_filters', 'gmail_create_label', 'gmail_create_filter', 'gmail_delete_filter', 'gmail_trash', 'gmail_unsubscribe', 'homelab_overview', 'homelab_deploy_stack', 'sentry_list_projects', 'sentry_list_issues', 'sentry_get_issue', 'sentry_update_issue', 'list_sessions', 'search_sessions', 'search_tool_results', 'automations_list', 'automations_upsert', 'sessions_list', 'sessions_organize',
    'sleeper_info', 'sleeper_run_job', 'remarkable_list', 'remarkable_ingest', 'news_list_sources', 'news_add_source', 'news_run', 'news_latest_report', 'news_update_interests', 'news_poll_candidates', 'news_publish_report',
    'web_search', 'ask_design_question', 'ask_question', 'browser_fetch', 'browser_interact', 'browser_screenshot', 'computer_open', 'computer_action', 'computer_screenshot', 'computer_dom_hint', 'computer_logs', 'computer_list', 'computer_close', 'read_guide', 'extract_contract', 'submit_report', 'submit_mockup', 'submit_contract',
  ]) {
    assert.equal(tools.find((t) => t.name === name)?.deferred, true, `expected ${name} to be deferred on quack`);
  }
  assert.equal(tools.find((t) => t.name === 'tool_search')?.deferred, undefined);

  const available = new Set(tools.map((t) => t.name));
  const skills = loadSkillsDir(fileURLToPath(new URL('../../../skills', import.meta.url)));
  assert.ok(skills.length >= 10, `expected at least 10 skills, got ${skills.length}`);
  for (const skill of skills) {
    for (const toolName of skill.tools) assert.ok(available.has(toolName), `skill ${skill.name} references unknown tool ${toolName}`);
  }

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
  const store = new Map<string, unknown>();
  const api = {
    conversationId: ROOT_CONVERSATION_ID,
    now: () => 0,
    snapshot: async (tok: unknown) => (tok === LiveDoc ? { run: { inputs: ['in-1'] } } : tok === Artifacts ? structuredClone(doc) : undefined),
    commit: async (fn: (tx: unknown) => unknown) => fn({ doc: async () => doc }),
    memo: async (k: string, ...args: unknown[]) => (args.length === 2 && !store.has(k) && store.set(k, args[0]), store.get(k)),
  };
  const deliverRes = await deliverTool.execute({ type: 'a2ui.surface', content: { title: 'Morning', components: [{ id: 'root', component: 'Text', text: 'Ready' }] } } as never, api as never, BACKGROUND_CONTEXT);
  assert.equal(deliverRes.isError, undefined);
  assert.equal(latestSealed(doc, 'a2ui.surface')?.summary, 'Morning');
});

test('agents/quack without home loads cleanly with no primed session listener while home still refuses unprimed launches', async () => {
  primeSessionEndpoint(undefined);
  await assert.rejects(() => loadAgent(quackFile, deployment, catalog), /github app|home app/);
  const dir = dirs.make('quack-eval-bundle-');
  const raw = quackBundle() as { extensions: Record<string, unknown> };
  delete raw.extensions.home;
  delete raw.extensions.github;
  writeFileSync(join(dir, 'agent.json'), JSON.stringify(raw));
  writeFileSync(join(dir, 'prompt.md'), 'Generalist.');
  const agent = await loadAgent(join(dir, 'agent.json'), deployment, catalog);
  const names = agent.extensions!.flatMap((e) => (e.tools ?? []).map((t) => t.name));
  assert.ok(names.includes('load_skill') && names.includes('web_search') && names.includes('deliver_artifact'));
});
