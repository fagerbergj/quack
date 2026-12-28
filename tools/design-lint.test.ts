import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lintWebDesignCss, lintWebDesignFile } from './design-lint.ts';

test('lintWebDesignFile catches raw colors, stock palettes, duplicate constants, ui->extension imports, legacy cards, raw search, and blue focus rings', () => {
  const colors = lintWebDesignFile(
    'packages/web/src/extensions/x/A.tsx',
    '<div className="bg-[#ff0000] text-[rgb(0,0,0)] border-slate-200 text-red-500/80" />',
  );
  assert.equal(colors.length, 4);

  const dups = lintWebDesignFile(
    'packages/web/src/extensions/x/A.tsx',
    'const ICON_BTN = "x";\nexport const MENU_ITEM = "y";',
  );
  assert.equal(dups.length, 2);

  const uiLeak = lintWebDesignFile(
    'packages/web/src/ui/Bad.tsx',
    "import { X } from '../extensions/eval/ui.tsx';",
  );
  assert.equal(uiLeak.length, 1);

  const drift = lintWebDesignFile(
    'packages/web/src/extensions/x/Drift.tsx',
    '<div className="rounded-xl border border-line bg-white shadow-card focus-visible:outline-link"><input type="search" /><input type="checkbox" /><span>{a} · {b}</span></div>',
  );
  assert.equal(drift.length, 6);
  assert.ok(drift.some((f) => f.message.includes('rounded-xl shadow-card')));
  assert.ok(drift.some((f) => f.message.includes('SearchBar from src/ui/ or SearchFilter')));
  assert.ok(drift.some((f) => f.message.includes('checkbox/radio')));
  assert.ok(drift.some((f) => f.message.includes('bg-white')));
  assert.ok(drift.some((f) => f.message.includes('blue focus ring')));
  assert.ok(drift.some((f) => f.message.includes('middot-joined metadata')));

  const mixedMiddot = lintWebDesignFile(
    'packages/web/src/extensions/x/Mixed.tsx',
    "const parts = s.split(' · '); const label = `${a} · ${b}`;",
  );
  assert.equal(mixedMiddot.length, 1);
  assert.ok(mixedMiddot[0]!.message.includes('middot-joined metadata'));
});

test('lintWebDesignFile allows Mallard tokens, rounded-[22px] cards, type="search" in SearchBar/SearchFilter, comments, and .split middots', () => {
  assert.deepEqual(
    lintWebDesignFile(
      'packages/web/src/extensions/x/Ok.tsx',
      "// a · b in comment\nconst [d] = s.split(' · ');\n<div className=\"rounded-[22px] bg-surface text-ink border-line shadow-card bg-danger-bg text-danger\" />",
    ),
    [],
  );
  assert.deepEqual(
    lintWebDesignFile('packages/web/src/ui/Controls.tsx', '<input type="search" />'),
    [],
  );
  assert.deepEqual(
    lintWebDesignFile('packages/web/src/SearchFilter.tsx', '<input type="search" />'),
    [],
  );
  assert.deepEqual(
    lintWebDesignFile('packages/web/src/ui/Field.tsx', '<input type="checkbox" />'),
    [],
  );
  assert.deepEqual(
    lintWebDesignFile('packages/web/src/Attach.tsx', '<button className="bg-white/15" />'),
    [],
  );
  assert.deepEqual(
    lintWebDesignFile('packages/eval/src/other.ts', 'const bg = "bg-[#fff]";'),
    [],
  );
});

test('lintWebDesignCss enforces :focus-visible and accent-ink on .focus-ring with accurate line numbers', () => {
  const valid = '.focus-ring:focus-visible, .focus-ring:has(input:focus-visible, textarea:focus-visible) { outline: 2px solid var(--color-accent-ink); }';
  assert.deepEqual(lintWebDesignCss(valid), []);

  const broken = [
    ':root { color-scheme: light; }',
    'body { margin: 0; }',
    '',
    '.focus-ring:focus-within { outline: 2px solid var(--color-link); }',
    '',
    'a:focus { outline: 2px solid var(--color-link); }',
  ].join('\n');
  const findings = lintWebDesignCss(broken);
  assert.ok(findings.length >= 4);
  const focusFindings = findings.filter((f) => f.message.startsWith('.focus-ring'));
  assert.ok(focusFindings.length >= 3);
  assert.ok(focusFindings.every((f) => f.line === 4));
  const globalOutline = findings.find((f) => f.message.includes('global focus outline'));
  assert.equal(globalOutline?.line, 4);
});
