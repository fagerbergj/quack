import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  decryptSecret,
  encryptSecret,
  loadMasterKey,
  parseMasterKey,
  resolveEnvSecret,
  resolveFileSecret,
  secretHint,
  unwrapDek,
  wrapDek,
} from '../src/secret-crypto.ts';

const dirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('parseMasterKey accepts 64-char hex and strict 32-byte base64, and rejects malformed padding', () => {
  const raw = randomBytes(32);
  const b64 = raw.toString('base64');
  assert.deepEqual(parseMasterKey(raw.toString('hex')), raw);
  assert.deepEqual(parseMasterKey(`  ${raw.toString('hex').toUpperCase()}\n`), raw);
  assert.deepEqual(parseMasterKey(b64), raw);
  assert.deepEqual(parseMasterKey(b64.slice(0, 43)), raw);

  assert.throws(() => parseMasterKey(`${b64}=`), /32 bytes/);
  assert.throws(() => parseMasterKey(`${b64.slice(0, 43)}==`), /32 bytes/);
  assert.throws(() => parseMasterKey('deadbeef'), /32 bytes/);
  assert.throws(() => parseMasterKey(randomBytes(16).toString('base64')), /32 bytes/);
  assert.throws(() => parseMasterKey(`${'!'.repeat(43)}=`), /32 bytes/);
  assert.throws(() => parseMasterKey(''), /32 bytes/);
});

test('loadMasterKey auto-generates 0600 master.key, reuses it on reload, and rejects insecure/symlink/huge files', () => {
  const dir = makeTempDir('quack-mk-auto-');
  const first = loadMasterKey(dir, {});
  assert.equal(first.source, 'auto');
  assert.equal(first.path, join(dir, 'master.key'));
  assert.equal(first.key.length, 32);

  if (process.platform !== 'win32') {
    const mode = statSync(first.path!).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  const second = loadMasterKey(dir, {});
  assert.equal(second.source, 'auto');
  assert.deepEqual(second.key, first.key);
  assert.equal(readFileSync(first.path!, 'utf8').trim(), first.key.toString('hex'));

  if (process.platform !== 'win32') {
    chmodSync(first.path!, 0o644);
    assert.throws(() => loadMasterKey(dir, {}), /insecure permissions/);
  }

  const linkPath = join(dir, 'key-link');
  symlinkSync(first.path!, linkPath);
  assert.throws(() => loadMasterKey(dir, { QUACK_MASTER_KEY_FILE: linkPath }));

  const hugePath = join(dir, 'huge.key');
  writeFileSync(hugePath, `${randomBytes(32).toString('hex')}${' '.repeat(300)}`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(hugePath, 0o600);
  assert.throws(() => loadMasterKey(dir, { QUACK_MASTER_KEY_FILE: hugePath }), /256 byte limit/);
});

test('loadMasterKey honors precedence QUACK_MASTER_KEY_FILE > QUACK_MASTER_KEY > auto and checks file mode', () => {
  const dir = makeTempDir('quack-mk-prec-');
  const fileKey = randomBytes(32);
  const envKey = randomBytes(32);
  const keyFile = join(dir, 'custom.key');
  writeFileSync(keyFile, `${fileKey.toString('base64')}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(keyFile, 0o600);

  const fromFile = loadMasterKey(dir, {
    QUACK_MASTER_KEY_FILE: keyFile,
    QUACK_MASTER_KEY: envKey.toString('hex'),
  });
  assert.equal(fromFile.source, 'file');
  assert.equal(fromFile.path, keyFile);
  assert.deepEqual(fromFile.key, fileKey);

  const fromEnv = loadMasterKey(dir, { QUACK_MASTER_KEY: envKey.toString('hex') });
  assert.equal(fromEnv.source, 'env');
  assert.equal(fromEnv.path, undefined);
  assert.deepEqual(fromEnv.key, envKey);

  if (process.platform !== 'win32') {
    chmodSync(keyFile, 0o640);
    assert.throws(() => loadMasterKey(dir, { QUACK_MASTER_KEY_FILE: keyFile }), /insecure permissions/);
  }
});

test('wrapDek and unwrapDek validate keyVersion, use fresh nonces, and reject wrong KEK, version, or tag', () => {
  const kek = randomBytes(32);
  const otherKek = randomBytes(32);
  const dek = randomBytes(32);

  assert.throws(() => wrapDek(dek, kek, 0), /positive safe integer/);
  assert.throws(() => wrapDek(dek, kek, -1), /positive safe integer/);
  assert.throws(() => wrapDek(dek, kek, 1.5), /positive safe integer/);

  const wrapped1 = wrapDek(dek, kek, 1);
  const wrapped2 = wrapDek(dek, kek, 1);
  assert.equal(wrapped1.nonce.length, 12);
  assert.equal(wrapped1.tag.length, 16);
  assert.notDeepEqual(wrapped1.nonce, wrapped2.nonce);
  assert.deepEqual(unwrapDek(wrapped1, kek), dek);

  assert.throws(() => unwrapDek({ ...wrapped1, keyVersion: 0 }, kek), /positive safe integer/);
  assert.throws(() => unwrapDek(wrapped1, otherKek));
  assert.throws(() => unwrapDek({ ...wrapped1, keyVersion: 2 }, kek));

  const badTag = Buffer.from(wrapped1.tag);
  badTag[0] ^= 0xff;
  assert.throws(() => unwrapDek({ ...wrapped1, tag: badTag }, kek));
  const badCt = Buffer.from(wrapped1.ciphertext);
  badCt[0] ^= 0x01;
  assert.throws(() => unwrapDek({ ...wrapped1, ciphertext: badCt }, kek));
});

test('encryptSecret and decryptSecret use length-prefixed AAD and reject scope/key delimiter collisions', () => {
  const dek = randomBytes(32);
  const plaintext = 'sk-test-super-secret-token-987654321';
  const enc = encryptSecret(plaintext, dek, 'provider:openai', 'apiKey');

  assert.equal(decryptSecret(enc, dek, 'provider:openai', 'apiKey'), plaintext);
  assert.ok(!enc.ciphertext.toString('utf8').includes('super-secret'));

  assert.throws(() => decryptSecret(enc, dek, 'provider:other', 'apiKey'));
  assert.throws(() => decryptSecret(enc, dek, 'provider:openai', 'otherKey'));
  assert.throws(() => decryptSecret(enc, randomBytes(32), 'provider:openai', 'apiKey'));

  // Delimiter collision ('a:b', 'c') vs ('a', 'b:c') must fail decryption.
  const collisionEnc = encryptSecret('collision-secret-value', dek, 'a:b', 'c');
  assert.equal(decryptSecret(collisionEnc, dek, 'a:b', 'c'), 'collision-secret-value');
  assert.throws(() => decryptSecret(collisionEnc, dek, 'a', 'b:c'));

  const tamperedTag = Buffer.from(enc.tag);
  tamperedTag[tamperedTag.length - 1] ^= 0x80;
  assert.throws(() => decryptSecret({ ...enc, tag: tamperedTag }, dek, 'provider:openai', 'apiKey'));
});

test('secretHint masks secrets under 16 chars and reveals only last 4 chars for >= 16 chars', () => {
  assert.equal(secretHint('short'), '••••');
  assert.equal(secretHint('12345678'), '••••');
  assert.equal(secretHint('  123456789012345  '), '••••');
  assert.equal(secretHint('1234567890123456'), '••••3456');
  assert.equal(secretHint('  sk-live-abcdef1234\n'), '••••1234');
});

test('resolveFileSecret enforces path safety, 64 KiB cap, no symlinks, forbidden paths, and allowedDirs', () => {
  const dir = makeTempDir('quack-file-secret-');
  const otherDir = makeTempDir('quack-file-other-');
  const okPath = join(dir, 'token.txt');
  writeFileSync(okPath, '  my-file-secret-value\n');
  assert.equal(resolveFileSecret(okPath), 'my-file-secret-value');
  assert.equal(resolveFileSecret(okPath, { allowedDirs: [dir] }), 'my-file-secret-value');
  assert.equal(resolveFileSecret(okPath, { allowedDirs: [otherDir] }), undefined);
  assert.equal(resolveFileSecret(okPath, { forbiddenPaths: [dir] }), undefined);

  const linkPath = join(dir, 'link.txt');
  symlinkSync(okPath, linkPath);
  assert.equal(resolveFileSecret(linkPath), undefined);

  const bigPath = join(dir, 'big.txt');
  writeFileSync(bigPath, 'a'.repeat(65_537));
  assert.equal(resolveFileSecret(bigPath), undefined);

  const emptyPath = join(dir, 'empty.txt');
  writeFileSync(emptyPath, '   \n\t  ');
  assert.equal(resolveFileSecret(emptyPath), undefined);

  const subDir = join(dir, 'subdir');
  mkdirSync(subDir);
  assert.equal(resolveFileSecret(subDir), undefined);

  // System files, path traversal, relative paths, NUL bytes, and unnormalized paths are refused.
  assert.equal(resolveFileSecret('/proc/self/environ'), undefined);
  assert.equal(resolveFileSecret('/sys/kernel/hostname'), undefined);
  assert.equal(resolveFileSecret('/dev/null'), undefined);
  assert.equal(resolveFileSecret('/etc/shadow'), undefined);
  assert.equal(resolveFileSecret('relative/token.txt'), undefined);
  assert.equal(resolveFileSecret(`${dir}/../${okPath.split('/').pop()}`), undefined);
  assert.equal(resolveFileSecret(`${okPath}\0.png`), undefined);
  assert.equal(resolveFileSecret(`//${okPath}`), undefined);
  assert.equal(resolveFileSecret(join(dir, 'missing.txt')), undefined);
});

test('resolveEnvSecret rejects denied env vars and prototype properties without throwing', () => {
  const env: NodeJS.ProcessEnv = {
    VALID_KEY_1: '  secret-val  ',
    EMPTY_KEY: '   ',
    'BAD-NAME': 'nope',
    QUACK_MASTER_KEY: '0'.repeat(64),
    QUACK_PROVIDER_OPENAI_API_KEY: 'sk-should-not-read',
  };
  assert.equal(resolveEnvSecret('VALID_KEY_1', env), 'secret-val');
  assert.equal(resolveEnvSecret('EMPTY_KEY', env), undefined);
  assert.equal(resolveEnvSecret('MISSING_KEY', env), undefined);
  assert.equal(resolveEnvSecret('BAD-NAME', env), undefined);
  assert.equal(resolveEnvSecret('123_INVALID', env), undefined);

  assert.equal(resolveEnvSecret('toString', process.env), undefined);
  assert.equal(resolveEnvSecret('constructor', process.env), undefined);
  assert.equal(resolveEnvSecret('__proto__', process.env), undefined);
  assert.equal(resolveEnvSecret('QUACK_MASTER_KEY', env), undefined);
  assert.equal(resolveEnvSecret('QUACK_PROVIDER_OPENAI_API_KEY', env), undefined);
});
