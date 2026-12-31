import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension } from '@earendil-works/pi-durable';
import { artifactsExtension, evalNowMs, seal, type ArtifactKind, type EvalAdapter } from '@quack/sdk';
import { jsonRes } from '@quack/sdk/testing';
import { openSession } from '@quack/session';
import { evaluateAgentPass, mergeAgentBundle, scoreRecordedTrial, shouldRegrade } from '../src/agent-runner.ts';
import { runEvalCli } from '../src/cli.ts';
import { buildTrialEnv, bundleRepoRefs, captureCase, openBlobStore, prepareWorkspace, runAgentTrial, startVcrServer } from '../src/index.ts';
import { createEvalHarness, evalReq, mkAgentCase, mkMetrics, routedEvalFetch, urlStr } from './helpers.ts';

const h = createEvalHarness();
afterEach(() => h.cleanup());

let sharedGit!: { sessionDir: string; repoDir: string; baseSha: string; headSha: string };
before(() => {
  const sessionDir = mkdtempSync(join(tmpdir(), 'quack-git-shared-'));
  const repoDir = join(sessionDir, 'workspace', 'demo');
  sharedGit = { sessionDir, repoDir, ...makeTestGitRepo(repoDir) };
});
after(() => rmSync(sharedGit.sessionDir, { recursive: true, force: true }));

const STUB_METRICS = mkMetrics({ wallMs: 10, activeMs: 10, tokens: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 } });

function makeTestGitRepo(root: string): { baseSha: string; headSha: string } {
  mkdirSync(root, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env }).trim();
  git(['init', '-q', '-b', 'main']);
  writeFileSync(join(root, 'code.ts'), 'export const v = 1;\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);
  git(['checkout', '-q', '-b', 'pr-branch']);
  writeFileSync(join(root, 'code.ts'), 'export const v = 2;\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'head']);
  return { baseSha, headSha: git(['rev-parse', 'HEAD']) };
}

test('buildTrialEnv passes toolchain and provider keys only, stripping host secrets', () => {
  const deployment = { providers: { local: { baseUrl: 'http://127.0.0.1:11436/v1', models: { qwen: {} } } } } as never;
  const out = buildTrialEnv(deployment, { QUACK_SESSION_KEY: 'eval:r1:c1:0' }, {
    PATH: '/usr/bin', QUACK_LOCAL_API_KEY: 'local-key',
    QUACK_ADMIN_TOKEN: 'secret-admin', LANGFUSE_SECRET_KEY: 'secret-lf', QUACK_PROXY_SECRET: 'secret-proxy',
  });
  assert.deepEqual([out.PATH, out.QUACK_LOCAL_API_KEY, out.QUACK_SESSION_KEY, out.QUACK_ADMIN_TOKEN, out.LANGFUSE_SECRET_KEY, out.QUACK_PROXY_SECRET], ['/usr/bin', 'local-key', 'eval:r1:c1:0', undefined, undefined, undefined]);
});

test('evalNowMs parses frozen ISO timestamps, epoch ms, and falls back to wall clock', () => {
  assert.equal(evalNowMs({ QUACK_EVAL_NOW: '2026-11-28T10:00:00.000Z' }), Date.parse('2026-11-28T10:00:00.000Z'));
  assert.equal(evalNowMs({ QUACK_EVAL_NOW: '1700000000000' }), 1700000000000);
  assert.ok(evalNowMs({}) > 0 && evalNowMs({ QUACK_EVAL_NOW: 'invalid' }) > 0);
});

test('HTTP VCR replays recorded responses offline, rejects misses with 599, and records in record mode', async () => {
  const strict = await startVcrServer({
    mode: 'strict-offline',
    cassette: { version: 1, entries: [{ method: 'GET', url: 'https://example.com/doc?b=2&a=1', status: 200, contentType: 'text/plain', body: 'pinned page' }] },
  });
  h.track(() => strict.close());
  const hit = await fetch(`${strict.fetchProxyUrl}?url=${encodeURIComponent('https://example.com/doc?a=1&b=2')}`);
  assert.deepEqual([hit.status, await hit.text()], [200, 'pinned page']);
  const miss = await fetch(`${strict.fetchProxyUrl}?url=${encodeURIComponent('https://example.com/unseen')}`);
  assert.deepEqual([miss.status, strict.misses().length], [599, 1]);

  let seenHeaders: Record<string, string> = {};
  const recorder = await startVcrServer({
    mode: 'record',
    upstreamBase: { sleeper: 'https://api.sleeper.app' },
    fetchImpl: async (url, init) => (seenHeaders = (init?.headers ?? {}) as Record<string, string>, jsonRes({ week: 12, url: urlStr(url) })),
  });
  h.track(() => recorder.close());
  const r = await fetch(`${recorder.url}/__svc/sleeper/v1/state/nfl`, { headers: { 'x-api-key': 'k1', 'content-type': 'application/json' } });
  assert.deepEqual([r.status, ((await r.json()) as { week: number }).week, seenHeaders['x-api-key'], seenHeaders['content-type'], recorder.cassette().entries.length], [200, 12, 'k1', 'application/json', 1]);
});

test('git bundle mirror clones offline and seedFiles writes workspace files while rejecting traversal', () => {
  const sessionDir = h.dir('quack-ws-sess-');
  const cloneDir = h.dir('quack-git-clone-');
  const blobs = openBlobStore();
  const { repoDir, baseSha, headSha } = sharedGit;

  const bundleBlob = bundleRepoRefs(repoDir, baseSha, headSha, blobs);
  assert.ok(bundleBlob);
  const seedBlob = blobs.put(JSON.stringify({ 'notes/plan.md': 'hello' }));
  const ws = prepareWorkspace({ owner: 'acme', repo: 'demo', baseSha, headSha, gitBundleBlob: bundleBlob, seedFilesBlob: seedBlob }, sessionDir, blobs);
  h.track(() => ws.close());
  assert.ok(ws.gitBaseUrl);
  execFileSync('git', ['clone', '-q', `${ws.gitBaseUrl}/acme/demo.git`, join(cloneDir, 'repo')]);
  assert.equal(readFileSync(join(cloneDir, 'repo', 'code.ts'), 'utf8'), 'export const v = 2;\n');
  assert.equal(readFileSync(join(sessionDir, 'workspace', 'notes/plan.md'), 'utf8'), 'hello');

  assert.throws(() => prepareWorkspace({ seedFilesBlob: blobs.put(JSON.stringify({ '../escape.txt': 'nope' })) }, sessionDir, blobs), /escapes workspace/);
});

test('runAgentTrial injects frozen clock, VCR proxies, sleeper pinned facts, and preserves eval session dir', async () => {
  const sessionsDir = h.dir('quack-agent-sess-');
  const blobs = openBlobStore();
  let capturedEnv: Record<string, string> = {};
  let capturedSessionDir = '';

  const stubAdapter: EvalAdapter = { kind: 'github.review', services: { 'github.pr': async () => ({ env: { QUACK_SESSION_LISTENER_URL: 'http://127.0.0.1:1' }, captured: [], close: async () => {} }) } };
  const evalCase = mkAgentCase('pr-1', {
    agentKind: 'reviewer', inputs: ['Review PR'],
    fixture: { frozenNow: '2026-11-28T09:00:00Z', docs: { 'github.pr': { pr: { number: 1 } } }, httpCassetteBlob: blobs.put(JSON.stringify({ version: 1, entries: [] })), workflowFactsBlob: blobs.put(JSON.stringify({ week: 12, team: 'T1' })) },
  }, { labels: { quality: 'bad' } });

  const out = await runAgentTrial(
    evalCase, { track: 'agent', agent: 'reviewer' }, { networkMode: 'strict-offline', sleeperMode: 'pinned-facts' }, { track: 'agent' },
    {
      adapters: [stubAdapter], blobs, deployment: { providers: {} } as never, models: createModels(), rateOf: () => undefined, agentsDir: sessionsDir, sessionsDir,
      executeTrial: async (ctx) => {
        capturedEnv = ctx.env;
        capturedSessionDir = ctx.sessionDir;
        writeFileSync(join(ctx.sessionDir, 'trace.txt'), 'preserved');
        return { sessionKey: ctx.sessionKey, delivered: [], verdict: null, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true, metrics: STUB_METRICS };
      },
    },
    { runId: 'run1', repeatIndex: 0 },
  );
  assert.deepEqual([out.passed, out.sessionKey, capturedEnv.QUACK_EVAL_NOW, capturedEnv.QUACK_SESSION_LISTENER_URL, existsSync(join(capturedSessionDir, 'trace.txt'))], [true, 'eval:run1:pr-1:0', '2026-11-28T09:00:00Z', 'http://127.0.0.1:1', true]);
  assert.ok(capturedEnv.QUACK_EVAL_FETCH_PROXY.includes('/__fetch') && capturedEnv.QUACK_EXA_URL.includes('/__svc/exa') && capturedEnv.QUACK_SLEEPER_API_URL.includes('/__svc/sleeper') && capturedEnv.QUACK_FANTASYCALC_URL.includes('/__svc/fantasycalc') && Boolean(capturedEnv.QUACK_SLEEPER_FACTS_FILE));
});

test('runAgentTrial skips VCR in live mode even when a cassette is attached and forwards real QUACK_EXA_API_KEY in live and record modes', async () => {
  const prevKey = process.env.QUACK_EXA_API_KEY;
  process.env.QUACK_EXA_API_KEY = 'real-exa-key-for-test';
  h.track(() => { if (prevKey === undefined) delete process.env.QUACK_EXA_API_KEY; else process.env.QUACK_EXA_API_KEY = prevKey; });
  const blobs = openBlobStore();
  const evalCase = mkAgentCase('res-1', { agentKind: 'researcher', inputs: ['Research'], fixture: { docs: {}, httpCassetteBlob: blobs.put(JSON.stringify({ version: 1, entries: [] })) } });
  const captureEnv = async (networkMode: 'live' | 'record' | 'strict-offline') => {
    let env: Record<string, string> = {};
    await runAgentTrial(evalCase, { track: 'agent', agent: 'researcher' }, { networkMode }, { track: 'agent' }, {
      adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(), rateOf: () => undefined, agentsDir: tmpdir(),
      executeTrial: async (ctx) => (env = ctx.env, { sessionKey: ctx.sessionKey, delivered: [], verdict: null, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true, metrics: STUB_METRICS }),
    }, { runId: `run-${networkMode}`, repeatIndex: 0 });
    return env;
  };
  const [liveEnv, recordEnv, offlineEnv] = [await captureEnv('live'), await captureEnv('record'), await captureEnv('strict-offline')];
  assert.deepEqual([liveEnv.QUACK_EXA_URL, liveEnv.QUACK_EVAL_FETCH_PROXY, liveEnv.QUACK_EXA_API_KEY], [undefined, undefined, 'real-exa-key-for-test']);
  assert.ok(recordEnv.QUACK_EXA_URL?.includes('/__svc/exa') && recordEnv.QUACK_EXA_API_KEY === 'real-exa-key-for-test');
  assert.ok(offlineEnv.QUACK_EXA_URL?.includes('/__svc/exa') && offlineEnv.QUACK_EXA_API_KEY === 'eval-vcr');
});

test('shouldRegrade triggers when a verdict has code gates plus a different model resolver, and skips code-only, decision-model, or matching verdicts', () => {
  const criteria = { track: 'agent' as const, evaluatorModels: { judgeModel: { provider: 'local', modelId: 'qwen3.8-27b' }, decisionModel: { provider: 'clef', modelId: 'clef' } } };
  const verdict = (checks: Array<{ id: string; resolvers: Record<string, number> }>) => ({
    passed: true, limitReached: false, score: 1, gatesFailed: [], rubric: 'github.reviewer@23', undecided: [],
    checks: checks.map((c) => ({ criterion: 'c', label: c.id, weight: 1, met: 1, units: 1, notes: [], ...c })),
  });
  assert.equal(shouldRegrade(verdict([{ id: 'gate', resolvers: { code: 1 } }, { id: 'model', resolvers: { 'qwen4-35b': 2 } }]), criteria), true);
  assert.equal(shouldRegrade(verdict([{ id: 'gate', resolvers: { code: 1 } }, { id: 'model', resolvers: { 'qwen3.8-27b': 2, clef: 3, none: 1 } }]), criteria), false);
  assert.equal(shouldRegrade(verdict([{ id: 'gate', resolvers: { code: 1 } }, { id: 'fast', resolvers: { clef: 4 } }]), criteria), false);
  assert.equal(shouldRegrade(verdict([{ id: 'gate', resolvers: { code: 1 } }]), criteria), false);
  assert.equal(shouldRegrade(verdict([{ id: 'fast', resolvers: { clef: 4 } }]), { track: 'agent', evaluatorModels: { judgeModel: { provider: 'local', modelId: 'qwen3.8-27b' } } }), true);
});

test('runAgentTrial in record mode persists recorded VCR entries to blobs, survives throws, and is protected from blob GC', async () => {
  const sessionsDir = h.dir('quack-record-vcr-');
  const blobs = openBlobStore();
  const store = h.store();
  const evalCase = mkAgentCase('sl-1', { agentKind: 'sleeper-lineup', inputs: ['Run'], fixture: { docs: {} } });
  let capturedSessionDir = '';

  const out = await runAgentTrial(evalCase, { track: 'agent', agent: 'sleeper-lineup' }, { networkMode: 'record' }, { track: 'agent' }, {
    adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(), rateOf: () => undefined, agentsDir: sessionsDir, sessionsDir,
    vcrFetch: async (url) => jsonRes({ url: urlStr(url), ok: true }),
    executeTrial: async (ctx) => {
      capturedSessionDir = ctx.sessionDir;
      assert.equal((await fetch(`${ctx.env.QUACK_FANTASYCALC_URL}/values`)).status, 200);
      return { sessionKey: ctx.sessionKey, delivered: [], verdict: null, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true, metrics: STUB_METRICS };
    },
  }, { runId: 'run-rec', repeatIndex: 0 });

  const blobHash = out.assertions.recordedCassetteBlob!;
  assert.ok(blobHash);
  const saved = JSON.parse(blobs.getText(blobHash)!) as { entries: Array<{ url: string }> };
  assert.deepEqual([saved.entries.length, saved.entries[0]!.url, existsSync(join(capturedSessionDir, 'vcr-cassette.json'))], [1, 'https://api.fantasycalc.com/values', true]);

  const ds = store.createDataset({ name: 'ds-rec', track: 'agent' });
  const storedCase = store.addDraftCase({ datasetId: ds.id, id: 'sl-1', track: 'agent', title: 'Sleeper 1', body: evalCase.body, provenance: evalCase.provenance });
  const run = store.createRun({ track: 'agent', name: 'rec', gitSha: 'abc', subject: { track: 'agent', agent: 'sleeper-lineup' }, datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1 }, [storedCase]);
  store.updateTrial(store.listTrials(run.id)[0]!.id, { status: 'completed', assertions: out.assertions, passed: true, metrics: STUB_METRICS });
  assert.ok(store.referencedBlobs().has(blobHash));

  let failedSessionDir = '';
  await assert.rejects(() => runAgentTrial(evalCase, { track: 'agent', agent: 'sleeper-lineup' }, { networkMode: 'record' }, { track: 'agent' }, {
    adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(), rateOf: () => undefined, agentsDir: sessionsDir, sessionsDir,
    vcrFetch: async () => jsonRes({ ok: true }),
    executeTrial: async (ctx) => { failedSessionDir = ctx.sessionDir; await fetch(`${ctx.env.QUACK_FANTASYCALC_URL}/after-boom`); throw new Error('trial exploded'); },
  }, { runId: 'run-rec-throw', repeatIndex: 0 }), /trial exploded/);
  assert.equal(existsSync(join(failedSessionDir, 'vcr-cassette.json')), true);
});

test('quack eval CLI manages datasets, rates, runs, baselines, and markdown comparisons against /apps/eval', async () => {
  const app = h.app({ settings: {} }, {
    executeTrial: async () => ({ passed: true, metrics: mkMetrics({ wallMs: 20, activeMs: 20, judgeMs: 20, turns: 0, requestsByModel: { qwen: 1 }, tokens: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20, reasoning: 0 }, estimatedCostUsd: 0.0005 }) }),
  });
  const routedFetch = routedEvalFetch(app);
  const runCmd = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runEvalCli(['--url', 'http://eval.test', ...args], {}, { stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, routedFetch);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  };
  assert.equal((await runCmd(['rate', 'local/qwen', '--in', '1', '--out', '2', '--local'])).code, 0);
  assert.match((await runCmd(['rates'])).stdout, /local\s+qwen\s+1\s+2/);
  const created = await runCmd(['dataset-create', 'cli-ds', '--track', 'judge', '--json']);
  assert.equal(created.code, 0);
  const ds = JSON.parse(created.stdout);
  app.store.addDraftCase({ id: 'c1', datasetId: ds.id, track: 'judge', title: 'C1', body: { artifactKind: 'k', versions: [{ version: 1, content: 'x', evidenceInputsBlob: app.blobs.put('{}') }] }, provenance: { capturedAt: '2026-11-28T00:00:00Z' } });
  assert.equal((await runCmd(['pin', ds.id, '--note', 'v1'])).code, 0);

  const r1 = JSON.parse((await runCmd(['judge-run', '--dataset', ds.id, '--kind', 'k', '--judge', 'local/qwen', '--name', 'base', '--json'])).stdout);
  const r2 = JSON.parse((await runCmd(['judge-run', '--dataset', ds.id, '--kind', 'k', '--judge', 'local/qwen', '--name', 'cand', '--json'])).stdout);
  await app.waitIdle();
  assert.equal((await runCmd(['baseline', r1.id, '--tag', 'v1'])).code, 0);
  const cmp = await runCmd(['compare', r1.id, r2.id, '--markdown']);
  assert.equal(cmp.code, 0);
  assert.match(cmp.stdout, /# Eval Comparison: cand vs base/);
});

test('mergeAgentBundle forwards reasoningEffort, strips home/github offline, and resolves workflow/agent aliases', () => {
  const dir = h.dir('quack-merge-');
  const agentsDir = join(dir, 'agents');
  const writeAgent = (name: string, def: Record<string, unknown>, prompt = 'Prompt.') => {
    mkdirSync(join(agentsDir, name), { recursive: true });
    writeFileSync(join(agentsDir, name, 'agent.json'), JSON.stringify(def));
    writeFileSync(join(agentsDir, name, 'prompt.md'), prompt);
  };

  writeAgent('reviewer', { name: 'reviewer', version: 1, prompt: 'prompt.md', extensions: {} }, 'Review.');
  const m1 = JSON.parse(readFileSync(mergeAgentBundle(agentsDir, { track: 'agent', agent: 'reviewer', model: { provider: 'local', modelId: 'qwen4-35b', params: { thinkingLevel: 'xhigh' } } }, join(dir, 'o1')), 'utf8'));
  assert.deepEqual([m1.model, m1.reasoningEffort], ['local/qwen4-35b', 'xhigh']);

  writeAgent('quack', { name: 'quack', version: 27, prompt: 'prompt.md', aliases: ['contracts'], extensions: { home: {}, github: { deferred: true }, research: { deferred: true }, contracts: { deferred: true }, skills: {}, delivery: {} } }, 'Generalist.');
  const noListener = JSON.parse(readFileSync(mergeAgentBundle(agentsDir, { track: 'agent', agent: 'quack' }, join(dir, 'o2')), 'utf8')) as { extensions: Record<string, unknown> };
  assert.deepEqual(['home' in noListener.extensions, 'github' in noListener.extensions, 'research' in noListener.extensions, 'contracts' in noListener.extensions, 'skills' in noListener.extensions, 'delivery' in noListener.extensions], [false, false, true, true, true, true]);

  const withListener = JSON.parse(readFileSync(mergeAgentBundle(agentsDir, { track: 'agent', agent: 'quack' }, join(dir, 'o3'), [], { hasSessionListener: true }), 'utf8')) as { extensions: Record<string, unknown> };
  assert.deepEqual(['home' in withListener.extensions, 'github' in withListener.extensions], [false, true]);

  const wfs = [{
    name: 'sleeper.lineup', prompt: 'Lineup prompt from manifest.', aliases: ['sleeper-lineup'],
    definition: { name: 'sleeper.lineup', version: 1, status: 'promoted', prompt: 'prompt.md', extensions: { workflows: { workflow: 'sleeper.lineup' }, judge: { maxRevisions: 1 } } },
  }];
  const wfOut = join(dir, 'o4');
  const wfMerged = JSON.parse(readFileSync(mergeAgentBundle(agentsDir, { track: 'agent', agent: 'sleeper-lineup', model: { provider: 'local', modelId: 'qwen4-35b' }, workflowOverrides: { decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 } } }, wfOut, wfs), 'utf8'));
  assert.deepEqual([wfMerged.model, wfMerged.extensions.workflows.workflow, wfMerged.extensions.workflows.decisionModel.modelId, readFileSync(join(wfOut, 'prompt.md'), 'utf8')], ['local/qwen4-35b', 'sleeper.lineup', 'clef', 'Lineup prompt from manifest.']);

  const patchedOut = join(dir, 'o5');
  const patchedDef = JSON.parse(readFileSync(mergeAgentBundle(agentsDir, { track: 'agent', agent: 'sleeper.lineup', configPatch: { prompt: 'custom.md' }, promptOverride: 'Patched prompt.' }, patchedOut, wfs), 'utf8'));
  assert.deepEqual([patchedDef.prompt, readFileSync(join(patchedOut, 'custom.md'), 'utf8')], ['custom.md', 'Patched prompt.']);

  const aliasOut = join(dir, 'o6');
  const aliasDef = JSON.parse(readFileSync(mergeAgentBundle(agentsDir, { track: 'agent', agent: 'contracts' }, aliasOut, wfs), 'utf8'));
  assert.deepEqual([aliasDef.name, aliasDef.extensions.home, readFileSync(join(aliasOut, 'prompt.md'), 'utf8')], ['quack', undefined, 'Generalist.']);
});

test('captureCase auto-discovers local session workspace git repo when gitRepoDir is omitted', async () => {
  const blobs = openBlobStore();
  const { sessionDir, baseSha, headSha } = sharedGit;
  const exp = {
    session: { key: 'github:acme/demo#42', agent: 'reviewer', title: 'PR #42' },
    transcript: [{ kind: 'pi.user', model: [{ role: 'user', content: 'Review PR #42' }] }],
    artifacts: [],
    docs: { 'github.pr': { pr: { owner: 'acme', repo: 'demo', number: 42, baseRef: 'main', headSha } } },
  };
  const draft = await captureCase({ datasetId: 'ds-pr', track: 'agent', sessionKey: 'github:acme/demo#42' }, {
    distributorUrl: 'http://dist.local', fetch: async () => jsonRes(exp), adapters: [], blobs, localSessionDir: () => sessionDir,
  });
  const ws = (draft.body as { fixture: { workspace?: { baseSha?: string; headSha?: string; gitBundleBlob?: string } } }).fixture.workspace;
  assert.ok(ws?.gitBundleBlob);
  assert.deepEqual([ws?.headSha, ws?.baseSha], [headSha, baseSha]);
});

test('POST /datasets/:id/hydrate-bundles backfills missing git bundles and pins a hydrated version', async () => {
  const { repoDir, baseSha, headSha } = sharedGit;

  const app = h.app({ settings: { maxConcurrency: 1, defaultRetainDays: 7, allowHostPaths: true }, deployment: { providers: {} } as never }, { adapters: [], models: createModels() });
  const ds = app.store.createDataset({ name: 'reviewer-core', track: 'agent', description: '' });
  app.store.addDraftCase({
    id: 'pr-42', datasetId: ds.id, track: 'agent', title: 'PR #42',
    body: { agentKind: 'reviewer', inputs: ['Review'], fixture: { docs: { 'github.pr': { pr: { owner: 'acme', repo: 'demo', baseRef: 'main', headSha } } }, workspace: { owner: 'acme', repo: 'demo', headSha } } },
    provenance: { capturedAt: '2026-12-01T00:00:00Z' },
  });
  app.store.pinVersion(ds.id, 'v1 unbundled');

  const res = await evalReq<{ hydrated: number; skipped: number; failed: unknown[]; pinnedVersion?: number }>(app, 'POST', `/datasets/${ds.id}/hydrate-bundles`, { version: 1, gitRepoDir: repoDir, pinNote: 'v2 offline bundles' });
  assert.deepEqual([res.status, res.data.hydrated, res.data.skipped, res.data.failed, res.data.pinnedVersion], [200, 1, 0, [], 2]);

  const v2Cases = app.store.getVersionCases(ds.id, 2);
  const ws = (v2Cases[0]!.body as { fixture: { workspace?: { baseSha?: string; gitBundleBlob?: string } } }).fixture.workspace;
  assert.ok(ws?.gitBundleBlob && app.blobs.has(ws.gitBundleBlob));
  assert.equal(ws.baseSha, baseSha);

  const draftDs = app.store.createDataset({ name: 'draft-only', track: 'agent', description: '' });
  app.store.addDraftCase({ id: 'pr-draft', datasetId: draftDs.id, track: 'agent', title: 'Draft PR', body: { agentKind: 'reviewer', inputs: ['Review'], fixture: { docs: {}, workspace: { owner: 'acme', repo: 'demo', headSha } } }, provenance: { capturedAt: '2026-12-01T00:00:00Z' } });
  assert.equal((await evalReq(app, 'POST', `/datasets/${draftDs.id}/hydrate-bundles`, { gitRepoDir: repoDir })).status, 200);
  const remainingDrafts = app.store.listDraftCases(draftDs.id);
  assert.equal(remainingDrafts.length, 1);
  assert.ok((remainingDrafts[0]!.body as { fixture: { workspace?: { gitBundleBlob?: string } } }).fixture.workspace?.gitBundleBlob);
  assert.equal((await evalReq(app, 'POST', `/datasets/${ds.id}/hydrate-bundles`, { version: 0 })).status, 400);

  const lockedApp = h.app({ settings: { maxConcurrency: 1, defaultRetainDays: 7, allowHostPaths: false }, deployment: { providers: {} } as never }, { adapters: [], models: createModels() });
  const lockedDs = lockedApp.store.createDataset({ name: 'locked-ds', track: 'agent', description: '' });
  assert.equal((await evalReq(lockedApp, 'POST', `/datasets/${lockedDs.id}/hydrate-bundles`, { gitRepoDir: repoDir })).status, 400);
});

test('evaluateAgentPass closes false-pass holes for delivery defaults, code gates, mustFind, zero-output, and workspace tool-use', () => {
  const baseAssertions = { delivered: false, codeScores: {}, finalScore: null, regraded: false };
  const generalCase = mkAgentCase('g1', { agentKind: 'general', inputs: ['Answer'], fixture: { docs: {} } });
  const wsCase = mkAgentCase('w1', { agentKind: 'general', inputs: ['Inspect'], fixture: { docs: {}, workspace: { owner: 'acme', repo: 'demo' } } });
  const reviewerCase = mkAgentCase('r1', { agentKind: 'reviewer', inputs: ['Review'], fixture: { docs: {} } });

  // Garbled 1-turn reply with no delivery fails for artifact-delivering roles, artifactKind criteria, or active service doubles.
  assert.equal(evaluateAgentPass(null, baseAssertions, { track: 'agent' }, STUB_METRICS, undefined, { subject: { agent: 'reviewer' }, evalCase: reviewerCase, outcomeAnswer: 'garbled reply', toolCalls: 0 }), false);
  assert.equal(evaluateAgentPass(null, baseAssertions, { track: 'agent' }, STUB_METRICS, undefined, { subject: { agent: 'sleeper-lineup' }, evalCase: generalCase, outcomeAnswer: 'garbled reply', toolCalls: 0 }), false);
  assert.equal(evaluateAgentPass(null, baseAssertions, { track: 'agent', artifactKind: 'contract.spec' }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: generalCase, outcomeAnswer: 'garbled reply', toolCalls: 0 }), false);
  assert.equal(evaluateAgentPass(null, baseAssertions, { track: 'agent' }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: generalCase, hasDoubles: true, outcomeAnswer: 'garbled reply', toolCalls: 0 }), false);

  // Explicit requireDelivered: false opts out of artifact delivery requirement.
  assert.equal(evaluateAgentPass(null, baseAssertions, { track: 'agent', requireDelivered: false }, STUB_METRICS, undefined, { subject: { agent: 'reviewer' }, evalCase: reviewerCase, outcomeAnswer: 'direct answer', toolCalls: 0 }), true);

  // Code gates fail by default when artifactKind is configured unless explicitly opted out.
  const failedGateAssertions = { delivered: true, codeScores: { 'contract.spec.code_gates_failed': 1 }, finalScore: 0.9, regraded: false };
  assert.equal(evaluateAgentPass(null, failedGateAssertions, { track: 'agent', artifactKind: 'contract.spec' }, STUB_METRICS), false);
  assert.equal(evaluateAgentPass(null, failedGateAssertions, { track: 'agent', artifactKind: 'contract.spec', requireZeroCodeGatesFailed: false }, STUB_METRICS), true);

  // Non-artifact suites reject empty answers and workspace cases with zero tool calls (unless mustFind all matched).
  assert.equal(evaluateAgentPass(null, baseAssertions, { track: 'agent' }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: generalCase, outcomeAnswer: '   ', toolCalls: 2 }), false);
  assert.equal(evaluateAgentPass(null, baseAssertions, { track: 'agent' }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: generalCase, outcomeAnswer: 'clear answer', toolCalls: 0 }), true);
  assert.equal(evaluateAgentPass(null, { ...baseAssertions, toolCalls: 0 }, { track: 'agent' }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: wsCase, outcomeAnswer: 'guessed answer', toolCalls: 0 }), false);
  assert.equal(evaluateAgentPass(null, { ...baseAssertions, toolCalls: 1 }, { track: 'agent' }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: wsCase, outcomeAnswer: 'verified answer', toolCalls: 1 }), true);
  assert.equal(evaluateAgentPass(null, { ...baseAssertions, toolCalls: 0 }, { track: 'agent', requireToolCalls: false }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: wsCase, outcomeAnswer: 'ok', toolCalls: 0 }), true);

  // Descriptive labels.mustFind is ignored for literal matching by default; opt-in requireMustFind enforces substring needles.
  const mustFindCase = mkAgentCase('m1', { agentKind: 'general', inputs: ['Find bug'], fixture: { docs: {}, workspace: { owner: 'acme', repo: 'demo' } } }, { labels: { mustFind: ['race condition'] } });
  assert.equal(evaluateAgentPass(null, { ...baseAssertions, missingMustFind: ['race condition'], toolCalls: 2 }, { track: 'agent' }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: mustFindCase, outcomeAnswer: 'looks fine', toolCalls: 2 }), true);
  assert.equal(evaluateAgentPass(null, { ...baseAssertions, missingMustFind: ['race condition'], toolCalls: 2 }, { track: 'agent', requireMustFind: true }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: mustFindCase, outcomeAnswer: 'looks fine', toolCalls: 2 }), false);
  assert.equal(evaluateAgentPass(null, { ...baseAssertions, toolCalls: 0 }, { track: 'agent' }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: mustFindCase, outcomeAnswer: 'Found race condition in handler.', toolCalls: 0 }), false);
  assert.equal(evaluateAgentPass(null, { ...baseAssertions, toolCalls: 0 }, { track: 'agent', requireMustFind: true }, STUB_METRICS, undefined, { subject: { agent: 'general' }, evalCase: mustFindCase, outcomeAnswer: 'Found race condition in handler.', toolCalls: 0 }), true);
});

test('scoreRecordedTrial skips secondary artifact keys, evaluates mustFind, tracks toolCalls, and fails pending outcomes', async () => {
  const blobs = openBlobStore();
  const baseDeps = { adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(), rateOf: () => undefined, agentsDir: tmpdir() };

  // 1) Pending session (no sqlite) with no delivery fails with an incomplete runError.
  const emptyDir = h.dir('quack-score-pending-');
  const pendingCase = mkAgentCase('pend-1', { agentKind: 'general', inputs: ['Hi'], fixture: { docs: {} } });
  const pendOut = await scoreRecordedTrial('eval:r:pend-1:0', emptyDir, { wallMs: 10, activeMs: 10 }, undefined, [], pendingCase, { track: 'agent', agent: 'general' }, { track: 'agent' }, baseDeps);
  assert.equal(pendOut.passed, false);
  assert.match(pendOut.error ?? '', /pending/);

  // 2) Session that seals secondary contract.changes + primary contract.spec, with tool calls and mustFind check.
  const sessDir = h.dir('quack-score-art-');
  mkdirSync(join(sessDir, 'workspace', 'artifacts'), { recursive: true });
  writeFileSync(join(sessDir, 'workspace', 'artifacts', 'changes.json'), '{"entries":[]}');
  writeFileSync(join(sessDir, 'workspace', 'artifacts', 'spec.md'), 'API spec covers Idempotency-Key handling.');
  const faux = fauxProvider({ provider: 'score-p', models: [{ id: 'm1' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('emit_artifacts', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Sealed contract spec with idempotency key support.'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const specKind: ArtifactKind = { kind: 'contract.spec', path: 'artifacts/spec.md' };
  const changesKind: ArtifactKind = { kind: 'contract.changes', path: 'artifacts/changes.json' };
  const emitTool = defineExtension({
    name: 'emit',
    tools: [{
      name: 'emit_artifacts',
      description: 'emit',
      parameters: {},
      execute: async (_args, api, ctx) => {
        await seal(api, changesKind, ctx);
        await seal(api, specKind, ctx);
        return { output: [{ type: 'text', text: 'sealed' }] };
      },
    }],
  });
  const sess = await openSession({ dir: sessDir, models, agent: { model: { provider: m.provider, modelId: m.id }, extensions: [artifactsExtension([changesKind, specKind]), emitTool] } });
  await sess.submit('Write contract spec', 'req-1', true);
  await sess.close();

  const contractCase = mkAgentCase('c-spec', { agentKind: 'contracts', inputs: ['Write spec'], fixture: { docs: {} } }, { labels: { mustFind: ['idempotency-key'] } });
  const passOut = await scoreRecordedTrial('eval:r:c-spec:0', sessDir, { wallMs: 50, activeMs: 40 }, undefined, [], contractCase, { track: 'agent', agent: 'contracts' }, { track: 'agent', requireMustFind: true }, baseDeps);
  assert.deepEqual([passOut.passed, passOut.assertions.delivered, passOut.assertions.toolCalls, passOut.assertions.missingMustFind], [true, true, 1, undefined]);
  assert.equal((passOut.delivered[0] as { kind: string }).kind, 'contract.spec');

  const missCase = mkAgentCase('c-miss', { agentKind: 'contracts', inputs: ['Write spec'], fixture: { docs: {} } }, { labels: { mustFind: ['idempotency-key', 'webhook-signature'] } });
  const defaultOut = await scoreRecordedTrial('eval:r:c-miss:0', sessDir, { wallMs: 50, activeMs: 40 }, undefined, [], missCase, { track: 'agent', agent: 'contracts' }, { track: 'agent' }, baseDeps);
  assert.deepEqual([defaultOut.passed, defaultOut.assertions.missingMustFind], [true, undefined]);
  const missOut = await scoreRecordedTrial('eval:r:c-miss:0', sessDir, { wallMs: 50, activeMs: 40 }, undefined, [], missCase, { track: 'agent', agent: 'contracts' }, { track: 'agent', requireMustFind: true }, baseDeps);
  assert.deepEqual([missOut.passed, missOut.assertions.missingMustFind], [false, ['webhook-signature']]);

  // 3) Secondary-only artifact (only .changes) does not satisfy delivery.
  const secDir = h.dir('quack-score-sec-');
  mkdirSync(join(secDir, 'workspace', 'artifacts'), { recursive: true });
  writeFileSync(join(secDir, 'workspace', 'artifacts', 'changes.json'), '{"entries":[]}');
  const fauxSec = fauxProvider({ provider: 'score-sec', models: [{ id: 'm1' }] });
  fauxSec.setResponses([fauxAssistantMessage(fauxToolCall('emit_only_changes', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  const secModels = createModels();
  secModels.setProvider(fauxSec.provider);
  const sm = fauxSec.getModel();
  const secTool = defineExtension({
    name: 'emit-sec',
    tools: [{ name: 'emit_only_changes', description: 'emit', parameters: {}, execute: async (_a, api, ctx) => { await seal(api, changesKind, ctx); return { output: [{ type: 'text', text: 'ok' }] }; } }],
  });
  const secSess = await openSession({ dir: secDir, models: secModels, agent: { model: { provider: sm.provider, modelId: sm.id }, extensions: [artifactsExtension([changesKind]), secTool] } });
  await secSess.submit('Write spec', 'req-sec', true);
  await secSess.close();

  const secOut = await scoreRecordedTrial('eval:r:sec:0', secDir, { wallMs: 20, activeMs: 20 }, undefined, [], contractCase, { track: 'agent', agent: 'contracts' }, { track: 'agent' }, baseDeps);
  assert.deepEqual([secOut.passed, secOut.assertions.delivered], [false, false]);
});
