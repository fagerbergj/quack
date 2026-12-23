import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, type CipherGCM, type DecipherGCM } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { isDeniedEnvVar } from '@quack/sdk';

export type MasterKeySource = 'file' | 'env' | 'auto';

export type MasterKeyMaterial = {
  key: Buffer;
  source: MasterKeySource;
  path?: string;
};

export type EncryptedBlob = {
  ciphertext: Buffer;
  nonce: Buffer;
  tag: Buffer;
};

export type EncryptedInput = {
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  tag: Uint8Array;
};

export type WrappedDek = EncryptedBlob & { keyVersion: number };
export type WrappedDekInput = EncryptedInput & { keyVersion: number };

export type FileSecretOptions = {
  forbiddenPaths?: readonly string[];
  allowedDirs?: readonly string[];
};

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_KEY_FILE_BYTES = 256;
const MAX_FILE_SECRET_BYTES = 65_536;
const SECRET_HKDF_SALT = 'quack:secret-salt:v1';
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;
const B64_KEY_RE = /^[A-Za-z0-9+/]{43}=?$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;
const FORBIDDEN_SYSTEM_PREFIXES = ['/proc', '/sys', '/dev'];
const FORBIDDEN_SYSTEM_EXACT = new Set(['/etc/shadow', '/etc/gshadow']);

/** Parses a 32-byte master key encoded as 64-char hex or strict standard base64. */
export function parseMasterKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (HEX_KEY_RE.test(trimmed)) return Buffer.from(trimmed, 'hex');
  const validB64Len = trimmed.length === 43 || (trimmed.length === 44 && trimmed.endsWith('='));
  if (validB64Len && B64_KEY_RE.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64');
    const canonical = buf.toString('base64');
    const matches = trimmed.length === 44 ? canonical === trimmed : canonical.slice(0, 43) === trimmed;
    if (buf.length === KEY_BYTES && matches) return buf;
  }
  throw new Error('master key must be 32 bytes encoded as 64 hex characters or base64');
}

function readBoundedFd(fd: number, maxBytes: number): Buffer | null {
  const chunkSize = Math.min(maxBytes + 1, 8192);
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(chunkSize);
    const n = readSync(fd, chunk, 0, chunkSize, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) {
      chunk.fill(0);
      for (const c of chunks) c.fill(0);
      return null;
    }
    chunks.push(n === chunkSize ? chunk : chunk.subarray(0, n));
  }
  const out = Buffer.concat(chunks, total);
  for (const c of chunks) c.fill(0);
  return out;
}

function assertKeyFileStat(fd: number, filePath: string): void {
  const st = fstatSync(fd);
  if (!st.isFile()) throw new Error(`master key path ${filePath} is not a regular file`);
  if (process.platform !== 'win32') {
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`master key file ${filePath} has insecure permissions 0${(st.mode & 0o777).toString(8)}; require 0600`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`master key file ${filePath} is not owned by current user`);
    }
  }
  if (st.size > MAX_KEY_FILE_BYTES) {
    throw new Error(`master key file ${filePath} exceeds ${MAX_KEY_FILE_BYTES} byte limit`);
  }
}

/** Opens, verifies mode/owner/size, and parses a master key file in one O_NOFOLLOW handle. */
export function readKeyFileStrict(filePath: string): Buffer {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags);
  let buf: Buffer | null = null;
  try {
    assertKeyFileStat(fd, filePath);
    buf = readBoundedFd(fd, MAX_KEY_FILE_BYTES);
    if (!buf) throw new Error(`master key file ${filePath} exceeds ${MAX_KEY_FILE_BYTES} byte limit`);
    return parseMasterKey(buf.toString('utf8'));
  } finally {
    buf?.fill(0);
    closeSync(fd);
  }
}

function writeAllSync(fd: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.length) {
    const n = writeSync(fd, data, offset, data.length - offset);
    if (n <= 0) throw new Error('short write while persisting key file');
    offset += n;
  }
}

function writeKeyFdExclusive(filePath: string, key: Uint8Array): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags, 0o600);
  const payload = Buffer.from(`${Buffer.from(key).toString('hex')}\n`, 'utf8');
  let ok = false;
  try {
    writeAllSync(fd, payload);
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
    fsyncSync(fd);
    ok = true;
  } finally {
    payload.fill(0);
    closeSync(fd);
    if (!ok) rmSync(filePath, { force: true });
  }
}

/** Best-effort fsync on a file's parent directory to harden atomic renames and creates. */
export function fsyncParentDir(filePath: string): void {
  if (process.platform === 'win32') return;
  let dirFd: number | undefined;
  try {
    dirFd = openSync(dirname(filePath), constants.O_RDONLY);
    fsyncSync(dirFd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'EBADF' && code !== 'EPERM') throw err;
  } finally {
    if (dirFd !== undefined) closeSync(dirFd);
  }
}

/** Atomically writes a 32-byte key as 64-char hex with 0o600 permissions and fsync. */
export function writeKeyFileAtomic(filePath: string, key: Uint8Array): void {
  if (key.length !== KEY_BYTES) throw new Error(`key must be ${KEY_BYTES} bytes`);
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeKeyFdExclusive(tmp, key);
    renameSync(tmp, filePath);
    fsyncParentDir(filePath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function loadOrCreateAutoKey(dataDir: string): MasterKeyMaterial {
  const autoPath = join(dataDir, 'master.key');
  try {
    return { key: readKeyFileStrict(autoPath), source: 'auto', path: autoPath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const generated = randomBytes(KEY_BYTES);
  try {
    writeKeyFdExclusive(autoPath, generated);
    fsyncParentDir(autoPath);
    return { key: generated, source: 'auto', path: autoPath };
  } catch (err) {
    generated.fill(0);
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return { key: readKeyFileStrict(autoPath), source: 'auto', path: autoPath };
    }
    throw err;
  }
}

/** Loads the 32-byte KEK from QUACK_MASTER_KEY_FILE, QUACK_MASTER_KEY, or dataDir/master.key (auto-generated 0600). */
export function loadMasterKey(dataDir: string, env: NodeJS.ProcessEnv = process.env): MasterKeyMaterial {
  const keyFile = env.QUACK_MASTER_KEY_FILE?.trim();
  if (keyFile) return { key: readKeyFileStrict(keyFile), source: 'file', path: keyFile };
  const envKey = env.QUACK_MASTER_KEY?.trim();
  if (envKey) return { key: parseMasterKey(envKey), source: 'env' };
  return loadOrCreateAutoKey(dataDir);
}

function assertKeyVersion(keyVersion: number): void {
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new Error('keyVersion must be a positive safe integer');
  }
}

function sealGcmSiv(plaintext: Uint8Array, key: Uint8Array, aad: string): EncryptedBlob {
  if (key.length !== KEY_BYTES) throw new Error(`key must be ${KEY_BYTES} bytes`);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm-siv', key, nonce) as CipherGCM;
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext, nonce, tag: cipher.getAuthTag() };
}

function openGcmSiv(blob: EncryptedInput, key: Uint8Array, aad: string): Buffer {
  if (key.length !== KEY_BYTES) throw new Error(`key must be ${KEY_BYTES} bytes`);
  if (blob.nonce.length !== NONCE_BYTES) throw new Error(`nonce must be ${NONCE_BYTES} bytes`);
  if (blob.tag.length !== TAG_BYTES) throw new Error(`auth tag must be ${TAG_BYTES} bytes`);
  const decipher = createDecipheriv('aes-256-gcm-siv', key, blob.nonce) as DecipherGCM;
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(blob.tag);
  return Buffer.concat([decipher.update(blob.ciphertext), decipher.final()]);
}

/** Wraps a 32-byte DEK under the KEK with AES-256-GCM-SIV bound to keyVersion AAD. */
export function wrapDek(dek: Uint8Array, kek: Uint8Array, keyVersion: number): WrappedDek {
  if (dek.length !== KEY_BYTES) throw new Error(`DEK must be ${KEY_BYTES} bytes`);
  assertKeyVersion(keyVersion);
  return { ...sealGcmSiv(dek, kek, `quack:dek:v1:${keyVersion}`), keyVersion };
}

/** Unwraps a DEK previously wrapped by wrapDek. */
export function unwrapDek(wrapped: WrappedDekInput, kek: Uint8Array): Buffer {
  assertKeyVersion(wrapped.keyVersion);
  const out = openGcmSiv(wrapped, kek, `quack:dek:v1:${wrapped.keyVersion}`);
  if (out.length !== KEY_BYTES) {
    out.fill(0);
    throw new Error(`unwrapped DEK must be ${KEY_BYTES} bytes`);
  }
  return out;
}

function secretLabel(scope: string, key: string): string {
  return `quack:secret:v1:${Buffer.byteLength(scope)}:${scope}:${Buffer.byteLength(key)}:${key}`;
}

function deriveSecretSubkey(dek: Uint8Array, scope: string, key: string): Buffer {
  if (dek.length !== KEY_BYTES) throw new Error(`DEK must be ${KEY_BYTES} bytes`);
  return Buffer.from(hkdfSync('sha256', dek, SECRET_HKDF_SALT, secretLabel(scope, key), KEY_BYTES));
}

/** Encrypts a secret plaintext under a scope+key HKDF subkey with AES-256-GCM-SIV and length-prefixed AAD. */
export function encryptSecret(plaintext: string, dek: Uint8Array, scope: string, key: string): EncryptedBlob {
  const subkey = deriveSecretSubkey(dek, scope, key);
  const plainBuf = Buffer.from(plaintext, 'utf8');
  try {
    return sealGcmSiv(plainBuf, subkey, secretLabel(scope, key));
  } finally {
    subkey.fill(0);
    plainBuf.fill(0);
  }
}

/** Decrypts a secret row encrypted by encryptSecret; fails if scope, key, DEK, or tag does not match. */
export function decryptSecret(row: EncryptedInput, dek: Uint8Array, scope: string, key: string): string {
  const subkey = deriveSecretSubkey(dek, scope, key);
  let plainBuf: Buffer | undefined;
  try {
    plainBuf = openGcmSiv(row, subkey, secretLabel(scope, key));
    return plainBuf.toString('utf8');
  } finally {
    subkey.fill(0);
    plainBuf?.fill(0);
  }
}

/** Returns a safe masked hint revealing only the last 4 characters when trimmed length >= 16. */
export function secretHint(plaintext: string): string {
  const trimmed = plaintext.trim();
  return trimmed.length >= 16 ? `••••${trimmed.slice(-4)}` : '••••';
}

function isWithinPath(candidate: string, parent: string): boolean {
  const norm = parent.length > 1 ? parent.replace(/\/+$/, '') : parent;
  return candidate === norm || candidate.startsWith(norm === '/' ? '/' : `${norm}/`);
}

function safeRealpath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function isNormalizedAbsPath(filePath: string): boolean {
  if (!filePath.startsWith('/') || filePath.includes('\0')) return false;
  const segs = filePath.split('/');
  if (filePath.includes('//') || segs.includes('..') || segs.includes('.') || (filePath.length > 1 && filePath.endsWith('/'))) {
    return false;
  }
  return posix.normalize(filePath) === filePath;
}

function isForbiddenSecretPath(filePath: string, forbiddenPaths?: readonly string[]): boolean {
  if (FORBIDDEN_SYSTEM_EXACT.has(filePath)) return true;
  if (FORBIDDEN_SYSTEM_PREFIXES.some((p) => isWithinPath(filePath, p))) return true;
  if (!forbiddenPaths?.length) return false;
  return forbiddenPaths.some((fp) => {
    const abs = resolve(fp);
    if (isWithinPath(filePath, abs)) return true;
    const realFp = safeRealpath(abs);
    return realFp !== undefined && isWithinPath(filePath, realFp);
  });
}

function passesRealpathPolicy(filePath: string, opts?: FileSecretOptions): boolean {
  const realTarget = safeRealpath(filePath);
  if (!realTarget || isForbiddenSecretPath(realTarget, opts?.forbiddenPaths)) return false;
  if (!opts?.allowedDirs?.length) return true;
  return opts.allowedDirs.some((dir) => {
    const realDir = safeRealpath(resolve(dir));
    return realDir !== undefined && isWithinPath(realTarget, realDir);
  });
}

/** Resolves a secret from a normalized absolute file path (<= 64 KiB), rejecting symlinks and forbidden locations. */
export function resolveFileSecret(filePath: string, opts?: FileSecretOptions): string | undefined {
  if (!isNormalizedAbsPath(filePath) || isForbiddenSecretPath(filePath, opts?.forbiddenPaths)) return undefined;
  let fd: number | undefined;
  let buf: Buffer | null = null;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FILE_SECRET_BYTES) return undefined;
    if (!passesRealpathPolicy(filePath, opts)) return undefined;
    buf = readBoundedFd(fd, MAX_FILE_SECRET_BYTES);
    return buf ? (buf.toString('utf8').trim() || undefined) : undefined;
  } catch {
    return undefined;
  } finally {
    buf?.fill(0);
    if (fd !== undefined) closeSync(fd);
  }
}

/** Resolves a secret from a non-denied environment variable matching /^[A-Z_][A-Z0-9_]*$/i, or undefined. */
export function resolveEnvSecret(varName: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!ENV_NAME_RE.test(varName) || isDeniedEnvVar(varName)) return undefined;
  if (!Object.hasOwn(env, varName)) return undefined;
  const raw = env[varName];
  return typeof raw === 'string' ? (raw.trim() || undefined) : undefined;
}
