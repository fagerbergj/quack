// Design-system lint rules for packages/web/src/: semantic tokens, shared src/ui/ boundaries, and focus-ring discipline.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type DesignFinding = { file: string; line: number; message: string };

const WEB_PREFIX = 'packages/web/src/';
const COLOR_PREFIX = '(?:bg|text|border|ring|divide|outline|fill|stroke|from|to|via|accent|decoration|placeholder)';
const RAW_COLOR = new RegExp(`(?<![\\w-])${COLOR_PREFIX}-\\[(?:#|rgb|hsl|okl|color\\()[^\\]]*\\]`, 'gi');
const STOCK_PALETTE = new RegExp(
  `(?<![\\w-])${COLOR_PREFIX}-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\\d{2,3}(?:\\/\\d+)?\\b`,
  'g',
);
const DUP_CONST = /\b(?:export\s+)?const\s+(ICON_BTN|MENU_ITEM|PRIMARY_LINK_CLS|TOOL_BTN|DATE_INPUT_CLS|iconBtn)\b/g;
const UI_EXT_IMPORT = /from\s+['"][^'"]*\/extensions\//g;
const BLUE_FOCUS = /focus(?:-visible|-within)?:(?:after:)?(?:outline|border|ring)-link\b/;
const RAW_SEARCH_INPUT = /\btype\s*=\s*['"]search['"]/;
const RAW_CHECKBOX_RADIO = /\btype\s*=\s*['"](?:checkbox|radio)['"]/;
const RAW_OPAQUE_WHITE = /(?<![\w-])bg-white\b(?!\/)/;
const LEGACY_CARD = /\brounded-xl\b.*\bshadow-card\b|\bshadow-card\b.*\brounded-xl\b/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
const SPLIT_MIDDOT = /\.split\(\s*['"]\s*·\s*['"]\s*\)/g;
const SEARCH_PRIMITIVES = new Set(['ui/Controls.tsx', 'SearchFilter.tsx']);
const CHECKBOX_PRIMITIVES = new Set(['ui/Field.tsx']);
const SKIP_FILES = new Set(['test-harness.ts', 'setup.ts']);

function scanLine(rel: string, line: string, lineNo: number, file: string, out: DesignFinding[]): void {
  for (const m of line.matchAll(RAW_COLOR)) out.push({ file, line: lineNo, message: `raw color utility "${m[0]}" (use Mallard token)` });
  for (const m of line.matchAll(STOCK_PALETTE)) out.push({ file, line: lineNo, message: `stock Tailwind color "${m[0]}" (use Mallard token)` });
  if (BLUE_FOCUS.test(line)) out.push({ file, line: lineNo, message: 'blue focus ring utility (use .focus-ring / accent-ink)' });
  if (LEGACY_CARD.test(line)) out.push({ file, line: lineNo, message: 'legacy rounded-xl shadow-card surface (use Card/ListCard/DisclosureCard or rounded-[22px])' });
  if (RAW_SEARCH_INPUT.test(line) && !SEARCH_PRIMITIVES.has(rel)) {
    out.push({ file, line: lineNo, message: 'raw type="search" input (use SearchBar from src/ui/ or SearchFilter)' });
  }
  if (RAW_CHECKBOX_RADIO.test(line) && !CHECKBOX_PRIMITIVES.has(rel)) {
    out.push({ file, line: lineNo, message: 'raw checkbox/radio input (use Switch, SwitchRow, ToggleChip, Segmented, or TriStateCheckbox from src/ui/)' });
  }
  if (RAW_OPAQUE_WHITE.test(line)) {
    out.push({ file, line: lineNo, message: 'raw "bg-white" utility (use Mallard bg-surface or bg-canvas token)' });
  }
  if (!COMMENT_LINE.test(line) && line.replace(SPLIT_MIDDOT, '').includes('·')) {
    out.push({ file, line: lineNo, message: 'middot-joined metadata (show one fact per line, move detail to a title tooltip, or separate with layout slots)' });
  }
  if (rel.startsWith('ui/')) {
    for (const m of line.matchAll(UI_EXT_IMPORT)) out.push({ file, line: lineNo, message: `src/ui must not import extensions (${m[0]})` });
  } else {
    for (const m of line.matchAll(DUP_CONST)) out.push({ file, line: lineNo, message: `duplicate UI constant "${m[1]}" (use src/ui/)` });
  }
}

/** Scans one packages/web/src/ source file for Mallard design-system violations. */
export function lintWebDesignFile(repoPath: string, text: string): DesignFinding[] {
  if (!repoPath.startsWith(WEB_PREFIX)) return [];
  const rel = repoPath.slice(WEB_PREFIX.length);
  if (SKIP_FILES.has(rel)) return [];
  const findings: DesignFinding[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) scanLine(rel, lines[i]!, i + 1, repoPath, findings);
  return findings;
}

const lineAt = (text: string, index: number): number => (index < 0 ? 1 : text.slice(0, index).split('\n').length);

/** Validates .focus-ring in packages/web/src/index.css stays gated on :focus-visible with Mallard accent-ink. */
export function lintWebDesignCss(css: string, file = `${WEB_PREFIX}index.css`): DesignFinding[] {
  const findings: DesignFinding[] = [];
  const match = /\.focus-ring[^{]+\{[^}]+\}/.exec(css);
  const rule = match?.[0] ?? '';
  const focusLine = match ? lineAt(css, match.index) : 1;
  if (!rule.includes(':focus-visible')) findings.push({ file, line: focusLine, message: '.focus-ring must gate on :focus-visible' });
  if (rule.includes(':focus-within')) findings.push({ file, line: focusLine, message: '.focus-ring must not use :focus-within (fires on pointer tap)' });
  if (!rule.includes(':has(input:focus-visible, textarea:focus-visible)')) {
    findings.push({ file, line: focusLine, message: '.focus-ring must keep keyboard :has(input:focus-visible, textarea:focus-visible) support' });
  }
  if (!rule.includes('var(--color-accent-ink)') || rule.includes('var(--color-link)')) {
    findings.push({ file, line: focusLine, message: '.focus-ring must use var(--color-accent-ink), not var(--color-link)' });
  }
  const globalOutlineIdx = css.indexOf('outline: 2px solid var(--color-link)');
  if (globalOutlineIdx >= 0) {
    findings.push({ file, line: lineAt(css, globalOutlineIdx), message: 'global focus outline must not use var(--color-link)' });
  }
  return findings;
}

/** Runs Mallard design-system lint across touched web source files (plus index.css in repo mode or when touched). */
export function designLintFindings(
  root: string,
  files: ReadonlyMap<string, string>,
  checkCss: boolean,
): DesignFinding[] {
  const out: DesignFinding[] = [];
  for (const [repoPath, text] of files) out.push(...lintWebDesignFile(repoPath, text));
  const cssRel = `${WEB_PREFIX}index.css`;
  const cssAbs = join(root, cssRel);
  if (checkCss && existsSync(cssAbs)) out.push(...lintWebDesignCss(readFileSync(cssAbs, 'utf8'), cssRel));
  return out;
}
