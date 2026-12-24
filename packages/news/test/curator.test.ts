import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLlmCurator, heuristicCurate, mergeCandidateGroups } from '../src/index.ts';
import type { InterestProfile, Mute, StagedCandidate } from '../src/types.ts';

const PROFILE: InterestProfile = {
  id: 'prof_1',
  interests: ['Prioritize engine releases with changelogs'],
  exclusions: ['sponsored roundups'],
  categories: [
    { id: 'releases', name: 'Releases', guidance: 'Engine and tool releases', enabled: true },
    { id: 'reading', name: 'Reading', guidance: 'Essays and articles', enabled: true },
  ],
  updatedAt: '2026-12-24T00:00:00Z',
};

const CANDIDATES: StagedCandidate[] = [
  {
    id: 'c1',
    sourceId: 'src_cb',
    sourceKind: 'git_releases',
    sourceName: 'Engine releases',
    sourceItemId: 'codeberg:acme/engine:release:10',
    dedupeKey: 'k1',
    title: 'engine v2.4.1 — Faster runtime',
    url: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1',
    canonicalUrl: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1',
    summary: 'Changelog with performance improvements.',
    author: 'acme',
    version: 'v2.4.1',
    publishedAt: '2026-12-24T06:30:00Z',
    discoveredAt: '2026-12-24T07:00:00Z',
  },
  {
    id: 'c2',
    sourceId: 'src_dh',
    sourceKind: 'docker_tags',
    sourceName: 'Engine Docker images',
    sourceItemId: 'acme/engine:2.4.1@sha256:abc',
    dedupeKey: 'k2',
    title: 'acme/engine:2.4.1',
    url: 'https://hub.docker.com/r/acme/engine/tags?name=2.4.1',
    canonicalUrl: 'https://hub.docker.com/r/acme/engine/tags?name=2.4.1',
    summary: 'Digest sha256:abc',
    author: 'acme',
    version: '2.4.1',
    publishedAt: '2026-12-24T06:35:00Z',
    discoveredAt: '2026-12-24T07:00:00Z',
  },
  {
    id: 'c3',
    sourceId: 'src_rss',
    sourceKind: 'rss',
    sourceName: 'Tech Feed',
    sourceItemId: 'post-99',
    dedupeKey: 'k3',
    title: 'Weekly sponsored roundups #42',
    url: 'https://example.com/sponsored-42',
    canonicalUrl: 'https://example.com/sponsored-42',
    summary: 'Ten sponsored roundups for the week.',
    author: 'promo-bot',
    version: null,
    publishedAt: '2026-12-24T06:10:00Z',
    discoveredAt: '2026-12-24T07:00:00Z',
  },
];

test('mergeCandidateGroups collapses Codeberg release + Docker Hub tag into one group with mergedFrom[]', () => {
  const groups = mergeCandidateGroups(CANDIDATES);
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.primary.sourceKind, 'git_releases');
  assert.equal(groups[0]!.mergedFrom.length, 2);
  assert.deepEqual(groups[0]!.mergedFrom.map((m) => m.sourceId), ['src_cb', 'src_dh']);
});

test('heuristicCurate enforces mutes and exclusions and populates whyItMatters / skipRationale', () => {
  const groups = mergeCandidateGroups(CANDIDATES);
  const mutes: Mute[] = [{ id: 'm1', scope: 'author', sourceId: null, value: 'promo-bot', reason: 'noisy', createdAt: '2026-12-24T00:00:00Z' }];
  const out = heuristicCurate({ groups, profile: PROFILE, mutes, recentFeedback: [] });
  assert.equal(out.decisions.length, 2);
  assert.equal(out.decisions[0]!.disposition, 'curated');
  assert.equal(out.decisions[0]!.categoryId, 'releases');
  assert.match(out.decisions[0]!.whyItMatters ?? '', /Merged across 2 sources/);
  assert.equal(out.decisions[1]!.disposition, 'filtered');
  assert.match(out.decisions[1]!.skipRationale ?? '', /Muted author/);
});

test('createLlmCurator parses OpenAI-compatible response while enforcing hard mutes and profile exclusions', async () => {
  const groups = mergeCandidateGroups(CANDIDATES);
  const mutes: Mute[] = [];
  const llmFetch: typeof fetch = async () => new Response(JSON.stringify({
    choices: [{
      message: {
        content: JSON.stringify({
          title: 'Daily Engine Digest',
          summary: 'Engine 2.4.1 shipped on Codeberg and Docker Hub.',
          highlights: ['Engine 2.4.1'],
          decisions: [
            { groupIndex: 0, disposition: 'curated', categoryId: 'releases', whyItMatters: 'Direct match for engine releases with changelog.', skipRationale: null, relevanceScore: 0.94 },
            { groupIndex: 1, disposition: 'curated', categoryId: 'reading', whyItMatters: 'Should be overridden by exclusion.', skipRationale: null, relevanceScore: 0.6 },
          ],
        }),
      },
    }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const curate = createLlmCurator({
    curatorModel: 'local/test-model',
    deployment: { providers: { local: { baseUrl: 'http://127.0.0.1:9999/v1' } } },
    env: {},
    fetch: llmFetch,
  });
  const res = await curate({ groups, profile: PROFILE, mutes, recentFeedback: [] });
  assert.equal(res.title, 'Daily Engine Digest');
  assert.equal(res.decisions[0]!.disposition, 'curated');
  assert.equal(res.decisions[0]!.relevanceScore, 0.94);
  // Profile exclusion overrides LLM keep decision even when no mute exists.
  assert.equal(res.decisions[1]!.disposition, 'filtered');
  assert.match(res.decisions[1]!.skipRationale ?? '', /Excluded by rule/);
});
