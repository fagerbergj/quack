import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { buildModels, openSession, parseDeployment } from '@quack/session';
import { htmlToText, isPublicAddress, researchSessionExtensions } from '../src/index.ts';

const servers: Server[] = [];
const dirs: string[] = [];
after(async () => {
  servers.forEach((s) => s.close());
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

const ARTICLE_HTML = `<!doctype html>
<html lang="en">
<head>
  <title>SQLite WAL Mode Deep Dive</title>
  <style>.site-nav { display: flex; }</style>
  <script>window.__tracking = "secret-tracker";</script>
</head>
<body>
  <header class="site-header">
    <nav aria-label="Main">
      <a href="/">Home</a>
      <a href="/pricing">Pricing</a>
      <a href="/login">Sign In</a>
    </nav>
  </header>
  <div id="cookie-banner" class="cookie-consent" role="dialog">
    <p>We use cookies to personalize ads. Click Accept All to consent to tracking.</p>
    <button>Accept All</button>
  </div>
  <div class="layout">
    <aside class="sidebar">
      <h2>Trending Posts</h2>
      <ul><li><a href="/other-1">Unrelated Sidebar Item One</a></li><li><a href="/other-2">Unrelated Sidebar Item Two</a></li></ul>
    </aside>
    <main>
      <article>
        <h1>SQLite WAL Mode Deep Dive</h1>
        <p>Write-Ahead Logging changes how SQLite records transactions by appending modified pages to a separate log file instead of overwriting the main database file in place.</p>
        <h2>Checkpointing Behavior</h2>
        <p>Because readers and writers no longer block each other, concurrent read throughput rises dramatically under mixed workloads. Periodic checkpoints merge committed frames back into the primary database file.</p>
        <ul>
          <li>Readers observe a consistent snapshot through the WAL index.</li>
          <li>Writers append sequentially without fsyncing the main file on every commit.</li>
        </ul>
        <pre><code>PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;</code></pre>
      </article>
    </main>
  </div>
  <noscript>Please enable JavaScript to view comments.</noscript>
  <footer class="site-footer">
    <p>Copyright 2026 Example Publishing. Privacy Policy and Terms of Service.</p>
  </footer>
</body>
</html>`;

test('boilerplate-heavy article strips nav, header, footer, aside, cookie banner, scripts, and styles while preserving structure', () => {
  const text = htmlToText(ARTICLE_HTML, 'https://example.com/articles/sqlite-wal');

  assert.match(text, /^SQLite WAL Mode Deep Dive\n\n/);
  assert.match(text, /Write-Ahead Logging changes how SQLite records transactions/);
  assert.match(text, /Checkpointing Behavior/);
  assert.match(text, /Readers observe a consistent snapshot through the WAL index\./);
  assert.match(text, /Writers append sequentially without fsyncing/);
  assert.match(text, /PRAGMA journal_mode = WAL;\n {2}PRAGMA synchronous = NORMAL;/);

  for (const noise of [
    'Sign In',
    'Pricing',
    'Accept All',
    'personalize ads',
    'Trending Posts',
    'Unrelated Sidebar Item',
    'Copyright 2026 Example Publishing',
    'secret-tracker',
    '.site-nav',
    'enable JavaScript',
  ]) {
    assert.doesNotMatch(text, new RegExp(noise.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `should strip boilerplate: ${noise}`);
  }
});

test('table-heavy reference page falls back gracefully when Readability drops the table section', () => {
  const rows = Array.from({ length: 12 }, (_, i) =>
    `<tr><td>v${i + 1}.0</td><td>Supported</td><td>2025-0${(i % 9) + 1}-01</td><td>Long-term support branch ${i + 1} with backports</td></tr>`,
  ).join('\n');
  const html = `<!doctype html>
<html>
<head><title>Release Matrix</title></head>
<body>
  <div id="overview">
    <p>Supported versions and end-of-life dates for all active release branches, including security maintenance windows and upgrade paths.</p>
    <p>Always upgrade before the security maintenance window ends to continue receiving patches and compatibility fixes.</p>
  </div>
  <div id="matrix">
    <table>
      <thead><tr><th>Version</th><th>Status</th><th>Release</th><th>Notes</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
</body>
</html>`;

  const text = htmlToText(html, 'https://example.com/releases');
  assert.match(text, /^Release Matrix\n\n/);
  assert.match(text, /Supported versions and end-of-life dates/);
  assert.match(text, /Version Status Release Notes/);
  assert.match(text, /v1\.0 Supported 2025-01-01 Long-term support branch 1 with backports/);
  assert.match(text, /v12\.0 Supported 2025-03-01 Long-term support branch 12 with backports/);
});

test('short fragments, missing body tags, empty inputs, and entities preserve full content', () => {
  assert.equal(htmlToText(''), '');
  assert.equal(htmlToText('   \n\t  '), '');
  assert.equal(htmlToText('just plain text'), 'just plain text');
  assert.equal(htmlToText('<!DOCTYPE html><p>Hello &mdash; world</p>'), 'Hello \u2014 world');
  assert.equal(htmlToText('<html><p>No body tag</p></html>'), 'No body tag');
  assert.equal(htmlToText('<html><head><title>Only Title</title></head></html>'), 'Only Title');
  assert.equal(htmlToText('<script>var s = "<html>";</script><p>Hi</p>'), 'Hi');
  assert.equal(htmlToText('<table><tr><th>Key</th><th>Val</th></tr><tr><td>a</td><td>1</td></tr></table>'), 'Key Val\na 1');
});

test('malformed HTML strips script, style, svg, template, and noscript without leaking svg titles', () => {
  const html = `<html>
<head><title>Broken &amp; Messy</title><script>evil()</script><style>body{color:red}</style></head>
<body>
  <!-- hidden comment -->
  <p>First unclosed paragraph
  <p>Second <b>bold <i>nested</b></i> text
  <svg viewBox="0 0 10 10"><title>SVG Icon Title</title><path d="M0 0"/><text>svg-label</text></svg>
  <template><p>template-hidden</p></template>
  <noscript><p>noscript-hidden</p></noscript>
  <div>Trailing text`;

  const text = htmlToText(html, 'not a valid url');
  assert.match(text, /^Broken & Messy\n\n/);
  assert.match(text, /First unclosed paragraph/);
  assert.match(text, /Second bold nested text/);
  assert.match(text, /Trailing text/);
  for (const unwanted of ['evil()', 'color:red', 'hidden comment', 'SVG Icon Title', 'svg-label', 'template-hidden', 'noscript-hidden']) {
    assert.doesNotMatch(text, new RegExp(unwanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('web_fetch passes the fetched URL to htmlToText and extracts clean article text', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/article') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(ARTICLE_HTML);
      return;
    }
    res.writeHead(404).end('missing');
  }).listen(0);
  servers.push(server);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const seen: string[] = [];
  const faux = fauxProvider({ models: [{ id: 'worker' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('web_fetch', { urls: [`${base}/article`] } as never), { stopReason: 'toolUse' }),
    (ctx) => {
      seen.push(JSON.stringify(ctx.messages.at(-1)));
      return fauxAssistantMessage('Done.');
    },
  ]);
  const models = buildModels(parseDeployment({ defaultModel: 'unused/m', providers: { unused: { baseUrl: 'http://127.0.0.1:1/v1', models: { m: { contextWindow: 8192, maxTokens: 1024 } } } } }));
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const dir = await mkdtemp(join(tmpdir(), 'quack-research-html-'));
  dirs.push(dir);
  const loopbackOk = (ip: string) => ip === '127.0.0.1' || isPublicAddress(ip);
  const session = await openSession({
    dir,
    models,
    agent: { model: { provider: m.provider, modelId: m.id }, extensions: [CodingTools, ...researchSessionExtensions({ report: false }, { isPublic: loopbackOk })] },
  });
  try {
    const done = await session.submit('Fetch the article.', 'r-html', true);
    assert.equal(done.status === 'done' && done.answer, 'Done.');
    const fetched = JSON.parse(seen[0]).content[0].text as string;
    assert.match(fetched, /\[s1\] http:\/\/127\.0\.0\.1:\d+\/article\n\nSQLite WAL Mode Deep Dive\n\n/);
    assert.match(fetched, /Write-Ahead Logging changes how SQLite records transactions/);
    assert.doesNotMatch(fetched, /Unrelated Sidebar Item/);
    assert.doesNotMatch(fetched, /Accept All/);
  } finally {
    await session.close();
  }
});
