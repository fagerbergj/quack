import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runInThisContext } from 'node:vm';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { build as viteBuild } from 'vite';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(WEB_ROOT, '..', '..');
const DIST_ASSETS_DIR = join(WEB_ROOT, 'dist', 'assets');
const VIRTUAL_ENTRY_ID = '\0quack-preview-entry.tsx';
const WRAP_CLASS = 'min-h-screen bg-canvas p-4 text-ink';
const REACT_MEMO = Symbol.for('react.memo');
const REACT_FORWARD_REF = Symbol.for('react.forward_ref');
const webRequire = createRequire(join(WEB_ROOT, 'package.json'));

class PreviewOptionError extends Error {}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const escapeTagContent = (text, tag) => {
  const escaped = text.replace(new RegExp(`</${tag}`, 'gi'), `<\\/${tag}`);
  return tag === 'script' ? escaped.replace(/<!--/g, '<\\!--') : escaped;
};

function serializeJsLiteral(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function parseProps(raw) {
  if (raw === undefined) return undefined;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new PreviewOptionError(`Invalid --props JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const isObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  const proto = isObject ? Object.getPrototypeOf(parsed) : undefined;
  if (!isObject || (proto !== Object.prototype && proto !== null)) {
    throw new PreviewOptionError('--props must be a JSON object (e.g. \'{"tone":"success"}\').');
  }
  return parsed;
}

function parseExportName(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new PreviewOptionError('--export must be a non-empty export name.');
  }
  return raw.trim();
}

function isRenderableTarget(target) {
  if (typeof target === 'function' || React.isValidElement(target)) return true;
  if (typeof target !== 'object' || target === null) return false;
  return target.$$typeof === REACT_MEMO || target.$$typeof === REACT_FORWARD_REF;
}

function inlineAssetUrls(css, assetsDir) {
  // Drop legacy .woff fallbacks; headless Chromium renders .woff2 natively.
  const withoutWoff = css.replace(/,\s*url\([^)]+\)\s*format\((['"]?)woff\1\)/gi, '');
  return withoutWoff.replace(/url\((['"]?)(?:\.\/|\/assets\/)([^)'"]+)\1\)/g, (_match, _q, file) => {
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
    mode: 'production',
    plugins: [tailwindcss()],
    build: {
      write: false,
      minify: true,
      assetsInlineLimit: (filePath) => filePath.endsWith('.woff2'),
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

function resolveTarget(mod, entryPath, exportName) {
  if (exportName) {
    const isDirectDefault = exportName === 'default' && isRenderableTarget(mod);
    const hasOwn = mod !== null && typeof mod === 'object' && Object.hasOwn(mod, exportName);
    const target = isDirectDefault ? mod : (hasOwn ? mod[exportName] : undefined);
    if (isRenderableTarget(target)) return target;
    throw new PreviewOptionError(`Preview entry "${entryPath}" does not export a React component or element named "${exportName}".`);
  }
  const target = isRenderableTarget(mod) ? mod : (mod?.default ?? mod?.Preview);
  if (isRenderableTarget(target)) return target;
  throw new PreviewOptionError(`Preview entry "${entryPath}" must export a React component or element as default (or Preview).`);
}

function resolveElement(mod, entryPath, { exportName, props, wrap } = {}) {
  const target = resolveTarget(mod, entryPath, exportName);
  const base = React.isValidElement(target)
    ? (props ? React.cloneElement(target, props) : target)
    : React.createElement(target, props ?? null);
  return wrap ? React.createElement('main', { className: WRAP_CLASS }, base) : base;
}

async function ssrEntry(entryAbs, hydrate = false, renderOpts = {}) {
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
  const element = resolveElement(mod.exports, entryAbs, renderOpts);
  return hydrate ? renderToString(element) : renderToStaticMarkup(element);
}

function buildVirtualClientSource(entryAbs, { exportName, props, wrap } = {}) {
  const entrySpec = JSON.stringify(entryAbs);
  const indexCssSpec = JSON.stringify(join(WEB_ROOT, 'src', 'index.css'));
  const targetExpr = exportName
    ? `Object.hasOwn(Mod, ${JSON.stringify(exportName)}) ? Mod[${JSON.stringify(exportName)}] : undefined`
    : `Mod.default ?? Mod.Preview`;
  const propsDecl = props ? `const props = ${serializeJsLiteral(props)};` : '';
  const baseExpr = props
    ? `React.isValidElement(target) ? React.cloneElement(target, props) : React.createElement(target, props)`
    : `React.isValidElement(target) ? target : React.createElement(target)`;
  const elExpr = wrap
    ? `React.createElement('main', { className: ${JSON.stringify(WRAP_CLASS)} }, ${baseExpr})`
    : baseExpr;
  return [
    `import ${indexCssSpec};`,
    `import React from 'react';`,
    `import { createRoot, hydrateRoot } from 'react-dom/client';`,
    `import * as Mod from ${entrySpec};`,
    `const target = ${targetExpr};`,
    propsDecl,
    `const el = ${elExpr};`,
    `const rootEl = document.getElementById('root');`,
    `if (rootEl) { if (rootEl.hasChildNodes()) hydrateRoot(rootEl, el); else createRoot(rootEl).render(el); }`,
  ].filter(Boolean).join('\n');
}

async function bundleHydratedClient(entryAbs, renderOpts = {}) {
  const virtualSource = buildVirtualClientSource(entryAbs, renderOpts);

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

  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  let result;
  try {
    result = await viteBuild({
      root: WEB_ROOT,
      configFile: false,
      logLevel: 'silent',
      mode: 'production',
      define: { 'process.env.NODE_ENV': '"production"' },
      plugins: [virtualPlugin, react(), tailwindcss()],
      build: {
        write: false,
        minify: true,
        cssCodeSplit: false,
        assetsInlineLimit: (filePath) => filePath.endsWith('.woff2'),
        rolldownOptions: {
          input: VIRTUAL_ENTRY_ID,
          output: { format: 'iife', codeSplitting: false },
        },
      },
    });
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }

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
  const candidates = [...new Set([baseCwd, REPO_ROOT, WEB_ROOT].map((base) => resolve(base, entry)))];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;
  throw new Error(`Preview entry file not found: ${entry} (checked ${candidates.join(', ')})`);
}

async function renderArtifacts(entryAbs, hydrate, compileCss, renderOpts) {
  if (!hydrate) {
    const [markup, css] = await Promise.all([ssrEntry(entryAbs, false, renderOpts), loadMallardCss(compileCss)]);
    return { markup, css, js: '' };
  }
  let markup = '';
  try {
    markup = await ssrEntry(entryAbs, true, renderOpts);
  } catch (err) {
    if (err instanceof PreviewOptionError) throw err;
    // Client-only fixtures that touch window/document during render fall back to empty mount root.
  }
  const { css, js } = await bundleHydratedClient(entryAbs, renderOpts);
  return { markup, css, js };
}

/** Renders a React TSX preview entry into a single self-contained HTML file with Mallard Tailwind CSS. */
export async function renderPreview(opts) {
  const baseCwd = opts.cwd ?? process.env.INIT_CWD ?? process.cwd();
  const entryAbs = resolveEntryPath(opts.entry, baseCwd);
  const outAbs = resolve(baseCwd, opts.out);
  const title = opts.title ?? 'Quack UI Preview';
  const renderOpts = {
    exportName: parseExportName(opts.exportName ?? opts.export),
    props: parseProps(opts.props),
    wrap: Boolean(opts.wrap),
  };
  const artifacts = await renderArtifacts(entryAbs, Boolean(opts.hydrate), Boolean(opts.compileCss), renderOpts);
  const html = buildHtmlDocument({ title, ...artifacts });
  await mkdir(dirname(outAbs), { recursive: true });
  await writeFile(outAbs, html, 'utf8');
  return { outPath: outAbs, bytes: Buffer.byteLength(html, 'utf8'), html };
}

function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      hydrate: { type: 'boolean', default: false },
      'compile-css': { type: 'boolean', default: false },
      wrap: { type: 'boolean', default: false },
      title: { type: 'string' },
      export: { type: 'string' },
      props: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return { help: true };
  return {
    help: false,
    entry: positionals[0],
    out: positionals[1],
    hydrate: values.hydrate,
    compileCss: values['compile-css'],
    wrap: values.wrap,
    title: values.title,
    exportName: values.export,
    props: values.props,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help || !parsed.entry || !parsed.out) {
    console.error(
      'Usage: render-preview.mjs <entry.tsx> <out.html> [--export <Name>] [--props <json>] [--wrap] [--hydrate] [--compile-css] [--title "Title"]',
    );
    process.exit(parsed.help ? 0 : 2);
  }
  const res = await renderPreview(parsed);
  console.log(`Rendered ${res.outPath} (${res.bytes} bytes${parsed.hydrate ? ', hydrated' : ', ssr'})`);
}
