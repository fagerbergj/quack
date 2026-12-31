import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const WEB_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SCRIPT = join(WEB_ROOT, 'scripts', 'render-preview.mjs');
const UI_INDEX = join(WEB_ROOT, 'src', 'ui', 'index.ts');
const MAX_BROWSER_HTML_BYTES = 6 * 1024 * 1024;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixtureDir(): { dir: string; entry: string } {
  const dir = mkdtempSync(join(tmpdir(), 'quack-preview-test-'));
  tempDirs.push(dir);
  const entry = join(dir, 'fixture.tsx');
  writeFileSync(
    entry,
    [
      `import { useState } from 'react';`,
      `import { Badge, Button, Card, PageHeader } from ${JSON.stringify(UI_INDEX)};`,
      `export default function PreviewFixture() {`,
      `  const [count, setCount] = useState(0);`,
      `  return (`,
      `    <main className="min-h-screen bg-canvas p-6 text-ink">`,
      `      <PageHeader title="Mallard Preview" lead="Self-contained screenshot fixture" />`,
      `      <Card className="mt-4 p-5">`,
      `        <Badge tone="success">Connected</Badge>`,
      `        <Button variant="primary" onClick={() => setCount((n) => n + 1)}>Clicks: {count}</Button>`,
      `      </Card>`,
      `    </main>`,
      `  );`,
      `}`,
    ].join('\n'),
  );
  return { dir, entry };
}

describe('render-preview.mjs', () => {
  it('renders a self-contained SSR HTML file with Mallard Tailwind CSS and no external links', async () => {
    const { dir, entry } = makeFixtureDir();
    const out = join(dir, 'artifacts', 'preview.html');

    await execFileAsync(process.execPath, [SCRIPT, entry, out, '--title', 'SSR Preview'], { cwd: dir });
    const html = readFileSync(out, 'utf8');

    expect(html).toContain('<!doctype html>');
    expect(html).toContain('<title>SSR Preview</title>');
    expect(html).toContain('Mallard Preview');
    expect(html).toContain('Connected');
    expect(html).toContain('Clicks: 0');
    expect(html).toContain('--color-canvas');
    expect(html).toContain('--color-accent');
    expect(html).not.toContain('<script');
    expect(html).not.toMatch(/<link[^>]+stylesheet/i);
    expect(html).not.toMatch(/url\((['"]?)\.\/[^)]+\)/);
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(MAX_BROWSER_HTML_BYTES);
  });

  it('compiles Mallard Tailwind CSS on the fly when dist/assets is absent (--compile-css fallback)', async () => {
    const { dir, entry } = makeFixtureDir();
    const out = join(dir, 'artifacts', 'compiled-css.html');

    await execFileAsync(process.execPath, [SCRIPT, entry, out, '--compile-css', '--title', 'Fresh Checkout'], { cwd: dir });
    const html = readFileSync(out, 'utf8');

    expect(html).toContain('<title>Fresh Checkout</title>');
    expect(html).toContain('Mallard Preview');
    expect(html).toContain('--color-canvas');
    expect(html).toContain('--color-accent');
    expect(html).not.toContain('<script');
    expect(html).not.toMatch(/url\((['"]?)\.\/[^)]+\)/);
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(MAX_BROWSER_HTML_BYTES);
  });

  it('supports --hydrate to inline the interactive client bundle in production mode without legacy .woff bloat', async () => {
    const { dir, entry } = makeFixtureDir();
    const out = join(dir, 'artifacts', 'hydrated.html');

    await execFileAsync(process.execPath, [SCRIPT, entry, out, '--hydrate', '--title', 'Hydrated Preview'], {
      cwd: dir,
      env: { ...process.env, NODE_ENV: 'development' },
    });
    const html = readFileSync(out, 'utf8');
    const head = html.slice(0, html.indexOf('</head>'));

    expect(html).toContain('<title>Hydrated Preview</title>');
    expect(html).toContain('Mallard Preview');
    expect(html).toContain('--color-canvas');
    expect(html).toContain('data:font/woff2;base64,');
    expect(html).not.toContain('data:font/woff;base64,');
    expect(html).not.toMatch(/url\((['"]?)\/assets\//);
    expect(html).toContain('<script>');
    expect(head).not.toMatch(/<script[^>]+src=/i);
    expect(head).not.toMatch(/<link[^>]+stylesheet/i);
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(500 * 1024);
  });

  it('supports --export, --props, and --wrap on a named component export in SSR mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quack-preview-direct-'));
    tempDirs.push(dir);
    const out = join(dir, 'artifacts', 'badge.html');
    const badgePath = join(WEB_ROOT, 'src', 'ui', 'Badge.tsx');
    const props = JSON.stringify({ tone: 'success', children: 'Checks passed' });

    await execFileAsync(
      process.execPath,
      [SCRIPT, badgePath, out, '--export', 'Badge', '--props', props, '--wrap'],
      { cwd: dir },
    );
    const html = readFileSync(out, 'utf8');

    expect(html).toContain('<main class="min-h-screen bg-canvas p-4 text-ink">');
    expect(html).toContain('Checks passed');
    expect(html).toContain('bg-success-bg');
    expect(html).not.toContain('<script');
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(MAX_BROWSER_HTML_BYTES);
  });

  it('supports --export=, --props=, and --wrap in --hydrate mode with safe script escaping', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quack-preview-hydrate-props-'));
    tempDirs.push(dir);
    const out = join(dir, 'artifacts', 'badge-hydrated.html');
    const badgePath = join(WEB_ROOT, 'src', 'ui', 'Badge.tsx');
    const hostile = '<!--<script>alert(1)</script>';
    const props = JSON.stringify({ tone: 'warning', children: hostile });

    await execFileAsync(
      process.execPath,
      [SCRIPT, badgePath, out, `--export=Badge`, `--props=${props}`, '--wrap', '--hydrate'],
      { cwd: dir },
    );
    const html = readFileSync(out, 'utf8');
    const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/i);

    expect(html).toContain('<main class="min-h-screen bg-canvas p-4 text-ink">');
    expect(html).toContain('&lt;!--&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html.match(/<\/script>/gi)?.length).toBe(1);
    expect(scriptMatch?.[1]).toContain('min-h-screen bg-canvas p-4 text-ink');
    expect(scriptMatch?.[1]).toContain('warning');
    expect(scriptMatch?.[1]).not.toMatch(/<\/script/i);
    expect(scriptMatch?.[1]).not.toContain('<!--');
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(MAX_BROWSER_HTML_BYTES);
  });

  it('resolves relative entry and output paths from INIT_CWD when invoked from a parent workspace', async () => {
    const parentDir = mkdtempSync(join(tmpdir(), 'quack-preview-workspace-'));
    tempDirs.push(parentDir);
    const relEntry = join('artifacts', 'review-preview.tsx');
    const relOut = join('artifacts', 'review-preview.html');
    const absEntry = join(parentDir, relEntry);
    const absOut = join(parentDir, relOut);
    mkdirSync(join(parentDir, 'artifacts'), { recursive: true });
    writeFileSync(
      absEntry,
      [
        `import { Badge } from ${JSON.stringify(UI_INDEX)};`,
        `export function ReviewPreview() { return <Badge tone="info">From workspace</Badge>; }`,
      ].join('\n'),
    );

    await execFileAsync(
      process.execPath,
      [SCRIPT, relEntry, relOut, '--export', 'ReviewPreview', '--wrap'],
      { cwd: WEB_ROOT, env: { ...process.env, INIT_CWD: parentDir } },
    );
    const html = readFileSync(absOut, 'utf8');

    expect(html).toContain('<main class="min-h-screen bg-canvas p-4 text-ink">');
    expect(html).toContain('From workspace');
  });

  it('rejects invalid or non-object --props and unknown --export names clearly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quack-preview-errors-'));
    tempDirs.push(dir);
    const out = join(dir, 'out.html');
    const badgePath = join(WEB_ROOT, 'src', 'ui', 'Badge.tsx');

    await expect(
      execFileAsync(process.execPath, [SCRIPT, badgePath, out, '--export', 'Badge', '--props', '{invalid'], { cwd: dir }),
    ).rejects.toThrow(/Invalid --props JSON/);

    await expect(
      execFileAsync(process.execPath, [SCRIPT, badgePath, out, '--export', 'Badge', '--props', '[1,2,3]'], { cwd: dir }),
    ).rejects.toThrow(/--props must be a JSON object/);

    await expect(
      execFileAsync(process.execPath, [SCRIPT, badgePath, out, '--export', 'Badge', '--props', 'null'], { cwd: dir }),
    ).rejects.toThrow(/--props must be a JSON object/);

    await expect(
      execFileAsync(process.execPath, [SCRIPT, badgePath, out, '--export', 'DoesNotExist'], { cwd: dir }),
    ).rejects.toThrow(/DoesNotExist/);

    await expect(
      execFileAsync(process.execPath, [SCRIPT, badgePath, out, '--export', 'DoesNotExist', '--hydrate'], { cwd: dir }),
    ).rejects.toThrow(/DoesNotExist/);
  });

  it('supports React.memo, React.forwardRef, and --export default in SSR and --hydrate modes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quack-preview-exotic-'));
    tempDirs.push(dir);
    const entry = join(dir, 'exotic.tsx');
    writeFileSync(
      entry,
      [
        `import { forwardRef, memo } from 'react';`,
        `import { Badge } from ${JSON.stringify(UI_INDEX)};`,
        `export const MemoBadge = memo(function MemoBadge({ label = 'Memoized' }: { label?: string }) {`,
        `  return <Badge tone="info">{label}</Badge>;`,
        `});`,
        `export const ForwardBadge = forwardRef<HTMLDivElement, { label?: string }>(function ForwardBadge({ label = 'Forwarded' }, ref) {`,
        `  return <div ref={ref}><Badge tone="success">{label}</Badge></div>;`,
        `});`,
        `export default function DefaultBadge({ label = 'Default Export' }: { label?: string }) {`,
        `  return <Badge tone="warning">{label}</Badge>;`,
        `}`,
      ].join('\n'),
    );

    const cases = [
      { exportName: 'MemoBadge', label: 'Memo Props', out: 'memo' },
      { exportName: 'ForwardBadge', label: 'Forward Props', out: 'forward' },
      { exportName: 'default', label: 'Default Props', out: 'default' },
    ];

    await Promise.all(
      cases.flatMap(({ exportName, label, out }) => {
        const props = JSON.stringify({ label });
        const ssrOut = join(dir, 'artifacts', `${out}-ssr.html`);
        const hydrateOut = join(dir, 'artifacts', `${out}-hydrate.html`);
        return [
          execFileAsync(process.execPath, [SCRIPT, entry, ssrOut, '--export', exportName, '--props', props], { cwd: dir }).then(() => {
            const html = readFileSync(ssrOut, 'utf8');
            expect(html).toContain(label);
            expect(html).not.toContain('<script');
            expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(MAX_BROWSER_HTML_BYTES);
          }),
          execFileAsync(process.execPath, [SCRIPT, entry, hydrateOut, '--export', exportName, '--props', props, '--hydrate'], { cwd: dir }).then(() => {
            const html = readFileSync(hydrateOut, 'utf8');
            expect(html).toContain(label);
            expect(html).toContain('<script>');
            expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(MAX_BROWSER_HTML_BYTES);
          }),
        ];
      }),
    );
  });
});
