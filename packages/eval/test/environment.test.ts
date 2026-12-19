import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createModels } from '@earendil-works/pi-ai';
import { evalNowMs, inProcessFetch, type AppContext, type EvalAdapter } from '@quack/sdk';
import { mergeAgentBundle, shouldRegrade } from '../src/agent-runner.ts';
import { runEvalCli } from '../src/cli.ts';
import { buildTrialEnv, bundleRepoRefs, captureCase, createEvalApp, openBlobStore, openEvalStore, prepareWorkspace, runAgentTrial, startVcrServer } from '../src/index.ts';
import type { EvalCase } from '../src/types.ts';

test('buildTrialEnv passes toolchain and provider keys only, stripping host secrets', () => {
  const deployment = { providers: { local: { baseUrl: 'http://127.0.0.1:11436/v1', models: { qwen: {} } } } } as never;
  const hostEnv = {
    PATH: '/usr/bin',
    QUACK_LOCAL_API_KEY: 'local-key',
    QUACK_ADMIN_TOKEN: 'secret-admin',
    LANGFUSE_SECRET_KEY: 'secret-lf',
    QUACK_PROXY_SECRET: 'secret-proxy',
  };
  const out = buildTrialEnv(deployment, { QUACK_SESSION_KEY: 'eval:r1:c1:0' }, hostEnv);
  assert.equal(out.PATH, '/usr/bin');
  assert.equal(out.QUACK_LOCAL_API_KEY, 'local-key');
  assert.equal(out.QUACK_SESSION_KEY, 'eval:r1:c1:0');
  assert.equal(out.QUACK_ADMIN_TOKEN, undefined);
  assert.equal(out.LANGFUSE_SECRET_KEY, undefined);
  assert.equal(out.QUACK_PROXY_SECRET, undefined);
});

test('evalNowMs parses frozen ISO timestamps, epoch ms, and falls back to wall clock', () => {
  assert.equal(evalNowMs({ QUACK_EVAL_NOW: '2026-11-28T10:00:00.000Z' }), Date.parse('2026-11-28T10:00:00.000Z'));
  assert.equal(evalNowMs({ QUACK_EVAL_NOW: '1700000000000' }), 1700000000000);
  assert.ok(evalNowMs({}) > 0);
  assert.ok(evalNowMs({ QUACK_EVAL_NOW: 'invalid' }) > 0);
});

test('HTTP VCR replays recorded responses offline, rejects misses with 599, and records in record mode', async () => {
  const strict = await startVcrServer({
    mode: 'strict-offline',
    cassette: { version: 1, entries: [{ method: 'GET', url: 'https://example.com/doc?b=2&a=1', status: 200, contentType: 'text/plain', body: 'pinned page' }] },
  });
  try {
    const hit = await fetch(`${strict.fetchProxyUrl}?url=${encodeURIComponent('https://example.com/doc?a=1&b=2')}`);
    assert.equal(hit.status, 200);
    assert.equal(await hit.text(), 'pinned page');

    const miss = await fetch(`${strict.fetchProxyUrl}?url=${encodeURIComponent('https://example.com/unseen')}`);
    assert.equal(miss.status, 599);
    assert.equal(strict.misses().length, 1);
  } finally {
    await strict.close();
  }

  let seenHeaders: Record<string, string> = {};
  const urlStr = (u: Parameters<typeof fetch>[0]) => (typeof u === 'string' ? u : u instanceof URL ? u.href : u.url);
  const recorder = await startVcrServer({
    mode: 'record',
    upstreamBase: { sleeper: 'https://api.sleeper.app' },
    fetchImpl: async (url, init) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify({ week: 12, url: urlStr(url) }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  try {
    const r = await fetch(`${recorder.url}/__svc/sleeper/v1/state/nfl`, { headers: { 'x-api-key': 'k1', 'content-type': 'application/json' } });
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as { week: number }).week, 12);
    assert.equal(seenHeaders['x-api-key'], 'k1');
    assert.equal(seenHeaders['content-type'], 'application/json');
    assert.equal(recorder.cassette().entries.length, 1);
  } finally {
    await recorder.close();
  }
});

test('git bundle mirror clones offline and seedFiles writes workspace files while rejecting traversal', () => {
  const work = mkdtempSync(join(tmpdir(), 'quack-git-src-'));
  const sessionDir = mkdtempSync(join(tmpdir(), 'quack-ws-sess-'));
  const cloneDir = mkdtempSync(join(tmpdir(), 'quack-git-clone-'));
  const blobs = openBlobStore();
  try {
    const git = (args: string[]) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
    git(['init', '-q']);
    writeFileSync(join(work, 'a.txt'), 'v1');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'base']);
    const baseSha = git(['rev-parse', 'HEAD']);
    writeFileSync(join(work, 'a.txt'), 'v2');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'head']);
    const headSha = git(['rev-parse', 'HEAD']);

    const bundleBlob = bundleRepoRefs(work, baseSha, headSha, blobs);
    assert.ok(bundleBlob);
    const seedBlob = blobs.put(JSON.stringify({ 'notes/plan.md': 'hello' }));
    const ws = prepareWorkspace({ owner: 'acme', repo: 'demo', baseSha, headSha, gitBundleBlob: bundleBlob, seedFilesBlob: seedBlob }, sessionDir, blobs);
    try {
      assert.ok(ws.gitBaseUrl);
      execFileSync('git', ['clone', '-q', `${ws.gitBaseUrl}/acme/demo.git`, join(cloneDir, 'repo')]);
      assert.equal(readFileSync(join(cloneDir, 'repo', 'a.txt'), 'utf8'), 'v2');
      assert.equal(readFileSync(join(sessionDir, 'workspace', 'notes/plan.md'), 'utf8'), 'hello');
    } finally {
      ws.close();
    }

    const badSeed = blobs.put(JSON.stringify({ '../escape.txt': 'nope' }));
    assert.throws(() => prepareWorkspace({ seedFilesBlob: badSeed }, sessionDir, blobs), /escapes workspace/);
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
    rmSync(cloneDir, { recursive: true, force: true });
  }
});

test('runAgentTrial injects frozen clock, VCR proxies, sleeper pinned facts, and preserves eval session dir', async () => {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'quack-agent-sess-'));
  const blobs = openBlobStore();
  const cassetteBlob = blobs.put(JSON.stringify({ version: 1, entries: [] }));
  const factsBlob = blobs.put(JSON.stringify({ week: 12, team: 'T1' }));
  let capturedEnv: Record<string, string> = {};
  let capturedSessionDir = '';

  const stubAdapter: EvalAdapter = {
    kind: 'github.review',
    services: {
      'github.pr': async () => ({ env: { QUACK_SESSION_LISTENER_URL: 'http://127.0.0.1:1' }, captured: [], close: async () => {} }),
    },
  };
  const evalCase: EvalCase = {
    hash: 'h1', id: 'pr-1', datasetId: 'ds1', track: 'agent', title: 'PR 1', tags: [], labels: { quality: 'bad' },
    provenance: { capturedAt: '2026-11-28T00:00:00Z' }, draft: false, createdAt: '2026-11-28T00:00:00Z',
    body: {
      agentKind: 'reviewer', inputs: ['Review PR'],
      fixture: { frozenNow: '2026-11-28T09:00:00Z', docs: { 'github.pr': { pr: { number: 1 } } }, httpCassetteBlob: cassetteBlob, workflowFactsBlob: factsBlob },
    },
  };
  try {
    const out = await runAgentTrial(
      evalCase,
      { track: 'agent', agent: 'reviewer' },
      { networkMode: 'strict-offline', sleeperMode: 'pinned-facts' },
      { track: 'agent' },
      {
        adapters: [stubAdapter], blobs, deployment: { providers: {} } as never, models: createModels(),
        rateOf: () => undefined, agentsDir: sessionsDir, sessionsDir,
        executeTrial: async (ctx) => {
          capturedEnv = ctx.env;
          capturedSessionDir = ctx.sessionDir;
          writeFileSync(join(ctx.sessionDir, 'trace.txt'), 'preserved');
          return {
            sessionKey: ctx.sessionKey, delivered: [], verdict: null,
            assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true,
            metrics: { wallMs: 50, queueWaitMs: 0, activeMs: 50, judgeMs: 0, turns: 1, revisions: 0, requestsByModel: {}, tokens: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0 }, estimatedCostUsd: 0 },
          };
        },
      },
      { runId: 'run1', repeatIndex: 0 },
    );
    assert.equal(out.passed, true);
    assert.equal(out.sessionKey, 'eval:run1:pr-1:0');
    assert.equal(capturedEnv.QUACK_EVAL_NOW, '2026-11-28T09:00:00Z');
    assert.equal(capturedEnv.QUACK_SESSION_LISTENER_URL, 'http://127.0.0.1:1');
    assert.ok(capturedEnv.QUACK_EVAL_FETCH_PROXY.includes('/__fetch'));
    assert.ok(capturedEnv.QUACK_EXA_URL.includes('/__svc/exa'));
    assert.ok(capturedEnv.QUACK_SLEEPER_API_URL.includes('/__svc/sleeper'));
    assert.ok(capturedEnv.QUACK_FANTASYCALC_URL.includes('/__svc/fantasycalc'));
    assert.ok(capturedEnv.QUACK_SLEEPER_FACTS_FILE);
    assert.equal(existsSync(join(capturedSessionDir, 'trace.txt')), true);
  } finally {
    rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test('runAgentTrial skips VCR in live mode even when a cassette is attached and forwards real QUACK_EXA_API_KEY in live and record modes', async () => {
  const prevKey = process.env.QUACK_EXA_API_KEY;
  process.env.QUACK_EXA_API_KEY = 'real-exa-key-for-test';
  const blobs = openBlobStore();
  const cassetteBlob = blobs.put(JSON.stringify({ version: 1, entries: [] }));
  const evalCase: EvalCase = {
    hash: 'h2', id: 'res-1', datasetId: 'ds2', track: 'agent', title: 'Research 1', tags: [], labels: {},
    provenance: { capturedAt: '2026-11-29T00:00:00Z' }, draft: false, createdAt: '2026-11-29T00:00:00Z',
    body: { agentKind: 'researcher', inputs: ['Research'], fixture: { docs: {}, httpCassetteBlob: cassetteBlob } },
  };
  const stubMetrics = { wallMs: 10, queueWaitMs: 0, activeMs: 10, judgeMs: 0, turns: 1, revisions: 0, requestsByModel: {}, tokens: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 }, estimatedCostUsd: 0 };
  const captureEnv = async (networkMode: 'live' | 'record' | 'strict-offline') => {
    let env: Record<string, string> = {};
    await runAgentTrial(
      evalCase, { track: 'agent', agent: 'researcher' }, { networkMode }, { track: 'agent' },
      {
        adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(),
        rateOf: () => undefined, agentsDir: tmpdir(),
        executeTrial: async (ctx) => {
          env = ctx.env;
          return { sessionKey: ctx.sessionKey, delivered: [], verdict: null, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true, metrics: stubMetrics };
        },
      },
      { runId: `run-${networkMode}`, repeatIndex: 0 },
    );
    return env;
  };
  try {
    const liveEnv = await captureEnv('live');
    assert.equal(liveEnv.QUACK_EXA_URL, undefined);
    assert.equal(liveEnv.QUACK_EVAL_FETCH_PROXY, undefined);
    assert.equal(liveEnv.QUACK_EXA_API_KEY, 'real-exa-key-for-test');

    const recordEnv = await captureEnv('record');
    assert.ok(recordEnv.QUACK_EXA_URL?.includes('/__svc/exa'));
    assert.equal(recordEnv.QUACK_EXA_API_KEY, 'real-exa-key-for-test');

    const offlineEnv = await captureEnv('strict-offline');
    assert.ok(offlineEnv.QUACK_EXA_URL?.includes('/__svc/exa'));
    assert.equal(offlineEnv.QUACK_EXA_API_KEY, 'eval-vcr');
  } finally {
    if (prevKey === undefined) delete process.env.QUACK_EXA_API_KEY;
    else process.env.QUACK_EXA_API_KEY = prevKey;
  }
});

test('shouldRegrade triggers when a verdict has code gates plus a different model resolver, and skips code-only, decision-model, or matching verdicts', () => {
  const criteria = {
    track: 'agent' as const,
    evaluatorModels: { judgeModel: { provider: 'local', modelId: 'qwen3.8-27b' }, decisionModel: { provider: 'clef', modelId: 'clef' } },
  };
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
  const sessionsDir = mkdtempSync(join(tmpdir(), 'quack-record-vcr-'));
  const blobs = openBlobStore();
  const store = openEvalStore(':memory:');
  const evalCase: EvalCase = {
    hash: 'h-rec', id: 'sl-1', datasetId: 'ds1', track: 'agent', title: 'Sleeper 1', tags: [], labels: {},
    provenance: { capturedAt: '2026-11-29T00:00:00Z' }, draft: false, createdAt: '2026-11-29T00:00:00Z',
    body: { agentKind: 'sleeper-lineup', inputs: ['Run'], fixture: { docs: {} } },
  };
  const stubMetrics = { wallMs: 10, queueWaitMs: 0, activeMs: 10, judgeMs: 0, turns: 1, revisions: 0, requestsByModel: {}, tokens: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 }, estimatedCostUsd: 0 };
  let capturedSessionDir = '';
  try {
    const out = await runAgentTrial(
      evalCase, { track: 'agent', agent: 'sleeper-lineup' }, { networkMode: 'record' }, { track: 'agent' },
      {
        adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(),
        rateOf: () => undefined, agentsDir: sessionsDir, sessionsDir,
        vcrFetch: async (url) => new Response(JSON.stringify({ url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url, ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
        executeTrial: async (ctx) => {
          capturedSessionDir = ctx.sessionDir;
          const res = await fetch(`${ctx.env.QUACK_FANTASYCALC_URL}/values`);
          assert.equal(res.status, 200);
          return { sessionKey: ctx.sessionKey, delivered: [], verdict: null, assertions: { delivered: true, codeScores: {}, finalScore: 1, regraded: false }, passed: true, metrics: stubMetrics };
        },
      },
      { runId: 'run-rec', repeatIndex: 0 },
    );
    const blobHash = out.assertions.recordedCassetteBlob;
    assert.ok(blobHash, 'record mode saves cassette blob hash on assertions');
    const saved = JSON.parse(blobs.getText(blobHash!)!) as { version: number; entries: Array<{ url: string }> };
    assert.equal(saved.entries.length, 1);
    assert.equal(saved.entries[0]!.url, 'https://api.fantasycalc.com/values');
    assert.equal(existsSync(join(capturedSessionDir, 'vcr-cassette.json')), true);

    const ds = store.createDataset({ name: 'ds-rec', track: 'agent' });
    const storedCase = store.addDraftCase({ datasetId: ds.id, id: 'sl-1', track: 'agent', title: 'Sleeper 1', body: evalCase.body, provenance: evalCase.provenance });
    const run = store.createRun({ track: 'agent', name: 'rec', gitSha: 'abc', subject: { track: 'agent', agent: 'sleeper-lineup' }, datasetId: ds.id, datasetVersion: 1, criteria: { track: 'agent' }, repeat: 1, seed: 1 }, [storedCase]);
    const [trial] = store.listTrials(run.id);
    store.updateTrial(trial!.id, { status: 'completed', assertions: out.assertions, passed: true, metrics: stubMetrics });
    assert.ok(store.referencedBlobs().has(blobHash!), 'referencedBlobs retains recordedCassetteBlob across retention sweeps');

    let failedSessionDir = '';
    await assert.rejects(() => runAgentTrial(
      evalCase, { track: 'agent', agent: 'sleeper-lineup' }, { networkMode: 'record' }, { track: 'agent' },
      {
        adapters: [], blobs, deployment: { providers: {} } as never, models: createModels(),
        rateOf: () => undefined, agentsDir: sessionsDir, sessionsDir,
        vcrFetch: async () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }),
        executeTrial: async (ctx) => {
          failedSessionDir = ctx.sessionDir;
          await fetch(`${ctx.env.QUACK_FANTASYCALC_URL}/after-boom`);
          throw new Error('trial exploded');
        },
      },
      { runId: 'run-rec-throw', repeatIndex: 0 },
    ), /trial exploded/);
    assert.equal(existsSync(join(failedSessionDir, 'vcr-cassette.json')), true, 'throwing record-mode trial still flushes vcr-cassette.json');
  } finally {
    store.close();
    rmSync(sessionsDir, { recursive: true, force: true });
  }
});

test('quack eval CLI manages datasets, rates, runs, baselines, and markdown comparisons against /apps/eval', async () => {
  const ctx: AppContext = {
    settings: {}, dbPath: ':memory:', distributorUrl: 'http://dist.local',
    fetch: async () => new Response('{}'), peerFetch: () => async () => new Response('{}', { status: 404 }),
    deployment: { providers: { local: { models: { qwen: {} } } } } as never, env: {}, subscribe: () => () => {},
  };
  const app = createEvalApp(ctx, {
    executeTrial: async () => ({
      passed: true,
      metrics: { wallMs: 20, queueWaitMs: 0, activeMs: 20, judgeMs: 20, turns: 0, revisions: 0, requestsByModel: { qwen: 1 }, tokens: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20, reasoning: 0 }, estimatedCostUsd: 0.0005 },
    }),
  });
  const baseFetch = inProcessFetch((r, s) => app.handle(r, s));
  const routedFetch: typeof fetch = (url, init) => baseFetch((typeof url === 'string' ? url : url instanceof URL ? url.href : url.url).replace(/^http:\/\/eval\.test\/apps\/eval/, 'http://eval'), init);
  const runCmd = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runEvalCli(['--url', 'http://eval.test', ...args], {}, { stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, routedFetch);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  };
  try {
    assert.equal((await runCmd(['rate', 'local/qwen', '--in', '1', '--out', '2', '--local'])).code, 0);
    assert.match((await runCmd(['rates'])).stdout, /local\s+qwen\s+1\s+2/);
    const created = await runCmd(['dataset-create', 'cli-ds', '--track', 'judge', '--json']);
    assert.equal(created.code, 0);
    const ds = JSON.parse(created.stdout);
    const b = app.blobs.put('{}');
    app.store.addDraftCase({ id: 'c1', datasetId: ds.id, track: 'judge', title: 'C1', body: { artifactKind: 'k', versions: [{ version: 1, content: 'x', evidenceInputsBlob: b }] }, provenance: { capturedAt: '2026-11-28T00:00:00Z' } });
    assert.equal((await runCmd(['pin', ds.id, '--note', 'v1'])).code, 0);

    const r1 = JSON.parse((await runCmd(['judge-run', '--dataset', ds.id, '--kind', 'k', '--judge', 'local/qwen', '--name', 'base', '--json'])).stdout);
    const r2 = JSON.parse((await runCmd(['judge-run', '--dataset', ds.id, '--kind', 'k', '--judge', 'local/qwen', '--name', 'cand', '--json'])).stdout);
    await app.waitIdle();
    assert.equal((await runCmd(['baseline', r1.id, '--tag', 'v1'])).code, 0);
    const cmp = await runCmd(['compare', r1.id, r2.id, '--markdown']);
    assert.equal(cmp.code, 0);
    assert.match(cmp.stdout, /# Eval Comparison: cand vs base/);
  } finally {
    await app.stop();
  }
});

test('mergeAgentBundle forwards subject.model.params.thinkingLevel into reasoningEffort', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-merge-effort-'));
  try {
    mkdirSync(join(dir, 'agents', 'reviewer'), { recursive: true });
    writeFileSync(join(dir, 'agents', 'reviewer', 'agent.json'), JSON.stringify({ name: 'reviewer', version: 1, prompt: 'prompt.md', extensions: {} }));
    writeFileSync(join(dir, 'agents', 'reviewer', 'prompt.md'), 'Review.');
    const out = mergeAgentBundle(join(dir, 'agents'), {
      track: 'agent', agent: 'reviewer',
      model: { provider: 'local', modelId: 'qwen4-35b', params: { thinkingLevel: 'xhigh' } },
    }, join(dir, 'out'));
    const merged = JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>;
    assert.equal(merged.model, 'local/qwen4-35b');
    assert.equal(merged.reasoningEffort, 'xhigh');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeAgentBundle strips home from offline eval bundles so crossSession grant and tools stay aligned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-merge-home-'));
  try {
    mkdirSync(join(dir, 'agents', 'quack'), { recursive: true });
    writeFileSync(join(dir, 'agents', 'quack', 'agent.json'), JSON.stringify({
      name: 'quack', version: 17, prompt: 'prompt.md', extensions: { home: {}, research: { deferred: true }, skills: {}, delivery: {} },
    }));
    writeFileSync(join(dir, 'agents', 'quack', 'prompt.md'), 'Generalist.');
    const out = mergeAgentBundle(join(dir, 'agents'), { track: 'agent', agent: 'quack' }, join(dir, 'out'));
    const merged = JSON.parse(readFileSync(out, 'utf8')) as { extensions: Record<string, unknown> };
    assert.equal('home' in merged.extensions, false);
    assert.ok('research' in merged.extensions && 'skills' in merged.extensions && 'delivery' in merged.extensions);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeAgentBundle strips github when no eval session listener is present and keeps it when one is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-merge-github-'));
  try {
    mkdirSync(join(dir, 'agents', 'quack'), { recursive: true });
    writeFileSync(join(dir, 'agents', 'quack', 'agent.json'), JSON.stringify({
      name: 'quack', version: 27, prompt: 'prompt.md',
      extensions: { home: {}, github: { deferred: true }, contracts: { deferred: true }, skills: {} },
    }));
    writeFileSync(join(dir, 'agents', 'quack', 'prompt.md'), 'Generalist.');

    const noListener = JSON.parse(readFileSync(
      mergeAgentBundle(join(dir, 'agents'), { track: 'agent', agent: 'quack' }, join(dir, 'out-no-listener')),
      'utf8',
    )) as { extensions: Record<string, unknown> };
    assert.equal('home' in noListener.extensions, false);
    assert.equal('github' in noListener.extensions, false);
    assert.ok('contracts' in noListener.extensions && 'skills' in noListener.extensions);

    const withListener = JSON.parse(readFileSync(
      mergeAgentBundle(join(dir, 'agents'), { track: 'agent', agent: 'quack' }, join(dir, 'out-with-listener'), [], { hasSessionListener: true }),
      'utf8',
    )) as { extensions: Record<string, unknown> };
    assert.equal('home' in withListener.extensions, false);
    assert.equal('github' in withListener.extensions, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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
  const headSha = git(['rev-parse', 'HEAD']);
  return { baseSha, headSha };
}

test('captureCase auto-discovers local session workspace git repo when gitRepoDir is omitted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-capture-auto-'));
  const blobs = openBlobStore();
  try {
    const repoDir = join(dir, 'workspace', 'demo');
    const { baseSha, headSha } = makeTestGitRepo(repoDir);
    const exp = {
      session: { key: 'github:acme/demo#42', agent: 'reviewer', title: 'PR #42' },
      transcript: [{ kind: 'pi.user', model: [{ role: 'user', content: 'Review PR #42' }] }],
      artifacts: [],
      docs: { 'github.pr': { pr: { owner: 'acme', repo: 'demo', number: 42, baseRef: 'main', headSha } } },
    };
    const draft = await captureCase(
      { datasetId: 'ds-pr', track: 'agent', sessionKey: 'github:acme/demo#42' },
      {
        distributorUrl: 'http://dist.local',
        fetch: async () => new Response(JSON.stringify(exp), { status: 200, headers: { 'content-type': 'application/json' } }),
        adapters: [],
        blobs,
        localSessionDir: () => dir,
      },
    );
    const ws = (draft.body as { fixture: { workspace?: { baseSha?: string; headSha?: string; gitBundleBlob?: string } } }).fixture.workspace;
    assert.ok(ws?.gitBundleBlob, 'auto-bundled git repo from local session workspace');
    assert.equal(ws?.headSha, headSha);
    assert.equal(ws?.baseSha, baseSha);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /datasets/:id/hydrate-bundles backfills missing git bundles and pins a hydrated version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-hydrate-'));
  try {
    const repoDir = join(dir, 'demo-repo');
    const { baseSha, headSha } = makeTestGitRepo(repoDir);
    const ctx: AppContext = {
      settings: { maxConcurrency: 1, defaultRetainDays: 7, allowHostPaths: true },
      dbPath: ':memory:', distributorUrl: 'http://dist.local',
      fetch: async () => new Response('{}', { status: 200 }),
      peerFetch: () => async () => new Response('{}', { status: 404 }),
      deployment: { providers: {} } as never, env: {}, subscribe: () => () => {},
    };
    const app = createEvalApp(ctx, { adapters: [], models: createModels() });
    const f = inProcessFetch((r, s) => app.handle(r, s));
    try {
      const ds = app.store.createDataset({ name: 'reviewer-core', track: 'agent', description: '' });
      app.store.addDraftCase({
        id: 'pr-42', datasetId: ds.id, track: 'agent', title: 'PR #42',
        body: {
          agentKind: 'reviewer', inputs: ['Review'],
          fixture: { docs: { 'github.pr': { pr: { owner: 'acme', repo: 'demo', baseRef: 'main', headSha } } }, workspace: { owner: 'acme', repo: 'demo', headSha } },
        },
        provenance: { capturedAt: '2026-12-01T00:00:00Z' },
      });
      app.store.pinVersion(ds.id, 'v1 unbundled');

      const res = await f(`http://eval/datasets/${ds.id}/hydrate-bundles`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: 1, gitRepoDir: repoDir, pinNote: 'v2 offline bundles' }),
      });
      assert.equal(res.status, 200);
      const out = (await res.json()) as { hydrated: number; skipped: number; failed: unknown[]; pinnedVersion?: number };
      assert.equal(out.hydrated, 1);
      assert.equal(out.skipped, 0);
      assert.deepEqual(out.failed, []);
      assert.equal(out.pinnedVersion, 2);

      const v2Cases = app.store.getVersionCases(ds.id, 2);
      assert.equal(v2Cases.length, 1);
      const ws = (v2Cases[0]!.body as { fixture: { workspace?: { baseSha?: string; gitBundleBlob?: string } } }).fixture.workspace;
      assert.ok(ws?.gitBundleBlob, 'hydrated case has gitBundleBlob');
      assert.equal(ws?.baseSha, baseSha);
      assert.ok(app.blobs.has(ws!.gitBundleBlob!), 'bundle stored in blob store');

      // Hydrating drafts replaces the original draft in place instead of leaving duplicate drafts.
      const draftDs = app.store.createDataset({ name: 'draft-only', track: 'agent', description: '' });
      app.store.addDraftCase({
        id: 'pr-draft', datasetId: draftDs.id, track: 'agent', title: 'Draft PR',
        body: { agentKind: 'reviewer', inputs: ['Review'], fixture: { docs: {}, workspace: { owner: 'acme', repo: 'demo', headSha } } },
        provenance: { capturedAt: '2026-12-01T00:00:00Z' },
      });
      const draftRes = await f(`http://eval/datasets/${draftDs.id}/hydrate-bundles`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gitRepoDir: repoDir }),
      });
      assert.equal(draftRes.status, 200);
      const remainingDrafts = app.store.listDraftCases(draftDs.id);
      assert.equal(remainingDrafts.length, 1, 'superseded draft deleted rather than duplicated');
      assert.ok((remainingDrafts[0]!.body as { fixture: { workspace?: { gitBundleBlob?: string } } }).fixture.workspace?.gitBundleBlob);

      // Invalid version rejected with 400.
      const badVer = await f(`http://eval/datasets/${ds.id}/hydrate-bundles`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 0 }),
      });
      assert.equal(badVer.status, 400);
    } finally {
      await app.stop();
    }

    // Rejects explicit host paths when allowHostPaths is false.
    const lockedApp = createEvalApp({ ...ctx, settings: { maxConcurrency: 1, defaultRetainDays: 7, allowHostPaths: false } }, { adapters: [], models: createModels() });
    const lockedFetch = inProcessFetch((r, s) => lockedApp.handle(r, s));
    try {
      const ds = lockedApp.store.createDataset({ name: 'locked-ds', track: 'agent', description: '' });
      const denied = await lockedFetch(`http://eval/datasets/${ds.id}/hydrate-bundles`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gitRepoDir: repoDir }),
      });
      assert.equal(denied.status, 400);
    } finally {
      await lockedApp.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeAgentBundle resolves contributed workflow bundles by canonical name or legacy alias when no agents/ folder exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-wf-bundle-'));
  try {
    const emptyAgents = join(dir, 'agents');
    mkdirSync(emptyAgents, { recursive: true });
    const wfs = [{
      name: 'sleeper.lineup',
      prompt: 'Lineup prompt from manifest.',
      aliases: ['sleeper-lineup'],
      definition: {
        name: 'sleeper.lineup', version: 1, status: 'promoted', prompt: 'prompt.md',
        extensions: { workflows: { workflow: 'sleeper.lineup' }, judge: { maxRevisions: 1 } },
      },
    }];
    const out = join(dir, 'out');
    const agentPath = mergeAgentBundle(
      emptyAgents,
      { track: 'agent', agent: 'sleeper-lineup', model: { provider: 'local', modelId: 'qwen4-35b' }, workflowOverrides: { decisionModel: { provider: 'clef', modelId: 'clef', maxInputTokens: 8192 } } },
      out,
      wfs,
    );
    const merged = JSON.parse(readFileSync(agentPath, 'utf8'));
    assert.equal(merged.model, 'local/qwen4-35b');
    assert.equal(merged.extensions.workflows.workflow, 'sleeper.lineup');
    assert.equal(merged.extensions.workflows.decisionModel.modelId, 'clef');
    assert.equal(readFileSync(join(out, 'prompt.md'), 'utf8'), 'Lineup prompt from manifest.');

    // configPatch renaming prompt writes the prompt content to the patched filename.
    const patchedOut = join(dir, 'patched');
    const patchedPath = mergeAgentBundle(
      emptyAgents,
      { track: 'agent', agent: 'sleeper.lineup', configPatch: { prompt: 'custom.md' }, promptOverride: 'Patched prompt.' },
      patchedOut,
      wfs,
    );
    assert.equal(JSON.parse(readFileSync(patchedPath, 'utf8')).prompt, 'custom.md');
    assert.equal(readFileSync(join(patchedOut, 'custom.md'), 'utf8'), 'Patched prompt.');

    // Agent aliases resolve from agents/*/agent.json.
    const quackDir = join(emptyAgents, 'quack');
    mkdirSync(quackDir, { recursive: true });
    writeFileSync(join(quackDir, 'prompt.md'), 'Generalist prompt.');
    writeFileSync(join(quackDir, 'agent.json'), JSON.stringify({
      name: 'quack', version: 20, status: 'promoted', prompt: 'prompt.md',
      aliases: ['contracts'],
      extensions: { coding: {}, home: {} },
    }));
    const aliasOut = join(dir, 'alias-out');
    const aliasPath = mergeAgentBundle(emptyAgents, { track: 'agent', agent: 'contracts' }, aliasOut, wfs);
    const aliasDef = JSON.parse(readFileSync(aliasPath, 'utf8'));
    assert.equal(aliasDef.name, 'quack');
    assert.equal(aliasDef.extensions.home, undefined, 'home is still stripped for offline eval');
    assert.equal(readFileSync(join(aliasOut, 'prompt.md'), 'utf8'), 'Generalist prompt.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
