import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type BlobStore = {
  put(data: Buffer | string): string;
  get(hash: string): Buffer | undefined;
  getText(hash: string): string | undefined;
  has(hash: string): boolean;
  remove(hash: string): boolean;
  list(): string[];
};

const VALID_HASH = /^[0-9a-f]{64}$/;
export const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
export const isBlobHash = (hash: string): boolean => VALID_HASH.test(hash);

/** Content-addressed SHA-256 blob store; in-memory when `dir` is omitted (e.g. `:memory:` DBs in tests). */
export function openBlobStore(dir?: string): BlobStore {
  if (!dir) {
    const map = new Map<string, Buffer>();
    return {
      put(data) {
        const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
        const hash = sha256(buf);
        if (!map.has(hash)) map.set(hash, buf);
        return hash;
      },
      get: (h) => (isBlobHash(h) ? map.get(h) : undefined),
      getText: (h) => (isBlobHash(h) ? map.get(h)?.toString('utf8') : undefined),
      has: (h) => isBlobHash(h) && map.has(h),
      remove: (h) => isBlobHash(h) && map.delete(h),
      list: () => [...map.keys()].sort(),
    };
  }
  mkdirSync(dir, { recursive: true });
  const fileOf = (h: string) => join(dir, h.slice(0, 2), h);
  return {
    put(data) {
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
      const hash = sha256(buf);
      const path = fileOf(hash);
      if (!existsSync(path)) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, buf);
      }
      return hash;
    },
    get(h) {
      if (!isBlobHash(h)) return undefined;
      const path = fileOf(h);
      return existsSync(path) ? readFileSync(path) : undefined;
    },
    getText(h) {
      const buf = this.get(h);
      return buf?.toString('utf8');
    },
    has: (h) => isBlobHash(h) && existsSync(fileOf(h)),
    remove(h) {
      if (!isBlobHash(h)) return false;
      const path = fileOf(h);
      if (!existsSync(path)) return false;
      unlinkSync(path);
      return true;
    },
    list() {
      if (!existsSync(dir)) return [];
      const out: string[] = [];
      for (const prefix of readdirSync(dir)) {
        const sub = join(dir, prefix);
        for (const name of readdirSync(sub)) if (isBlobHash(name)) out.push(name);
      }
      return out.sort();
    },
  };
}

/** Sibling `eval-blobs` folder next to a SQLite file, or undefined for `:memory:`. */
export const blobDirFor = (dbPath: string): string | undefined => (dbPath === ':memory:' ? undefined : join(dirname(dbPath), 'eval-blobs'));

/** Extracts every blob hash referenced by a case body (agent fixtures or judge evidence versions). */
export function blobRefsInBody(body: Record<string, unknown>): string[] {
  const refs: string[] = [];
  const f = body.fixture as { workspace?: { gitBundleBlob?: unknown; seedFilesBlob?: unknown }; httpCassetteBlob?: unknown; workflowFactsBlob?: unknown; webSearch?: { corpusBlob?: unknown } } | undefined;
  for (const h of [f?.workspace?.gitBundleBlob, f?.workspace?.seedFilesBlob, f?.httpCassetteBlob, f?.workflowFactsBlob, f?.webSearch?.corpusBlob]) {
    if (typeof h === 'string') refs.push(h);
  }
  const versions = body.versions as Array<{ evidenceInputsBlob?: unknown }> | undefined;
  for (const v of versions ?? []) {
    if (typeof v?.evidenceInputsBlob === 'string') refs.push(v.evidenceInputsBlob);
  }
  return refs;
}
