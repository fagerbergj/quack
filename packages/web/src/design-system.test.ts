import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';

const SRC_ROOT = import.meta.dirname;
const COLOR_PREFIX = '(?:bg|text|border|ring|divide|outline|fill|stroke|from|to|via|accent|decoration|placeholder)';
const RAW_COLOR = new RegExp(`(?<![\\w-])${COLOR_PREFIX}-\\[(?:#|rgb|hsl|okl|color\\()[^\\]]*\\]`, 'gi');
const STOCK_PALETTE = new RegExp(
  `(?<![\\w-])${COLOR_PREFIX}-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\\d{2,3}(?:\\/\\d+)?\\b`,
  'g',
);
const DUP_CONST = /\b(?:export\s+)?const\s+(ICON_BTN|MENU_ITEM)\b/g;
const UI_EXT_IMPORT = /from\s+['"][^'"]*\/extensions\//g;

function sourceFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && e.name !== 'test-harness.ts' && e.name !== 'setup.ts')
    .map((e) => join(e.parentPath, e.name))
    .filter((p) => !relative(root, p).split('/').includes('fixtures'));
}

function scanText(rel: string, text: string): string[] {
  const hits: string[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const m of line.matchAll(RAW_COLOR)) hits.push(`${rel}:${i + 1} raw color utility "${m[0]}"`);
    for (const m of line.matchAll(STOCK_PALETTE)) hits.push(`${rel}:${i + 1} stock Tailwind color "${m[0]}"`);
    if (!rel.startsWith('ui/')) {
      for (const m of line.matchAll(DUP_CONST)) hits.push(`${rel}:${i + 1} duplicate UI constant "${m[1]}" (use src/ui/)`);
    } else {
      for (const m of line.matchAll(UI_EXT_IMPORT)) hits.push(`${rel}:${i + 1} src/ui must not import extensions (${m[0]})`);
    }
  }
  return hits;
}

describe('web design system guard', () => {
  test('all web sources use Mallard tokens and shared src/ui/ primitives', () => {
    const violations = sourceFiles(SRC_ROOT).flatMap((file) => {
      const rel = relative(SRC_ROOT, file).replaceAll('\\', '/');
      return scanText(rel, readFileSync(file, 'utf8'));
    });
    expect(violations).toEqual([]);
  });

  test('detector catches raw colors, stock palettes, duplicate constants, and ui->extension imports while ignoring valid classes', () => {
    expect(scanText('extensions/x/A.tsx', '<div className="bg-[#ff0000] text-[rgb(0,0,0)] border-slate-200 text-red-500/80" />')).toHaveLength(4);
    expect(scanText('extensions/x/A.tsx', 'const ICON_BTN = "x";\nexport const MENU_ITEM = "y";')).toHaveLength(2);
    expect(scanText('ui/Bad.tsx', "import { X } from '../extensions/eval/ui.tsx';")).toHaveLength(1);
    expect(scanText('extensions/x/Ok.tsx', '<div className="rounded-[10px] text-[14px] bg-surface text-ink border-line bg-danger-bg text-danger" />')).toEqual([]);
  });

  test('focus-ring gates on :focus-visible (never :focus-within on pointer tap) and uses Mallard accent-ink', () => {
    const css = readFileSync(join(SRC_ROOT, 'index.css'), 'utf8');
    const rule = css.match(/\.focus-ring[^{]+\{[^}]+\}/)?.[0] ?? '';
    expect(rule).toContain(':focus-visible');
    expect(rule).toContain(':has(input:focus-visible, textarea:focus-visible)');
    expect(rule).not.toContain(':focus-within');
    expect(rule).toContain('var(--color-accent-ink)');
    expect(rule).not.toContain('var(--color-link)');
    expect(css).not.toContain('outline: 2px solid var(--color-link)');
    const blueFocus = sourceFiles(SRC_ROOT).filter((f) => /focus(?:-visible|-within)?:(?:after:)?(?:outline|border|ring)-link\b/.test(readFileSync(f, 'utf8')));
    expect(blueFocus).toEqual([]);
  });
});
