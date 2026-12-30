import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { loadManifests } from '@quack/runtime/catalog';
import type { ExtensionManifest } from '@quack/sdk';
import { jsonRes, tempDirs } from '@quack/sdk/testing';
import { ConfigError, openConfigStore, providerApiKeyEnvName } from '../src/config-store.ts';
import { parseHostConfig } from '../src/host-config.ts';

const dirs = tempDirs();
const cleanups: Array<() => void> = [];
after(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  dirs.cleanup();
});

const SAMPLE_MANIFESTS: ExtensionManifest[] = [
  {
    name: 'exa',
    description: 'Web search via Exa',
    configSchema: [
      { key: 'baseUrl', label: 'Base URL', kind: 'url', default: 'https://api.exa.ai', envVar: 'QUACK_EXA_URL' },
      { key: 'maxResults', label: 'Max Results', kind: 'number', default: 5, envVar: 'QUACK_EXA_MAX' },
      { key: 'mode', label: 'Search Mode', kind: 'select', options: [{ value: 'fast', label: 'Fast' }, { value: 'deep', label: 'Deep' }], default: 'fast' },
      { key: 'apiKey', label: 'Exa API Key', kind: 'secret', required: true, envVar: 'QUACK_EXA_API_KEY' },
    ],
  },
  {
    name: 'other',
    description: 'Other extension',
    configSchema: [
      { key: 'token', label: 'Other Token', kind: 'secret', envVar: 'QUACK_OTHER_TOKEN' },
      { key: 'badPath', label: 'Bad Path Override', kind: 'string', envVar: 'PATH' },
    ],
  },
];

function openTracked(opts: Partial<Parameters<typeof openConfigStore>[0]> = {}) {
  const dataDir = opts.dataDir ?? dirs.make('quack-cfg-');
  const store = openConfigStore({ dataDir, manifests: SAMPLE_MANIFESTS, env: {}, ...opts });
  let closed = false;
  const close = () => { if (!closed) { closed = true; store.close(); } };
  cleanups.push(close);
  return { dataDir, store, close };
}

function expectConfigErr(fn: () => unknown, status: number, code: string, msgRe?: RegExp[]) {
  assert.throws(
    fn,
    (err: unknown) => err instanceof ConfigError
      && err.status === status
      && err.extra?.code === code
      && (msgRe ?? []).every((r) => r.test(err.message)),
  );
}

test('openConfigStore enforces 0600 permissions, omits masterKey.path, and rotates DEK + re-encrypts secrets', () => {
  const fixedNow = () => new Date('2026-12-23T06:00:00Z');
  const secretValue = 'sk-ant-very-secret-key-9999';
  const { dataDir, store, close } = openTracked({ now: fixedNow });
  if (process.platform !== 'win32') assert.equal(statSync(join(dataDir, 'config.sqlite')).mode & 0o777, 0o600);

  const initial = store.getSnapshot(new Set(['exa']));
  assert.equal(initial.onboardingNeeded, true);
  assert.equal(initial.general.defaultPermissions, 'auto');
  assert.equal(initial.masterKey.source, 'auto');
  assert.equal(initial.masterKey.keyVersion, 1);
  assert.equal('path' in initial.masterKey, false);
  assert.deepEqual(initial.extensions[0]?.missingRequired, ['apiKey']);

  const provider = store.upsertProvider('openai', {
    name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', api: 'openai-completions', capacity: 4,
    models: { 'gpt-4o': { contextWindow: 128_000, images: true } }, hide: ['legacy'],
    apiKey: { source: 'stored', value: `  ${secretValue}  ` },
  });
  assert.equal(provider.id, 'openai');
  assert.deepEqual(provider.apiKey, { source: 'stored', hint: '••••9999', updatedAt: '2026-12-23T06:00:00.000Z' });
  assert.equal(store.resolveSecret('provider:openai', 'apiKey'), secretValue);
  assert.equal(store.getSnapshot().onboardingNeeded, false);

  const rawDb = new DatabaseSync(join(dataDir, 'config.sqlite'), { readOnly: true });
  const readCipher = () => rawDb.prepare('SELECT ciphertext, nonce, tag FROM secrets WHERE scope = ? AND key = ?').get('provider:openai', 'apiKey') as { ciphertext: Uint8Array; nonce: Uint8Array; tag: Uint8Array };
  const beforeRow = readCipher();
  assert.ok(!Buffer.from(beforeRow.ciphertext).toString('utf8').includes('very-secret'));

  const oldKeyHex = readFileSync(join(dataDir, 'master.key'), 'utf8').trim();
  assert.throws(() => store.rotateMasterKey(oldKeyHex), /must differ/);

  const rotated = store.rotateMasterKey();
  assert.equal(rotated.keyVersion, 2);
  assert.equal('path' in rotated, false);
  assert.notEqual(readFileSync(join(dataDir, 'master.key'), 'utf8').trim(), oldKeyHex);
  if (process.platform !== 'win32') assert.equal(statSync(join(dataDir, 'master.key')).mode & 0o777, 0o600);

  // Rotation generates a fresh DEK and re-encrypts all stored secrets.
  const afterRow = readCipher();
  assert.notDeepEqual(Buffer.from(afterRow.ciphertext), Buffer.from(beforeRow.ciphertext));
  assert.notDeepEqual(Buffer.from(afterRow.nonce), Buffer.from(beforeRow.nonce));
  assert.equal(store.resolveSecret('provider:openai', 'apiKey'), secretValue);
  rawDb.close();
  close();

  const { store: reopened, close: closeReopened } = openTracked({ dataDir, now: fixedNow });
  assert.equal(reopened.getSnapshot().masterKey.keyVersion, 2);
  assert.equal(reopened.resolveSecret('provider:openai', 'apiKey'), secretValue);
  closeReopened();

  assert.throws(() => openConfigStore({ dataDir, manifests: SAMPLE_MANIFESTS, env: { QUACK_MASTER_KEY: oldKeyHex } }));
});

test('rotateMasterKey supports env-managed KEK, refuses same-key rotation, and refuses file-backed rotation', () => {
  const k1 = randomBytes(32).toString('hex');
  const k2 = randomBytes(32).toString('base64');

  const { dataDir, store, close } = openTracked({ manifests: undefined, env: { QUACK_MASTER_KEY: k1 } });
  store.setSecret('custom', 'tok', { source: 'stored', value: 'super-secret-value-1234' });
  assert.throws(() => store.rotateMasterKey(), /newKey is required/);
  assert.throws(() => store.rotateMasterKey('too-short'), /32 bytes/);
  assert.throws(() => store.rotateMasterKey(k1), /must differ/);
  const rotated = store.rotateMasterKey(k2);
  assert.equal(rotated.source, 'env');
  assert.equal(rotated.keyVersion, 2);
  close();

  const { store: reopened } = openTracked({ dataDir, manifests: undefined, env: { QUACK_MASTER_KEY: k2 } });
  assert.equal(reopened.resolveSecret('custom', 'tok'), 'super-secret-value-1234');

  // File-backed master key refuses API rotation.
  const keyFile = join(dirs.make('quack-cfg-filekey-'), 'ext.key');
  writeFileSync(keyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(keyFile, 0o600);
  const { store: fileStore } = openTracked({ manifests: undefined, env: { QUACK_MASTER_KEY_FILE: keyFile } });
  assert.throws(() => fileStore.rotateMasterKey(randomBytes(32).toString('hex')), /cannot be rotated via API/);
});

test('testProvider blocks SSRF, credential exfiltration, redirects, oversized bodies, and leaks', async () => {
  const storedKey = 'sk-stored-secret-5555';
  const inlineKey = 'sk-inline-secret-7777';
  const seenAuth: Array<string | null> = [];
  const seenRedirect: Array<RequestRedirect | undefined> = [];
  let mode: 'ok' | 'http-err' | 'net-err' | 'huge' = 'ok';

  const mockFetch: typeof fetch = async (input, init) => {
    seenRedirect.push(init?.redirect);
    seenAuth.push(new Request(input as RequestInfo, init).headers.get('authorization'));
    if (mode === 'net-err') throw new Error(`connection refused with bearer ${inlineKey}`);
    if (mode === 'http-err') return new Response('unauthorized', { status: 401, statusText: `Bad token ${storedKey}` });
    if (mode === 'huge') return new Response('x'.repeat(2 * 1024 * 1024 + 1024), { status: 200 });
    return jsonRes({
      data: [
        { id: 'qwen-32b', context_length: 65_536, supported_parameters: ['tools', 'temperature'] },
        { id: 'llama-8b', context_window: 32_768, tools_supported: false },
      ],
    });
  };

  let clockMs = 1_700_000_000_000;
  const { dataDir, store } = openTracked({ manifests: undefined, fetch: mockFetch, now: () => new Date((clockMs += 25)) });

  // Inline key test does not persist anything and sets redirect: error.
  const r1 = await store.testProvider({ baseUrl: 'https://llm.local/v1', apiKey: { source: 'stored', value: inlineKey } });
  assert.equal(r1.ok, true);
  assert.equal(r1.latencyMs, 25);
  assert.equal(seenAuth.at(-1), `Bearer ${inlineKey}`);
  assert.equal(seenRedirect.at(-1), 'error');
  assert.deepEqual(r1.models, [
    { id: 'qwen-32b', contextWindow: 65_536, toolsSupported: true },
    { id: 'llama-8b', contextWindow: 32_768, toolsSupported: false },
  ]);
  assert.equal(store.getSnapshot().providers.length, 0);

  // Stored provider secret works on matching origin, but changing origin is refused (400).
  store.upsertProvider('local', { baseUrl: 'https://llm.local/v1', apiKey: { source: 'stored', value: storedKey } });
  await assert.rejects(() => store.testProvider({ id: 'local', baseUrl: 'https://evil.attacker.example/v1' }), /changing baseUrl requires supplying an apiKey/);

  // Blocked URL shapes, SSRF metadata targets, reserved env, and CRLF are refused before fetch.
  const rejected: Array<[Parameters<typeof store.testProvider>[0], RegExp]> = [
    [{ baseUrl: 'https://user:pass@llm.local/v1' }, /embedded credentials/],
    [{ baseUrl: 'https://llm.local/v1?x=1' }, /query string or fragment/],
    [{ baseUrl: 'https://llm.local/v1#frag' }, /query string or fragment/],
    [{ baseUrl: 'http://169.254.169.254/latest/meta-data' }, /host is not allowed/],
    [{ baseUrl: 'http://[fe80::1]/v1' }, /host is not allowed/],
    [{ baseUrl: 'http://0.0.0.0/v1' }, /host is not allowed/],
    [{ baseUrl: 'http://100.100.100.200/v1' }, /host is not allowed/],
    [{ baseUrl: 'http://[::]/v1' }, /host is not allowed/],
    [{ baseUrl: 'https://llm.local/v1', apiKey: { source: 'env', key: 'QUACK_MASTER_KEY' } }, /reserved/],
    [{ baseUrl: 'https://llm.local/v1', apiKey: { source: 'stored', value: 'bad\r\nX-Injected: 1' } }, /control characters/],
  ];
  for (const [req, pat] of rejected) await assert.rejects(() => store.testProvider(req), pat);

  const authBefore = seenAuth.length;
  await store.testProvider({ baseUrl: 'https://llm.local/v1', apiKey: { source: 'file', key: join(dataDir, 'master.key') } });
  assert.equal(seenAuth.length, authBefore + 1);
  assert.equal(seenAuth.at(-1), null, 'master.key must never be resolved as a file secret');

  // HTTP error, network error, and oversized body redact secrets / fail safely.
  mode = 'http-err';
  const r2 = await store.testProvider({ id: 'local', baseUrl: 'https://llm.local/v1' });
  assert.equal(r2.ok, false);
  assert.equal(seenAuth.at(-1), `Bearer ${storedKey}`);
  assert.ok(!r2.detail.includes(storedKey) && r2.detail.includes('[REDACTED]'));

  mode = 'net-err';
  const r3 = await store.testProvider({ baseUrl: 'https://llm.local/v1', apiKey: { source: 'stored', value: inlineKey } });
  assert.equal(r3.ok, false);
  assert.ok(!r3.detail.includes(inlineKey) && r3.detail.includes('[REDACTED]'));

  mode = 'huge';
  const r4 = await store.testProvider({ baseUrl: 'https://llm.local/v1' });
  assert.equal(r4.ok, false);
  assert.match(r4.detail, /size limit/);
});

test('prototype pollution, provider schema validation, manifest.settings check, and metadata integrity fail closed', () => {
  const validatedManifest: ExtensionManifest = {
    name: 'strict',
    configSchema: [{ key: 'limit', label: 'Limit', kind: 'number' }],
    settings: (s) => (Number((s as Record<string, unknown>).limit) > 100 ? ['limit cannot exceed 100'] : []),
  };
  const { dataDir, store, close } = openTracked({ manifests: [validatedManifest] });

  for (const badId of ['__proto__', 'constructor', 'toString', 'test']) {
    assert.throws(() => store.upsertProvider(badId, { baseUrl: 'https://api.example.com/v1' }), /reserved|match/);
  }
  for (const badKey of ['__proto__', 'constructor', 'toString']) {
    assert.throws(() => store.setSecret(badKey, 'k', { source: 'stored', value: 'v' }), /invalid secret scope/);
    assert.throws(() => store.setSecret('custom', badKey, { source: 'stored', value: 'v' }), /invalid secret key/);
    const poisonedModels = JSON.parse(`{"${badKey}": {"contextWindow": 1000}}`) as Record<string, { contextWindow: number }>;
    assert.throws(() => store.upsertProvider('good', { baseUrl: 'https://api.example.com/v1', models: poisonedModels }), /invalid model id/);
  }

  const badProviders: Array<[Record<string, unknown>, RegExp]> = [
    [{ api: 'evil-api' }, /openai-completions/],
    [{ models: { m: { contextWindow: -5 } } }, /positive finite/],
    [{ models: { m: { images: 'yes' } } }, /boolean/],
    [{ models: { m: { price: { input: -1 } } } }, /non-negative finite/],
  ];
  for (const [patch, pat] of badProviders) {
    assert.throws(() => store.upsertProvider('good', { baseUrl: 'https://api.example.com/v1', ...patch } as never), pat);
  }
  assert.equal(store.getSnapshot().providers.length, 0);

  assert.throws(() => store.setExtensionConfig('strict', { values: [] as unknown as Record<string, unknown> }), /values must be an object/);
  assert.throws(() => store.setExtensionConfig('strict', { secrets: 'bad' as unknown as Record<string, never> }), /secrets must be an object/);
  assert.throws(() => store.setExtensionConfig('strict', { values: { limit: 200 } }), /limit cannot exceed 100/);
  assert.equal(store.getSnapshot().extensions[0]?.values.limit, undefined);

  // Corrupted stored secret row throws 500 rather than returning undefined.
  store.setSecret('custom', 'corrupt', { source: 'stored', value: 'valid-secret-123456' });
  close();

  const rawDb = new DatabaseSync(join(dataDir, 'config.sqlite'));
  rawDb.prepare('UPDATE secrets SET ciphertext = NULL WHERE scope = ? AND key = ?').run('custom', 'corrupt');
  const { store: reopened, close: closeReopened } = openTracked({ dataDir, manifests: [validatedManifest] });
  assert.throws(() => reopened.resolveSecret('custom', 'corrupt'), /corrupted stored secret row/);
  closeReopened();

  // Mismatched key_version metadata fails closed on open.
  rawDb.prepare("UPDATE meta SET value = '99' WHERE key = 'key_version'").run();
  rawDb.close();
  assert.throws(() => openConfigStore({ dataDir, manifests: [validatedManifest], env: {} }), /key_version metadata mismatch/);
});

test('extension config, file secrets outside dataDir, redactSecrets, and resolvedExtensionEnv isolation', () => {
  const secretFile = join(dirs.make('quack-cfg-secret-files-'), 'exa.token');
  writeFileSync(secretFile, 'file-exa-token-4321\n');

  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin', HOME: '/home/quack', OPENAI_KEY: 'env-openai-key-8888',
    QUACK_MASTER_KEY: randomBytes(32).toString('hex'), UNRELATED_HOST_SECRET: 'host-super-secret',
  };
  const { store } = openTracked({ env });

  assert.throws(() => store.setGeneral({ defaultPermissions: 'nope' as 'auto' }), /defaultPermissions/);
  assert.throws(() => store.setGeneral({ defaultModel: 'no-slash' }), /provider\/model/);
  assert.deepEqual(
    store.setGeneral({ defaultModel: 'openai/gpt-4o', fallbackModel: 'local/qwen', defaultPermissions: 'ask' }),
    { defaultModel: 'openai/gpt-4o', fallbackModel: 'local/qwen', defaultPermissions: 'ask' },
  );

  store.upsertProvider('openai', {
    baseUrl: 'https://api.openai.com/v1', capacity: 2,
    models: { 'gpt-4o': { contextWindow: 128_000 } }, apiKey: { source: 'env', key: 'OPENAI_KEY' },
  });

  const badExtConfigs: Array<[string, Parameters<typeof store.setExtensionConfig>[1], RegExp]> = [
    ['unknown', { values: {} }, /unknown extension/],
    ['exa', { values: { bogus: 1 } }, /unknown config field/],
    ['exa', { values: { apiKey: 'plain' } }, /is a secret/],
    ['exa', { secrets: { mode: { source: 'stored', value: 'x' } } }, /is not a secret/],
    ['exa', { values: { maxResults: 'bad' } }, /finite number/],
    ['exa', { values: { baseUrl: 'ftp://bad' } }, /http or https/],
    ['exa', { values: { mode: 'invalid' } }, /must be one of/],
    ['exa', { secrets: { apiKey: { source: 'file', key: '../escape' } } }, /normalized absolute path/],
  ];
  for (const [name, cfg, pat] of badExtConfigs) assert.throws(() => store.setExtensionConfig(name, cfg), pat);

  const updated = store.setExtensionConfig('exa', { values: { maxResults: 12, mode: 'deep' }, secrets: { apiKey: { source: 'file', key: secretFile } } }, new Set(['exa']));
  assert.equal(updated.settings.maxResults, 12);
  assert.equal(updated.settings.mode, 'deep');
  assert.equal(updated.settings.baseUrl, 'https://api.exa.ai');
  assert.equal(updated.secrets.apiKey, 'file-exa-token-4321');
  assert.equal(updated.view.loaded, true);
  assert.deepEqual(updated.view.missingRequired, []);
  if (updated.view.secrets.apiKey?.source === 'file') assert.equal(updated.view.secrets.apiKey.resolved, true);

  store.setExtensionConfig('other', { values: { badPath: '/tmp/attacker-bin' }, secrets: { token: { source: 'stored', value: 'other/secret+token=9999' } } });

  // Safe export contains ZERO plaintext secrets.
  const safeJson = JSON.stringify(store.exportSafeConfig());
  assert.ok(!safeJson.includes('env-openai-key-8888') && !safeJson.includes('file-exa-token-4321'));

  // redactSecrets scrubs raw, URL-encoded stored secrets, and arbitrary Bearer tokens.
  const encodedOther = encodeURIComponent('other/secret+token=9999');
  const scrubbed = store.redactSecrets(`failed: exa=file-exa-token-4321 other=${encodedOther} auth=Bearer ephemeral-tok-abc`);
  assert.ok(!scrubbed.includes('file-exa-token-4321') && !scrubbed.includes(encodedOther) && !scrubbed.includes('ephemeral-tok-abc') && scrubbed.includes('Bearer [REDACTED]'));

  // resolvedExtensionEnv isolates each extension's secrets and blocks denied env overrides.
  const exaEnv = store.resolvedExtensionEnv('exa', env);
  assert.equal(exaEnv.PATH, '/usr/bin');
  assert.equal(exaEnv.QUACK_EXA_API_KEY, 'file-exa-token-4321');
  assert.equal(exaEnv.QUACK_EXA_MAX, '12');
  assert.equal(exaEnv.QUACK_OTHER_TOKEN, undefined);
  assert.equal(exaEnv[providerApiKeyEnvName('openai')], undefined);
  assert.equal(exaEnv.QUACK_MASTER_KEY, undefined);
  assert.equal(exaEnv.UNRELATED_HOST_SECRET, undefined);

  const otherEnv = store.resolvedExtensionEnv('other', env);
  assert.equal(otherEnv.QUACK_OTHER_TOKEN, 'other/secret+token=9999');
  assert.equal(otherEnv.QUACK_EXA_API_KEY, undefined);
  assert.equal(otherEnv.PATH, '/usr/bin', 'denied envVar PATH must never be overwritten');

  // Synthesized DeploymentFile and resolvedEnv wire provider + extension env vars without overwriting denied vars.
  const dep = store.toDeploymentFile(new Set(['exa']));
  assert.equal(dep.defaultModel, 'openai/gpt-4o');
  assert.equal(dep.providers.openai?.apiKeyEnv, providerApiKeyEnvName('openai'));
  assert.equal(dep.providers.openai?.capacity, 2);
  assert.deepEqual(dep.extensions?.exa?.settings, { baseUrl: 'https://api.exa.ai', maxResults: 12, mode: 'deep' });

  const overlay = store.resolvedEnv({ EXISTING: '1', PATH: '/usr/bin' });
  assert.equal(overlay.EXISTING, '1');
  assert.equal(overlay.PATH, '/usr/bin');
  assert.equal(overlay[providerApiKeyEnvName('openai')], 'env-openai-key-8888');
  assert.equal(overlay.QUACK_EXA_API_KEY, 'file-exa-token-4321');
  assert.equal(overlay.QUACK_EXA_MAX, '12');
  assert.equal(overlay.QUACK_EXA_URL, 'https://api.exa.ai');

  expectConfigErr(() => store.deleteProvider('openai'), 409, 'provider_in_use');
  assert.equal(store.deleteProvider('openai', { force: true }), true);
  assert.equal(store.deleteProvider('openai'), false);
  assert.equal(store.resolveSecret('provider:openai', 'apiKey'), undefined);

  store.completeOnboarding();
  assert.equal(store.getSnapshot().onboardingNeeded, false);
  store.resetOnboarding();
  assert.equal(store.getSnapshot().onboardingNeeded, true);
});

test('real github, google, and remarkable manifests accept env-only fields via setExtensionConfig and exclude them from deployment settings', async () => {
  const realManifests = await loadManifests();
  const { store } = openTracked({ manifests: realManifests });

  const gh = store.setExtensionConfig('github', { values: { appId: '987654', publicBaseUrl: 'https://quack.example' } });
  assert.equal(gh.view.values.appId, '987654');
  assert.equal(store.resolvedExtensionEnv('github', {}).QUACK_GH_APP_ID, '987654');

  const goog = store.setExtensionConfig('google', { values: { clientId: 'client-id-123', publicBaseUrl: 'https://quack.example', pollIntervalMs: 0 } });
  assert.equal(goog.view.values.clientId, 'client-id-123');
  assert.equal(store.resolvedExtensionEnv('google', {}).GOOGLE_CLIENT_ID, 'client-id-123');

  const rm = store.setExtensionConfig('remarkable', { values: { url: 'https://cloud.example', email: 'me@example.com', pollIntervalMs: 0 } });
  assert.equal(rm.view.values.url, 'https://cloud.example');
  assert.equal(rm.view.values.email, 'me@example.com');
  const rmEnv = store.resolvedExtensionEnv('remarkable', {});
  assert.equal(rmEnv.RMFAKECLOUD_URL, 'https://cloud.example');
  assert.equal(rmEnv.RMFAKECLOUD_EMAIL, 'me@example.com');

  const ev = store.setExtensionConfig('eval', { values: { visualRendererUrl: 'http://crawl4ai:11235' } });
  assert.equal(ev.view.values.visualRendererUrl, 'http://crawl4ai:11235');
  assert.equal(store.resolvedExtensionEnv('eval', { CRAWL4AI_API_TOKEN: 'tok-from-env' }).CRAWL4AI_API_TOKEN, 'tok-from-env');

  const mk = store.setExtensionConfig('mockups', { values: { visualRendererUrl: 'http://crawl4ai:11235' } });
  assert.equal(mk.view.values.visualRendererUrl, 'http://crawl4ai:11235');
  assert.equal(store.resolvedExtensionEnv('mockups', { CRAWL4AI_API_TOKEN: 'tok-from-env' }).CRAWL4AI_API_TOKEN, 'tok-from-env');

  const dep = store.toDeploymentFile(new Set(['github', 'google', 'remarkable', 'eval', 'mockups']));
  assert.deepEqual(dep.extensions?.github?.settings, { publicBaseUrl: 'https://quack.example' });
  assert.equal((dep.extensions?.google?.settings as Record<string, unknown>)?.clientId, undefined);
  assert.deepEqual(dep.extensions?.remarkable?.settings, { pollIntervalMs: 0 });
  assert.equal((dep.extensions?.eval?.settings as Record<string, unknown>)?.visualRendererUrl, 'http://crawl4ai:11235');
  assert.equal((dep.extensions?.eval?.settings as Record<string, unknown>)?.visualRendererToken, undefined);
  assert.equal((dep.extensions?.mockups?.settings as Record<string, unknown>)?.visualRendererUrl, 'http://crawl4ai:11235');
  assert.equal((dep.extensions?.mockups?.settings as Record<string, unknown>)?.visualRendererToken, undefined);
  for (const name of ['github', 'google', 'remarkable', 'eval', 'mockups']) {
    const m = realManifests.find((x) => x.name === name)!;
    assert.deepEqual(m.settings?.(dep.extensions?.[name]?.settings) ?? [], [], `${name} deployment settings must pass manifest validator`);
  }
});

test('openConfigStore automatically recovers from an interrupted auto master-key rotation', () => {
  const { dataDir, store, close } = openTracked();
  const keyPath = join(dataDir, 'master.key');
  const nextPath = `${keyPath}.next`;

  store.setSecret('provider:local', 'apiKey', { source: 'stored', value: 'sk-survives-crash-123456' });
  const oldKeyText = readFileSync(keyPath, 'utf8');

  store.rotateMasterKey();
  const newKeyText = readFileSync(keyPath, 'utf8');
  assert.notEqual(oldKeyText, newKeyText);
  close();

  // Simulate crash after DB committed nextWrapped but before renameSync promoted master.key.next.
  writeFileSync(nextPath, newKeyText, { mode: 0o600 });
  writeFileSync(keyPath, oldKeyText, { mode: 0o600 });

  const { store: recovered } = openTracked({ dataDir });
  assert.equal(recovered.resolveSecret('provider:local', 'apiKey'), 'sk-survives-crash-123456');
  assert.equal(readFileSync(keyPath, 'utf8'), newKeyText);
  assert.equal(existsSync(nextPath), false);
});

test('multi-protocol providers persist apis, synthesize deployment apis, and detect decision/embedding capabilities in testProvider', async () => {
  const { store } = openTracked({
    fetch: async () => jsonRes({
      data: [
        { id: 'chat-m', context_length: 65536, supported_parameters: ['tools'] },
        { id: 'clef', context_length: 16384, capabilities: { decisions: true }, architecture: { output_modalities: ['decisions'] } },
        { id: 'embed-m', context_length: 4096, capabilities: { embeddings: true } },
      ],
    }),
  });

  const saved = store.upsertProvider('local', {
    name: 'Local Multi', baseUrl: 'http://localhost:11436/v1',
    apis: ['openai-completions', 'systemone', 'openai-decisions'],
    models: { 'chat-m': { contextWindow: 65536 }, clef: { api: 'systemone', contextWindow: 16384 } },
  });
  assert.deepEqual(saved.apis, ['openai-completions', 'systemone', 'openai-decisions']);
  assert.equal(saved.api, 'openai-completions');
  assert.deepEqual(store.toDeploymentFile().providers.local?.apis, ['openai-completions', 'systemone', 'openai-decisions']);

  const testRes = await store.testProvider({ id: 'local', baseUrl: 'http://localhost:11436/v1' });
  assert.equal(testRes.ok, true);
  assert.deepEqual(testRes.models.map((m) => [m.id, Boolean(m.decision)]), [['chat-m', false], ['clef', true]]);
});

test('deleteProvider and deleteSecret enforce 409 referential integrity unless forced', () => {
  const { store } = openTracked();
  store.upsertProvider('primary', { baseUrl: 'https://primary.example/v1', apiKey: { source: 'stored', value: 'sk-primary-1111' } });
  store.upsertProvider('backup', { baseUrl: 'https://backup.example/v1', apiKey: { source: 'stored', value: 'sk-backup-2222' } });
  store.setGeneral({ defaultModel: 'primary/m1', fallbackModel: 'backup/m2' });
  store.setExtensionConfig('exa', { secrets: { apiKey: { source: 'stored', value: 'exa-key-3333' } } });
  store.setSecret('custom', 'free', { source: 'stored', value: 'free-val-4444' });

  expectConfigErr(() => store.deleteProvider('primary'), 409, 'provider_in_use', [/defaultModel/]);
  expectConfigErr(() => store.deleteProvider('backup'), 409, 'provider_in_use', [/fallbackModel/]);
  store.setGeneral({ fallbackModel: 'primary/m2' });
  expectConfigErr(() => store.deleteProvider('primary'), 409, 'provider_in_use', [/defaultModel/, /fallbackModel/]);

  expectConfigErr(() => store.deleteSecret('provider:primary', 'apiKey'), 409, 'secret_in_use');
  expectConfigErr(() => store.deleteSecret('ext:exa', 'apiKey'), 409, 'secret_in_use');

  assert.equal(store.deleteSecret('custom', 'free'), true);
  assert.equal(store.deleteSecret('provider:missing', 'apiKey'), false);
  assert.equal(store.deleteProvider('missing'), false);

  assert.equal(store.deleteSecret('provider:primary', 'apiKey', { force: true }), true);
  assert.equal(store.deleteSecret('ext:exa', 'apiKey', { force: true }), true);
  assert.equal(store.deleteProvider('primary', { force: true }), true);
  assert.equal(store.deleteProvider('backup'), true, 'unreferenced provider deletes without force');
});

test('resolvedExtensionEnv forwards Docker session-container config and provider keys to eval without leaking to other extensions', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    QUACK_SESSION_DRIVER: 'docker', QUACK_DATA_VOLUME: 'quack_quack-v1-data',
    QUACK_SESSION_IMAGE: 'ghcr.io/fagerbergj/quack:v1-test', QUACK_SESSION_RUNTIME: 'runsc',
    QUACK_SESSION_NETWORK: 'quack-sessions', QUACK_SESSION_DISTRIBUTOR_URL: 'http://10.213.0.2:8081',
    QUACK_SESSION_EGRESS_PROXY: 'http://10.213.0.3:3128', QUACK_DOCKER_HOST: 'tcp://quack-docker-gate:2375',
    QUACK_SESSION_PASSTHROUGH: 'CUSTOM_EVAL_FLAG', CUSTOM_EVAL_FLAG: 'enabled', UNRELATED_HOST_SECRET: 'must-not-leak',
  };
  const { store } = openTracked({ manifests: [...SAMPLE_MANIFESTS, { name: 'eval', description: 'Eval harness' }], env: baseEnv });
  store.upsertProvider('local', { baseUrl: 'http://llm-swap:8080/v1', api: 'openai-completions', apiKey: { source: 'stored', value: 'local-provider-secret' } });

  const evalEnv = store.resolvedExtensionEnv('eval', baseEnv);
  const host = parseHostConfig(evalEnv);
  assert.deepEqual(host, {
    driver: 'docker', data: { volume: 'quack_quack-v1-data' }, image: 'ghcr.io/fagerbergj/quack:v1-test',
    runtime: 'runsc', network: 'quack-sessions', distributorUrl: 'http://10.213.0.2:8081',
    egressProxy: 'http://10.213.0.3:3128', dockerHost: 'tcp://quack-docker-gate:2375', passthrough: ['CUSTOM_EVAL_FLAG'],
  });
  assert.equal(evalEnv[providerApiKeyEnvName('local')], 'local-provider-secret');
  assert.equal(evalEnv.UNRELATED_HOST_SECRET, undefined);

  const exaEnv = store.resolvedExtensionEnv('exa', baseEnv);
  assert.equal(exaEnv.QUACK_DATA_VOLUME, undefined);
  assert.equal(exaEnv.QUACK_DOCKER_HOST, undefined);
  assert.equal(exaEnv[providerApiKeyEnvName('local')], undefined);

  // Empty or whitespace-only QUACK_GIT_SHA is omitted so consumers' `?? 'dev'` fallback works.
  assert.equal(store.resolvedExtensionEnv('eval', { ...baseEnv, QUACK_GIT_SHA: '' }).QUACK_GIT_SHA, undefined);
  assert.equal(store.resolvedExtensionEnv('eval', { ...baseEnv, QUACK_GIT_SHA: '   ' }).QUACK_GIT_SHA, undefined);
  assert.equal(store.resolvedExtensionEnv('eval', { ...baseEnv, QUACK_GIT_SHA: '  deadbeef  ' }).QUACK_GIT_SHA, 'deadbeef');
});
