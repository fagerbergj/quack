// Per-test V8 coverage collector for node:test; emits version 1 JSON for lintdec test-triage.
// Usage: node tools/test-coverage.ts [--out <file>] [--diff <ref>] [test-files...]
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { WARN_PREFIX, extractTestLocations, resolveTestLocation, type FileCoverage } from './test-coverage-map.ts';

const execFileAsync = promisify(execFile);
const HOOK_URL = new URL('./test-coverage-hook.ts', import.meta.url).href;
const CHANGED_TEST_RE = /^(packages\/[^/]+\/test\/.+\.test\.ts|tools\/.+\.test\.ts)$/;
const ANY_TEST_RE = /\.test\.[cm]?[jt]sx?$/;

export interface PerTestCoverage {
  id: string;
  file: string;
  name: string;
  line: number;
  endLine: number;
  covered: Record<string, FileCoverage>;
}

export interface CoverageReport {
  version: 1;
  root: string;
  tests: PerTestCoverage[];
}

export interface CliArgs {
  out?: string;
  diff?: string;
  files: string[];
}

interface RawHookTest {
  name: string;
  covered: Record<string, FileCoverage>;
}

/** Parse CLI flags (--out, --diff) and positional test file paths. */
export function parseArgs(argv: readonly string[]): CliArgs {
  const files: string[] = [];
  let out: string | undefined;
  let diff: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--out' && argv[i + 1]) out = argv[++i];
    else if (arg.startsWith('--out=')) out = arg.slice(6);
    else if (arg === '--diff' && argv[i + 1]) diff = argv[++i];
    else if (arg.startsWith('--diff=')) diff = arg.slice(7);
    else if (!arg.startsWith('-')) files.push(arg);
  }
  return { out, diff, files };
}

// Keep only node:test files under packages/*/test/*.test.ts or tools/*.test.ts.
export function filterChangedTestFiles(paths: readonly string[]): string[] {
  return paths.map((p) => p.replace(/\\/g, '/')).filter((p) => CHANGED_TEST_RE.test(p));
}

function repoRoot(cwd: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim();
  } catch {
    return resolve(cwd);
  }
}

function changedTestFilesSince(root: string, ref: string): string[] {
  const diffOut = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', ref], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1 << 24,
  });
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1 << 24,
  });
  const candidates = [...new Set([...diffOut.split('\n'), ...untracked.split('\n')].filter(Boolean))];
  const matched = filterChangedTestFiles(candidates).filter((f) => existsSync(join(root, f)));
  const skipped = candidates
    .map((p) => p.replace(/\\/g, '/'))
    .filter((p) => ANY_TEST_RE.test(p) && !CHANGED_TEST_RE.test(p));
  if (skipped.length > 0) {
    console.error(`${WARN_PREFIX} skipped non-node:test files: ${skipped.join(', ')}`);
  }
  return matched;
}

/** Forward hook diagnostic lines prefixed with WARN_PREFIX from child stderr. */
export function forwardHookWarnings(stderr: string, emit: (line: string) => void = console.error): void {
  for (const line of stderr.split('\n')) {
    if (line.startsWith(WARN_PREFIX)) emit(line);
  }
}

async function runTestFile(
  root: string,
  absFile: string,
  outJson: string,
): Promise<{ tests: PerTestCoverage[]; failed: boolean }> {
  const rel = relative(root, absFile).replace(/\\/g, '/');
  const args = ['--test', '--test-isolation=none', '--test-concurrency=1', '--import', HOOK_URL, absFile];
  const env = { ...process.env, QUACK_TEST_COV_OUT: outJson, QUACK_TEST_COV_ROOT: root, QUACK_TEST_COV_FILE: rel };
  let failed = false;
  try {
    const { stderr } = await execFileAsync(process.execPath, args, { cwd: root, env, maxBuffer: 1 << 25 });
    forwardHookWarnings(stderr);
  } catch (err: unknown) {
    const stderr = (err as { stderr?: string }).stderr ?? '';
    forwardHookWarnings(stderr);
    if (!existsSync(outJson)) {
      const stdout = (err as { stdout?: string }).stdout ?? '';
      throw new Error(`test file failed: ${rel}\n${stderr || stdout}`, { cause: err });
    }
    failed = true;
    console.error(`${WARN_PREFIX} ${rel} had test failures; keeping collected coverage`);
  }
  const raw = JSON.parse(readFileSync(outJson, 'utf8')) as RawHookTest[];
  const locs = extractTestLocations(absFile, readFileSync(absFile, 'utf8'));
  const cursor = new Map<string, number>();
  let unresolved = 0;
  const tests = raw.map((t) => {
    const { line, endLine } = resolveTestLocation(locs, t.name, cursor);
    if (line === 0) unresolved++;
    return { id: `${rel}::${t.name}`, file: rel, name: t.name, line, endLine, covered: t.covered };
  });
  if (unresolved > 0) console.error(`${WARN_PREFIX} ${unresolved} unresolved test location(s) in ${rel}`);
  return { tests, failed };
}

/** Collect per-test V8 line and branch coverage across isolated test-file processes. */
export async function collectCoverage(
  root: string,
  testFiles: readonly string[],
  onFailedFile?: (file: string) => void,
): Promise<CoverageReport> {
  const absFiles = [...new Set(testFiles.map((f) => resolve(root, f)))];
  if (absFiles.length === 0) return { version: 1, root, tests: [] };

  const tmpDir = mkdtempSync(join(tmpdir(), 'quack-test-cov-'));
  const results = Array.from<PerTestCoverage[]>({ length: absFiles.length });
  const workers = Math.min(absFiles.length, Math.max(1, Math.min(availableParallelism(), 4)));
  let nextIdx = 0;

  try {
    const worker = async (): Promise<void> => {
      while (nextIdx < absFiles.length) {
        const idx = nextIdx++;
        const file = absFiles[idx]!;
        const res = await runTestFile(root, file, join(tmpDir, `${idx}.json`));
        results[idx] = res.tests;
        if (res.failed) onFailedFile?.(file);
      }
    };
    await Promise.all(Array.from({ length: workers }, () => worker()));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  return { version: 1, root, tests: results.flat() };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const root = repoRoot(process.cwd());
  const fromDiff = args.diff ? changedTestFilesSince(root, args.diff) : [];
  const fromPositional = args.files.map((f) => resolve(process.cwd(), f));
  const allFiles = [...fromDiff.map((f) => join(root, f)), ...fromPositional];
  let hadFailures = false;
  const report = await collectCoverage(root, allFiles, () => {
    hadFailures = true;
  });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    mkdirSync(dirname(resolve(args.out)), { recursive: true });
    writeFileSync(args.out, json);
  } else {
    process.stdout.write(json);
  }
  if (hadFailures) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
