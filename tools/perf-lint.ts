// Performance and hygiene lint rules run by sloplint across packages/ source files.
import ts from 'typescript-compiler';
import { parseSource } from './ast-cache.ts';

export type PerfFinding = { file: string; line: number; message: string };

const SQLITE_ALLOW = new Set(['packages/sdk/src/sqlite.ts', 'packages/catalog/src/sqlite.ts']);
const HEAVY_IMPORTS = new Set(['typescript-compiler', '@stoplight/spectral-core', '@stoplight/spectral-parsers', '@stoplight/spectral-rulesets', '@stoplight/spectral-functions']);
const INTL_FORMATTERS = new Set(['DateTimeFormat', 'NumberFormat']);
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

function isHotIntlNew(node: ts.NewExpression): boolean {
  return ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && node.expression.expression.text === 'Intl'
    && INTL_FORMATTERS.has(node.expression.name.text);
}

function isRuntimeHeavyImport(node: ts.ImportDeclaration): string | undefined {
  if (!ts.isStringLiteral(node.moduleSpecifier) || !HEAVY_IMPORTS.has(node.moduleSpecifier.text)) return undefined;
  const c = node.importClause;
  if (c?.phaseModifier === ts.SyntaxKind.TypeKeyword) return undefined;
  const named = c?.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : undefined;
  if (c && !c.name && named?.length && named.every((e) => e.isTypeOnly)) return undefined;
  return node.moduleSpecifier.text;
}

const lineOf = (sf: ts.SourceFile, pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

function loopChildInLoop(node: ts.Node, child: ts.Node, inLoop: boolean): boolean {
  if (ts.isForStatement(node)) return child === node.initializer ? inLoop : true;
  if (ts.isForInStatement(node) || ts.isForOfStatement(node)) return child === node.statement ? true : inLoop;
  return true;
}

function lintAst(file: string, text: string, out: PerfFinding[]): void {
  const isWeb = file.startsWith('packages/web/src/');
  const checkSqlite = !SQLITE_ALLOW.has(file) && text.includes('DatabaseSync');
  const checkPrepare = text.includes('.prepare(');
  const checkIntl = isWeb && text.includes('Intl.');
  const checkHeavy = text.includes('typescript-compiler') || text.includes('@stoplight/spectral-');
  if (!checkSqlite && !checkPrepare && !checkIntl && !checkHeavy) return;
  const sf = parseSource(file, text);
  if (checkHeavy) {
    for (const s of sf.statements) {
      const spec = ts.isImportDeclaration(s) ? isRuntimeHeavyImport(s) : undefined;
      if (spec) out.push({ file, line: lineOf(sf, s.getStart(sf)), message: `eager runtime import of "${spec}" (use dynamic await import() to keep cold boot fast)` });
    }
  }
  if (!checkSqlite && !checkPrepare && !checkIntl) return;
  const visit = (node: ts.Node, inLoop: boolean, inFn: boolean): void => {
    if (checkSqlite && ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'DatabaseSync' && !isReadOnlySqlite(node)) {
      out.push({ file, line: lineOf(sf, node.getStart(sf)), message: 'direct writable new DatabaseSync (use openSqlite from @quack/sdk for WAL/PRAGMA hygiene)' });
    }
    if (checkPrepare && inLoop && ts.isCallExpression(node) && isStaticPrepareCall(node)) {
      out.push({ file, line: lineOf(sf, node.getStart(sf)), message: 'db.prepare() inside a loop (hoist or cache prepared statement)' });
    }
    if (checkIntl && inFn && ts.isNewExpression(node) && isHotIntlNew(node)) {
      out.push({ file, line: lineOf(sf, node.getStart(sf)), message: 'new Intl formatter inside function body (hoist to module constant)' });
    }
    if (LOOP_KINDS.has(node.kind)) {
      ts.forEachChild(node, (child) => visit(child, loopChildInLoop(node, child, inLoop), inFn));
      return;
    }
    const fn = ts.isFunctionLike(node);
    ts.forEachChild(node, (child) => visit(child, fn ? false : inLoop, inFn || fn));
  };
  visit(sf, false, false);
}

/** Checks one production TS/TSX file for SQLite, cold-boot, web-render and bundle performance regressions. */
export function lintPerfFile(file: string, text: string): PerfFinding[] {
  if (!file.startsWith('packages/')) return [];
  const out: PerfFinding[] = [];
  lintAst(file, text, out);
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
