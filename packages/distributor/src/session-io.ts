import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { TrustLevel } from '@quack/sdk';

/** Where in its directory a session finds its launch's server token, which it reads and removes at boot. */
export const LAUNCH_TOKEN_FILE = '.launch-token';
export async function writeLaunchToken(dir: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await writeFile(join(dir, LAUNCH_TOKEN_FILE), token, { mode: 0o600 });
  return token;
}

/** Where a session finds the outbound credential it presents to the session listener (QUACK_LAUNCH_TOKEN_FILE); also read and removed at boot. */
export const LISTENER_TOKEN_FILE = '.listener-token';
export const writeListenerToken = (dir: string, token: string) => writeFile(join(dir, LISTENER_TOKEN_FILE), token, { mode: 0o600 });

export const SNAPSHOT = 'agent-def';
export const STORE_FILES = ['session.sqlite', 'session.sqlite-wal'];
export const PAGE_CACHE = 16;
export const OUTPUT_TAIL = 4096;
const LINE_MAX = 64 * 1024;

export const sessionDirName = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 32);

/** The agent definition a session was pinned to; the file does not exist for a session with no agent. */
export const pinnedAgentPath = (dataDir: string, key: string) => join(dataDir, sessionDirName(key), SNAPSHOT, 'agent.json');

const LEGACY_PUBLIC_AGENTS = new Set(['public', 'quack.public']);

export const exists = (path: string) => stat(path).then(() => true, () => false);
export const readText = (path: string) => readFile(path, 'utf8').catch(() => undefined);
export const readJson = async (path: string) => JSON.parse((await readText(path)) ?? 'null') as { name?: unknown; version?: unknown; status?: unknown; aliases?: unknown; model?: unknown; description?: unknown; prompt?: unknown; retention?: { idleDays?: unknown } } | null;

/** Reads a session's persisted trust tier; pre-upgrade legacy public profile sessions without a `trust` file stay `'public'`. */
export async function readSessionTrust(dataDir: string, key: string): Promise<TrustLevel> {
  const dir = join(dataDir, sessionDirName(key));
  if ((await readText(join(dir, 'trust'))) === 'public') return 'public';
  const recorded = await readText(join(dir, 'agent'));
  return recorded && LEGACY_PUBLIC_AGENTS.has(recorded) ? 'public' : 'private';
}

// Content hash of a bundle directory (minus its version.lock), so two copies of one agent version can be compared.
export async function digest(dir: string): Promise<string> {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && e.name !== 'version.lock').map((e) => join(e.parentPath, e.name)).sort();
  const hash = createHash('sha256');
  for (const f of files) {
    const bytes = await readFile(f);
    // status is a lifecycle state of the version, not part of its definition (DEP-6).
    const content = f === join(dir, 'agent.json') ? JSON.stringify({ ...JSON.parse(bytes.toString()), status: undefined }) : bytes;
    hash.update(f.slice(dir.length)).update(content);
  }
  return hash.digest('hex');
}

// Each live session writes to the sink, so its listeners are added once per sink, not once per session, to stay under MaxListeners.
const writersOf = new WeakMap<Writable, Set<Readable>>();
function writers(dst: Writable): Set<Readable> {
  let set = writersOf.get(dst);
  if (set) return set;
  writersOf.set(dst, (set = new Set()));
  // A dead sink never drains, so on close the children's pipes are drained into the void rather than left to fill and block them.
  const resume = () => { for (const src of set) src.resume(); };
  dst.on('error', () => {}).on('close', resume).on('drain', resume);
  return set;
}

// A broken sink (closed terminal, dead pipe) must never take the distributor down, so its errors are dropped.
// Every session shares the sink, so each line carries `prefix` (the session key) to be attributable.
export function forwardOutput(src: Readable, dst: Writable, tap: (b: Buffer) => void, prefix = '') {
  const live = writers(dst).add(src);
  src.once('close', () => live.delete(src));
  const write = (text: string) => {
    if (dst.writable && !dst.write(text)) src.pause();
  };
  const decoder = new StringDecoder('utf8');
  let partial = '';
  src.on('data', (b: Buffer) => {
    tap(b);
    const lines = (partial + decoder.write(b)).split('\n');
    partial = lines.pop()!;
    // A line that never ends is cut, so a child cannot grow the buffer without bound.
    if (partial.length > LINE_MAX) {
      lines.push(partial);
      partial = '';
    }
    if (lines.length) write(lines.map((l) => `${prefix}${l}\n`).join(''));
  });
  src.once('end', () => { if (partial) write(`${prefix}${partial}\n`); });
}

// Runs `fn` after every earlier call for `key` in `chains` has settled.
export function inTurn<T>(chains: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  chains.set(key, next);
  void next.finally(() => chains.get(key) === next && chains.delete(key)).catch(() => {});
  return next;
}
