// Pure V8 range flattening, source-index mapping, production-file filtering, and test-location extraction.
import ts from 'typescript-compiler';

export interface V8Range {
  startOffset: number;
  endOffset: number;
  count: number;
}

export interface V8FunctionCoverage {
  functionName: string;
  ranges: readonly V8Range[];
  isBlockCoverage: boolean;
}

export interface Segment {
  start: number;
  end: number;
  count: number;
}

export interface BranchSite {
  id: string;
  start: number;
  parentStart?: number;
}

export interface SourceIndex {
  text: string;
  lineStarts: readonly number[];
  codeLines: ReadonlySet<number>;
  branches: readonly BranchSite[];
}

export const WARN_PREFIX = 'test-coverage:';

export interface FileCoverage {
  lines: number[];
  branches: string[];
}

export interface TestLocation {
  line: number;
  endLine: number;
}

export interface TestLocationIndex {
  exact: Map<string, TestLocation[]>;
  patterns: Array<{ re: RegExp; loc: TestLocation }>;
}

const CODE_EXT = /\.[cm]?[jt]sx?$/;
const EXCLUDED_PATH = /(^|\/)(node_modules|fixtures|test|__tests__)\/|\.test\.[cm]?[jt]sx?$|\.d\.ts$/;
const LOGICAL_OPS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

/** Whether a repo-relative script path belongs to production source for a given test file. */
export function isProductionFile(rel: string, testRel = ''): boolean {
  const norm = rel.replace(/\\/g, '/');
  if (!norm || norm.startsWith('..') || norm.startsWith('/')) return false;
  if (!CODE_EXT.test(norm) || EXCLUDED_PATH.test(norm)) return false;
  if (norm === 'tools/test-coverage-hook.ts') return false;
  if (norm.startsWith('tools/')) return testRel.replace(/\\/g, '/').startsWith('tools/');
  return true;
}

/** Flatten nested V8 function and block ranges into disjoint segments where inner counts override outer ones. */
export function flattenRanges(functions: readonly V8FunctionCoverage[]): Segment[] {
  const raw: Array<Segment & { order: number }> = [];
  let order = 0;
  for (const fn of functions) {
    for (const r of fn.ranges) {
      if (r.startOffset < r.endOffset) raw.push({ start: r.startOffset, end: r.endOffset, count: r.count, order: order++ });
    }
  }
  raw.sort((a, b) => a.start - b.start || b.end - a.end || a.order - b.order);

  const out: Segment[] = [];
  const stack: Segment[] = [];
  let cursor = 0;
  const emit = (start: number, end: number, count: number): void => {
    if (end > start) out.push({ start, end, count });
  };
  for (const r of raw) {
    while (stack.length > 0 && stack[stack.length - 1]!.end <= r.start) {
      const top = stack.pop()!;
      emit(cursor, top.end, top.count);
      if (top.end > cursor) cursor = top.end;
    }
    if (stack.length > 0) emit(cursor, r.start, stack[stack.length - 1]!.count);
    if (r.start > cursor) cursor = r.start;
    stack.push(r);
  }
  while (stack.length > 0) {
    const top = stack.pop()!;
    emit(cursor, top.end, top.count);
    if (top.end > cursor) cursor = top.end;
  }
  return out;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineAt(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function scanCodeLines(text: string, lineStarts: readonly number[]): Set<number> {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const lines = new Set<number>();
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
    const startLine = lineAt(lineStarts, scanner.getTokenStart());
    const endLine = lineAt(lineStarts, Math.max(scanner.getTokenStart(), scanner.getTokenEnd() - 1));
    for (let l = startLine; l <= endLine; l++) lines.add(l);
  }
  return lines;
}

function posId(sf: ts.SourceFile, node: ts.Node, site: number, arm: number): string {
  const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return `${line + 1}:${character}:${site}:${arm}`;
}

function pushGuarded(sf: ts.SourceFile, node: ts.Node, target: ts.Node, site: number, out: BranchSite[]): void {
  const start = target.getStart(sf);
  out.push({ id: posId(sf, node, site, 0), start });
  out.push({ id: posId(sf, node, site, 1), start, parentStart: node.getStart(sf) });
}

function addNodeBranches(sf: ts.SourceFile, node: ts.Node, nextSite: () => number, out: BranchSite[]): void {
  if (ts.isIfStatement(node)) {
    const site = nextSite();
    if (node.elseStatement) {
      out.push({ id: posId(sf, node, site, 0), start: node.thenStatement.getStart(sf) });
      out.push({ id: posId(sf, node, site, 1), start: node.elseStatement.getStart(sf) });
    } else {
      pushGuarded(sf, node, node.thenStatement, site, out);
    }
    return;
  }
  if (ts.isConditionalExpression(node)) {
    const site = nextSite();
    out.push({ id: posId(sf, node, site, 0), start: node.whenTrue.getStart(sf) });
    out.push({ id: posId(sf, node, site, 1), start: node.whenFalse.getStart(sf) });
    return;
  }
  if (ts.isBinaryExpression(node) && LOGICAL_OPS.has(node.operatorToken.kind)) {
    pushGuarded(sf, node, node.right, nextSite(), out);
    return;
  }
  if (ts.isCaseClause(node) || ts.isDefaultClause(node)) {
    out.push({ id: posId(sf, node, nextSite(), 0), start: (node.statements[0] ?? node).getStart(sf) });
    return;
  }
  if (ts.isCatchClause(node)) {
    out.push({ id: posId(sf, node, nextSite(), 0), start: node.block.getStart(sf) });
    return;
  }
  if (ts.isIterationStatement(node, false) && !ts.isDoStatement(node)) {
    pushGuarded(sf, node, node.statement, nextSite(), out);
    return;
  }
  if (ts.isParameter(node) && node.initializer) pushGuarded(sf, node, node.initializer, nextSite(), out);
}

/** Parse a production source file once to build its line table and static branch sites. */
export function buildSourceIndex(filePath: string, text: string): SourceIndex {
  const lineStarts = buildLineStarts(text);
  const codeLines = scanCodeLines(text, lineStarts);
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const branches: BranchSite[] = [];
  let siteSeq = 0;
  const nextSite = (): number => siteSeq++;
  const visit = (node: ts.Node): void => {
    addNodeBranches(sf, node, nextSite, branches);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { text, lineStarts, codeLines, branches };
}

function countAt(segments: readonly Segment[], offset: number): number {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid]!;
    if (offset < seg.start) hi = mid - 1;
    else if (offset >= seg.end) lo = mid + 1;
    else return seg.count;
  }
  return 0;
}

function trimSpan(text: string, start: number, end: number): [number, number] {
  let s = Math.max(0, start);
  let e = Math.min(text.length, end);
  while (s < e && text.charCodeAt(s) <= 32) s++;
  while (e > s && text.charCodeAt(e - 1) <= 32) e--;
  return [s, e];
}

function hasNonSpace(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) > 32) return true;
  }
  return false;
}

function collectCoveredLines(segments: readonly Segment[], index: SourceIndex): number[] {
  const lines = new Set<number>();
  const { text, lineStarts, codeLines } = index;
  for (const seg of segments) {
    if (seg.count <= 0) continue;
    const [s, e] = trimSpan(text, seg.start, seg.end);
    if (s >= e) continue;
    const first = lineAt(lineStarts, s);
    const last = lineAt(lineStarts, e - 1);
    for (let l = first; l <= last; l++) {
      if (!codeLines.has(l) || lines.has(l)) continue;
      const lineStart = lineStarts[l - 1]!;
      const lineEnd = l < lineStarts.length ? lineStarts[l]! : text.length;
      if (hasNonSpace(text, Math.max(s, lineStart), Math.min(e, lineEnd))) lines.add(l);
    }
  }
  return [...lines].sort((a, b) => a - b);
}

/** Map V8 function coverage for one script to sorted 1-based lines and deterministic branch IDs. */
export function mapScriptCoverage(functions: readonly V8FunctionCoverage[], index: SourceIndex): FileCoverage {
  const segments = flattenRanges(functions);
  if (!segments.some((s) => s.count > 0)) return { lines: [], branches: [] };
  const lines = collectCoveredLines(segments, index);
  const branches: string[] = [];
  for (const b of index.branches) {
    const c = countAt(segments, b.start);
    const hit = b.parentStart === undefined ? c > 0 : countAt(segments, b.parentStart) > c;
    if (hit) branches.push(b.id);
  }
  return { lines, branches: [...new Set(branches)].sort() };
}

/** Merge two FileCoverage objects into a new sorted, deduplicated FileCoverage. */
export function mergeFileCoverage(a: FileCoverage | undefined, b: FileCoverage): FileCoverage {
  if (!a) return { lines: [...b.lines], branches: [...b.branches] };
  const lines = [...new Set([...a.lines, ...b.lines])].sort((x, y) => x - y);
  const branches = [...new Set([...a.branches, ...b.branches])].sort();
  return { lines, branches };
}

const SUITE_NAMES = new Set(['describe', 'suite']);
const TEST_NAMES = new Set(['test', 'it']);
const MODIFIERS = new Set(['only', 'skip', 'todo']);

function classifyCall(expr: ts.Expression, insideTest: boolean): 'suite' | 'test' | undefined {
  if (ts.isIdentifier(expr)) {
    if (SUITE_NAMES.has(expr.text)) return 'suite';
    if (TEST_NAMES.has(expr.text)) return 'test';
    return undefined;
  }
  if (!ts.isPropertyAccessExpression(expr)) return undefined;
  const prop = expr.name.text;
  if (ts.isIdentifier(expr.expression) && MODIFIERS.has(prop)) {
    if (SUITE_NAMES.has(expr.expression.text)) return 'suite';
    if (TEST_NAMES.has(expr.expression.text)) return 'test';
  }
  return insideTest && prop === 'test' ? 'test' : undefined;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type NamePart = { exact?: string; regex: string };

function extractNamePart(arg: ts.Expression | undefined): NamePart | undefined {
  if (!arg) return undefined;
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
    return { exact: arg.text, regex: escapeRe(arg.text) };
  }
  if (ts.isTemplateExpression(arg)) {
    const body = arg.templateSpans.map((sp) => `[\\s\\S]*?${escapeRe(sp.literal.text)}`).join('');
    return { regex: `${escapeRe(arg.head.text)}${body}` };
  }
  return undefined;
}

/** Extract 1-based start/end lines for all tests and suites in a node:test file. */
export function extractTestLocations(filePath: string, text: string): TestLocationIndex {
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const exact = new Map<string, TestLocation[]>();
  const patterns: Array<{ re: RegExp; loc: TestLocation }> = [];
  const stack: NamePart[] = [];

  const record = (parts: readonly NamePart[], loc: TestLocation): void => {
    if (parts.every((p) => p.exact !== undefined)) {
      const key = parts.map((p) => p.exact!).join(' > ');
      exact.set(key, [...(exact.get(key) ?? []), loc]);
    } else {
      patterns.push({ re: new RegExp(`^${parts.map((p) => p.regex).join(' > ')}$`), loc });
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const kind = classifyCall(node.expression, stack.length > 0);
      const part = kind ? extractNamePart(node.arguments[0]) : undefined;
      if (kind && part) {
        const loc: TestLocation = {
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
        };
        stack.push(part);
        if (kind === 'test') record(stack, loc);
        for (const arg of node.arguments.slice(1)) visit(arg);
        stack.pop();
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { exact, patterns };
}

/** Resolve a node:test fullName to its 1-based start/end line, or {0, 0} if unresolved. */
export function resolveTestLocation(
  index: TestLocationIndex,
  fullName: string,
  cursor?: Map<string, number>,
): TestLocation {
  const hits = index.exact.get(fullName);
  if (hits && hits.length > 0) {
    const idx = cursor ? Math.min(cursor.get(fullName) ?? 0, hits.length - 1) : 0;
    cursor?.set(fullName, idx + 1);
    return hits[idx]!;
  }
  const matched = index.patterns.find((p) => p.re.test(fullName));
  return matched ? matched.loc : { line: 0, endLine: 0 };
}
