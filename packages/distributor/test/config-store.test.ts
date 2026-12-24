import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { loadManifests } from '@quack/runtime/catalog';
import type { ExtensionManifest } from '@quack/sdk';
import { ConfigError, openConfigStore, providerApiKeyEnvName } from '../src/config-store.ts';
import { parseHostConfig } from '../src/host-config.ts';

const dirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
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

test('openConfigStore enforces 0600 permissions, omits masterKey.path, and rotates DEK + re-encrypts secrets', () => {
  const dataDir = makeTempDir('quack-cfg-store-');
  const fixedNow = () => new Date('2026-12-23T06:00:00Z');
  const secretValue = 'sk-ant-very-secret-key-9999';

  const store = openConfigStore({ dataDir, manifests: SAMPLE_MANIFESTS, env: {}, now: fixedNow });
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dataDir, 'config.sqlite')).mode & 0o777, 0o600);
  }

  const initial = store.getSnapshot(new Set(['exa']));
  assert.equal(initial.onboardingNeeded, true);
  assert.equal(initial.general.defaultPermissions, 'auto');
  assert.equal(initial.masterKey.source, 'auto');
  assert.equal(initial.masterKey.keyVersion, 1);
  assert.equal('path' in initial.masterKey, false);
  assert.deepEqual(initial.extensions[0]?.missingRequired, ['apiKey']);

  const provider = store.upsertProvider('openai', {
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    api: 'openai-completions',
    capacity: 4,
    models: { 'gpt-4o': { contextWindow: 128_000, images: true } },
    hide: ['legacy'],
    apiKey: { source: 'stored', value: `  ${secretValue}  ` },
  });
  assert.equal(provider.id, 'openai');
  assert.deepEqual(provider.apiKey, { source: 'stored', hint: '••••9999', updatedAt: '2026-12-23T06:00:00.000Z' });
  assert.equal(store.resolveSecret('provider:openai', 'apiKey'), secretValue);
  assert.equal(store.getSnapshot().onboardingNeeded, false);

  const rawDb = new DatabaseSync(join(dataDir, 'config.sqlite'), { readOnly: true });
  const beforeRow = rawDb.prepare('SELECT ciphertext, nonce, tag FROM secrets WHERE scope = ? AND key = ?').get('provider:openai', 'apiKey') as {
    ciphertext: Uint8Array;
    nonce: Uint8Array;
    tag: Uint8Array;
  };
  assert.ok(!Buffer.from(beforeRow.ciphertext).toString('utf8').includes('very-secret'));

  const oldKeyHex = readFileSync(join(dataDir, 'master.key'), 'utf8').trim();
  assert.throws(() => store.rotateMasterKey(oldKeyHex), /must differ/);

  const rotated = store.rotateMasterKey();
  assert.equal(rotated.keyVersion, 2);
  assert.equal('path' in rotated, false);
  const newKeyHex = readFileSync(join(dataDir, 'master.key'), 'utf8').trim();
  assert.notEqual(newKeyHex, oldKeyHex);
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dataDir, 'master.key')).mode & 0o777, 0o600);
  }

  // Rotation generates a fresh DEK and re-encrypts all stored secrets.
  const afterRow = rawDb.prepare('SELECT ciphertext, nonce, tag FROM secrets WHERE scope = ? AND key = ?').get('provider:openai', 'apiKey') as {
    ciphertext: Uint8Array;
    nonce: Uint8Array;
    tag: Uint8Array;
  };
  assert.notDeepEqual(Buffer.from(afterRow.ciphertext), Buffer.from(beforeRow.ciphertext));
  assert.notDeepEqual(Buffer.from(afterRow.nonce), Buffer.from(beforeRow.nonce));
  assert.equal(store.resolveSecret('provider:openai', 'apiKey'), secretValue);
  rawDb.close();
  store.close();

  const reopened = openConfigStore({ dataDir, manifests: SAMPLE_MANIFESTS, env: {}, now: fixedNow });
  assert.equal(reopened.getSnapshot().masterKey.keyVersion, 2);
  assert.equal(reopened.resolveSecret('provider:openai', 'apiKey'), secretValue);
  reopened.close();

  assert.throws(() => openConfigStore({ dataDir, manifests: SAMPLE_MANIFESTS, env: { QUACK_MASTER_KEY: oldKeyHex } }));
});

test('rotateMasterKey supports env-managed KEK, refuses same-key rotation, and refuses file-backed rotation', () => {
  const dataDir = makeTempDir('quack-cfg-envkey-');
  const k1 = randomBytes(32).toString('hex');
  const k2 = randomBytes(32).toString('base64');

  const store = openConfigStore({ dataDir, env: { QUACK_MASTER_KEY: k1 } });
  store.setSecret('custom', 'tok', { source: 'stored', value: 'super-secret-value-1234' });
  assert.throws(() => store.rotateMasterKey(), /newKey is required/);
  assert.throws(() => store.rotateMasterKey('too-short'), /32 bytes/);
  assert.throws(() => store.rotateMasterKey(k1), /must differ/);
  const rotated = store.rotateMasterKey(k2);
  assert.equal(rotated.source, 'env');
  assert.equal(rotated.keyVersion, 2);
  store.close();

  const reopened = openConfigStore({ dataDir, env: { QUACK_MASTER_KEY: k2 } });
  assert.equal(reopened.resolveSecret('custom', 'tok'), 'super-secret-value-1234');
  reopened.close();

  // File-backed master key refuses API rotation.
  const fileDir = makeTempDir('quack-cfg-filekey-');
  const keyFile = join(fileDir, 'ext.key');
  writeFileSync(keyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(keyFile, 0o600);
  const fileStore = openConfigStore({ dataDir: makeTempDir('quack-cfg-filedata-'), env: { QUACK_MASTER_KEY_FILE: keyFile } });
  assert.throws(() => fileStore.rotateMasterKey(randomBytes(32).toString('hex')), /cannot be rotated via API/);
  fileStore.close();
});

test('testProvider blocks SSRF, credential exfiltration, redirects, oversized bodies, and leaks', async () => {
  const dataDir = makeTempDir('quack-cfg-testprov-');
  const storedKey = 'sk-stored-secret-5555';
  const inlineKey = 'sk-inline-secret-7777';
  const seenAuth: Array<string | null> = [];
  const seenRedirect: Array<RequestRedirect | undefined> = [];
  let mode: 'ok' | 'http-err' | 'net-err' | 'huge' = 'ok';

  const mockFetch: typeof fetch = async (input, init) => {
    seenRedirect.push(init?.redirect);
    const req = new Request(input as RequestInfo, init);
    seenAuth.push(req.headers.get('authorization'));
    if (mode === 'net-err') throw new Error(`connection refused with bearer ${inlineKey}`);
    if (mode === 'http-err') return new Response('unauthorized', { status: 401, statusText: `Bad token ${storedKey}` });
    if (mode === 'huge') return new Response('x'.repeat(2 * 1024 * 1024 + 1024), { status: 200 });
    return new Response(JSON.stringify({
      data: [
        { id: 'qwen-32b', context_length: 65_536, supported_parameters: ['tools', 'temperature'] },
        { id: 'llama-8b', context_window: 32_768, tools_supported: false },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  let clockMs = 1_700_000_000_000;
  const store = openConfigStore({
    dataDir,
    fetch: mockFetch,
    now: () => new Date((clockMs += 25)),
  });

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
  await assert.rejects(
    () => store.testProvider({ id: 'local', baseUrl: 'https://evil.attacker.example/v1' }),
    /changing baseUrl requires supplying an apiKey/,
  );

  // Blocked URL shapes & SSRF metadata targets are refused before fetch.
  await assert.rejects(() => store.testProvider({ baseUrl: 'https://user:pass@llm.local/v1' }), /embedded credentials/);
  await assert.rejects(() => store.testProvider({ baseUrl: 'https://llm.local/v1?x=1' }), /query string or fragment/);
  await assert.rejects(() => store.testProvider({ baseUrl: 'https://llm.local/v1#frag' }), /query string or fragment/);
  await assert.rejects(() => store.testProvider({ baseUrl: 'http://169.254.169.254/latest/meta-data' }), /host is not allowed/);
  await assert.rejects(() => store.testProvider({ baseUrl: 'http://[fe80::1]/v1' }), /host is not allowed/);
  await assert.rejects(() => store.testProvider({ baseUrl: 'http://0.0.0.0/v1' }), /host is not allowed/);
  await assert.rejects(() => store.testProvider({ baseUrl: 'http://100.100.100.200/v1' }), /host is not allowed/);
  await assert.rejects(() => store.testProvider({ baseUrl: 'http://[::]/v1' }), /host is not allowed/);

  // Forbidden env & file secret references (QUACK_MASTER_KEY and master.key) are rejected or not sent.
  await assert.rejects(
    () => store.testProvider({ baseUrl: 'https://llm.local/v1', apiKey: { source: 'env', key: 'QUACK_MASTER_KEY' } }),
    /reserved/,
  );
  const masterKeyPath = join(dataDir, 'master.key');
  const authBefore = seenAuth.length;
  await store.testProvider({ baseUrl: 'https://llm.local/v1', apiKey: { source: 'file', key: masterKeyPath } });
  assert.equal(seenAuth.length, authBefore + 1);
  assert.equal(seenAuth.at(-1), null, 'master.key must never be resolved as a file secret');

  // CRLF/NUL in apiKey is rejected before sending headers.
  await assert.rejects(
    () => store.testProvider({ baseUrl: 'https://llm.local/v1', apiKey: { source: 'stored', value: 'bad\r\nX-Injected: 1' } }),
    /control characters/,
  );

  // HTTP error redacts secret.
  mode = 'http-err';
  const r2 = await store.testProvider({ id: 'local', baseUrl: 'https://llm.local/v1' });
  assert.equal(r2.ok, false);
  assert.equal(seenAuth.at(-1), `Bearer ${storedKey}`);
  assert.ok(!r2.detail.includes(storedKey), 'error detail must never echo secret');
  assert.ok(r2.detail.includes('[REDACTED]'));

  // Network error redacts secret.
  mode = 'net-err';
  const r3 = await store.testProvider({ baseUrl: 'https://llm.local/v1', apiKey: { source: 'stored', value: inlineKey } });
  assert.equal(r3.ok, false);
  assert.ok(!r3.detail.includes(inlineKey), 'network error detail must never echo secret');
  assert.ok(r3.detail.includes('[REDACTED]'));

  // Oversized response body (> 2 MiB) fails safely.
  mode = 'huge';
  const r4 = await store.testProvider({ baseUrl: 'https://llm.local/v1' });
  assert.equal(r4.ok, false);
  assert.match(r4.detail, /size limit/);

  store.close();
});

test('prototype pollution, provider schema validation, manifest.settings check, and metadata integrity fail closed', () => {
  const dataDir = makeTempDir('quack-cfg-proto-');
  const validatedManifest: ExtensionManifest = {
    name: 'strict',
    configSchema: [{ key: 'limit', label: 'Limit', kind: 'number' }],
    settings: (s) => (Number((s as Record<string, unknown>).limit) > 100 ? ['limit cannot exceed 100'] : []),
  };
  const store = openConfigStore({ dataDir, manifests: [validatedManifest], env: {} });

  // Reserved keys rejected on provider IDs, secret scopes/keys, and model maps.
  for (const badId of ['__proto__', 'constructor', 'toString', 'test']) {
    assert.throws(() => store.upsertProvider(badId, { baseUrl: 'https://api.example.com/v1' }), /reserved|match/);
  }
  for (const badKey of ['__proto__', 'constructor', 'toString']) {
    assert.throws(() => store.setSecret(badKey, 'k', { source: 'stored', value: 'v' }), /invalid secret scope/);
    assert.throws(() => store.setSecret('custom', badKey, { source: 'stored', value: 'v' }), /invalid secret key/);
    const poisonedModels = JSON.parse(`{"${badKey}": {"contextWindow": 1000}}`) as Record<string, { contextWindow: number }>;
    assert.throws(() => store.upsertProvider('good', { baseUrl: 'https://api.example.com/v1', models: poisonedModels }), /invalid model id/);
  }

  // Invalid provider api / models / hide rejected before SQLite write.
  assert.throws(() => store.upsertProvider('good', { baseUrl: 'https://api.example.com/v1', api: 'evil-api' }), /openai-completions/);
  assert.throws(
    () => store.upsertProvider('good', { baseUrl: 'https://api.example.com/v1', models: { m: { contextWindow: -5 } } }),
    /positive finite/,
  );
  assert.throws(
    () => store.upsertProvider('good', { baseUrl: 'https://api.example.com/v1', models: { m: { images: 'yes' as unknown as boolean } } }),
    /boolean/,
  );
  assert.throws(
    () => store.upsertProvider('good', { baseUrl: 'https://api.example.com/v1', models: { m: { price: { input: -1 } } } }),
    /non-negative finite/,
  );
  assert.equal(store.getSnapshot().providers.length, 0);

  // Non-object values/secrets and manifest.settings failures do not persist.
  assert.throws(() => store.setExtensionConfig('strict', { values: [] as unknown as Record<string, unknown> }), /values must be an object/);
  assert.throws(() => store.setExtensionConfig('strict', { secrets: 'bad' as unknown as Record<string, never> }), /secrets must be an object/);
  assert.throws(() => store.setExtensionConfig('strict', { values: { limit: 200 } }), /limit cannot exceed 100/);
  assert.equal(store.getSnapshot().extensions[0]?.values.limit, undefined);

  // Corrupted stored secret row throws 500 rather than returning undefined.
  store.setSecret('custom', 'corrupt', { source: 'stored', value: 'valid-secret-123456' });
  store.close();

  const rawDb = new DatabaseSync(join(dataDir, 'config.sqlite'));
  rawDb.prepare('UPDATE secrets SET ciphertext = NULL WHERE scope = ? AND key = ?').run('custom', 'corrupt');
  const reopened = openConfigStore({ dataDir, manifests: [validatedManifest], env: {} });
  assert.throws(() => reopened.resolveSecret('custom', 'corrupt'), /corrupted stored secret row/);
  reopened.close();

  // Mismatched key_version metadata fails closed on open.
  rawDb.prepare("UPDATE meta SET value = '99' WHERE key = 'key_version'").run();
  rawDb.close();
  assert.throws(() => openConfigStore({ dataDir, manifests: [validatedManifest], env: {} }), /key_version metadata mismatch/);
});

test('extension config, file secrets outside dataDir, redactSecrets, and resolvedExtensionEnv isolation', () => {
  const dataDir = makeTempDir('quack-cfg-ext-');
  const secretDir = makeTempDir('quack-cfg-secret-files-');
  const secretFile = join(secretDir, 'exa.token');
  writeFileSync(secretFile, 'file-exa-token-4321\n');

  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    HOME: '/home/quack',
    OPENAI_KEY: 'env-openai-key-8888',
    QUACK_MASTER_KEY: randomBytes(32).toString('hex'),
    UNRELATED_HOST_SECRET: 'host-super-secret',
  };
  const store = openConfigStore({ dataDir, manifests: SAMPLE_MANIFESTS, env });

  assert.throws(() => store.setGeneral({ defaultPermissions: 'nope' as 'auto' }), /defaultPermissions/);
  assert.throws(() => store.setGeneral({ defaultModel: 'no-slash' }), /provider\/model/);
  const gen = store.setGeneral({ defaultModel: 'openai/gpt-4o', fallbackModel: 'local/qwen', defaultPermissions: 'ask' });
  assert.deepEqual(gen, { defaultModel: 'openai/gpt-4o', fallbackModel: 'local/qwen', defaultPermissions: 'ask' });

  store.upsertProvider('openai', {
    baseUrl: 'https://api.openai.com/v1',
    capacity: 2,
    models: { 'gpt-4o': { contextWindow: 128_000 } },
    apiKey: { source: 'env', key: 'OPENAI_KEY' },
  });

  assert.throws(() => store.setExtensionConfig('unknown', { values: {} }), /unknown extension/);
  assert.throws(() => store.setExtensionConfig('exa', { values: { bogus: 1 } }), /unknown config field/);
  assert.throws(() => store.setExtensionConfig('exa', { values: { apiKey: 'plain' } }), /is a secret/);
  assert.throws(() => store.setExtensionConfig('exa', { secrets: { mode: { source: 'stored', value: 'x' } } }), /is not a secret/);
  assert.throws(() => store.setExtensionConfig('exa', { values: { maxResults: 'bad' } }), /finite number/);
  assert.throws(() => store.setExtensionConfig('exa', { values: { baseUrl: 'ftp://bad' } }), /http or https/);
  assert.throws(() => store.setExtensionConfig('exa', { values: { mode: 'invalid' } }), /must be one of/);
  assert.throws(() => store.setExtensionConfig('exa', { secrets: { apiKey: { source: 'file', key: '../escape' } } }), /normalized absolute path/);

  const updated = store.setExtensionConfig(
    'exa',
    { values: { maxResults: 12, mode: 'deep' }, secrets: { apiKey: { source: 'file', key: secretFile } } },
    new Set(['exa']),
  );
  assert.equal(updated.settings.maxResults, 12);
  assert.equal(updated.settings.mode, 'deep');
  assert.equal(updated.settings.baseUrl, 'https://api.exa.ai');
  assert.equal(updated.secrets.apiKey, 'file-exa-token-4321');
  assert.equal(updated.view.loaded, true);
  assert.deepEqual(updated.view.missingRequired, []);
  if (updated.view.secrets.apiKey?.source === 'file') {
    assert.equal(updated.view.secrets.apiKey.resolved, true);
  }

  store.setExtensionConfig('other', {
    values: { badPath: '/tmp/attacker-bin' },
    secrets: { token: { source: 'stored', value: 'other/secret+token=9999' } },
  });

  // Safe export contains ZERO plaintext secrets.
  const safeJson = JSON.stringify(store.exportSafeConfig());
  assert.ok(!safeJson.includes('env-openai-key-8888'));
  assert.ok(!safeJson.includes('file-exa-token-4321'));

  // redactSecrets scrubs raw, URL-encoded stored secrets, and arbitrary Bearer tokens.
  const encodedOther = encodeURIComponent('other/secret+token=9999');
  const scrubbed = store.redactSecrets(
    `failed: exa=file-exa-token-4321 other=${encodedOther} auth=Bearer ephemeral-tok-abc`,
  );
  assert.ok(!scrubbed.includes('file-exa-token-4321'));
  assert.ok(!scrubbed.includes(encodedOther));
  assert.ok(!scrubbed.includes('ephemeral-tok-abc'));
  assert.ok(scrubbed.includes('Bearer [REDACTED]'));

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

  assert.throws(
    () => store.deleteProvider('openai'),
    (err: unknown) => err instanceof ConfigError && err.status === 409 && err.extra?.code === 'provider_in_use',
  );
  assert.equal(store.deleteProvider('openai', { force: true }), true);
  assert.equal(store.deleteProvider('openai'), false);
  assert.equal(store.resolveSecret('provider:openai', 'apiKey'), undefined);

  store.completeOnboarding();
  assert.equal(store.getSnapshot().onboardingNeeded, false);
  store.resetOnboarding();
  assert.equal(store.getSnapshot().onboardingNeeded, true);

  store.close();
});

test('real github, google, and remarkable manifests accept env-only fields via setExtensionConfig and exclude them from deployment settings', async () => {
  const dataDir = makeTempDir('quack-cfg-real-manifests-');
  const realManifests = await loadManifests();
  const store = openConfigStore({ dataDir, manifests: realManifests, env: {} });

  const gh = store.setExtensionConfig('github', {
    values: { appId: '987654', publicBaseUrl: 'https://quack.example' },
  });
  assert.equal(gh.view.values.appId, '987654');
  assert.equal(store.resolvedExtensionEnv('github', {}).QUACK_GH_APP_ID, '987654');

  const goog = store.setExtensionConfig('google', {
    values: { clientId: 'client-id-123', publicBaseUrl: 'https://quack.example', pollIntervalMs: 0 },
  });
  assert.equal(goog.view.values.clientId, 'client-id-123');
  assert.equal(store.resolvedExtensionEnv('google', {}).GOOGLE_CLIENT_ID, 'client-id-123');

  const rm = store.setExtensionConfig('remarkable', {
    values: { url: 'https://cloud.example', email: 'me@example.com', pollIntervalMs: 0 },
  });
  assert.equal(rm.view.values.url, 'https://cloud.example');
  assert.equal(rm.view.values.email, 'me@example.com');
  const rmEnv = store.resolvedExtensionEnv('remarkable', {});
  assert.equal(rmEnv.RMFAKECLOUD_URL, 'https://cloud.example');
  assert.equal(rmEnv.RMFAKECLOUD_EMAIL, 'me@example.com');

  const dep = store.toDeploymentFile(new Set(['github', 'google', 'remarkable']));
  assert.deepEqual(dep.extensions?.github?.settings, { publicBaseUrl: 'https://quack.example' });
  assert.equal((dep.extensions?.google?.settings as Record<string, unknown>)?.clientId, undefined);
  assert.deepEqual(dep.extensions?.remarkable?.settings, { pollIntervalMs: 0 });
  for (const name of ['github', 'google', 'remarkable']) {
    const m = realManifests.find((x) => x.name === name)!;
    assert.deepEqual(m.settings?.(dep.extensions?.[name]?.settings) ?? [], [], `${name} deployment settings must pass manifest validator`);
  }

  store.close();
});

test('openConfigStore automatically recovers from an interrupted auto master-key rotation', () => {
  const dataDir = makeTempDir('quack-cfg-crash-recover-');
  const keyPath = join(dataDir, 'master.key');
  const nextPath = `${keyPath}.next`;

  const store = openConfigStore({ dataDir, manifests: SAMPLE_MANIFESTS, env: {} });
  store.setSecret('provider:local', 'apiKey', { source: 'stored', value: 'sk-survives-crash-123456' });
  const oldKeyText = readFileSync(keyPath, 'utf8');

  store.rotateMasterKey();
  const newKeyText = readFileSync(keyPath, 'utf8');
  assert.notEqual(oldKeyText, newKeyText);
  store.close();

  // Simulate crash after DB committed nextWrapped but before renameSync promoted master.key.next.
  writeFileSync(nextPath, newKeyText, { mode: 0o600 });
  writeFileSync(keyPath, oldKeyText, { mode: 0o600 });

  const recovered = openConfigStore({ dataDir, manifests: SAMPLE_MANIFESTS, env: {} });
  assert.equal(recovered.resolveSecret('provider:local', 'apiKey'), 'sk-survives-crash-123456');
  assert.equal(readFileSync(keyPath, 'utf8'), newKeyText);
  assert.equal(existsSync(nextPath), false);
  recovered.close();
});

test('multi-protocol providers persist apis, synthesize deployment apis, and detect decision/embedding capabilities in testProvider', async () => {
  const dataDir = makeTempDir('quack-cfg-multi-proto-');
  const store = openConfigStore({
    dataDir,
    manifests: SAMPLE_MANIFESTS,
    env: {},
    fetch: async () =>
      new Response(JSON.stringify({
        data: [
          { id: 'chat-m', context_length: 65536, supported_parameters: ['tools'] },
          { id: 'clef', context_length: 16384, capabilities: { decisions: true }, architecture: { output_modalities: ['decisions'] } },
          { id: 'embed-m', context_length: 4096, capabilities: { embeddings: true } },
        ],
      }), { status: 200 }),
  });

  const saved = store.upsertProvider('local', {
    name: 'Local Multi',
    baseUrl: 'http://localhost:11436/v1',
    apis: ['openai-completions', 'systemone', 'openai-decisions'],
    models: {
      'chat-m': { contextWindow: 65536 },
      clef: { api: 'systemone', contextWindow: 16384 },
    },
  });
  assert.deepEqual(saved.apis, ['openai-completions', 'systemone', 'openai-decisions']);
  assert.equal(saved.api, 'openai-completions');

  const dep = store.toDeploymentFile();
  assert.deepEqual(dep.providers.local?.apis, ['openai-completions', 'systemone', 'openai-decisions']);

  const testRes = await store.testProvider({ id: 'local', baseUrl: 'http://localhost:11436/v1' });
  assert.equal(testRes.ok, true);
  assert.deepEqual(testRes.models.map((m) => [m.id, Boolean(m.decision)]), [['chat-m', false], ['clef', true]]);
  store.close();
});

test('deleteProvider and deleteSecret enforce 409 referential integrity unless forced', () => {
  const dataDir = makeTempDir('quack-cfg-refint-');
  const store = openConfigStore({ dataDir, manifests: SAMPLE_MANIFESTS, env: {} });

  store.upsertProvider('primary', {
    baseUrl: 'https://primary.example/v1',
    apiKey: { source: 'stored', value: 'sk-primary-1111' },
  });
  store.upsertProvider('backup', {
    baseUrl: 'https://backup.example/v1',
    apiKey: { source: 'stored', value: 'sk-backup-2222' },
  });
  store.setGeneral({ defaultModel: 'primary/m1', fallbackModel: 'backup/m2' });
  store.setExtensionConfig('exa', { secrets: { apiKey: { source: 'stored', value: 'exa-key-3333' } } });
  store.setSecret('custom', 'free', { source: 'stored', value: 'free-val-4444' });

  // Provider referenced by defaultModel or fallbackModel throws 409 provider_in_use naming the field.
  assert.throws(
    () => store.deleteProvider('primary'),
    (err: unknown) => err instanceof ConfigError
      && err.status === 409
      && err.extra?.code === 'provider_in_use'
      && /defaultModel/.test(err.message),
  );
  assert.throws(
    () => store.deleteProvider('backup'),
    (err: unknown) => err instanceof ConfigError
      && err.status === 409
      && err.extra?.code === 'provider_in_use'
      && /fallbackModel/.test(err.message),
  );

  // Provider referencing both fields names both.
  store.setGeneral({ fallbackModel: 'primary/m2' });
  assert.throws(
    () => store.deleteProvider('primary'),
    (err: unknown) => err instanceof ConfigError
      && err.status === 409
      && err.extra?.code === 'provider_in_use'
      && /defaultModel/.test(err.message)
      && /fallbackModel/.test(err.message),
  );

  // Active provider apiKey and declared extension secret throw 409 secret_in_use unless forced.
  assert.throws(
    () => store.deleteSecret('provider:primary', 'apiKey'),
    (err: unknown) => err instanceof ConfigError && err.status === 409 && err.extra?.code === 'secret_in_use',
  );
  assert.throws(
    () => store.deleteSecret('ext:exa', 'apiKey'),
    (err: unknown) => err instanceof ConfigError && err.status === 409 && err.extra?.code === 'secret_in_use',
  );

  // Unreferenced custom secret and non-existent targets behave normally.
  assert.equal(store.deleteSecret('custom', 'free'), true);
  assert.equal(store.deleteSecret('provider:missing', 'apiKey'), false);
  assert.equal(store.deleteProvider('missing'), false);

  // Forced deletion bypasses referential integrity checks.
  assert.equal(store.deleteSecret('provider:primary', 'apiKey', { force: true }), true);
  assert.equal(store.deleteSecret('ext:exa', 'apiKey', { force: true }), true);
  assert.equal(store.deleteProvider('primary', { force: true }), true);
  assert.equal(store.deleteProvider('backup'), true, 'unreferenced provider deletes without force');

  store.close();
});

test('resolvedExtensionEnv forwards Docker session-container config and provider keys to eval without leaking to other extensions', () => {
  const dataDir = makeTempDir('quack-cfg-eval-docker-');
  const manifests: ExtensionManifest[] = [
    ...SAMPLE_MANIFESTS,
    { name: 'eval', description: 'Eval harness' },
  ];
  const baseEnv: NodeJS.ProcessEnv = {
    QUACK_SESSION_DRIVER: 'docker',
    QUACK_DATA_VOLUME: 'quack_quack-v1-data',
    QUACK_SESSION_IMAGE: 'ghcr.io/fagerbergj/quack:v1-test',
    QUACK_SESSION_RUNTIME: 'runsc',
    QUACK_SESSION_NETWORK: 'quack-sessions',
    QUACK_SESSION_DISTRIBUTOR_URL: 'http://10.213.0.2:8081',
    QUACK_SESSION_EGRESS_PROXY: 'http://10.213.0.3:3128',
    QUACK_DOCKER_HOST: 'tcp://quack-docker-gate:2375',
    QUACK_SESSION_PASSTHROUGH: 'CUSTOM_EVAL_FLAG',
    CUSTOM_EVAL_FLAG: 'enabled',
    UNRELATED_HOST_SECRET: 'must-not-leak',
  };
  const store = openConfigStore({ dataDir, manifests, env: baseEnv });
  store.upsertProvider('local', {
    baseUrl: 'http://llm-swap:8080/v1',
    api: 'openai-completions',
    apiKey: { source: 'stored', value: 'local-provider-secret' },
  });

  const evalEnv = store.resolvedExtensionEnv('eval', baseEnv);
  const host = parseHostConfig(evalEnv);
  assert.equal(host.driver, 'docker');
  assert.deepEqual(host.data, { volume: 'quack_quack-v1-data' });
  assert.equal(host.image, 'ghcr.io/fagerbergj/quack:v1-test');
  assert.equal(host.runtime, 'runsc');
  assert.equal(host.network, 'quack-sessions');
  assert.equal(host.distributorUrl, 'http://10.213.0.2:8081');
  assert.equal(host.egressProxy, 'http://10.213.0.3:3128');
  assert.equal(host.dockerHost, 'tcp://quack-docker-gate:2375');
  assert.deepEqual(host.passthrough, ['CUSTOM_EVAL_FLAG']);
  assert.equal(evalEnv[providerApiKeyEnvName('local')], 'local-provider-secret');
  assert.equal(evalEnv.UNRELATED_HOST_SECRET, undefined);

  const exaEnv = store.resolvedExtensionEnv('exa', baseEnv);
  assert.equal(exaEnv.QUACK_DATA_VOLUME, undefined);
  assert.equal(exaEnv.QUACK_DOCKER_HOST, undefined);
  assert.equal(exaEnv[providerApiKeyEnvName('local')], undefined);

  store.close();
});
