// Duplicated-code detection over token windows using ts.createScanner and O(1) rolling hashes.
import ts from 'typescript-compiler';
import { parseSource } from './ast-cache.ts';

export const MIN_TOKENS = 80;
export const TEST_MIN_TOKENS = 120;

type Range = [number, number];
type Tok = { id: number; line: number };
type Hit = { file: string; at: number };
type Clone = { file: string; line: number; endLine: number; other: string; otherLine: number };

const NAME = new Set([ts.SyntaxKind.Identifier, ts.SyntaxKind.PrivateIdentifier]);
const LITERAL = new Set([
  ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NumericLiteral, ts.SyntaxKind.BigIntLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral, ts.SyntaxKind.TemplateHead, ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail, ts.SyntaxKind.RegularExpressionLiteral,
]);
const B1 = 1315423911 | 1;
const B2 = 2654435761 | 1;

function powFor(win: number): [number, number] {
  let [p1, p2] = [1, 1];
  for (let i = 1; i < win; i++) {
    p1 = Math.imul(p1, B1);
    p2 = Math.imul(p2, B2);
  }
  return [p1, p2];
}

function skippedSpans(sf: ts.SourceFile): Range[] {
  const spans: Range[] = [];
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) spans.push([s.getStart(sf), s.end]);
  }
  return spans;
}

function advanceLines(text: string, from: number, to: number, line: number): number {
  let i = from;
  while (i < to) {
    const nl = text.indexOf('\n', i);
    if (nl < 0 || nl >= to) break;
    line++;
    i = nl + 1;
  }
  return line;
}

const REGEX_PREV = new Set([
  ts.SyntaxKind.Unknown, ts.SyntaxKind.OpenParenToken, ts.SyntaxKind.OpenBracketToken, ts.SyntaxKind.OpenBraceToken,
  ts.SyntaxKind.CommaToken, ts.SyntaxKind.SemicolonToken, ts.SyntaxKind.ColonToken, ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.EqualsGreaterThanToken, ts.SyntaxKind.QuestionToken, ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.ReturnKeyword, ts.SyntaxKind.CaseKeyword, ts.SyntaxKind.ThrowKeyword, ts.SyntaxKind.InKeyword,
]);

function rescanKind(scanner: ts.Scanner, kind: ts.SyntaxKind, prevKind: ts.SyntaxKind, tplDepths: number[], braceDepth: number): ts.SyntaxKind {
  if (kind === ts.SyntaxKind.CloseBraceToken && tplDepths.length && tplDepths.at(-1) === braceDepth) return scanner.reScanTemplateToken(false);
  if ((kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken) && REGEX_PREV.has(prevKind)) return scanner.reScanSlashToken();
  return kind;
}

function updateDepths(kind: ts.SyntaxKind, tplDepths: number[], braceDepth: number): number {
  if (kind === ts.SyntaxKind.TemplateHead) tplDepths.push(braceDepth);
  else if (kind === ts.SyntaxKind.TemplateTail) tplDepths.pop();
  else if (kind === ts.SyntaxKind.OpenBraceToken) return braceDepth + 1;
  else if (kind === ts.SyntaxKind.CloseBraceToken && braceDepth > 0) return braceDepth - 1;
  return braceDepth;
}

// Names are erased so copies with renamed variables match; literals stay so rubric tables stay distinct; imports/exports skip.
function tokens(path: string, text: string, vocab: Map<string, number>): Tok[] {
  const spans = skippedSpans(parseSource(path, text));
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const out: Tok[] = [];
  const tplDepths: number[] = [];
  let [braceDepth, spanIdx, pos, line] = [0, 0, 0, 1];
  let prevKind = ts.SyntaxKind.Unknown;
  for (let raw = scanner.scan(); raw !== ts.SyntaxKind.EndOfFileToken; raw = scanner.scan()) {
    const kind = rescanKind(scanner, raw, prevKind, tplDepths, braceDepth);
    const start = scanner.getTokenStart();
    while (spanIdx < spans.length && spans[spanIdx]![1] <= start) spanIdx++;
    if (spanIdx < spans.length && start >= spans[spanIdx]![0] && start < spans[spanIdx]![1]) {
      scanner.resetTokenState(spans[spanIdx]![1]);
      prevKind = ts.SyntaxKind.SemicolonToken;
      continue;
    }
    braceDepth = updateDepths(kind, tplDepths, braceDepth);
    line = advanceLines(text, pos, start, line);
    pos = start;
    prevKind = kind;
    const key = NAME.has(kind) ? '$name' : LITERAL.has(kind) ? scanner.getTokenText() : String(kind);
    const id = vocab.get(key) ?? (vocab.set(key, vocab.size + 1), vocab.size);
    out.push({ id, line });
  }
  return out;
}

function windowHashes(toks: Tok[], win: number, pow1: number, pow2: number): Float64Array {
  const n = toks.length - win + 1;
  if (n <= 0) return new Float64Array(0);
  const out = new Float64Array(n);
  let [h1, h2] = [0, 0];
  for (let i = 0; i < win; i++) {
    const id = toks[i]!.id;
    h1 = (Math.imul(h1, B1) + id) | 0;
    h2 = (Math.imul(h2, B2) + id + 17) | 0;
  }
  out[0] = ((h1 & 0x3ffffff) * 0x4000000) + (h2 & 0x3ffffff);
  for (let at = 1; at < n; at++) {
    const drop = toks[at - 1]!.id;
    const add = toks[at + win - 1]!.id;
    h1 = (Math.imul((h1 - Math.imul(drop, pow1)) | 0, B1) + add) | 0;
    h2 = (Math.imul((h2 - Math.imul(drop + 17, pow2)) | 0, B2) + add + 17) | 0;
    out[at] = ((h1 & 0x3ffffff) * 0x4000000) + (h2 & 0x3ffffff);
  }
  return out;
}

function windowsEqual(a: Tok[], atA: number, b: Tok[], atB: number, win: number): boolean {
  for (let i = 0; i < win; i++) if (a[atA + i]!.id !== b[atB + i]!.id) return false;
  return true;
}

const touches = (s: number, e: number, rs: Range[] | 'all') => rs === 'all' || rs.some(([a, b]) => s <= b && e >= a);

/** The window's smallest period: the least p with toks[i] === toks[i + p] across it, from the KMP failure function. */
function period(toks: Tok[], at: number, win: number): number {
  const fail = new Int32Array(win);
  for (let i = 1; i < win; i++) {
    let k = fail[i - 1]!;
    while (k > 0 && toks[at + i]!.id !== toks[at + k]!.id) k = fail[k - 1]!;
    fail[i] = toks[at + i]!.id === toks[at + k]!.id ? k + 1 : k;
  }
  return win - fail[win - 1]!;
}

type Run = { p: number; start: number; end: number };

/** The maximal stretch [start, end) around the window that repeats with the window's period; reuses `prev` while inside it. */
function runAt(toks: Tok[], at: number, prev: Run | undefined, win: number): Run {
  const p = period(toks, at, win);
  if (prev && prev.p === p && at >= prev.start && at + win <= prev.end) return prev;
  let [start, end] = [at, at + win];
  while (start > 0 && toks[start - 1]!.id === toks[start - 1 + p]!.id) start--;
  while (end < toks.length && toks[end]!.id === toks[end - p]!.id) end++;
  return { p, start, end };
}

function pickMatch(
  file: string,
  at: number,
  mine: Tok[],
  hits: Hit[],
  toks: Map<string, Tok[]>,
  run: Run | undefined,
  win: number,
): { other: Hit | undefined; run: Run | undefined } {
  let nextRun = run;
  const matched = hits.filter((o) => (o.file !== file || o.at !== at) && windowsEqual(mine, at, toks.get(o.file)!, o.at, win));
  const external = matched.find((o) => o.file !== file);
  if (external) return { other: external, run: nextRun };
  if (!matched.length) return { other: undefined, run: nextRun };
  nextRun = runAt(mine, at, nextRun, win);
  const self = (o: Hit) => Math.abs(o.at - at) < win
    || (nextRun!.p < win && Math.min(o.at, at) >= nextRun!.start && Math.max(o.at, at) + win <= nextRun!.end);
  return { other: matched.find((o) => !self(o)), run: nextRun };
}

/** Runs of at least `win` tokens on changed lines that also occur elsewhere in `sources`, one finding per run. */
export function clones(sources: Map<string, string>, changed: Map<string, Range[] | 'all'>, win = MIN_TOKENS): Clone[] {
  const [pow1, pow2] = powFor(win);
  const vocab = new Map<string, number>();
  const toks = new Map<string, Tok[]>();
  const hashes = new Map<string, Float64Array>();
  const seen = new Map<number, Hit | Hit[]>();
  for (const [file, text] of sources) {
    const list = tokens(file, text, vocab);
    toks.set(file, list);
    const hs = windowHashes(list, win, pow1, pow2);
    hashes.set(file, hs);
    for (let at = 0; at < hs.length; at++) {
      const key = hs[at]!;
      const cur = seen.get(key);
      if (!cur) seen.set(key, { file, at });
      else if (Array.isArray(cur)) cur.push({ file, at });
      else seen.set(key, [cur, { file, at }]);
    }
  }
  const found: Clone[] = [];
  for (const [file, rs] of changed) {
    const mine = toks.get(file);
    const hs = hashes.get(file);
    if (!mine || !hs?.length) continue;
    let open: Clone | undefined;
    let run: Run | undefined;
    for (let at = 0; at < hs.length; at++) {
      const [start, end] = [mine[at]!.line, mine[at + win - 1]!.line];
      const bucket = touches(start, end, rs) ? seen.get(hs[at]!) : undefined;
      const picked = Array.isArray(bucket) ? pickMatch(file, at, mine, bucket, toks, run, win) : { other: undefined, run };
      run = picked.run;
      if (!picked.other) open = undefined;
      else if (open && end >= open.endLine) open.endLine = end;
      else found.push((open = { file, line: start, endLine: end, other: picked.other.file, otherLine: toks.get(picked.other.file)![picked.other.at]!.line }));
    }
  }
  return found;
}
