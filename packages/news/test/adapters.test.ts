import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchSourceCandidates, parseFeedXml, validatePublicHttpsUrl } from '../src/index.ts';

function fakeFetch(routes: Record<string, { status?: number; body: string | object; headers?: Record<string, string> }>): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const hit = routes[url];
    if (!hit) return new Response('not found', { status: 404 });
    const body = typeof hit.body === 'string' ? hit.body : JSON.stringify(hit.body);
    const headers = { 'content-type': typeof hit.body === 'string' ? 'application/xml' : 'application/json', ...hit.headers };
    // Verify optional bearer token forwarding when requested.
    if (hit.headers?.['x-expect-auth']) {
      const got = new Headers(init?.headers).get('authorization');
      assert.equal(got, hit.headers['x-expect-auth']);
    }
    return new Response(body, { status: hit.status ?? 200, headers });
  };
}

test('validatePublicHttpsUrl rejects non-HTTPS, credentials, localhost, and private/loopback IPs', () => {
  assert.equal(validatePublicHttpsUrl('https://example.com/feed.xml', 'url'), undefined);
  assert.equal(validatePublicHttpsUrl('http://example.com/feed.xml', 'url')?.code, 'source_url_not_https');
  assert.equal(validatePublicHttpsUrl('https://user:pass@example.com/feed.xml', 'url')?.code, 'source_credentials_forbidden');
  assert.equal(validatePublicHttpsUrl('https://localhost/feed.xml', 'url')?.code, 'source_url_private');
  assert.equal(validatePublicHttpsUrl('https://127.0.0.1/feed.xml', 'url')?.code, 'source_url_private');
  assert.equal(validatePublicHttpsUrl('https://10.0.0.5/feed.xml', 'url')?.code, 'source_url_private');
  assert.equal(validatePublicHttpsUrl('https://192.168.1.10/feed.xml', 'url')?.code, 'source_url_private');
  assert.equal(validatePublicHttpsUrl('https://169.254.169.254/latest', 'url')?.code, 'source_url_private');
  assert.equal(validatePublicHttpsUrl('https://[::1]/feed.xml', 'url')?.code, 'source_url_private');
  assert.equal(validatePublicHttpsUrl('https://service.internal/feed.xml', 'url')?.code, 'source_url_private');
});

test('parseFeedXml parses RSS 2.0 and Atom XML including CDATA and HTML entities', () => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item>
      <guid>g1</guid>
      <title><![CDATA[Engine &amp; Tools 1.0]]></title>
      <link>https://example.com/posts/1</link>
      <description>&lt;p&gt;Faster &amp; leaner.&lt;/p&gt;</description>
      <author>Ada</author>
      <pubDate>Thu, 24 Dec 2026 07:00:00 GMT</pubDate>
    </item>
  </channel></rss>`;
  const rItems = parseFeedXml(rss);
  assert.equal(rItems.length, 1);
  assert.equal(rItems[0]!.title, 'Engine & Tools 1.0');
  assert.equal(rItems[0]!.summary, 'Faster & leaner.');
  assert.equal(rItems[0]!.publishedAt, '2026-12-24T07:00:00.000Z');

  const atom = `<feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <id>tag:example.com,2026:e1</id>
      <title>Atom Release</title>
      <link rel="alternate" href="https://example.com/e1"/>
      <summary>Details here</summary>
      <author><name>Grace</name></author>
      <updated>2026-12-24T06:00:00Z</updated>
    </entry>
  </feed>`;
  const aItems = parseFeedXml(atom);
  assert.equal(aItems.length, 1);
  assert.equal(aItems[0]!.url, 'https://example.com/e1');
  assert.equal(aItems[0]!.author, 'Grace');
});

test('huggingface adapter filters by fileExtension via siblings and /tree/main fallback', async () => {
  const fetch = fakeFetch({
    'https://huggingface.co/api/models?sort=lastModified&direction=-1&limit=50&full=true&search=chat': {
      body: [
        { id: 'org/model-a', author: 'org', lastModified: '2026-12-24T06:00:00Z', downloads: 120, likes: 9, siblings: [{ rfilename: 'chat-q4.rad' }, { rfilename: 'README.md' }] },
        { id: 'org/model-b', author: 'org', lastModified: '2026-12-24T05:00:00Z', downloads: 50, likes: 2 },
        { id: 'org/model-c', author: 'org', lastModified: '2026-12-24T04:00:00Z', siblings: [{ rfilename: 'weights.safetensors' }] },
      ],
      headers: { 'x-expect-auth': 'Bearer hf_secret' },
    },
    'https://huggingface.co/api/models/org/model-b/tree/main': {
      body: [{ path: 'small-q8.rad' }],
    },
  });
  const items = await fetchSourceCandidates('huggingface', { search: 'chat', fileExtension: '.rad' }, { fetch, hfToken: 'hf_secret' });
  assert.equal(items.length, 2);
  assert.equal(items[0]!.title, 'org/model-a (chat-q4.rad)');
  assert.equal(items[1]!.title, 'org/model-b (small-q8.rad)');
});

test('git_releases adapter supports Codeberg and GitHub with tagPattern and prerelease filtering', async () => {
  const fetch = fakeFetch({
    'https://codeberg.org/api/v1/repos/acme/engine/releases?per_page=20&limit=20': {
      body: [
        { id: 10, tag_name: 'v2.4.1', name: 'Engine 2.4.1', body: 'Added LoRA support.', html_url: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1', prerelease: false, published_at: '2026-12-24T06:30:00Z' },
        { id: 11, tag_name: 'v2.5.0-rc1', name: 'RC1', prerelease: true, published_at: '2026-12-24T07:00:00Z' },
      ],
    },
    'https://api.github.com/repos/octo/app/releases?per_page=10&limit=10': {
      body: [{ id: 1, tag_name: 'v1.8.0', name: 'v1.8.0', body: 'Offline sync.', html_url: 'https://github.com/octo/app/releases/tag/v1.8.0', published_at: '2026-12-24T05:00:00Z' }],
      headers: { 'x-expect-auth': 'Bearer gh_secret' },
    },
  });
  const cb = await fetchSourceCandidates('git_releases', { provider: 'codeberg', owner: 'acme', repo: 'engine', tagPattern: 'v2.*' }, { fetch });
  assert.equal(cb.length, 1);
  assert.equal(cb[0]!.version, 'v2.4.1');

  const gh = await fetchSourceCandidates('git_releases', { provider: 'github', owner: 'octo', repo: 'app', limit: 10 }, { fetch, githubToken: 'gh_secret' });
  assert.equal(gh.length, 1);
  assert.equal(gh[0]!.version, 'v1.8.0');
});

test('docker_tags adapter supports Docker Hub digest-change keys and tagPattern', async () => {
  const fetch = fakeFetch({
    'https://hub.docker.com/v2/repositories/acme/engine/tags?page_size=20&ordering=last_updated': {
      body: {
        results: [
          { name: '2.4.1', digest: 'sha256:abcdef0123456789ffff', last_updated: '2026-12-24T06:35:00Z', full_size: 209715200 },
          { name: 'nightly', digest: 'sha256:1111222233334444', last_updated: '2026-12-24T06:00:00Z' },
        ],
      },
    },
  });
  const items = await fetchSourceCandidates(
    'docker_tags',
    { registry: 'docker_hub', repository: 'acme/engine', tagPattern: '2.*', includeDigestChanges: true },
    { fetch },
  );
  assert.equal(items.length, 1);
  assert.equal(items[0]!.version, '2.4.1');
  assert.match(items[0]!.sourceItemId, /acme\/engine:2\.4\.1@sha256:abcdef012345/);
});

test('safeFetch follows multi-hop public HTTPS redirects, rejects private redirect hops, and classifies non-public DNS errors', async () => {
  const rss = '<rss><channel><item><guid>r1</guid><title>Redirected</title><link>https://example.com/r1</link></item></channel></rss>';
  const fetch = fakeFetch({
    'https://example.com/hop1': { status: 302, body: '', headers: { location: 'https://cdn.example.com/hop2' } },
    'https://cdn.example.com/hop2': { status: 301, body: '', headers: { location: 'https://cdn.example.com/final.xml' } },
    'https://cdn.example.com/final.xml': { body: rss },
    'https://example.com/evil': { status: 302, body: '', headers: { location: 'https://169.254.169.254/latest/meta-data/' } },
  });
  const ok = await fetchSourceCandidates('rss', { url: 'https://example.com/hop1' }, { fetch });
  assert.equal(ok.length, 1);
  assert.equal(ok[0]!.title, 'Redirected');

  await assert.rejects(
    () => fetchSourceCandidates('rss', { url: 'https://example.com/evil' }, { fetch }),
    (err: { code?: string }) => err.code === 'redirect_blocked',
  );

  const dnsPrivateFetch: typeof fetch = async () => {
    throw new Error('evil.example resolves to a non-public address (169.254.169.254)');
  };
  await assert.rejects(
    () => fetchSourceCandidates('rss', { url: 'https://evil.example/feed.xml' }, { fetch: dnsPrivateFetch }),
    (err: { code?: string }) => err.code === 'source_url_private',
  );
});

test('huggingface adapter branches on queryType collections and authors', async () => {
  const fetch = fakeFetch({
    'https://huggingface.co/api/collections?limit=50&owner=acme&q=local': {
      body: [{ slug: 'acme/local-models-123', title: 'Local Models', description: 'Curated weights', lastUpdated: '2026-12-24T06:00:00Z', owner: { name: 'acme' }, items: [{ id: 'a' }] }],
    },
    'https://huggingface.co/api/models?sort=lastModified&direction=-1&limit=50&full=true&author=studio-org': {
      body: [{ id: 'studio-org/small-chat', author: 'studio-org', lastModified: '2026-12-24T06:15:00Z' }],
    },
  });
  const cols = await fetchSourceCandidates('huggingface', { queryType: 'collections', author: 'acme', search: 'local' }, { fetch });
  assert.equal(cols.length, 1);
  assert.equal(cols[0]!.url, 'https://huggingface.co/collections/acme/local-models-123');

  const byAuthor = await fetchSourceCandidates('huggingface', { queryType: 'authors', search: 'studio-org' }, { fetch });
  assert.equal(byAuthor.length, 1);
  assert.equal(byAuthor[0]!.title, 'studio-org/small-chat');
});
