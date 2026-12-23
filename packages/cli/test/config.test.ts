import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { ConfigSnapshot, ProviderTestResult, SecretRef } from '@quack/sdk';
import { readProcessStdin } from '../src/config-cmd.ts';
import { run } from '../src/main.ts';

type Req = { method: string; origin: string; path: string; query: Record<string, string>; body: unknown; auth: string | null };
type RouteHandler = (req: Req) => { status?: number; body: unknown };

const DIST_URL = 'http://distributor.test:8080';

const SAMPLE_SNAPSHOT: ConfigSnapshot = {
  onboardingNeeded: false,
  general: { defaultModel: 'local/llama3.2', fallbackModel: 'openai/gpt-4o-mini', defaultPermissions: 'auto' },
  providers: [
    {
      id: 'local',
      name: 'Local Ollama',
      baseUrl: 'http://localhost:11434/v1',
      models: {},
      hide: [],
      apiKey: { source: 'env', key: 'LOCAL_API_KEY', resolved: true, updatedAt: '2026-01-01T00:00:00Z' },
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      api: 'openai-responses',
      models: {},
      hide: [],
      apiKey: { source: 'stored', hint: '****9999', updatedAt: '2026-01-01T00:00:00Z' },
      updatedAt: '2026-01-01T00:00:00Z',
    },
  ],
  extensions: [
    { name: 'memory', description: 'Memory', loaded: true, schema: [], values: {}, secrets: {}, missingRequired: [] },
    { name: 'github', description: 'GitHub', loaded: false, schema: [], values: {}, secrets: {}, missingRequired: ['token'] },
  ],
  secrets: [
    { scope: 'provider', key: 'local', label: 'API Key', usedBy: 'local', ref: { source: 'env', key: 'LOCAL_API_KEY', resolved: true, updatedAt: '2026-01-01T00:00:00Z' } },
    { scope: 'provider', key: 'openai', label: 'API Key', usedBy: 'openai', ref: { source: 'stored', hint: '****9999', updatedAt: '2026-01-01T00:00:00Z' } },
    { scope: 'github', key: 'token', label: 'Token', usedBy: 'github', ref: { source: 'file', key: '/run/secrets/gh', resolved: false, updatedAt: '2026-01-01T00:00:00Z' } },
  ],
  masterKey: { source: 'file', keyVersion: 1, path: '/data/master.key' },
};

let realFetch: typeof fetch;
let calls: Req[];
let handler: RouteHandler;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function defaultHandler(req: Req): { status?: number; body: unknown } {
  if (req.method === 'GET' && req.path === '/config') return { body: SAMPLE_SNAPSHOT };
  if (req.method === 'PATCH' && req.path === '/config/general') {
    const patch = req.body as Partial<ConfigSnapshot['general']>;
    return { body: { general: { ...SAMPLE_SNAPSHOT.general, ...patch } } };
  }
  if (req.method === 'PATCH' && req.path.startsWith('/config/extensions/')) {
    const name = req.path.slice('/config/extensions/'.length);
    return { body: { extension: { name, description: name, loaded: true, schema: [], values: (req.body as { values?: Record<string, unknown> }).values ?? {}, secrets: {}, missingRequired: [] } } };
  }
  if (req.method === 'PUT' && req.path.startsWith('/config/secrets/')) {
    const body = req.body as { source: string; key?: string; value?: string };
    const ref: SecretRef = body.source === 'stored'
      ? { source: 'stored', hint: `****${(body.value ?? '').slice(-4)}`, updatedAt: '2026-01-01T00:00:00Z' }
      : body.source === 'env'
        ? { source: 'env', key: body.key!, resolved: true, updatedAt: '2026-01-01T00:00:00Z' }
        : { source: 'file', key: body.key!, resolved: false, updatedAt: '2026-01-01T00:00:00Z' };
    return { body: { ok: true, ref } };
  }
  if (req.method === 'DELETE' && req.path.startsWith('/config/secrets/')) return { body: { ok: true } };
  if (req.method === 'PUT' && req.path.startsWith('/config/providers/')) {
    const id = req.path.slice('/config/providers/'.length);
    const body = req.body as { name?: string; baseUrl: string; apiKey?: { source: string; key?: string; value?: string } };
    const apiKey: SecretRef | undefined = !body.apiKey
      ? undefined
      : body.apiKey.source === 'stored'
        ? { source: 'stored', hint: `****${(body.apiKey.value ?? '').slice(-4)}`, updatedAt: '2026-01-01T00:00:00Z' }
        : body.apiKey.source === 'env'
          ? { source: 'env', key: body.apiKey.key!, resolved: true, updatedAt: '2026-01-01T00:00:00Z' }
          : { source: 'file', key: body.apiKey.key!, resolved: true, updatedAt: '2026-01-01T00:00:00Z' };
    return { body: { provider: { id, name: body.name ?? id, baseUrl: body.baseUrl, models: {}, hide: [], ...(apiKey && { apiKey }), updatedAt: '2026-01-01T00:00:00Z' } } };
  }
  if (req.method === 'DELETE' && req.path.startsWith('/config/providers/')) return { body: { ok: true } };
  if (req.method === 'POST' && req.path === '/config/providers/test') {
    const res: ProviderTestResult = { ok: true, latencyMs: 18, detail: '2 models discovered', models: [{ id: 'llama3.2' }, { id: 'qwen2.5' }] };
    return { body: res };
  }
  if (req.method === 'GET' && req.path === '/config/export') return { body: { general: SAMPLE_SNAPSHOT.general, providers: [{ id: 'local', baseUrl: 'http://localhost:11434/v1' }] } };
  if (req.method === 'POST' && req.path === '/config/rotate-key') return { body: { masterKey: { source: 'file', keyVersion: 2, path: '/data/master.key' } } };
  if (req.method === 'POST' && req.path === '/config/onboarding/complete') return { body: { onboardingNeeded: false } };
  if (req.method === 'GET' && req.path === '/extensions/search') {
    return {
      body: {
        query: req.query.q ?? '',
        results: [
          { name: '@quack/ext-linear', version: '1.2.0', description: 'Linear issue tracking integration' },
          { name: '@quack/ext-slack', version: '0.4.1', description: 'Slack notifications and bridge' },
        ],
      },
    };
  }
  return { status: 404, body: { detail: `unhandled route ${req.method} ${req.path}` } };
}

beforeEach(() => {
  realFetch = globalThis.fetch;
  calls = [];
  handler = defaultHandler;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const rawBody = typeof init?.body === 'string' ? init.body : undefined;
    const req: Req = {
      method: init?.method ?? 'GET',
      origin: u.origin,
      path: decodeURIComponent(u.pathname),
      query: Object.fromEntries(u.searchParams),
      body: rawBody ? JSON.parse(rawBody) : undefined,
      auth: headers.get('authorization'),
    };
    calls.push(req);
    const reply = handler(req);
    return jsonResponse(reply.body, reply.status ?? 200);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

async function cli(args: string[], opts: { env?: Record<string, string>; stdin?: string } = {}) {
  let stdout = '';
  let stderr = '';
  const code = await run(
    args,
    { QUACK_URL: DIST_URL, QUACK_ADMIN_TOKEN: 'admin-tok', ...opts.env },
    {
      stdout: (s) => (stdout += s),
      stderr: (s) => (stderr += s),
      stdin: opts.stdin !== undefined ? async () => opts.stdin! : undefined,
    },
  );
  return { code, stdout, stderr };
}

describe('quack config', () => {
  it('lists general settings, providers, extensions setup status, and redacted secrets', async () => {
    const r = await cli(['config']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /General/);
    assert.match(r.stdout, /defaultModel\s+local\/llama3\.2/);
    assert.match(r.stdout, /defaultPermissions\s+auto/);
    assert.match(r.stdout, /Providers/);
    assert.match(r.stdout, /local\s+Local Ollama\s+http:\/\/localhost:11434\/v1\s+env:LOCAL_API_KEY \(resolved\)/);
    assert.match(r.stdout, /openai\s+OpenAI\s+https:\/\/api\.openai\.com\/v1\s+stored \(\*\*\*\*9999\)/);
    assert.match(r.stdout, /Extensions/);
    assert.match(r.stdout, /memory\s+loaded\s+ok/);
    assert.match(r.stdout, /github\s+unloaded\s+needs setup \(token\)/);
    assert.match(r.stdout, /Secrets/);
    assert.match(r.stdout, /provider\.openai\s+stored\s+\*\*\*\*9999/);
    assert.match(r.stdout, /github\.token\s+file\s+\/run\/secrets\/gh \(missing\)/);
    assert.equal(calls[0]!.auth, 'Bearer admin-tok');

    const j = await cli(['config', 'list', '--json']);
    assert.equal(j.code, 0);
    assert.deepEqual(JSON.parse(j.stdout), SAMPLE_SNAPSHOT);
  });

  it('prints clean empty placeholders when no providers, extensions, or secrets exist', async () => {
    handler = () => ({
      body: {
        onboardingNeeded: true,
        general: { defaultPermissions: 'ask' },
        providers: [],
        extensions: [],
        secrets: [],
        masterKey: { source: 'auto', keyVersion: 1 },
      },
    });
    const r = await cli(['config']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /defaultModel\s+\(none\)/);
    assert.match(r.stdout, /Providers\nnone\n\nExtensions\nnone\n\nSecrets\nnone/);
  });

  it('sets general config keys and rejects invalid general keys or permissions', async () => {
    assert.equal((await cli(['config', 'set', 'general.defaultModel', 'openai/gpt-4o'])).code, 0);
    assert.equal((await cli(['config', 'set', 'general.fallbackModel', 'local/llama3.2'])).code, 0);
    assert.equal((await cli(['config', 'set', 'general.defaultPermissions', 'ask'])).code, 0);
    assert.deepEqual(calls.map((c) => [c.method, c.path, c.body]), [
      ['PATCH', '/config/general', { defaultModel: 'openai/gpt-4o' }],
      ['PATCH', '/config/general', { fallbackModel: 'local/llama3.2' }],
      ['PATCH', '/config/general', { defaultPermissions: 'ask' }],
    ]);

    const badPerm = await cli(['config', 'set', 'general.defaultPermissions', 'yolo']);
    assert.equal(badPerm.code, 1);
    assert.match(badPerm.stderr, /auto or ask/);

    const badKey = await cli(['config', 'set', 'general.bogus', '1']);
    assert.equal(badKey.code, 1);
    assert.match(badKey.stderr, /defaultModel, fallbackModel, or defaultPermissions/);
  });

  it('sets extension config values with boolean, number, JSON, and string parsing', async () => {
    assert.equal((await cli(['config', 'set', 'github.enabled', 'true'])).code, 0);
    assert.equal((await cli(['config', 'set', 'github.debug', 'false'])).code, 0);
    assert.equal((await cli(['config', 'set', 'github.interval', '30'])).code, 0);
    assert.equal((await cli(['config', 'set', 'github.ratio', '3.5'])).code, 0);
    assert.equal((await cli(['config', 'set', 'github.offset', '--', '-1.5'])).code, 0);
    assert.equal((await cli(['config', 'set', 'github.repos', '["a/b","c/d"]'])).code, 0);
    assert.equal((await cli(['config', 'set', 'github.extra', '{"limit":5}'])).code, 0);
    assert.equal((await cli(['config', 'set', 'github.org', 'acme'])).code, 0);
    assert.equal((await cli(['config', 'set', 'github.limit', 'Infinity'])).code, 0);
    assert.equal((await cli(['config', 'set', 'github.tpl', '{not-json'])).code, 0);

    assert.deepEqual(calls.map((c) => [c.method, c.path, c.body]), [
      ['PATCH', '/config/extensions/github', { values: { enabled: true } }],
      ['PATCH', '/config/extensions/github', { values: { debug: false } }],
      ['PATCH', '/config/extensions/github', { values: { interval: 30 } }],
      ['PATCH', '/config/extensions/github', { values: { ratio: 3.5 } }],
      ['PATCH', '/config/extensions/github', { values: { offset: -1.5 } }],
      ['PATCH', '/config/extensions/github', { values: { repos: ['a/b', 'c/d'] } }],
      ['PATCH', '/config/extensions/github', { values: { extra: { limit: 5 } } }],
      ['PATCH', '/config/extensions/github', { values: { org: 'acme' } }],
      ['PATCH', '/config/extensions/github', { values: { limit: 'Infinity' } }],
      ['PATCH', '/config/extensions/github', { values: { tpl: '{not-json' } }],
    ]);

    assert.equal((await cli(['config', 'set', 'nodot', 'val'])).code, 1);
    assert.equal((await cli(['config', 'set', 'github.org'])).code, 1);
  });

  it('sets secrets via --env, --file, and --stdin without ever echoing plaintext, and removes them', async () => {
    const secret = 'sk-super-secret-value-7890';
    const rEnv = await cli(['config', 'secret', 'set', 'github.token', '--env', 'GH_TOKEN']);
    assert.equal(rEnv.code, 0, rEnv.stderr);
    assert.match(rEnv.stdout, /set github\.token: env:GH_TOKEN \(resolved\)/);

    const rFile = await cli(['config', 'secret', 'set', 'github.token', '--file', '/run/secrets/gh']);
    assert.equal(rFile.code, 0, rFile.stderr);
    assert.match(rFile.stdout, /set github\.token: file:\/run\/secrets\/gh \(missing\)/);

    const rStdin = await cli(['config', 'secret', 'set', 'github.token', '--stdin'], { stdin: `${secret}\n` });
    assert.equal(rStdin.code, 0, rStdin.stderr);
    assert.match(rStdin.stdout, /set github\.token: stored \(\*\*\*\*7890\)/);
    assert.doesNotMatch(rStdin.stdout, /sk-super-secret/);
    assert.doesNotMatch(rStdin.stderr, /sk-super-secret/);

    const rRm = await cli(['config', 'secret', 'rm', 'github.token']);
    assert.equal(rRm.code, 0, rRm.stderr);
    assert.match(rRm.stdout, /removed github\.token/);

    assert.deepEqual(calls.map((c) => [c.method, c.path, c.body]), [
      ['PUT', '/config/secrets/github/token', { source: 'env', key: 'GH_TOKEN' }],
      ['PUT', '/config/secrets/github/token', { source: 'file', key: '/run/secrets/gh' }],
      ['PUT', '/config/secrets/github/token', { source: 'stored', value: secret }],
      ['DELETE', '/config/secrets/github/token', undefined],
    ]);
  });

  it('validates secret set flags and rejects ambiguous or malformed inputs', async () => {
    assert.equal((await cli(['config', 'secret', 'set', 'github.token'])).code, 1);
    assert.equal((await cli(['config', 'secret', 'set', 'github.token', '--env', 'A', '--stdin'], { stdin: 'x' })).code, 1);
    assert.equal((await cli(['config', 'secret', 'set', 'github.token', '--env', '123-bad'])).code, 1);
    assert.equal((await cli(['config', 'secret', 'set', 'github.token', '--file', 'relative/path'])).code, 1);
    assert.equal((await cli(['config', 'secret', 'set', 'github.token', '--stdin'], { stdin: '   \n' })).code, 1);
    assert.equal(calls.length, 0);
  });

  it('manages providers: list, add (with global/provider --url split & stdin key), test, and rm', async () => {
    const listed = await cli(['config', 'provider', 'list']);
    assert.equal(listed.code, 0);
    assert.match(listed.stdout, /local\s+Local Ollama/);

    const key = 'sk-live-provider-secret-4321';
    const added = await cli(
      ['--url', 'http://custom-dist:9090', 'config', 'provider', 'add', 'myllm', '--url', 'https://llm.example/v1/', '--name', 'My LLM', '--api-key-stdin'],
      { stdin: `${key}\n` },
    );
    assert.equal(added.code, 0, added.stderr);
    assert.match(added.stdout, /saved provider myllm: https:\/\/llm\.example\/v1 \(stored \(\*\*\*\*4321\)\)/);
    assert.doesNotMatch(added.stdout, /sk-live-provider-secret/);
    assert.equal(calls.at(-1)!.origin, 'http://custom-dist:9090');
    assert.deepEqual(calls.at(-1)!.body, { name: 'My LLM', baseUrl: 'https://llm.example/v1', apiKey: { source: 'stored', value: key } });

    const tested = await cli(['config', 'provider', 'test', 'openai']);
    assert.equal(tested.code, 0, tested.stderr);
    assert.match(tested.stdout, /openai: ok \(18ms\) 2 models discovered/);
    assert.match(tested.stdout, /models: llama3\.2, qwen2\.5/);
    assert.deepEqual(calls.at(-1)!.body, { id: 'openai', baseUrl: 'https://api.openai.com/v1', api: 'openai-responses' });

    const missing = await cli(['config', 'provider', 'test', 'nope']);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /no such provider: nope/);

    const removed = await cli(['config', 'provider', 'rm', 'myllm']);
    assert.equal(removed.code, 0);
    assert.deepEqual([calls.at(-1)!.method, calls.at(-1)!.path], ['DELETE', '/config/providers/myllm']);
  });

  it('fails provider test with exit 1 when provider reports ok: false', async () => {
    handler = (req) => {
      if (req.path === '/config/providers/test') return { body: { ok: false, latencyMs: 55, detail: 'ECONNREFUSED', models: [] } };
      return defaultHandler(req);
    };
    const r = await cli(['config', 'provider', 'test', 'local']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /provider local test failed: ECONNREFUSED/);
  });

  it('exports safe non-secret JSON and rotates master key', async () => {
    const exp = await cli(['config', 'export']);
    assert.equal(exp.code, 0);
    assert.equal(JSON.parse(exp.stdout).general.defaultModel, 'local/llama3.2');
    assert.deepEqual([calls[0]!.method, calls[0]!.path], ['GET', '/config/export']);

    const rot = await cli(['config', 'rotate-key']);
    assert.equal(rot.code, 0);
    assert.match(rot.stdout, /rotated master key to version 2 \(file: \/data\/master\.key\)/);
    assert.deepEqual([calls[1]!.method, calls[1]!.path], ['POST', '/config/rotate-key']);
  });

  it('rejects provider URLs containing embedded credentials', async () => {
    const res = await cli(['config', 'provider', 'add', 'bad', '--url', 'https://user:pass@host/v1']);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /embedded credentials/);
    assert.match(res.stderr, /--api-key-env/);
    assert.doesNotMatch(res.stderr, /user:pass/);
    assert.equal(calls.length, 0);
  });

  it('parses comma-separated --api protocols on provider add and rejects invalid protocols', async () => {
    const ok = await cli(['config', 'provider', 'add', 'multi', '--url', 'http://localhost:11436/v1', '--api', 'systemone, openai-completions']);
    assert.equal(ok.code, 0, ok.stderr);
    assert.deepEqual(calls.at(-1)!.body, { baseUrl: 'http://localhost:11436/v1', apis: ['systemone', 'openai-completions'] });

    const bad = await cli(['config', 'provider', 'add', 'multi', '--url', 'http://localhost:11436/v1', '--api', 'bogus-proto']);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /--api entries must be one of/);
  });

  it('rejects piped stdin secrets exceeding 64 KiB incrementally and suppresses TTY echo', async () => {
    let chunksRead = 0;
    const oversized = new PassThrough();
    const readPromise = readProcessStdin(oversized, () => {});
    for (let i = 0; i < 6; i++) {
      chunksRead++;
      oversized.write(Buffer.alloc(16_384, 0x61));
    }
    oversized.end();
    await assert.rejects(readPromise, /64 KiB/);
    assert.ok(chunksRead > 0);

    const rawStates: boolean[] = [];
    let stderrOut = '';
    const tty = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(mode: boolean) {
        rawStates.push(mode);
        this.isRaw = mode;
      },
    });
    const ttyPromise = readProcessStdin(tty, (s) => { stderrOut += s; });
    tty.write('sk-abX\u007fcd\r');
    const secret = await ttyPromise;
    assert.equal(secret, 'sk-abcd');
    assert.equal(stderrOut, 'Enter secret: \n');
    assert.deepEqual(rawStates, [true, false]);

    const abortStates: boolean[] = [];
    let abortErr = '';
    const abortTty = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(mode: boolean) {
        abortStates.push(mode);
        this.isRaw = mode;
      },
    });
    const abortPromise = readProcessStdin(abortTty, (s) => { abortErr += s; });
    abortTty.write('sk-part\u0003');
    await assert.rejects(abortPromise, /aborted/);
    assert.equal(abortErr, 'Enter secret: \n');
    assert.deepEqual(abortStates, [true, false]);
  });
});

describe('quack onboard', () => {
  it('tests provider, saves it, sets default model & permissions, and completes onboarding', async () => {
    const r = await cli(['onboard', '--url', 'http://localhost:11434/v1']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /provider local \(http:\/\/localhost:11434\/v1\): ok \(18ms, 2 models\)/);
    assert.match(r.stdout, /defaultModel: local\/llama3\.2/);
    assert.match(r.stdout, /defaultPermissions: auto/);
    assert.match(r.stdout, /onboarding complete/);
    assert.deepEqual(
      calls.map((c) => [c.origin, c.method, c.path, c.body]),
      [
        [DIST_URL, 'POST', '/config/providers/test', { baseUrl: 'http://localhost:11434/v1' }],
        [DIST_URL, 'PUT', '/config/providers/local', { baseUrl: 'http://localhost:11434/v1' }],
        [DIST_URL, 'PATCH', '/config/general', { defaultModel: 'local/llama3.2', defaultPermissions: 'auto' }],
        [DIST_URL, 'POST', '/config/onboarding/complete', undefined],
      ],
    );
  });

  it('supports custom --id, --model, --permissions, global --url, and --api-key-env', async () => {
    const r = await cli([
      '--url', 'http://dist.local:7777',
      'onboard',
      '--url', 'https://api.openai.com/v1',
      '--id', 'openai',
      '--model', 'gpt-4o',
      '--permissions', 'ask',
      '--api-key-env', 'OPENAI_API_KEY',
    ]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(
      calls.map((c) => [c.origin, c.method, c.path, c.body]),
      [
        ['http://dist.local:7777', 'POST', '/config/providers/test', { baseUrl: 'https://api.openai.com/v1', apiKey: { source: 'env', key: 'OPENAI_API_KEY' } }],
        ['http://dist.local:7777', 'PUT', '/config/providers/openai', { baseUrl: 'https://api.openai.com/v1', apiKey: { source: 'env', key: 'OPENAI_API_KEY' } }],
        ['http://dist.local:7777', 'PATCH', '/config/general', { defaultModel: 'openai/gpt-4o', defaultPermissions: 'ask' }],
        ['http://dist.local:7777', 'POST', '/config/onboarding/complete', undefined],
      ],
    );
  });

  it('aborts onboarding without saving when provider test fails', async () => {
    handler = () => ({ body: { ok: false, latencyMs: 12, detail: 'connection refused', models: [] } });
    const r = await cli(['onboard', '--url', 'http://localhost:11434/v1']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /provider unreachable \(http:\/\/localhost:11434\/v1\): connection refused/);
    assert.deepEqual(calls.map((c) => [c.method, c.path]), [['POST', '/config/providers/test']]);
  });

  it('rejects missing --url, non-http URL, and invalid --permissions', async () => {
    assert.equal((await cli(['onboard'])).code, 1);
    assert.equal((await cli(['onboard', '--url', 'ftp://bad'])).code, 1);
    assert.equal((await cli(['onboard', '--url', 'http://localhost:11434/v1', '--permissions', 'never'])).code, 1);
    assert.equal(calls.length, 0);
  });
});

describe('quack extensions search', () => {
  it('queries GET /extensions/search and prints a NAME, VERSION, DESCRIPTION table', async () => {
    const r = await cli(['extensions', 'search', 'issue', 'tracker']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([calls[0]!.method, calls[0]!.path, calls[0]!.query], ['GET', '/extensions/search', { q: 'issue tracker' }]);
    assert.match(r.stdout, /^NAME\s+VERSION\s+DESCRIPTION/);
    assert.match(r.stdout, /@quack\/ext-linear\s+1\.2\.0\s+Linear issue tracking integration/);
    assert.match(r.stdout, /@quack\/ext-slack\s+0\.4\.1\s+Slack notifications and bridge/);

    const j = await cli(['extensions', 'search', 'linear', '--json']);
    assert.equal(j.code, 0);
    assert.equal(JSON.parse(j.stdout).results.length, 2);

    handler = () => ({ body: { query: 'nothing', results: [] } });
    const empty = await cli(['extensions', 'search', 'nothing']);
    assert.equal(empty.code, 0);
    assert.match(empty.stdout, /no extensions found for "nothing"/);

    assert.equal((await cli(['extensions', 'search'])).code, 1);
  });

  it('shows config and onboard in --help', async () => {
    const r = await cli(['--help']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /quack config\b/);
    assert.match(r.stdout, /quack onboard\b/);
  });
});
