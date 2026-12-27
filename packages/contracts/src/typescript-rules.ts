import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type ts from 'typescript-compiler';
import type { Finding } from './rest-rules.ts';

type TsModule = typeof ts;
const require = createRequire(import.meta.url);
let cachedTs: TsModule | undefined;

/** Lazy-loads the TypeScript compiler on first call so importing @quack/contracts stays fast when no .d.ts check runs. */
export function getTs(): TsModule {
  return (cachedTs ??= require('typescript-compiler') as TsModule);
}

// A directory under the package, so module resolution climbs to the workspace's node_modules; nothing is written there.
const DIR = fileURLToPath(new URL('../.virtual/', import.meta.url));
export const at = (file: string) => `${DIR}${file}`;
const TYPE_ROOTS = [fileURLToPath(new URL('../../../node_modules/@types', import.meta.url))];

function compilerOptions(t: TsModule): ts.CompilerOptions {
  return {
    target: t.ScriptTarget.ES2022,
    module: t.ModuleKind.ESNext,
    moduleResolution: t.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    // A .d.ts is only checked when lib checking is on.
    skipLibCheck: false,
    types: ['node'],
    typeRoots: TYPE_ROOTS,
  };
}

const libs = new Map<string, ts.SourceFile>();

/** A program over in-memory files (keyed by absolute path); everything else comes from disk, with parsed libs shared across programs. */
export function program(virtual: Record<string, string>, roots: string[]): ts.Program {
  const t = getTs();
  const options = compilerOptions(t);
  const host = t.createCompilerHost(options, true);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  host.getSourceFile = (name, ...rest) => {
    if (name in virtual) return t.createSourceFile(name, virtual[name], rest[0], true);
    if (!libs.has(name)) libs.set(name, getSourceFile(name, ...rest)!);
    return libs.get(name);
  };
  host.fileExists = (name) => name in virtual || fileExists(name);
  // The resolver skips a directory that does not exist, and DIR is never created.
  const directoryExists = host.directoryExists!.bind(host);
  host.directoryExists = (dir) => `${dir}/` === DIR || directoryExists(dir);
  host.readFile = (name) => virtual[name] ?? readFile(name);
  return t.createProgram(roots, options, host);
}

export type Export = { name: string; type: boolean; value: boolean; params: number; node: ts.Statement };

const isExported = (t: TsModule, n: ts.Node) => t.canHaveModifiers(n) && !!t.getModifiers(n)?.some((m) => m.kind === t.SyntaxKind.ExportKeyword);

// A re-exported name has no declaration here, so it is listed for removal checks but not probed.
function describe(t: TsModule, n: ts.Statement): Omit<Export, 'node'>[] {
  if (t.isExportDeclaration(n)) return n.exportClause && t.isNamedExports(n.exportClause) ? n.exportClause.elements.map((e) => ({ name: e.name.text, type: false, value: false, params: 0 })) : [];
  if (t.isVariableStatement(n)) return n.declarationList.declarations.map((d) => ({ name: d.name.getText(), type: false, value: true, params: 0 }));
  const name = (n as unknown as ts.NamedDeclaration).name?.getText();
  if (!name) return [];
  if (t.isInterfaceDeclaration(n) || t.isTypeAliasDeclaration(n)) return [{ name, type: true, value: false, params: n.typeParameters?.length ?? 0 }];
  if (t.isClassDeclaration(n)) return [{ name, type: true, value: true, params: n.typeParameters?.length ?? 0 }];
  return [{ name, type: t.isEnumDeclaration(n), value: true, params: 0 }];
}

/** Top-level exported declarations, one entry per name per statement (a type-and-const pair gives two). */
export const exportsOf = (sf: ts.SourceFile): Export[] => {
  const t = getTs();
  return sf.statements.filter((s) => isExported(t, s) || t.isExportDeclaration(s)).flatMap((node) => describe(t, node).map((d) => ({ ...d, node })));
};

const MAX = 300;
// A cut ends on a word and says so with an ellipsis; the budget keeps an approval's breaks under the event size cap.
function cut(s: string) {
  if (s.length <= MAX) return s;
  const atIdx = s.lastIndexOf(' ', MAX - 1);
  return `${s.slice(0, atIdx > MAX / 2 ? atIdx : MAX - 1)}…`;
}
// The probe's module paths are absolute: show them as prev. and next, and an installed package by its name, not where it sits on disk.
export const oneLine = (m: string | ts.DiagnosticMessageChain) => cut(getTs().flattenDiagnosticMessageText(m, ' ')
  .replace(/import\("[^"]*\/(prev|next)"\)\./g, '$1.').replace(/import\("[^"]*\/node_modules\/((?:@[^/"]+\/)?[^/"]+)[^"]*"\)\./g, '$1.').replace(/\s+/g, ' '));
const find = (code: string, message: string, path: string): Finding => ({ code, message, path });
const line = (sf: ts.SourceFile, pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

function compileFindings(t: TsModule, p: ts.Program, sf: ts.SourceFile): Finding[] {
  return t.getPreEmitDiagnostics(p, sf).map((d) => find(`ts${d.code}`, oneLine(d.messageText), `line ${line(sf, d.start ?? 0)}`));
}

function importFindings(t: TsModule, sf: ts.SourceFile): Finding[] {
  return sf.statements.filter((s): s is ts.ImportDeclaration | ts.ExportDeclaration => t.isImportDeclaration(s) || (t.isExportDeclaration(s) && !!s.moduleSpecifier)).flatMap((n) => {
    const spec = (n.moduleSpecifier as ts.StringLiteral).text;
    return spec.startsWith('@earendil-works/') || spec.startsWith('node:') ? [] : [find('import-not-allowed', `imports "${spec}"; only @earendil-works/* packages and node: built-ins may be named`, `line ${line(sf, n.getStart())}`)];
  });
}

const hasTsdoc = (t: TsModule, sf: ts.SourceFile, n: ts.Node) => !!t.getLeadingCommentRanges(sf.text, n.pos)?.some((r) => sf.text.startsWith('/**', r.pos));

function containsAny(t: TsModule, n: ts.Node): boolean {
  return n.kind === t.SyntaxKind.AnyKeyword || !!t.forEachChild(n, (c) => containsAny(t, c) || undefined);
}

const isDefault = (t: TsModule, s: ts.Statement) => t.isExportAssignment(s) || (isExported(t, s) && !!t.getModifiers(s as ts.HasModifiers)?.some((m) => m.kind === t.SyntaxKind.DefaultKeyword));

function exportFindings(t: TsModule, sf: ts.SourceFile): Finding[] {
  const stars = sf.statements.filter((s) => t.isExportDeclaration(s) && !(s.exportClause && t.isNamedExports(s.exportClause)));
  const out = stars.map((s) => find('export-star', 'export * hides the surface; list the exported names', `line ${line(sf, s.getStart())}`));
  out.push(...sf.statements.filter((s) => isDefault(t, s)).map((s) => find('default-export', 'default exports are not allowed; name the export', `line ${line(sf, s.getStart())}`)));
  for (const e of exportsOf(sf)) {
    if (!hasTsdoc(t, sf, e.node)) out.push(find('missing-tsdoc', `export "${e.name}" has no TSDoc comment saying who provides it and who consumes it`, `/${e.name}`));
    if (containsAny(t, e.node)) out.push(find('no-any', `export "${e.name}" uses any; name the type or use unknown`, `/${e.name}`));
  }
  return out;
}

/** Compile errors of the declaration surface on its own, plus the house rules: TSDoc on every export, no any, no default export, only allowed imports. */
export async function lintTypeScript(document: unknown): Promise<Finding[]> {
  if (typeof document !== 'string') return [find('ts-invalid', 'the document must be TypeScript source text', '')];
  const t = getTs();
  const file = at('contract.d.ts');
  const p = program({ [file]: document }, [file]);
  const sf = p.getSourceFile(file)!;
  return [...compileFindings(t, p, sf), ...importFindings(t, sf), ...exportFindings(t, sf)];
}
