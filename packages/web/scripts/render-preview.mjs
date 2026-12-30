import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInThisContext } from 'node:vm';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { build as viteBuild } from 'vite';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(SCRIPT_DIR, '..');
const DIST_ASSETS_DIR = join(WEB_ROOT, 'dist', 'assets');
const VIRTUAL_ENTRY_ID = '\0quack-preview-entry.tsx';
const webRequire = createRequire(join(WEB_ROOT, 'package.json'));

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const escapeTagContent = (text, tag) => text.replace(new RegExp(`</${tag}`, 'gi'), `<\\/${tag}`);

function inlineAssetUrls(css, assetsDir) {
  return css.replace(/url\((['"]?)\.\/([^)'"]+)\1\)/g, (_match, _q, file) => {
    const clean = file.split(/[?#]/, 1)[0];
    if (!clean.endsWith('.woff2')) return 'url(data:application/octet-stream;base64,)';
    const full = assetsDir ? join(assetsDir, clean) : '';
    if (!full || !existsSync(full)) return 'url(data:application/octet-stream;base64,)';
    return `url(data:font/woff2;base64,${readFileSync(full).toString('base64')})`;
  });
}

async function compileMallardCss() {
  const result = await viteBuild({
    root: WEB_ROOT,
    configFile: false,
    logLevel: 'silent',
    plugins: [tailwindcss()],
    build: {
      write: false,
      minify: true,
      assetsInlineLimit: 100_000,
      rolldownOptions: { input: join(WEB_ROOT, 'src', 'index.css') },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const cssParts = [];
  for (const out of outputs) {
    if (!('output' in out)) continue;
    for (const item of out.output) {
      if (item.type === 'asset' && item.fileName.endsWith('.css')) cssParts.push(String(item.source));
    }
  }
  return inlineAssetUrls(cssParts.join('\n'), '');
}

async function loadMallardCss(compileCss = false) {
  if (!compileCss && existsSync(DIST_ASSETS_DIR)) {
    const files = readdirSync(DIST_ASSETS_DIR)
      .filter((f) => f.endsWith('.css'))
      .sort((a, b) => (a.startsWith('index-') ? -1 : b.startsWith('index-') ? 1 : a.localeCompare(b)));
    if (files.length > 0) {
      const combined = files.map((f) => readFileSync(join(DIST_ASSETS_DIR, f), 'utf8')).join('\n');
      return inlineAssetUrls(combined, DIST_ASSETS_DIR);
    }
  }
  return compileMallardCss();
}

function resolveElement(mod, entryPath) {
  const target = typeof mod === 'function' || React.isValidElement(mod) ? mod : (mod?.default ?? mod?.Preview);
  if (React.isValidElement(target)) return target;
  if (typeof target === 'function') return React.createElement(target);
  throw new Error(`Preview entry "${entryPath}" must export a React component or element as default (or Preview).`);
}

async function ssrEntry(entryAbs, hydrate = false) {
  const cssStubPlugin = {
    name: 'quack-preview-ssr-css-stub',
    load(id) {
      return /\.css(?:\?.*)?$/.test(id) ? '' : undefined;
    },
  };
  const result = await viteBuild({
    root: WEB_ROOT,
    configFile: false,
    logLevel: 'silent',
    plugins: [cssStubPlugin, react()],
    build: {
      ssr: entryAbs,
      write: false,
      minify: false,
      rolldownOptions: {
        external: (id) => !id.startsWith('.') && !id.startsWith('/') && !id.startsWith('\0'),
        output: { format: 'cjs', codeSplitting: false },
      },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const chunk = outputs.flatMap((o) => ('output' in o ? o.output : [])).find((i) => i.type === 'chunk');
  if (!chunk) throw new Error(`Failed to compile preview entry "${entryAbs}"`);
  const mod = { exports: {} };
  const wrapper = `(function(require, module, exports, __filename, __dirname) {\n${chunk.code}\n})`;
  const fn = runInThisContext(wrapper, { filename: entryAbs });
  fn(webRequire, mod, mod.exports, entryAbs, dirname(entryAbs));
  const element = resolveElement(mod.exports, entryAbs);
  return hydrate ? renderToString(element) : renderToStaticMarkup(element);
}

async function bundleHydratedClient(entryAbs) {
  const entrySpec = JSON.stringify(entryAbs);
  const indexCssSpec = JSON.stringify(join(WEB_ROOT, 'src', 'index.css'));
  const virtualSource = [
    `import ${indexCssSpec};`,
    `import React from 'react';`,
    `import { createRoot, hydrateRoot } from 'react-dom/client';`,
    `import * as Mod from ${entrySpec};`,
    `const target = Mod.default ?? Mod.Preview;`,
    `const el = React.isValidElement(target) ? target : React.createElement(target);`,
    `const rootEl = document.getElementById('root');`,
    `if (rootEl) { if (rootEl.hasChildNodes()) hydrateRoot(rootEl, el); else createRoot(rootEl).render(el); }`,
  ].join('\n');

  const anchor = join(WEB_ROOT, 'src', 'main.tsx');
  const virtualPlugin = {
    name: 'quack-preview-virtual-entry',
    resolveId(id, importer) {
      if (id === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_ID;
      if (importer && !id.startsWith('.') && !id.startsWith('/') && !id.startsWith('\0')) {
        return this.resolve(id, anchor, { skipSelf: true });
      }
      return undefined;
    },
    load(id) {
      return id === VIRTUAL_ENTRY_ID ? virtualSource : undefined;
    },
  };

  const result = await viteBuild({
    root: WEB_ROOT,
    configFile: false,
    logLevel: 'silent',
    plugins: [virtualPlugin, react(), tailwindcss()],
    build: {
      write: false,
      minify: true,
      cssCodeSplit: false,
      assetsInlineLimit: 100_000,
      rolldownOptions: {
        input: VIRTUAL_ENTRY_ID,
        output: { format: 'iife', codeSplitting: false },
      },
    },
  });

  const outputs = Array.isArray(result) ? result : [result];
  const cssParts = [];
  const jsParts = [];
  for (const out of outputs) {
    if (!('output' in out)) continue;
    for (const item of out.output) {
      if (item.type === 'asset' && item.fileName.endsWith('.css')) cssParts.push(String(item.source));
      else if (item.type === 'chunk') jsParts.push(item.code);
    }
  }
  return { css: inlineAssetUrls(cssParts.join('\n'), ''), js: jsParts.join('\n') };
}

function buildHtmlDocument({ title, css, markup, js }) {
  const scriptBlock = js ? `\n    <script>${escapeTagContent(js, 'script')}</script>` : '';
  return [
    '<!doctype html>',
    '<html lang="en">',
    '  <head>',
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `    <title>${escapeHtml(title)}</title>`,
    `    <style>${escapeTagContent(css, 'style')}</style>`,
    '  </head>',
    '  <body>',
    `    <div id="root">${markup}</div>${scriptBlock}`,
    '  </body>',
    '</html>',
    '',
  ].join('\n');
}

function resolveEntryPath(entry, baseCwd) {
  const fromCwd = resolve(baseCwd, entry);
  if (existsSync(fromCwd)) return fromCwd;
  const fromWeb = resolve(WEB_ROOT, entry);
  if (existsSync(fromWeb)) return fromWeb;
  throw new Error(`Preview entry file not found: ${entry} (checked ${fromCwd} and ${fromWeb})`);
}

async function renderArtifacts(entryAbs, hydrate, compileCss) {
  if (!hydrate) {
    const [markup, css] = await Promise.all([ssrEntry(entryAbs, false), loadMallardCss(compileCss)]);
    return { markup, css, js: '' };
  }
  let markup = '';
  try {
    markup = await ssrEntry(entryAbs, true);
  } catch {
    // Client-only fixtures that touch window/document during render fall back to empty mount root.
  }
  const { css, js } = await bundleHydratedClient(entryAbs);
  return { markup, css, js };
}

/** Renders a React TSX preview entry into a single self-contained HTML file with Mallard Tailwind CSS. */
export async function renderPreview(opts) {
  const baseCwd = opts.cwd ?? process.env.INIT_CWD ?? process.cwd();
  const entryAbs = resolveEntryPath(opts.entry, baseCwd);
  const outAbs = resolve(baseCwd, opts.out);
  const title = opts.title ?? 'Quack UI Preview';
  const artifacts = await renderArtifacts(entryAbs, Boolean(opts.hydrate), Boolean(opts.compileCss));
  const html = buildHtmlDocument({ title, ...artifacts });
  await mkdir(dirname(outAbs), { recursive: true });
  await writeFile(outAbs, html, 'utf8');
  return { outPath: outAbs, bytes: Buffer.byteLength(html, 'utf8'), html };
}

function parseCliArgs(argv) {
  const positional = [];
  let hydrate = false;
  let compileCss = false;
  let title;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--hydrate') hydrate = true;
    else if (arg === '--compile-css') compileCss = true;
    else if (arg === '--title' && argv[i + 1]) title = argv[++i];
    else if (arg.startsWith('--title=')) title = arg.slice('--title='.length);
    else if (arg === '-h' || arg === '--help') return { help: true };
    else if (arg.startsWith('-')) throw new Error(`Unknown flag: ${arg}`);
    else positional.push(arg);
  }
  return { help: false, entry: positional[0], out: positional[1], hydrate, compileCss, title };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help || !parsed.entry || !parsed.out) {
    console.error('Usage: render-preview.mjs <entry.tsx> <out.html> [--hydrate] [--compile-css] [--title "Title"]');
    process.exit(parsed.help ? 0 : 2);
  }
  const res = await renderPreview(parsed);
  console.log(`Rendered ${res.outPath} (${res.bytes} bytes${parsed.hydrate ? ', hydrated' : ', ssr'})`);
}
