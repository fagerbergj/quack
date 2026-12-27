import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lintPerfFile } from './perf-lint.ts';

test('flags writable new DatabaseSync outside sqlite helpers but allows readOnly and openSqlite', () => {
  assert.equal(lintPerfFile('packages/news/src/db.ts', 'const db = new DatabaseSync(p);').length, 1);
  assert.deepEqual(lintPerfFile('packages/session/src/facts.ts', 'const db = new DatabaseSync(p, { readOnly: true });'), []);
  assert.deepEqual(lintPerfFile('packages/sdk/src/sqlite.ts', 'const db = new DatabaseSync(p);'), []);
});

test('flags db.prepare() inside loops but allows hoisted prepares and prepares inside nested functions', () => {
  assert.equal(lintPerfFile('packages/eval/src/store.ts', 'for (const id of ids) { db.prepare("SELECT 1").get(id); }').length, 1);
  assert.deepEqual(lintPerfFile('packages/eval/src/store.ts', 'const stmt = db.prepare("SELECT 1"); for (const id of ids) stmt.get(id);'), []);
  assert.deepEqual(lintPerfFile('packages/eval/src/store.ts', 'for (const x of xs) { const fn = () => db.prepare("SELECT 1"); fn(); }'), []);
});

test('flags inline remarkPlugins array literals and unguarded Design.tsx lazy imports', () => {
  assert.equal(lintPerfFile('packages/web/src/Markdown.tsx', '<ReactMarkdown remarkPlugins={[remarkGfm]}>{t}</ReactMarkdown>').length, 1);
  assert.deepEqual(lintPerfFile('packages/web/src/Markdown.tsx', 'const P = [remarkGfm];\n<ReactMarkdown remarkPlugins={P}>{t}</ReactMarkdown>'), []);
  assert.equal(lintPerfFile('packages/web/src/App.tsx', "const Design = lazyPick(() => import('./Design.tsx'), 'Design');").length, 1);
  assert.deepEqual(lintPerfFile('packages/web/src/App.tsx', "const Design = import.meta.env.DEV ? lazyPick(() => import('./Design.tsx'), 'Design') : null;"), []);
});
