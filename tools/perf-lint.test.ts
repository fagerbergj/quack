import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lintPerfFile } from './perf-lint.ts';

test('flags writable new DatabaseSync outside sqlite helpers but allows readOnly and openSqlite', () => {
  assert.equal(lintPerfFile('packages/news/src/db.ts', 'const db = new DatabaseSync(p);').length, 1);
  assert.deepEqual(lintPerfFile('packages/session/src/facts.ts', 'const db = new DatabaseSync(p, { readOnly: true });'), []);
  assert.deepEqual(lintPerfFile('packages/sdk/src/sqlite.ts', 'const db = new DatabaseSync(p);'), []);
});

test('flags db.prepare() in loop bodies, while conditions, and for incrementers, but allows initializers and nested functions', () => {
  assert.equal(lintPerfFile('packages/eval/src/store.ts', 'for (const id of ids) { db.prepare("SELECT 1").get(id); }').length, 1);
  assert.equal(lintPerfFile('packages/eval/src/store.ts', 'while (db.prepare("SELECT 1").get()) {}').length, 1);
  assert.equal(lintPerfFile('packages/eval/src/store.ts', 'for (let i = 0; i < 3; db.prepare("SELECT 1").run(i++)) {}').length, 1);
  assert.deepEqual(lintPerfFile('packages/eval/src/store.ts', 'const stmt = db.prepare("SELECT 1"); for (const id of ids) stmt.get(id);'), []);
  assert.deepEqual(lintPerfFile('packages/eval/src/store.ts', 'for (const x of db.prepare("SELECT 1").all()) {}'), []);
  assert.deepEqual(lintPerfFile('packages/eval/src/store.ts', 'for (const x of xs) { const fn = () => db.prepare("SELECT 1"); fn(); }'), []);
});

test('flags hot Intl formatters inside web functions and eager heavy runtime imports', () => {
  assert.equal(lintPerfFile('packages/web/src/Foo.tsx', 'const fmt = (d: Date) => new Intl.DateTimeFormat("en-US").format(d);').length, 1);
  assert.deepEqual(lintPerfFile('packages/web/src/Foo.tsx', 'const FMT = new Intl.DateTimeFormat("en-US"); const fmt = (d: Date) => FMT.format(d);'), []);
  assert.equal(lintPerfFile('packages/contracts/src/a.ts', 'import ts from "typescript-compiler";').length, 1);
  assert.deepEqual(lintPerfFile('packages/contracts/src/a.ts', 'import type ts from "typescript-compiler";'), []);
  assert.equal(lintPerfFile('packages/contracts/src/b.ts', 'import { Spectral } from "@stoplight/spectral-core";').length, 1);
  assert.deepEqual(lintPerfFile('packages/contracts/src/b.ts', 'import type { RuleDefinition } from "@stoplight/spectral-core";'), []);
});

test('flags inline remarkPlugins array literals and unguarded Design.tsx lazy imports', () => {
  assert.equal(lintPerfFile('packages/web/src/Markdown.tsx', '<ReactMarkdown remarkPlugins={[remarkGfm]}>{t}</ReactMarkdown>').length, 1);
  assert.deepEqual(lintPerfFile('packages/web/src/Markdown.tsx', 'const P = [remarkGfm];\n<ReactMarkdown remarkPlugins={P}>{t}</ReactMarkdown>'), []);
  assert.equal(lintPerfFile('packages/web/src/App.tsx', "const Design = lazyPick(() => import('./Design.tsx'), 'Design');").length, 1);
  assert.deepEqual(lintPerfFile('packages/web/src/App.tsx', "const Design = import.meta.env.DEV ? lazyPick(() => import('./Design.tsx'), 'Design') : null;"), []);
});
