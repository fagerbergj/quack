import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  WARN_PREFIX,
  buildSourceIndex,
  extractTestLocations,
  flattenRanges,
  isProductionFile,
  mapScriptCoverage,
  resolveTestLocation,
  type V8FunctionCoverage,
} from './test-coverage-map.ts';
import { collectCoverage, filterChangedTestFiles, forwardHookWarnings, parseArgs } from './test-coverage.ts';

test('isProductionFile filters repo production sources and excludes tests, node_modules, and tools', () => {
  assert.equal(isProductionFile('packages/google/src/tools.ts', 'packages/google/test/google.test.ts'), true);
  assert.equal(isProductionFile('packages/google/test/google.test.ts', 'packages/google/test/google.test.ts'), false);
  assert.equal(isProductionFile('packages/google/src/foo.test.ts', 'packages/google/test/google.test.ts'), false);
  assert.equal(isProductionFile('node_modules/pkg/index.js', 'packages/google/test/google.test.ts'), false);
  assert.equal(isProductionFile('../outside/src/a.ts', 'packages/google/test/google.test.ts'), false);
  assert.equal(isProductionFile('packages/google/src/types.d.ts', 'packages/google/test/google.test.ts'), false);
  assert.equal(isProductionFile('tools/sloplint.ts', 'packages/google/test/google.test.ts'), false);
  assert.equal(isProductionFile('tools/sloplint.ts', 'tools/sloplint.test.ts'), true);
  assert.equal(isProductionFile('tools/test-coverage-hook.ts', 'tools/test-coverage.test.ts'), false);
});

test('flattenRanges resolves nested V8 ranges so inner zero-count blocks override outer counts', () => {
  const fns: V8FunctionCoverage[] = [
    {
      functionName: 'outer',
      isBlockCoverage: true,
      ranges: [
        { startOffset: 0, endOffset: 100, count: 1 },
        { startOffset: 60, endOffset: 80, count: 0 },
      ],
    },
    {
      functionName: 'innerUncalled',
      isBlockCoverage: false,
      ranges: [{ startOffset: 20, endOffset: 35, count: 0 }],
    },
  ];
  assert.deepEqual(flattenRanges(fns), [
    { start: 0, end: 20, count: 1 },
    { start: 20, end: 35, count: 0 },
    { start: 35, end: 60, count: 1 },
    { start: 60, end: 80, count: 0 },
    { start: 80, end: 100, count: 1 },
  ]);
});

test('mapScriptCoverage converts V8 ranges to 1-based lines and stable AST branch IDs', () => {
  const source = [
    '// leading comment',
    'export function classify(x: number): string {',
    '  if (x > 0) {',
    '    return "pos";',
    '  } else {',
    '    return "neg";',
    '  }',
    '}',
  ].join('\n');
  const index = buildSourceIndex('sample.ts', source);
  const fnStart = source.indexOf('function classify');
  const elseBlockStart = source.indexOf('{', source.indexOf('else'));
  const elseBlockEnd = source.indexOf('}', elseBlockStart) + 1;
  const thenBlockStart = source.indexOf('{', source.indexOf('if (x > 0)'));
  const thenBlockEnd = source.indexOf('}', thenBlockStart) + 1;

  const posCov = mapScriptCoverage(
    [
      {
        functionName: 'classify',
        isBlockCoverage: true,
        ranges: [
          { startOffset: fnStart, endOffset: source.length, count: 1 },
          { startOffset: elseBlockStart, endOffset: elseBlockEnd, count: 0 },
        ],
      },
    ],
    index,
  );
  const negCov = mapScriptCoverage(
    [
      {
        functionName: 'classify',
        isBlockCoverage: true,
        ranges: [
          { startOffset: fnStart, endOffset: source.length, count: 1 },
          { startOffset: thenBlockStart, endOffset: thenBlockEnd, count: 0 },
        ],
      },
    ],
    index,
  );

  assert.equal(posCov.lines.includes(1), false, 'comment-only line is excluded');
  assert.equal(posCov.lines.includes(4), true, 'positive return line covered');
  assert.equal(posCov.lines.includes(6), false, 'negative return line not covered');
  assert.equal(negCov.lines.includes(4), false, 'positive return line not covered');
  assert.equal(negCov.lines.includes(6), true, 'negative return line covered');
  assert.equal(posCov.branches.length, 1);
  assert.equal(negCov.branches.length, 1);
  assert.notEqual(posCov.branches[0], negCov.branches[0]);
});

test('extractTestLocations finds top-level test, nested describe/it, subtests, and template names', () => {
  const src = [
    "import { describe, it, test } from 'node:test';",
    "test('top level', () => {",
    '  return;',
    '});',
    "describe('suite A', () => {",
    "  it('nested one', () => {",
    '    return;',
    '  });',
    '});',
    "test('with sub', async (t) => {",
    "  await t.test('child step', () => {",
    '    return;',
    '  });',
    '});',
    'for (const k of ["x"]) {',
    '  test(`case ${k} works`, () => {',
    '    return;',
    '  });',
    '}',
  ].join('\n');
  const locs = extractTestLocations('sample.test.ts', src);
  assert.deepEqual(resolveTestLocation(locs, 'top level'), { line: 2, endLine: 4 });
  assert.deepEqual(resolveTestLocation(locs, 'suite A > nested one'), { line: 6, endLine: 8 });
  assert.deepEqual(resolveTestLocation(locs, 'with sub'), { line: 10, endLine: 14 });
  assert.deepEqual(resolveTestLocation(locs, 'with sub > child step'), { line: 11, endLine: 13 });
  assert.deepEqual(resolveTestLocation(locs, 'case x works'), { line: 16, endLine: 18 });
  assert.deepEqual(resolveTestLocation(locs, 'missing test'), { line: 0, endLine: 0 });
  const cursor = new Map<string, number>();
  const dupLocs = extractTestLocations('dup.test.ts', "test('dup', () => {});\ntest('dup', () => {});\n");
  assert.deepEqual(resolveTestLocation(dupLocs, 'dup', cursor), { line: 1, endLine: 1 });
  assert.deepEqual(resolveTestLocation(dupLocs, 'dup', cursor), { line: 2, endLine: 2 });
  assert.deepEqual(resolveTestLocation(dupLocs, 'dup'), { line: 1, endLine: 1 });
});

test('branch IDs stay unique when nested branch constructs share a start offset', () => {
  const src = [
    'export function pick(a: boolean, b: boolean, c: boolean): number {',
    '  const x = a && b && c;',
    '  return a || b ? (x ? 1 : 2) : 3;',
    '}',
  ].join('\n');
  const idx = buildSourceIndex('nested.ts', src);
  const ids = idx.branches.map((b) => b.id);
  assert.equal(new Set(ids).size, ids.length, `colliding branch IDs: ${ids.join(', ')}`);
});

test('parseArgs and filterChangedTestFiles handle CLI flags and diff filtering', () => {
  assert.deepEqual(parseArgs(['--out', 'cov.json', '--diff', 'origin/main', 'a.test.ts']), {
    out: 'cov.json',
    diff: 'origin/main',
    files: ['a.test.ts'],
  });
  const matched = filterChangedTestFiles([
    'packages/google/test/google.test.ts',
    'packages/google/src/tools.ts',
    'tools/sloplint.test.ts',
    'tools/sloplint.ts',
    'README.md',
  ]);
  assert.deepEqual(matched, ['packages/google/test/google.test.ts', 'tools/sloplint.test.ts']);
});

test('end-to-end collection produces distinct per-test lines and branches on fixture file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-cov-e2e-'));
  try {
    const srcDir = join(dir, 'packages/demo/src');
    const testDir = join(dir, 'packages/demo/test');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(testDir, { recursive: true });
    writeFileSync(
      join(srcDir, 'math.ts'),
      [
        'export function sign(n: number): string {',
        '  if (n > 0) {',
        '    return "positive";',
        '  }',
        '  if (n < 0) {',
        '    return "negative";',
        '  }',
        '  return "zero";',
        '}',
        '',
        'export function label(flag: boolean): string {',
        '  return flag ? "yes" : "no";',
        '}',
      ].join('\n'),
    );
    const testFile = join(testDir, 'math.test.ts');
    writeFileSync(
      testFile,
      [
        "import assert from 'node:assert/strict';",
        "import { describe, it, test } from 'node:test';",
        "import { label, sign } from '../src/math.ts';",
        '',
        "test('sign positive branch', () => {",
        "  assert.equal(sign(5), 'positive');",
        '});',
        '',
        "describe('other paths', () => {",
        "  it('sign negative and label false', () => {",
        "    assert.equal(sign(-3), 'negative');",
        "    assert.equal(label(false), 'no');",
        '  });',
        '});',
      ].join('\n'),
    );

    const report = await collectCoverage(dir, [testFile]);
    assert.equal(report.version, 1);
    assert.equal(report.root, dir);
    assert.equal(report.tests.length, 2);

    const [t1, t2] = report.tests;
    assert.equal(t1!.id, 'packages/demo/test/math.test.ts::sign positive branch');
    assert.equal(t1!.file, 'packages/demo/test/math.test.ts');
    assert.equal(t1!.name, 'sign positive branch');
    assert.equal(t1!.line, 5);
    assert.equal(t1!.endLine, 7);

    assert.equal(t2!.id, 'packages/demo/test/math.test.ts::other paths > sign negative and label false');
    assert.equal(t2!.line, 10);
    assert.equal(t2!.endLine, 13);

    const cov1 = t1!.covered['packages/demo/src/math.ts'];
    const cov2 = t2!.covered['packages/demo/src/math.ts'];
    assert.ok(cov1, 't1 covers math.ts');
    assert.ok(cov2, 't2 covers math.ts');
    assert.equal(Object.keys(t1!.covered).includes('packages/demo/test/math.test.ts'), false);

    assert.equal(cov1.lines.includes(3), true, 't1 hits positive return line 3');
    assert.equal(cov1.lines.includes(6), false, 't1 does not hit negative return line 6');
    assert.equal(cov1.lines.includes(12), false, 't1 does not call label');

    assert.equal(cov2.lines.includes(3), false, 't2 does not hit positive return line 3');
    assert.equal(cov2.lines.includes(6), true, 't2 hits negative return line 6');
    assert.equal(cov2.lines.includes(12), true, 't2 calls label');

    assert.notDeepEqual(cov1.branches, cov2.branches);
    assert.ok(cov1.branches.length >= 1);
    assert.ok(cov2.branches.length >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --out writes valid JSON report to disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quack-cov-cli-'));
  try {
    const outPath = join(dir, 'out.json');
    execFileSync(process.execPath, ['tools/test-coverage.ts', '--out', outPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(readFileSync(outPath, 'utf8')) as { version: number; tests: unknown[] };
    assert.equal(parsed.version, 1);
    assert.deepEqual(parsed.tests, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('forwardHookWarnings lifts prefixed warnings and CLI preserves report with exit 1 on failure', () => {
  const seen: string[] = [];
  forwardHookWarnings(`TAP noise\n${WARN_PREFIX} interleaved frames\nother stderr`, (l) => seen.push(l));
  assert.deepEqual(seen, [`${WARN_PREFIX} interleaved frames`]);

  const dir = mkdtempSync(join(tmpdir(), 'quack-cov-fail-'));
  try {
    const srcDir = join(dir, 'packages/demo/src');
    const testDir = join(dir, 'packages/demo/test');
    const outFile = join(dir, 'cov.json');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(testDir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(srcDir, 'v.ts'), 'export const val = () => 1;\n');
    writeFileSync(
      join(testDir, 'v.test.ts'),
      `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { val } from '../src/v.ts';\ntest('fails', () => { process.stderr.write('${WARN_PREFIX} child warning\\n'); assert.equal(val(), 2); });\n`,
    );
    let status = 0;
    let parentStderr = '';
    try {
      execFileSync(process.execPath, [join(process.cwd(), 'tools/test-coverage.ts'), '--out', outFile, join(testDir, 'v.test.ts')], { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
    } catch (err: unknown) {
      const e = err as { status?: number; stderr?: string };
      status = e.status ?? 0;
      parentStderr = e.stderr ?? '';
    }
    assert.equal(status, 1);
    assert.match(parentStderr, new RegExp(`${WARN_PREFIX} child warning`));
    const parsed = JSON.parse(readFileSync(outFile, 'utf8')) as { version: number; tests: unknown[] };
    assert.equal(parsed.version, 1);
    assert.equal(parsed.tests.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
