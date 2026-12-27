import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileOf, leakReport } from './leak-check.ts';

const preload = join(import.meta.dirname, 'leak-check.ts');
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function runFile(body: string): Promise<{ status: number; out: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'quack-leak-'));
  dirs.push(dir);
  const file = join(dir, 'a.test.ts');
  writeFileSync(file, `import { test } from 'node:test';\n${body}\n`);
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  return new Promise((resolve) => {
    execFile(process.execPath, ['--test', '--import', preload, file], { encoding: 'utf8', env: { ...env, QUACK_LEAK_GRACE_MS: '50' }, timeout: 60_000 }, (err, stdout, stderr) => {
      resolve({ status: typeof err?.code === 'number' ? err.code : err ? 1 : 0, out: stdout + stderr });
    });
  });
}

test('leak-check reports open servers, kills leaked child processes, and lets clean files exit 0', async () => {
  const [srv, child, clean] = await Promise.all([
    runFile("import { createServer } from 'node:http';\ntest('leaks', () => { createServer().listen(0); });"),
    runFile("import { spawn } from 'node:child_process';\ntest('leaks', () => { spawn('sleep', ['20'], { stdio: 'inherit' }); });"),
    runFile("import { createServer } from 'node:http';\ntest('closes', async () => { const s = createServer().listen(0); await new Promise((r) => s.close(r)); });"),
  ]);
  assert.equal(srv.status, 1, srv.out);
  assert.match(srv.out, /still alive 0\.05s after its tests, held by .*TCPServerWrap/);
  assert.equal(child.status, 1, child.out);
  assert.match(child.out, /held by .*ProcessWrap.*; killed child \d+ \(sleep 20\)/);
  assert.equal(clean.status, 0, clean.out);
});

test('a known leak is excused by its repo-relative path, and only that file', () => {
  const known = 'packages/x/test/leaky.test.ts';
  const list = { [known]: 'a fixture leak' };
  assert.equal(fileOf(['node', join(import.meta.dirname, '..', known)]), known);
  assert.equal(leakReport(known, ['TCPServerWrap'], list).code, 0);
  assert.equal(leakReport('packages/x/test/y.test.ts', ['TCPServerWrap'], list).code, 1);
});
