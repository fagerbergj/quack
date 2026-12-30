import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const WEB_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SCRIPT = join(WEB_ROOT, 'scripts', 'render-preview.mjs');
const UI_INDEX = join(WEB_ROOT, 'src', 'ui', 'index.ts');
const MAX_BROWSER_HTML_BYTES = 1536 * 1024;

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

  it('supports --hydrate to inline the interactive client bundle within the 1.5 MB browser screenshot limit', async () => {
    const { dir, entry } = makeFixtureDir();
    const out = join(dir, 'artifacts', 'hydrated.html');

    await execFileAsync(process.execPath, [SCRIPT, entry, out, '--hydrate', '--title', 'Hydrated Preview'], { cwd: dir });
    const html = readFileSync(out, 'utf8');
    const head = html.slice(0, html.indexOf('</head>'));

    expect(html).toContain('<title>Hydrated Preview</title>');
    expect(html).toContain('Mallard Preview');
    expect(html).toContain('--color-canvas');
    expect(html).toContain('<script>');
    expect(head).not.toMatch(/<script[^>]+src=/i);
    expect(head).not.toMatch(/<link[^>]+stylesheet/i);
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(MAX_BROWSER_HTML_BYTES);
  });
});
