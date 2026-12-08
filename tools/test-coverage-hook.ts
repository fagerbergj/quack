// Preloaded via --import into each isolated test-file process to snapshot V8 coverage around every test.
import { readFileSync, writeFileSync } from 'node:fs';
import { Session, type Profiler } from 'node:inspector';
import { relative } from 'node:path';
import { after, afterEach, beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  WARN_PREFIX,
  buildSourceIndex,
  isProductionFile,
  mapScriptCoverage,
  mergeFileCoverage,
  type FileCoverage,
  type SourceIndex,
} from './test-coverage-map.ts';

interface CollectedTest {
  name: string;
  covered: Record<string, FileCoverage>;
}

interface ActiveFrame {
  name: string;
  covered: Map<string, FileCoverage>;
}

const outPath = process.env.QUACK_TEST_COV_OUT;
const rootDir = process.env.QUACK_TEST_COV_ROOT ?? process.cwd();
const testRel = process.env.QUACK_TEST_COV_FILE ?? '';

if (outPath) {
  const session = new Session();
  session.connect();
  const postSync = <T>(method: string, params?: Record<string, unknown>): T => {
    let out: T | undefined;
    let failure: Error | null = null;
    let called = false;
    const cb = (err: Error | null, res?: T): void => {
      called = true;
      failure = err;
      out = res;
    };
    if (params) session.post(method, params, cb as never);
    else session.post(method, cb as never);
    if (!called) throw new Error(`inspector ${method} did not dispatch synchronously`);
    if (failure) throw failure;
    return out as T;
  };

  postSync('Profiler.enable');
  postSync('Profiler.startPreciseCoverage', { callCount: true, detailed: true });

  const indexCache = new Map<string, SourceIndex | null>();
  const active: ActiveFrame[] = [];
  const completed: CollectedTest[] = [];

  const getIndex = (absPath: string): SourceIndex | null => {
    if (indexCache.has(absPath)) return indexCache.get(absPath)!;
    try {
      const idx = buildSourceIndex(absPath, readFileSync(absPath, 'utf8'));
      indexCache.set(absPath, idx);
      return idx;
    } catch {
      indexCache.set(absPath, null);
      return null;
    }
  };

  const snapInto = (target: Map<string, FileCoverage> | undefined): void => {
    const res = postSync<Profiler.TakePreciseCoverageReturnType>('Profiler.takePreciseCoverage');
    if (!target) return;
    for (const script of res.result) {
      if (!script.url.startsWith('file://')) continue;
      let absPath: string;
      try {
        absPath = fileURLToPath(script.url);
      } catch {
        continue;
      }
      const rel = relative(rootDir, absPath).replace(/\\/g, '/');
      if (!isProductionFile(rel, testRel)) continue;
      const idx = getIndex(absPath);
      if (!idx) continue;
      const mapped = mapScriptCoverage(script.functions, idx);
      if (mapped.lines.length === 0 && mapped.branches.length === 0) continue;
      target.set(rel, mergeFileCoverage(target.get(rel), mapped));
    }
  };

  beforeEach((t) => {
    // Flush coverage from module init, prior teardown, or parent body before entering this test.
    snapInto(active[active.length - 1]?.covered);
    active.push({ name: t.fullName, covered: new Map() });
  });

  let warnedConcurrency = false;

  afterEach((t) => {
    const frame = active.pop();
    snapInto(frame?.covered);
    if (!frame) return;
    if (frame.name !== t.fullName && !warnedConcurrency) {
      warnedConcurrency = true;
      console.error(`${WARN_PREFIX} interleaved test frames in ${testRel} (concurrency: true is unsupported)`);
    }
    const parent = active[active.length - 1];
    if (parent) {
      for (const [file, cov] of frame.covered) parent.covered.set(file, mergeFileCoverage(parent.covered.get(file), cov));
    }
    const covered: Record<string, FileCoverage> = {};
    for (const file of [...frame.covered.keys()].sort()) covered[file] = frame.covered.get(file)!;
    completed.push({ name: frame.name, covered });
  });

  after(() => {
    try {
      postSync('Profiler.stopPreciseCoverage');
      postSync('Profiler.disable');
    } finally {
      session.disconnect();
    }
    writeFileSync(outPath, JSON.stringify(completed));
  });
}
