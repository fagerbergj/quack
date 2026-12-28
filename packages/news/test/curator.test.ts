import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exclusionReason, groupFilterTarget, mergeCandidateGroups, muteReason, preFilterReason } from '../src/index.ts';
import type { Mute, StagedCandidate } from '../src/types.ts';

const mkCandidate = (c: Omit<StagedCandidate, 'canonicalUrl' | 'discoveredAt'>): StagedCandidate => ({
  ...c, canonicalUrl: c.url, discoveredAt: '2026-12-24T07:00:00Z',
});

const CANDIDATES: StagedCandidate[] = [
  mkCandidate({
    id: 'c1', sourceId: 'src_cb', sourceKind: 'git_releases', sourceName: 'Engine releases',
    sourceItemId: 'codeberg:acme/engine:release:10', dedupeKey: 'k1', title: 'engine v2.4.1 — Faster runtime',
    url: 'https://codeberg.org/acme/engine/releases/tag/v2.4.1', summary: 'Changelog with performance improvements.',
    author: 'acme', version: 'v2.4.1', publishedAt: '2026-12-24T06:30:00Z',
  }),
  mkCandidate({
    id: 'c2', sourceId: 'src_dh', sourceKind: 'docker_tags', sourceName: 'Engine Docker images',
    sourceItemId: 'acme/engine:2.4.1@sha256:abc', dedupeKey: 'k2', title: 'acme/engine:2.4.1',
    url: 'https://hub.docker.com/r/acme/engine/tags?name=2.4.1', summary: 'Digest sha256:abc',
    author: 'acme', version: '2.4.1', publishedAt: '2026-12-24T06:35:00Z',
  }),
  mkCandidate({
    id: 'c3', sourceId: 'src_rss', sourceKind: 'rss', sourceName: 'Tech Feed',
    sourceItemId: 'post-99', dedupeKey: 'k3', title: 'Weekly sponsored roundups #42',
    url: 'https://example.com/sponsored-42', summary: 'Ten sponsored roundups for the week.',
    author: 'promo-bot', version: null, publishedAt: '2026-12-24T06:10:00Z',
  }),
];

test('mergeCandidateGroups collapses Codeberg release + Docker Hub tag into one group with mergedFrom[]', () => {
  const groups = mergeCandidateGroups(CANDIDATES);
  assert.deepEqual(
    [groups.length, groups[0]!.primary.sourceKind, groups[0]!.mergedFrom.map((m) => m.sourceId)],
    [2, 'git_releases', ['src_cb', 'src_dh']],
  );
});

test('preFilterReason deterministically enforces source, author, keyword mutes and profile exclusions', () => {
  const groups = mergeCandidateGroups(CANDIDATES);
  const mutes: Mute[] = [
    { id: 'm1', scope: 'author', sourceId: null, value: 'promo-bot', reason: 'noisy', createdAt: '2026-12-24T00:00:00Z' },
    { id: 'm2', scope: 'source', sourceId: 'src_cb', value: null, reason: 'muted repo', createdAt: '2026-12-24T00:00:00Z' },
    { id: 'm3', scope: 'keyword', sourceId: null, value: 'crypto', reason: null, createdAt: '2026-12-24T00:00:00Z' },
  ];
  // Merged group spanning src_cb + src_dh is not muted when only src_cb is muted.
  assert.equal(muteReason(groupFilterTarget(groups[0]!), mutes), undefined);
  assert.match(muteReason(groupFilterTarget(groups[1]!), mutes) ?? '', /Muted author "promo-bot"/);
  assert.match(exclusionReason(groupFilterTarget(groups[1]!), ['sponsored roundups']) ?? '', /Excluded by rule/);
  assert.match(preFilterReason({ title: 'New Crypto token launch' }, mutes, []) ?? '', /Muted keyword "crypto"/);
  assert.equal(preFilterReason({ title: 'ROCm 7.0 adds RDNA4 FlashAttention' }, mutes, ['sponsored roundups']), undefined);
});
