import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, isRetryableAssistantError } from '@earendil-works/pi-ai';
import { gate } from '@quack/sdk';
import { tempDirs } from '@quack/sdk/testing';
import { agentSpec, availableModels, bundleProblems, buildModels, declaredEnv, findTranscriptionModel, isTranscriptionModel, loadAgent, openSession, parseDefinition, parseDeployment, providersNeedingDiscovery, readModelChoice, referencedProviders, resolveDeployment, resolveExtensions, resolveModel, withCurrentExtensions, type Catalog } from '../src/index.ts';
import { captureChatServer } from './helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const deployment = {
  defaultModel: 'local/qwen3.8-27b',
  providers: { local: { baseUrl: 'http://127.0.0.1:11436/v1', apiKeyEnv: 'QUACK_LOCAL_KEY', models: { 'qwen3.8-27b': { contextWindow: 262144, maxTokens: 16384, reasoning: true } } } },
};
const catalog: Catalog = { coding: () => [], github: (config) => [{ name: `github:${JSON.stringify(config)}` } as never] };

test('loads a valid deployment and definition into models and an agent spec', async () => {
  const d = parseDeployment(deployment);
  const def = parseDefinition({ name: 'reviewer', version: 3, model: 'local/qwen3.8-27b', extensions: { coding: {}, github: { label: 'quack:review' } } }, d, catalog);
  const spec = await agentSpec(def, catalog);
  assert.deepEqual(spec.model, { provider: 'local', modelId: 'qwen3.8-27b' });
  assert.deepEqual(spec.extensions!.map((e) => e.name), ['github:{"label":"quack:review"}']);
  const model = buildModels(d).getModel('local', 'qwen3.8-27b');
  assert.equal(model?.baseUrl, 'http://127.0.0.1:11436/v1');
  assert.equal(model?.contextWindow, 262144);
});

test('reports every problem in a deployment at once', () => {
  assert.throws(
    () => parseDeployment({ defaultModel: 'local/m', providers: { local: { baseUrl: 'ftp://x', models: { m: { contextWindow: 0 } } } } }),
    (err: Error) => /baseUrl must be an http\(s\) URL/.test(err.message) && /models\.m\.contextWindow must be a positive integer/.test(err.message),
  );
  assert.throws(() => parseDeployment({ defaultModel: 'no-slash' }), (err: Error) => /providers must be an object/.test(err.message) && /defaultModel must be/.test(err.message));
});

test('reports every problem in a definition at once, naming the available extensions', () => {
  assert.throws(
    () => parseDefinition({ name: '', version: 0, model: 'local/llama', extensions: { coding: {}, sleeper: {} } }, parseDeployment(deployment), catalog),
    (err: Error) =>
      [/name must be/, /version must be/, /model local\/llama is not configured/, /unknown extension sleeper; available: coding, github/].every((r) => r.test(err.message)),
  );
});

test('a pinned snapshot that still has maxTurns loads, with one warning', () => {
  const warn = mock.method(console, 'error', () => {});
  try {
    const def = parseDefinition({ name: 'reviewer', version: 1, status: 'promoted', model: 'local/qwen3.8-27b', maxTurns: 80, prompt: 'prompt.md', extensions: { coding: {} } }, parseDeployment(deployment), catalog);
    assert.equal(def.name, 'reviewer');
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /maxTurns was removed/);
  } finally {
    warn.mock.restore();
  }
});

test('a pinned snapshot that selects removed extensions loads without them, with one warning each', () => {
  const warn = mock.method(console, 'error', () => {});
  try {
    const def = parseDefinition({ name: 'reviewer', version: 6, status: 'promoted', model: 'local/qwen3.8-27b', prompt: 'prompt.md', extensions: { coding: {}, lsp: { servers: [] }, messages: {} } }, parseDeployment(deployment), catalog);
    assert.deepEqual(Object.keys(def.extensions), ['coding']);
    assert.equal(warn.mock.callCount(), 2);
    assert.match(String(warn.mock.calls[0].arguments[0]), /extension lsp was removed/);
    assert.match(String(warn.mock.calls[1].arguments[0]), /extension messages was removed/);
  } finally {
    warn.mock.restore();
  }
});

test('a definition pinned before the judge was an extension is judged with the settings it carried', async () => {
  const clef = { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 };
  // As in the manifests, the features list the judge as optional, so it installs first.
  const withJudge: Catalog = { ...catalog, github: Object.assign((config: unknown) => catalog.github(config), { optional: ['judge'] }), research: () => [], workflows: () => [], judge: (config) => [{ name: `judge:${JSON.stringify(config)}` } as never] };
  const judgeOf = (extensions: Record<string, unknown>) => parseDefinition({ name: 'a', version: 1, model: 'local/qwen3.8-27b', extensions }, parseDeployment(deployment), withJudge).extensions.judge;
  assert.deepEqual(judgeOf({ coding: {}, github: { maxRevisions: 2, classifier: clef } }), { maxRevisions: 2, decisionModel: clef }, 'a pinned reviewer');
  assert.deepEqual(judgeOf({ research: { maxRevisions: 2, decisionModel: clef } }), { maxRevisions: 2, decisionModel: clef }, 'a pinned researcher');
  assert.deepEqual(judgeOf({ workflows: { workflow: 'sleeper.lineup', decisionModel: clef } }), { maxRevisions: 1, decisionModel: clef }, 'a pinned card job: one revision, as its judged step ran');
  assert.equal(judgeOf({ github: { role: 'implementer' } }), undefined, 'nothing judged it, so nothing is added');
  assert.deepEqual(judgeOf({ github: { maxRevisions: 2 }, judge: { maxRevisions: 3 } }), { maxRevisions: 3 }, 'a definition naming the judge keeps its own');
  const pinned = parseDefinition({ name: 'reviewer', version: 13, model: 'local/qwen3.8-27b', extensions: { github: { maxRevisions: 2, classifier: clef } } }, parseDeployment(deployment), withJudge);
  assert.deepEqual((await agentSpec(pinned, withJudge)).extensions!.map((e) => e.name), [`judge:${JSON.stringify({ maxRevisions: 2, decisionModel: clef })}`, `github:${JSON.stringify({ maxRevisions: 2, decisionModel: clef })}`], 'the judge installs for it');
});

test('a pinned definition is judged with its agent\'s current judge settings and keeps the rest of its pin', async () => {
  const clef = { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 };
  const withJudge: Catalog = { ...catalog, contracts: () => [], judge: Object.assign((config: unknown) => [{ name: `judge:${JSON.stringify(config)}` } as never], { configSource: 'current' as const }) };
  const dir = dirs.make('quack-def-');
  const path = join(dir, 'agent.json');
  await writeFile(path, JSON.stringify({ name: 'contracts', version: 6, model: 'local/qwen3.8-27b', prompt: 'prompt.md', extensions: { judge: { maxRevisions: 2 }, contracts: {} } }));
  await writeFile(join(dir, 'prompt.md'), 'Contracts v6.');
  const current = { name: 'contracts', version: 13, model: 'local/other', extensions: { judge: { maxRevisions: 2, decisionModel: clef }, contracts: {}, coding: {} } };
  const moved = { ...deployment, providers: { local: { ...deployment.providers.local, models: { ...deployment.providers.local.models, other: { contextWindow: 1000, maxTokens: 100 } } } } };
  const spec = await loadAgent(path, parseDeployment(moved), withJudge, [], current);
  assert.deepEqual(spec.extensions!.map((e) => e.name), [`judge:${JSON.stringify({ maxRevisions: 2, decisionModel: clef })}`], 'only the judge follows v13: no coding');
  assert.equal(spec.instructions, 'Contracts v6.');
  assert.equal(spec.model.modelId, 'other', 'the model follows the current bundle');
  const legacy = { name: 'reviewer', version: 4, model: 'local/qwen3.8-27b', extensions: { github: { maxRevisions: 2 } } };
  assert.equal(parseDefinition(legacy, parseDeployment(deployment), withJudge, { extensions: { github: {} } }).extensions.judge, undefined, 'a current bundle without the judge drops even settings lifted from an old pin');
  assert.equal(referencedProviders(withCurrentExtensions(JSON.parse(await readFile(path, 'utf8')), current, withJudge), { ...deployment, providers: { ...deployment.providers, clef: { baseUrl: 'http://x' } } }).includes('clef'), true, 'the decision model\'s provider is resolved for the session');
});

test('withCurrentExtensions replaces any extension with configSource current and keeps pinned ones', () => {
  const mixed: Catalog = {
    pinnedDefault: () => [],
    pinnedExplicit: Object.assign(() => [], { configSource: 'pinned' as const }),
    policy: Object.assign(() => [], { configSource: 'current' as const }),
    dropped: Object.assign(() => [], { configSource: 'current' as const }),
  };
  const pinned = { name: 'a', version: 1, extensions: { pinnedDefault: { v: 1 }, pinnedExplicit: { v: 1 }, policy: { v: 1 }, dropped: { v: 1 } } };
  const current = { name: 'a', version: 2, extensions: { pinnedDefault: { v: 2 }, pinnedExplicit: { v: 2 }, policy: { v: 2 }, extraPinned: { v: 2 } } };
  const merged = withCurrentExtensions(pinned, current, mixed);
  assert.deepEqual(merged.extensions, { pinnedDefault: { v: 1 }, pinnedExplicit: { v: 1 }, policy: { v: 2 } });
});

test('withCurrentExtensions takes the model from the current bundle, defaults it when absent, and tolerates a pinned model the deployment lost', () => {
  const pinned = { name: 'a', version: 1, model: 'local/gone', prompt: 'p.md', extensions: {} };
  assert.deepEqual(withCurrentExtensions(pinned, { name: 'a', version: 2, model: 'hosted/new', extensions: {} }, {}), { ...pinned, model: 'hosted/new' });
  const merged = withCurrentExtensions(pinned, { name: 'a', version: 2, extensions: {} }, {});
  assert.equal('model' in merged, false);
  assert.equal(parseDefinition(merged, parseDeployment(deployment), {}).model, 'local/qwen3.8-27b', 'the deployment default fills in');
  assert.equal(withCurrentExtensions(pinned, undefined, {}), pinned, 'no current bundle keeps the pin');
  const hosted = { ...deployment, providers: { ...deployment.providers, hosted: { baseUrl: 'http://x', models: { new: { contextWindow: 1000, maxTokens: 100 } } } } };
  assert.equal(referencedProviders(withCurrentExtensions({ ...pinned, model: 'local/qwen3.8-27b' }, { model: 'hosted/new', extensions: {} }, {}), hosted).includes('hosted'), true);
});

test('a definition loads its prompt file, and a reopened session takes the new prompt and model', async () => {
  const dir = dirs.make('quack-def-');
  const path = join(dir, 'agent.json');
  await writeFile(path, JSON.stringify({ name: 'reviewer', version: 1, model: 'local/qwen3.8-27b', prompt: 'prompt.md', extensions: {} }));
  await writeFile(join(dir, 'prompt.md'), 'Review v1.');
  assert.equal((await loadAgent(path, parseDeployment(deployment), catalog)).instructions, 'Review v1.');

  const faux = fauxProvider({ models: [{ id: 'a' }, { id: 'b' }] });
  let secondSaw = '';
  faux.setResponses([fauxAssistantMessage('ok'), (c) => { secondSaw = JSON.stringify(c.messages); return fauxAssistantMessage('again'); }]);
  const models = createModels();
  models.setProvider(faux.provider);
  const sessionDir = join(dir, 'session');
  const first = await openSession({ dir: sessionDir, models, agent: { model: { provider: faux.provider.id, modelId: 'a' }, instructions: 'Review v1.' } });
  await first.submit('first question', 'h-1', true);
  await first.close();
  const second = await openSession({ dir: sessionDir, models, agent: { model: { provider: faux.provider.id, modelId: 'b' }, instructions: 'Review v2.' } });
  const agent = await second.root.agent(BACKGROUND_CONTEXT);
  assert.equal(agent.instructions, 'Review v2.');
  assert.equal(agent.model?.modelId, 'b');
  await second.submit('second question', 'h-2', true);
  assert.match(secondSaw, /first question/, 'the reopened session keeps its history');
  await second.close();
});

test('rejects an unknown deployment time zone', () => {
  assert.throws(() => parseDeployment({ ...deployment, timeZone: 'Mars/Olympus' }), /timeZone must be an IANA zone/);
});

test('takes a model outage window in hours, and refuses one that is not a bounded positive number', () => {
  assert.equal(parseDeployment({ ...deployment, modelOutageHours: 0.5 }).modelOutageHours, 0.5);
  for (const bad of [0, -1, Infinity, '6']) assert.throws(() => parseDeployment({ ...deployment, modelOutageHours: bad }), /modelOutageHours must be/);
});

test('collects the problems each selected extension reports for its own config', () => {
  const deployment = parseDeployment({ defaultModel: 'local/omni', providers: { local: { baseUrl: 'http://127.0.0.1:1/v1', models: { omni: { contextWindow: 8192, maxTokens: 512 } } } } });
  const entry = Object.assign(() => [], { validate: (config: unknown, d: unknown) => [`bad ${JSON.stringify(config)} ${Object.keys((d as typeof deployment).providers).join(',')}`] });
  const agent = (extensions: object) => ({ name: 'v', version: 1, model: 'local/omni', extensions });
  assert.throws(() => parseDefinition(agent({ picky: { a: 1 } }), deployment, { picky: entry }), /bad {"a":1} local/);
  assert.doesNotThrow(() => parseDefinition(agent({}), deployment, { picky: entry }));
});

async function sentBody(images: boolean): Promise<string> {
  const srv = await captureChatServer('data: [DONE]\n\n');
  const prev = process.env.QUACK_VISION_TEST_KEY;
  try {
    process.env.QUACK_VISION_TEST_KEY = 'k';
    const models = buildModels(parseDeployment({ defaultModel: 'local/omni', providers: { local: { baseUrl: srv.baseUrl, apiKeyEnv: 'QUACK_VISION_TEST_KEY', models: { omni: { contextWindow: 8192, maxTokens: 512, images } } } } }));
    const content = [{ type: 'text' as const, text: 'Page 1.' }, { type: 'image' as const, data: 'AAAA', mimeType: 'image/jpeg' }];
    await models.completeSimple(models.getModel('local', 'omni')!, { messages: [{ role: 'user', content, timestamp: 0 }] });
  } finally {
    if (prev === undefined) delete process.env.QUACK_VISION_TEST_KEY;
    else process.env.QUACK_VISION_TEST_KEY = prev;
    await srv.close();
  }
  return srv.rawBodies.join('');
}

test('an images: true model sends the image block; a text-only model sends a placeholder', async () => {
  assert.match(await sentBody(true), /data:image\/jpeg;base64,AAAA/);
  const textOnly = await sentBody(false);
  assert.doesNotMatch(textOnly, /base64,AAAA/);
  assert.match(textOnly, /image/i);
});

// The wrapper is applied in buildModels, so prove it there: the helper alone passes while a refactor drops the wiring.
test('a provider built from the deployment reports a full K/V pool as retryable', async () => {
  const message = 'prompt read (BGEN slot 1): the K/V pool is full (153729 positions on this lane, 801 more pages wanted, 761 free)';
  const srv = await captureChatServer(`data: ${JSON.stringify({ error: { type: 'server_error', message } })}\n\ndata: [DONE]\n\n`);
  const prev = process.env.QUACK_WIRING_TEST_KEY;
  try {
    process.env.QUACK_WIRING_TEST_KEY = 'k';
    const models = buildModels(parseDeployment({ defaultModel: 'local/m', providers: { local: { baseUrl: srv.baseUrl, apiKeyEnv: 'QUACK_WIRING_TEST_KEY', models: { m: { contextWindow: 8192, maxTokens: 512 } } } } }));
    const reply = await models.completeSimple(models.getModel('local', 'm')!, { messages: [{ role: 'user', content: 'go', timestamp: 0 }] });
    assert.ok(isRetryableAssistantError(reply as never), 'buildModels must wrap the provider');
  } finally {
    if (prev === undefined) delete process.env.QUACK_WIRING_TEST_KEY;
    else process.env.QUACK_WIRING_TEST_KEY = prev;
    await srv.close();
  }
});

test('an agent receives only the variables its extensions declare, and exec settings are validated', async () => {
  const entry = Object.assign(() => [], { env: ['A_TOKEN'] });
  const withEnv: Catalog = { coding: () => [], github: entry, flow: Object.assign(() => [], { env: (c: unknown) => [`${(c as { w: string }).w}_KEY`] }) };
  assert.deepEqual(declaredEnv({ coding: {}, github: {}, flow: { w: 'X' } }, withEnv), ['A_TOKEN', 'X_KEY']);
  assert.deepEqual(declaredEnv({ coding: {} }, withEnv), []);
  assert.throws(() => parseDeployment({ ...deployment, exec: { timeoutSeconds: 0, limits: { maxProcs: -1 } } }), (err: Error) => /exec.timeoutSeconds/.test(err.message) && /exec.limits/.test(err.message));
  const d = parseDeployment({ ...deployment, exec: { timeoutSeconds: 120, env: ['GOPATH'] } });
  const def = parseDefinition({ name: 'r', version: 1, model: 'local/qwen3.8-27b', extensions: {}, exec: { timeoutSeconds: 30 } }, d, withEnv);
  assert.equal((await agentSpec(def, withEnv)).commandTimeoutSeconds, 30);
  assert.throws(() => parseDefinition({ name: 'r', version: 1, model: 'local/qwen3.8-27b', extensions: {}, exec: { timeoutSeconds: 'x' } }, d, withEnv), /exec.timeoutSeconds/);
  assert.throws(() => parseDefinition({ name: 'r', version: 1, model: 'local/qwen3.8-27b', extensions: {}, exec: { limits: {}, env: ['A'] } }, d, withEnv), (err: Error) => /exec.limits is set by the deployment/.test(err.message) && /exec.env is set by the deployment/.test(err.message));
  assert.throws(() => parseDeployment({ ...deployment, exec: { limits: { maxFileSize: 5 } } }), /exec.limits must map/);
});

test('retention must be an idleDays count', () => {
  const d = parseDeployment(deployment);
  const base = { name: 'r', version: 1, model: 'local/qwen3.8-27b', extensions: {} };
  assert.deepEqual(parseDefinition({ ...base, retention: { idleDays: 14 } }, d, catalog).retention, { idleDays: 14 });
  for (const retention of [{ idleDays: 0 }, { idleDays: '14' }, { days: 14 }, 14]) assert.throws(() => parseDefinition({ ...base, retention }, d, catalog), /retention must be/);
});

test('model prices default to free, reach the built model, and must be non-negative numbers', () => {
  const models = (price?: unknown) => parseDeployment({ defaultModel: 'local/m', providers: { local: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 512, ...(price !== undefined && { price }) } } } } });
  assert.deepEqual(buildModels(models()).getModel('local', 'm')?.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(buildModels(models({ input: 0.5, output: 2 })).getModel('local', 'm')?.cost, { input: 0.5, output: 2, cacheRead: 0, cacheWrite: 0 });
  for (const bad of [{ input: -1 }, { input: '1' }, { tokens: 1 }, 3]) assert.throws(() => models(bad), /price must map/);
});

test('thinkingBudget validates as a positive integer and forwards thinking_token_budget on every request', async () => {
  for (const bad of [0, -100, 1.5, '8192']) {
    assert.throws(() => parseDeployment({ defaultModel: 'local/m', providers: { local: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 4096, thinkingBudget: bad as never } } } } }), /thinkingBudget must be a positive integer/);
  }
  const srv = await captureChatServer();
  const prev = process.env.QUACK_BUDGET_TEST_KEY;
  try {
    process.env.QUACK_BUDGET_TEST_KEY = 'k';
    const models = buildModels(parseDeployment({
      defaultModel: 'local/capped',
      providers: {
        local: {
          baseUrl: srv.baseUrl, apiKeyEnv: 'QUACK_BUDGET_TEST_KEY',
          models: {
            capped: { contextWindow: 65536, maxTokens: 16384, reasoning: true, thinkingBudget: 8192 },
            plain: { contextWindow: 65536, maxTokens: 16384, reasoning: true },
          },
        },
      },
    }));
    await models.completeSimple(models.getModel('local', 'capped')!, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] });
    await models.completeSimple(models.getModel('local', 'plain')!, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] });
    assert.equal(srv.bodies[0]?.thinking_token_budget, 8192);
    assert.equal(srv.bodies[1]?.thinking_token_budget, undefined);
  } finally {
    if (prev === undefined) delete process.env.QUACK_BUDGET_TEST_KEY;
    else process.env.QUACK_BUDGET_TEST_KEY = prev;
    await srv.close();
  }
});

test('reasoningEffort validates on models and agents, resolves agent over model, and forwards reasoning_effort over the wire', async () => {
  for (const bad of ['off', 'ultra', '', 1, true]) {
    assert.throws(() => parseDeployment({ defaultModel: 'local/m', providers: { local: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, reasoning: true, reasoningEffort: bad as never } } } } }), /reasoningEffort must be one of/);
    assert.throws(() => parseDefinition({ name: 'r', version: 1, model: 'local/qwen3.8-27b', reasoningEffort: bad as never, extensions: {} }, parseDeployment(deployment), catalog), /reasoningEffort must be one of/);
    assert.match(bundleProblems({ name: 'r', version: 1, reasoningEffort: bad, extensions: {} }).join(), /reasoningEffort must be one of/);
  }
  assert.deepEqual(bundleProblems({ name: 'r', version: 1, reasoningEffort: 'xhigh', extensions: {} }), []);

  const srv = await captureChatServer();
  const dir = dirs.make('quack-effort-');
  const prev = process.env.QUACK_EFFORT_TEST_KEY;
  try {
    process.env.QUACK_EFFORT_TEST_KEY = 'k';
    const dep = parseDeployment({
      defaultModel: 'local/qwen4',
      providers: {
        local: {
          baseUrl: srv.baseUrl, apiKeyEnv: 'QUACK_EFFORT_TEST_KEY',
          models: {
            qwen4: { contextWindow: 65536, maxTokens: 16384, reasoning: true },
            withDefault: { contextWindow: 65536, maxTokens: 16384, reasoning: true, reasoningEffort: 'low' },
            capped: { contextWindow: 65536, maxTokens: 16384, reasoning: true, thinkingBudget: 8192 },
            plain: { contextWindow: 65536, maxTokens: 16384, reasoning: false },
          },
        },
      },
    });
    assert.equal((await agentSpec(parseDefinition({ name: 'a', version: 1, model: 'local/withDefault', extensions: {} }, dep, {}), {})).reasoningEffort, 'low');
    assert.equal((await agentSpec(parseDefinition({ name: 'a', version: 1, model: 'local/withDefault', reasoningEffort: 'xhigh', extensions: {} }, dep, {}), {})).reasoningEffort, 'xhigh');
    assert.equal((await agentSpec(parseDefinition({ name: 'a', version: 1, model: 'local/qwen4', extensions: {} }, dep, {}), {})).reasoningEffort, undefined);

    const models = buildModels(dep);
    const runOnce = async (name: string, agent: Parameters<typeof openSession>[0]['agent']) => {
      const s = await openSession({ dir: join(dir, name), models, agent });
      try { await s.submit('hi', 'r-1', true); } finally { await s.close(); }
    };
    await runOnce('xhigh', { model: { provider: 'local', modelId: 'qwen4' }, reasoningEffort: 'xhigh' });
    await runOnce('capped', { model: { provider: 'local', modelId: 'capped' }, reasoningEffort: 'xhigh' });
    await runOnce('plain', { model: { provider: 'local', modelId: 'plain' }, reasoningEffort: 'xhigh' });
    await runOnce('unset', { model: { provider: 'local', modelId: 'qwen4' } });
    assert.equal(srv.bodies[0]?.reasoning_effort, 'xhigh');
    assert.equal(srv.bodies[0]?.thinking_token_budget, undefined, 'xhigh without thinkingBudget must not inject a default token cap');
    assert.equal(srv.bodies[1]?.reasoning_effort, 'xhigh');
    assert.equal(srv.bodies[1]?.thinking_token_budget, 8192);
    assert.equal(srv.bodies[2]?.reasoning_effort, undefined, 'non-reasoning models ignore reasoningEffort');
    assert.equal(srv.bodies[3]?.reasoning_effort, undefined, 'unset reasoningEffort defers to server default');

    const reopenedDir = join(dir, 'xhigh');
    const s2 = await openSession({ dir: reopenedDir, models, agent: { model: { provider: 'local', modelId: 'qwen4' }, reasoningEffort: 'low' } });
    assert.equal((await s2.root.agent(BACKGROUND_CONTEXT)).thinkingLevel, 'low');
    await s2.close();
    const s3 = await openSession({ dir: reopenedDir, models, agent: { model: { provider: 'local', modelId: 'qwen4' } } });
    assert.equal((await s3.root.agent(BACKGROUND_CONTEXT)).thinkingLevel, 'off');
    await s3.close();
  } finally {
    if (prev === undefined) delete process.env.QUACK_EFFORT_TEST_KEY;
    else process.env.QUACK_EFFORT_TEST_KEY = prev;
    await srv.close();
  }
});

test('selecting an extension adds what it requires, transitively, and loads dependencies first', async () => {
  const ext = (name: string, extra: object = {}) => Object.assign((config: unknown) => [{ name: `${name}:${JSON.stringify(config)}` } as never], extra);
  const deps: Catalog = {
    workflows: ext('workflows', { optional: ['judge'] }),
    app: ext('app', { requires: ['mid'], optional: ['judge', 'other'] }),
    mid: ext('mid', { requires: ['workflows'] }),
    other: ext('other', { requires: ['workflows'] }),
    judge: ext('judge'),
  };
  assert.deepEqual(resolveExtensions(['app'], deps), { order: ['workflows', 'mid', 'app'], problems: [] });
  // Optional ones are ordered before it only when the agent enables them; they are never added.
  assert.deepEqual(resolveExtensions(['app', 'judge'], deps).order, ['judge', 'workflows', 'mid', 'app']);
  const def = parseDefinition({ name: 'a', version: 1, model: 'local/qwen3.8-27b', extensions: { app: { x: 1 }, workflows: { workflow: 'w' } } }, parseDeployment(deployment), deps);
  const spec = await agentSpec(def, deps);
  assert.deepEqual(spec.extensions!.map((e) => e.name), ['workflows:{"workflow":"w"}', 'mid:undefined', 'app:{"x":1}']);
});

test('an extension naming the judge as optional registers its gates after the judge, even when the judge installs slowly', async () => {
  const order: string[] = [];
  const offs: Array<() => void> = [];
  const register = (name: string) => (order.push(name), offs.push(gate('artifact.sealed', async () => undefined)));
  const deps: Catalog = {
    // The judge's setup awaits before registering; installing in parallel would let the feature register first.
    judge: async () => { await new Promise((r) => setImmediate(r)); register('judge'); return []; },
    feature: Object.assign(() => (register('feature'), []), { optional: ['judge'] }),
  };
  const def = parseDefinition({ name: 'a', version: 1, model: 'local/qwen3.8-27b', extensions: { feature: {}, judge: {} } }, parseDeployment(deployment), deps);
  await agentSpec(def, deps);
  offs.forEach((off) => off());
  assert.deepEqual(order, ['judge', 'feature']);
});

test('a missing requirement or a cycle fails the definition with a clear message', () => {
  const deps: Catalog = { a: Object.assign(() => [], { requires: ['ghost'] }), b: Object.assign(() => [], { requires: ['c'] }), c: Object.assign(() => [], { requires: ['b'] }) };
  const d = parseDeployment(deployment);
  const base = { name: 'a', version: 1, model: 'local/qwen3.8-27b' };
  assert.throws(() => parseDefinition({ ...base, extensions: { a: {} } }, d, deps), /extension a requires ghost, which is not available/);
  assert.throws(() => parseDefinition({ ...base, extensions: { b: {} } }, d, deps), /extension dependency cycle: b -> c -> b/);
});

test('the root is closed: a removed or misspelled top-level key is rejected and named', () => {
  for (const key of ['imageModel', 'defualtModel']) assert.throws(() => parseDeployment({ ...deployment, [key]: 'local/omni' }), new RegExp(`unknown top-level key ${key}`));
  assert.throws(() => parseDeployment({ ...deployment, defaultModel: 7 }), /defaultModel must be "provider\/model"/);
  assert.throws(() => parseDeployment({ ...deployment, providers: {} }), /at least one provider/);
  assert.throws(() => parseDeployment({ ...deployment, providers: { local: { baseUrl: 'http://x/v1', capacity: 0 } } }), /providers\.local\.capacity must be a positive integer/);
  assert.throws(() => parseDeployment({ ...deployment, providers: { local: { baseUrl: 'http://x/v1', models: { m: { images: null } } } } }), /images must be a boolean/);
});

test('stores and extensions are checked: kinds, postgres urlEnv, extension keys, and store references', () => {
  const ok = { stores: { main: { kind: 'postgres', urlEnv: 'QUACK_DATABASE_URL' }, local: { kind: 'sqlite' } }, extensions: { sleeper: { store: 'main', settings: { league: '1' } }, bare: {} } };
  assert.deepEqual(parseDeployment({ ...deployment, ...ok }).extensions?.bare, {});
  const bad = (extra: object) => () => parseDeployment({ ...deployment, ...extra });
  assert.throws(bad({ extensions: { index: {} } }), /extensions\.index is refused/);
  assert.throws(bad({ stores: { x: { kind: 'mysql' } } }), /stores\.x\.kind must be sqlite or postgres/);
  assert.throws(bad({ stores: { x: { kind: 'postgres' } } }), /stores\.x\.urlEnv must name/);
  assert.throws(bad({ stores: { x: { kind: 'sqlite', urlEnv: 'U' } } }), /stores\.x\.urlEnv is not a sqlite store key/);
  assert.throws(bad({ extensions: { s: { url: 'http://s', tokenEnv: 'T' } } }), (err: Error) => /extensions\.s\.url is not an extension key/.test(err.message) && /extensions\.s\.tokenEnv is not an extension key/.test(err.message));
  assert.throws(bad({ extensions: { s: { store: 'typo' } }, stores: ok.stores }), /extensions\.s\.store typo is not in stores/);
  assert.throws(bad({ extensions: { s: { settings: null } } }), /settings must be an object/);
});

test('an old file with a services section is rejected, naming the key and its replacement', () => {
  assert.throws(() => parseDeployment({ ...deployment, services: { sleeper: { url: 'http://s:1', tokenEnv: 'T' } } }), /unknown top-level key services: it was renamed extensions/);
});

const listing = (data: unknown[], ok = true) => (async () => ({ ok, json: async () => ({ data }) })) as unknown as typeof fetch;
const thin = { defaultModel: 'local/a', providers: { local: { baseUrl: 'http://x/v1', models: { a: { contextWindow: 4096 } } } } };

test('models merge: discovered ids plus hand-written ones, a hand-written field wins, a model whose context nobody states runs with a small window', async () => {
  const fetched = listing([{ id: 'a', meta: { n_ctx: 8192 }, architecture: { input_modalities: ['text', 'image'] } }, { id: 'ids-only' }, { id: 'routed', context_length: 65536 }, { id: 'vllm', max_model_len: 4000 }]);
  const resolved = await resolveDeployment(parseDeployment({ ...thin, providers: { local: { baseUrl: 'http://x/v1', models: { a: { contextWindow: 4096 }, peer: { contextWindow: 1000, images: false } } } } }), fetched);
  assert.deepEqual(resolved.providers.local.models, { a: { contextWindow: 4096, images: true }, peer: { contextWindow: 1000, images: false }, 'ids-only': {}, routed: { contextWindow: 65536 }, vllm: { contextWindow: 4000 } });
  assert.equal(parseDeployment({ ...deployment, providers: { local: { baseUrl: 'http://x/v1', capacity: 6 } } }).providers.local!.capacity, 6, 'a hand-written provider capacity is preserved');
  const built = buildModels(resolved);
  assert.deepEqual([built.getModel('local', 'a')?.input, built.getModel('local', 'peer')?.input], [['text', 'image'], ['text']]);
  assert.deepEqual([built.getModel('local', 'ids-only')?.contextWindow, built.getModel('local', 'ids-only')?.maxTokens], [32_768, 8_192], 'an unknown window is deliberately small so compaction starts early, and a completion takes a quarter of it');
  const d = { name: 'x', version: 1, extensions: {} };
  assert.equal(parseDefinition({ ...d, model: 'local/ids-only' }, resolved, {}).model, 'local/ids-only');
  assert.equal(parseDefinition(d, resolved, {}).model, 'local/a', 'the first available is the first hand-written');
});

test('a listed peer form of a hand-written model is that model, and hidden, non-chat and other providers\' ids are not offered', async () => {
  const fetched = listing([
    { id: 'clef' }, { id: 'peer/qwen', architecture: { input_modalities: ['text', 'image'] } }, { id: 'peer/deepseek' }, { id: 'peer/qwen3-embed' },
    { id: 'bge', architecture: { output_modalities: ['embeddings'] } }, { id: 'omni', architecture: { output_modalities: ['text', 'audio'] } },
  ]);
  const config = parseDeployment({ providers: { local: { baseUrl: 'http://x/v1', hide: ['qwen3-embed'], models: { qwen: { contextWindow: 4096 } } }, clef: { baseUrl: 'http://x/upstream/clef/v1', api: 'systemone', models: { clef: { contextWindow: 8192 } } } } });
  const resolved = await resolveDeployment(config, fetched);
  assert.deepEqual(availableModels(resolved).map((m) => m.name), ['local/qwen', 'local/peer/deepseek', 'local/omni']);
  assert.deepEqual(resolved.providers.local.models?.qwen, { contextWindow: 4096, images: true }, 'the peer form\'s stated limits merge under the hand-written ones');
  assert.throws(() => parseDeployment({ providers: { local: { baseUrl: 'http://x/v1', hide: 'qwen3-embed' } } }), /providers\.local\.hide must be a list of model ids/);
});

test('a session runs a model its provider lists but the deployment never wrote, under the id the provider listed', async () => {
  const srv = await captureChatServer('data: [DONE]\n\n', () => ({ data: [{ id: 'qwen' }, { id: 'peer/deepseek', meta: { llamaswap: { peerID: 'peer', type: 'peer' } } }] }));
  const prev = process.env.QUACK_DISCOVERED_TEST_KEY;
  try {
    process.env.QUACK_DISCOVERED_TEST_KEY = 'k';
    const resolved = await resolveDeployment(parseDeployment({ providers: { local: { baseUrl: srv.baseUrl, apiKeyEnv: 'QUACK_DISCOVERED_TEST_KEY', models: { qwen: { contextWindow: 4096 } } } } }));
    const def = parseDefinition({ name: 'x', version: 1, extensions: {} }, resolved, {}, undefined, { session: 'local/peer/deepseek' });
    const spec = await agentSpec(def, {});
    assert.deepEqual(spec.model, { provider: 'local', modelId: 'peer/deepseek' });
    const models = buildModels(resolved);
    await models.completeSimple(models.getModel(spec.model.provider, spec.model.modelId)!, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] });
    assert.equal(srv.bodies[0]?.model, 'peer/deepseek');
    assert.equal(srv.bodies[0]?.max_completion_tokens ?? srv.bodies[0]?.max_tokens, 8_192, 'a quarter of the guessed window, not all of it');
  } finally {
    if (prev === undefined) delete process.env.QUACK_DISCOVERED_TEST_KEY;
    else process.env.QUACK_DISCOVERED_TEST_KEY = prev;
    await srv.close();
  }
});

test('an endpoint that is missing or down leaves the hand-written models as the whole list', async () => {
  const down = (async () => { throw new Error('refused'); }) as unknown as typeof fetch;
  const warn = mock.method(console, 'error', () => {});
  for (const fetched of [down, listing([], false)]) assert.deepEqual((await resolveDeployment(parseDeployment(thin), fetched)).providers.local.models, { a: { contextWindow: 4096 } });
  assert.equal(warn.mock.callCount(), 2, 'a refusal and a non-ok status both say the list fell back');
  warn.mock.restore();
});

test('a decision-model provider is not asked for /models', async () => {
  let asked = 0;
  const counting = (async () => ((asked += 1), { ok: true, json: async () => ({ data: [] }) })) as unknown as typeof fetch;
  await resolveDeployment(parseDeployment({ ...thin, providers: { ...thin.providers, clef: { baseUrl: 'http://clef/v1', api: 'systemone', models: { clef: { contextWindow: 8192 } } } } }), counting);
  assert.equal(asked, 1, 'only the local provider');
});

test('a session start asks only the providers its agent names, so a provider that is down does not block it', async () => {
  const config = parseDeployment({ ...thin, providers: { ...thin.providers, hosted: { baseUrl: 'http://hosted/v1', models: { big: { contextWindow: 1000 } } }, vision: { baseUrl: 'http://vision/v1' }, spare: { baseUrl: 'http://spare/v1' } } });
  const def = { name: 'x', version: 1, extensions: { workflows: { visionModel: { provider: 'vision', modelId: 'v' } }, judge: { model: 'hosted/big' } } };
  assert.deepEqual(referencedProviders(def, config).sort(), ['hosted', 'local', 'vision']);
  assert.deepEqual(referencedProviders({ ...def, model: 'hosted/big', extensions: {} }, config), ['hosted']);
  const asked: string[] = [];
  // Every provider but local hangs, as one that is down would until its timeout.
  const hanging = (async (url: string) => (asked.push(new URL(url).host), url.startsWith('http://x/') ? { ok: true, json: async () => ({ data: [] }) } : new Promise(() => {}))) as unknown as typeof fetch;
  const resolved = await resolveDeployment(config, hanging, referencedProviders({ name: 'x', version: 1, extensions: {} }, config));
  assert.deepEqual(asked, ['x']);
  assert.deepEqual(resolved.providers.hosted.models, { big: { contextWindow: 1000 } }, 'an unasked provider keeps its hand-written models');
  assert.equal(parseDefinition({ name: 'y', version: 1, model: 'hosted/big', extensions: {} }, await resolveDeployment(parseDeployment({ ...config, defaultModel: 'spare/none' }), listing([]), ['hosted']), {}).model, 'hosted/big', 'a default the agent does not use is not checked');
});

test('defaultModel must resolve to a model a provider lists or the deployment writes', async () => {
  const bad = (defaultModel: string) => resolveDeployment(parseDeployment({ ...thin, defaultModel }), listing([{ id: 'ids-only' }]));
  assert.equal((await bad('local/ids-only')).defaultModel, 'local/ids-only');
  await assert.rejects(bad('local/nope'), /defaultModel: model local\/nope is not configured/);
  await assert.rejects(bad('nope/a'), /not configured/);
});

const oldPinned = { name: 'reviewer', version: 4, status: 'retired', description: 7, maxTurns: 80, prompt: 'prompts/old.md', extensions: { coding: {} } };

test('a repo bundle is refused for an unknown key, a non-enum status, a non-string description and a prompt path', () => {
  const ok = { name: 'reviewer', version: 4, extensions: { coding: {} } };
  assert.deepEqual(bundleProblems({ ...ok, status: 'promoted', description: 'd', model: 'local/m', prompt: 'prompt.md', exec: { timeoutSeconds: 5 }, retention: { idleDays: 3 } }), []);
  assert.deepEqual(bundleProblems(oldPinned), ['unknown key maxTurns', 'status must be draft or promoted', 'description must be a string', 'prompt must be a bare file name']);
  for (const prompt of ['../x.md', 'a\\b.md', '']) assert.match(bundleProblems({ ...ok, prompt }).join(), /bare file name/);
  assert.match(bundleProblems({ ...ok, extensions: undefined }).join(), /extensions must be/);
  assert.match(bundleProblems({ ...ok, model: 'nomodel', retention: { days: 1 } }).join(), /provider\/model.*retention must be/);
});

test('the same old-shaped content still loads as a pinned snapshot, which parseDefinition never holds to the bundle contract', () => {
  const quiet = mock.method(console, 'error', () => {});
  try {
    const def = parseDefinition(oldPinned, parseDeployment(deployment), catalog);
    assert.equal(def.prompt, 'prompts/old.md');
  } finally {
    quiet.mock.restore();
  }
});

const two = { providers: { local: { baseUrl: 'http://x/v1', models: { a: { contextWindow: 4096 }, b: { contextWindow: 8192 } } }, clef: { baseUrl: 'http://clef/v1', api: 'systemone' as const, models: { clef: { contextWindow: 8192 } } } } };

test('the available models are the hand-written and then the discovered ones, decision models left out', async () => {
  const resolved = await resolveDeployment(parseDeployment(two), listing([{ id: 'c', meta: { n_ctx: 2048 } }, { id: 'ids-only' }]));
  assert.deepEqual(availableModels(resolved).map((m) => m.name), ['local/a', 'local/b', 'local/c', 'local/ids-only']);
  const warn = mock.method(console, 'error', () => {});
  const down = (async () => { throw new Error('refused'); }) as unknown as typeof fetch;
  assert.deepEqual(availableModels(await resolveDeployment(parseDeployment(two), down)).map((m) => m.name), ['local/a', 'local/b'], 'a provider that cannot list offers its hand-written models');
  warn.mock.restore();
});

test('a session model resolves: its pick, the agent\'s, the Settings default, the deployment\'s, then the first available', () => {
  const d = parseDeployment({ ...two, defaultModel: 'local/b' });
  const bare = parseDeployment(two);
  assert.equal(resolveModel('local/a', d, { session: 'local/b', default: 'local/a' }), 'local/b');
  assert.equal(resolveModel('local/a', d, { default: 'local/b' }), 'local/a');
  assert.equal(resolveModel(undefined, bare, { default: 'local/b' }), 'local/b');
  assert.equal(resolveModel(undefined, d, {}), 'local/b');
  assert.equal(resolveModel(undefined, bare, {}), 'local/a', 'no default anywhere: the first available');
  const warn = mock.method(console, 'error', () => {});
  assert.equal(resolveModel(undefined, bare, { session: 'local/gone', default: 'local/gone' }), 'local/a', 'a pick or default no longer available is skipped');
  assert.equal(warn.mock.callCount(), 2);
  warn.mock.restore();
  assert.equal(parseDefinition({ name: 'x', version: 1, extensions: {} }, bare, {}, undefined, { session: 'local/b' }).model, 'local/b');
  assert.throws(() => parseDefinition({ name: 'x', version: 1, extensions: {} }, parseDeployment({ providers: { local: { baseUrl: 'http://x/v1' } } }), {}), /no model is available/);
});

test('a deployment with no defaultModel loads, and a session start then asks every provider for the first available', async () => {
  const d = parseDeployment({ providers: { ...two.providers, hosted: { baseUrl: 'http://h/v1' } } });
  assert.equal(d.defaultModel, undefined);
  assert.deepEqual(referencedProviders({ name: 'x', version: 1, extensions: {} }, d).sort(), ['clef', 'hosted', 'local']);
  assert.deepEqual(referencedProviders({ name: 'x', version: 1, extensions: {} }, d, { session: 'hosted/m', default: 'local/a' }).sort(), ['hosted', 'local']);
  assert.equal((await resolveDeployment(d, listing([]))).defaultModel, undefined);
});

test('the session\'s pick and the Settings default are read from the session dir', async () => {
  const dir = dirs.make('quack-choice-');
  assert.deepEqual(readModelChoice(dir), {});
  await writeFile(join(dir, 'model'), 'local/b\n');
  await writeFile(join(dir, 'default-model'), 'local/a');
  assert.deepEqual(readModelChoice(dir), { session: 'local/b', default: 'local/a' });
});

test('compaction.idle validates enabled and threshold in (0, 1) and forwards to AgentSpec', async () => {
  const base = { name: 'quack', version: 1, extensions: {} };
  assert.deepEqual(bundleProblems({ ...base, compaction: { idle: { enabled: true, threshold: 0.1 } } }), []);
  assert.deepEqual(bundleProblems({ ...base, compaction: { idle: { enabled: false } } }), []);
  assert.ok(bundleProblems({ ...base, compaction: { idle: { enabled: 'yes' } } }).some((p) => /enabled/.test(p)));
  assert.ok(bundleProblems({ ...base, compaction: { idle: { enabled: true, threshold: 0 } } }).some((p) => /threshold/.test(p)));
  assert.ok(bundleProblems({ ...base, compaction: { idle: { enabled: true, threshold: 1 } } }).some((p) => /threshold/.test(p)));
  assert.ok(bundleProblems({ ...base, compaction: { idle: { enabled: true, extra: 1 } } }).some((p) => /extra/.test(p)));
  assert.ok(bundleProblems({ ...base, compaction: { other: {} } }).some((p) => /other/.test(p)));
  const def = parseDefinition({ ...base, compaction: { idle: { enabled: true, threshold: 0.15 } } }, parseDeployment(two), {});
  const spec = await agentSpec(def, {});
  assert.deepEqual(spec.compaction, { idle: { enabled: true, threshold: 0.15 } });
});

test('multi-protocol providers discover chat + decision models, skip embeddings, hide decision models from availableModels, and build both on one provider', async () => {
  const deployment = parseDeployment({
    providers: {
      local: {
        baseUrl: 'http://swap/v1',
        apis: ['openai-completions', 'systemone'],
        models: {
          'chat-a': { contextWindow: 32768 },
          'clef-extra': { api: 'pi-decision', contextWindow: 8192 },
        },
      },
      classify: {
        baseUrl: 'http://classify/v1',
        api: 'llama-cpp-classify',
        models: { 'llama-clf': { contextWindow: 4096 } },
      },
    },
  });
  const fakeFetch: typeof fetch = async () =>
    new Response(JSON.stringify({
      data: [
        { id: 'chat-a', context_length: 32768, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
        { id: 'clef', context_length: 16384, architecture: { input_modalities: ['text', 'image'], output_modalities: ['decisions'] }, capabilities: { decisions: true, vision: true } },
        { id: 'qwen3-embed', context_length: 4096, architecture: { input_modalities: ['text'], output_modalities: ['text'] }, capabilities: { embeddings: true } },
      ],
    }), { status: 200 });

  const resolved = await resolveDeployment(deployment, fakeFetch);
  assert.equal(resolved.providers.local.models?.['qwen3-embed'], undefined, 'embedding models are skipped automatically');
  assert.equal(resolved.providers.local.models?.clef?.api, 'systemone');
  assert.equal(resolved.providers.local.models?.clef?.contextWindow, 16384);
  assert.deepEqual(availableModels(resolved).map((m) => m.name), ['local/chat-a']);

  const built = buildModels(resolved);
  assert.equal(built.getModel('local', 'chat-a')?.api, 'openai-completions');
  assert.equal(built.getModelOfType('classifier', 'local', 'clef')?.api, 'typesafe-system-one');
  assert.equal(built.getModelOfType('classifier', 'local', 'clef-extra')?.api, 'pi-decision');
  assert.equal(built.getModelOfType('classifier', 'classify', 'llama-clf')?.api, 'llama-cpp-classify');

  // Reversed apis order (decision-first) must still default api-less models to chat and support openai-decisions.
  const reversed = parseDeployment({
    providers: {
      mixed: {
        baseUrl: 'http://swap/v1',
        apis: ['openai-decisions', 'openai-completions'],
        models: {
          'chat-default': { contextWindow: 32768 },
          'dec-1': { api: 'openai-decisions', contextWindow: 8192 },
        },
      },
    },
  });
  assert.deepEqual(availableModels(reversed).map((m) => m.name), ['mixed/chat-default']);
  const builtRev = buildModels(reversed);
  assert.equal(builtRev.getModel('mixed', 'chat-default')?.api, 'openai-completions');
  assert.equal(builtRev.getModelOfType('classifier', 'mixed', 'dec-1')?.api, 'openai-decisions');
});

test('buildModels resolves provider API keys from an explicit env map without reading process.env', async () => {
  const dep = parseDeployment({
    defaultModel: 'local/qwen',
    providers: {
      local: {
        baseUrl: 'http://swap/v1',
        apiKeyEnv: 'QUACK_PROVIDER_LOCAL_API_KEY_TEST_ONLY',
        models: { qwen: { contextWindow: 8192 }, clef: { api: 'systemone', contextWindow: 8192 } },
      },
    },
  });
  assert.equal(await buildModels(dep).getAuth('local'), undefined);
  assert.equal(await buildModels(dep, { QUACK_PROVIDER_LOCAL_API_KEY_TEST_ONLY: '' }).getAuth('local'), undefined);
  assert.equal(await buildModels(dep, { QUACK_PROVIDER_LOCAL_API_KEY_TEST_ONLY: '   \t\n  ' }).getAuth('local'), undefined);
  const resolved = await buildModels(dep, { QUACK_PROVIDER_LOCAL_API_KEY_TEST_ONLY: 'secret-val' }).getAuth('local');
  assert.equal(resolved?.auth.apiKey, 'secret-val');
  const padded = await buildModels(dep, { QUACK_PROVIDER_LOCAL_API_KEY_TEST_ONLY: '  secret-val  ' }).getAuth('local');
  assert.equal(padded?.auth.apiKey, 'secret-val');
});

test('openai-completions chat models enable promptCacheKeyMode and session affinity headers consistently across session turns', async () => {
  const srv = await captureChatServer();
  const dir = dirs.make('quack-affinity-');
  const prev = process.env.QUACK_AFFINITY_TEST_KEY;
  try {
    process.env.QUACK_AFFINITY_TEST_KEY = 'k';
    const dep = parseDeployment({
      defaultModel: 'local/qwen4',
      providers: { local: { baseUrl: srv.baseUrl, apiKeyEnv: 'QUACK_AFFINITY_TEST_KEY', models: { qwen4: { contextWindow: 65536, maxTokens: 4096 } } } },
    });
    const models = buildModels(dep);
    const built = models.getModel('local', 'qwen4') as { compat?: Record<string, unknown> } | undefined;
    assert.equal(built?.compat?.promptCacheKeyMode, 'enabled');
    assert.equal(built?.compat?.sendSessionAffinityHeaders, true);
    assert.equal(built?.compat?.supportsMidConvoSystemMessages, undefined);
    assert.equal(built?.compat?.supportsMidConvoToolAdditions, undefined);

    const session = await openSession({ dir, models, agent: { model: { provider: 'local', modelId: 'qwen4' } } });
    try {
      await session.submit('turn one', 'r-1', true);
      await session.submit('turn two', 'r-2', true);
    } finally {
      await session.close();
    }
    assert.equal(srv.bodies.length, 2);
    const key1 = srv.bodies[0]?.prompt_cache_key;
    assert.equal(typeof key1, 'string');
    assert.ok((key1 as string).length > 0);
    assert.equal(srv.bodies[1]?.prompt_cache_key, key1, 'prompt_cache_key stays stable across turns');
    assert.equal(srv.headers[0]?.['x-session-affinity'], key1);
    assert.equal(srv.headers[1]?.['x-session-affinity'], key1);
    assert.equal(srv.headers[0]?.session_id, key1);
    assert.equal(srv.headers[0]?.['x-client-request-id'], key1);
  } finally {
    if (prev === undefined) delete process.env.QUACK_AFFINITY_TEST_KEY;
    else process.env.QUACK_AFFINITY_TEST_KEY = prev;
    await srv.close();
  }
});

test('providersNeedingDiscovery skips live /models when all referenced models are explicitly configured and falls back for unconfigured ones', () => {
  const config = parseDeployment({
    defaultModel: 'local/qwen4',
    providers: {
      local: { baseUrl: 'http://swap/v1', models: { qwen4: { contextWindow: 131072, maxTokens: 16384 }, bare: {} } },
      clef: { baseUrl: 'http://clef/v1', api: 'systemone', models: { clef: { contextWindow: 8192 } } },
      hosted: { baseUrl: 'http://hosted/v1', models: { claude: { contextWindow: 200000 } } },
      vision: { baseUrl: 'http://vision/v1' },
    },
  });
  const fullyConfigured = {
    name: 'quack', version: 1, model: 'local/qwen4',
    extensions: { judge: { decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 }, judgeModel: { provider: 'hosted', modelId: 'claude' } } },
  };
  assert.deepEqual(providersNeedingDiscovery(fullyConfigured, config), [], 'all referenced models have contextWindow configured');
  assert.deepEqual(providersNeedingDiscovery({ name: 'quack', version: 1, extensions: {} }, config), [], 'deployment defaultModel is already configured');
  assert.deepEqual(providersNeedingDiscovery(fullyConfigured, config, { session: 'local/peer/deepseek' }), ['local'], 'unconfigured session pick triggers discovery');
  assert.deepEqual(providersNeedingDiscovery({ ...fullyConfigured, model: 'local/bare' }, config), ['local'], 'model without contextWindow still discovers');
  assert.deepEqual(
    providersNeedingDiscovery({ ...fullyConfigured, extensions: { workflows: { visionModel: { provider: 'vision', modelId: 'v' } } } }, config),
    ['vision'],
    'unconfigured extension model discovers only its provider',
  );
  const emptyDeployment = parseDeployment({ providers: { local: { baseUrl: 'http://swap/v1' } } });
  assert.deepEqual(providersNeedingDiscovery({ name: 'quack', version: 1, extensions: {} }, emptyDeployment), ['local'], 'no configured models at all discovers all providers');
  const bareOnly = parseDeployment({ providers: { local: { baseUrl: 'http://swap/v1', models: { bare: {} } } } });
  assert.deepEqual(providersNeedingDiscovery({ name: 'quack', version: 1, extensions: {} }, bareOnly), ['local'], 'fallback to first available model without contextWindow still triggers discovery');
  const configuredOnly = parseDeployment({ providers: { local: { baseUrl: 'http://swap/v1', models: { ready: { contextWindow: 65536 } } } } });
  assert.deepEqual(providersNeedingDiscovery({ name: 'quack', version: 1, extensions: {} }, configuredOnly), [], 'fallback to first available model with contextWindow skips discovery');
});

test('a pinned snapshot that binds a removed workflow (news.publish) loads without it', () => {
  const dep = parseDeployment(deployment);
  const raw = {
    name: 'news.publish', version: 1, status: 'promoted', prompt: 'prompt.md',
    extensions: { workflows: { workflow: 'news.publish' } },
  };
  const def = parseDefinition(raw, dep, catalog);
  assert.deepEqual(def.extensions, {});
});

test('isTranscriptionModel and findTranscriptionModel identify ASR models and exclude them from chat models', async () => {
  const nemotron = {
    id: 'nemotron-asr',
    architecture: { input_modalities: ['audio'], modality: 'audio->text', output_modalities: ['text'] },
    capabilities: { audio_transcriptions: true },
  };
  const archOnly = {
    id: 'whisper-v3',
    architecture: { input_modalities: ['audio'], output_modalities: ['text'] },
  };
  const capOnly = { id: 'asr-cap', capabilities: { audio_transcriptions: true } };
  const omni = {
    id: 'omni-chat',
    architecture: { input_modalities: ['text', 'audio'], output_modalities: ['text'] },
  };
  const chat = { id: 'qwen', architecture: { input_modalities: ['text'], output_modalities: ['text'] } };
  const embed = { id: 'qwen3-embed', capabilities: { embeddings: true } };

  assert.equal(isTranscriptionModel(nemotron), true);
  assert.equal(isTranscriptionModel(archOnly), true);
  assert.equal(isTranscriptionModel(capOnly), true);
  assert.equal(isTranscriptionModel(omni), false, 'multimodal text+audio chat models are not transcription-only');
  assert.equal(isTranscriptionModel(chat), false);
  assert.equal(isTranscriptionModel(embed), false);

  assert.equal(findTranscriptionModel({ data: [chat, embed, nemotron, archOnly] }), 'nemotron-asr');
  assert.equal(findTranscriptionModel({ data: [chat, omni, archOnly] }), 'whisper-v3');
  assert.equal(findTranscriptionModel({ data: [chat, omni, embed] }), undefined);
  assert.equal(findTranscriptionModel(null), undefined);

  const resolved = await resolveDeployment(
    parseDeployment({ providers: { local: { baseUrl: 'http://x/v1', models: { qwen: { contextWindow: 8192 } } } } }),
    listing([chat, omni, nemotron, archOnly, capOnly]),
  );
  assert.deepEqual(availableModels(resolved).map((m) => m.name), ['local/qwen', 'local/omni-chat']);
});
