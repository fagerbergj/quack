// Performance and hygiene lint rules run by sloplint across packages/ source files.
import ts from 'typescript-compiler';
import { parseSource } from './ast-cache.ts';

export type PerfFinding = { file: string; line: number; message: string };

const SQLITE_ALLOW = new Set(['packages/sdk/src/sqlite.ts', 'packages/catalog/src/sqlite.ts']);
const LOOP_KINDS = new Set([
  ts.SyntaxKind.ForStatement, ts.SyntaxKind.ForInStatement, ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement, ts.SyntaxKind.DoStatement,
]);
const INLINE_REMARK = /\bremarkPlugins=\{\s*\[/;
const UNGUARDED_DESIGN = /^\s*const\s+\w+\s*=\s*lazyPick\(\s*\(\)\s*=>\s*import\(['"]\.\/Design\.tsx['"]\)/;

function isReadOnlySqlite(node: ts.NewExpression): boolean {
  const opts = node.arguments?.[1];
  return !!opts && ts.isObjectLiteralExpression(opts) && opts.properties.some(
    (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'readOnly' && p.initializer.kind === ts.SyntaxKind.TrueKeyword,
  );
}

function isStaticPrepareCall(node: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'prepare') return false;
  const arg = node.arguments[0];
  return !!arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg));
}

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

/** Checks one production TS/TSX file for SQLite, web-render and bundle performance regressions. */
export function lintPerfFile(file: string, text: string): PerfFinding[] {
  if (!file.startsWith('packages/')) return [];
  const out: PerfFinding[] = [];
  const checkSqlite = !SQLITE_ALLOW.has(file) && text.includes('DatabaseSync');
  const checkPrepare = text.includes('.prepare(');
  if (checkSqlite || checkPrepare) {
    const sf = parseSource(file, text);
    const visit = (node: ts.Node, inLoop: boolean): void => {
      if (checkSqlite && ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'DatabaseSync' && !isReadOnlySqlite(node)) {
        out.push({ file, line: lineOf(sf, node.getStart(sf)), message: 'direct writable new DatabaseSync (use openSqlite from @quack/sdk for WAL/PRAGMA hygiene)' });
      }
      if (checkPrepare && inLoop && ts.isCallExpression(node) && isStaticPrepareCall(node)) {
        out.push({ file, line: lineOf(sf, node.getStart(sf)), message: 'db.prepare() inside a loop (hoist or cache prepared statement)' });
      }
      if (LOOP_KINDS.has(node.kind)) {
        const loop = node as ts.IterationStatement;
        ts.forEachChild(node, (child) => visit(child, child === loop.statement ? true : inLoop));
        return;
      }
      const nextLoop = inLoop && !ts.isFunctionLike(node);
      ts.forEachChild(node, (child) => visit(child, nextLoop));
    };
    visit(sf, false);
  }
  if (file.startsWith('packages/web/src/')) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (INLINE_REMARK.test(line)) out.push({ file, line: i + 1, message: 'inline remarkPlugins={[...]} array literal in JSX (hoist to module constant)' });
      if (UNGUARDED_DESIGN.test(line)) out.push({ file, line: i + 1, message: 'unguarded lazy import of ./Design.tsx (gate with import.meta.env.DEV)' });
    }
  }
  return out;
}

/** Runs performance lint rules over the given file map. */
export function perfLintFindings(files: ReadonlyMap<string, string>): PerfFinding[] {
  const out: PerfFinding[] = [];
  for (const [file, text] of files) out.push(...lintPerfFile(file, text));
  return out;
}
