import { render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { SealedArtifact } from '../api.ts';
import { github } from './github.ts';
import { parseOpening, PrCard, type PrMeta } from './PrCard.tsx';
import { reviewCard } from './ReviewCard.tsx';
import { parseReview } from './review.ts';

// Sealed prod reviews: PR #2002 (request_changes, then approve) and #2042's first draft (comment).
const md = (name: string) => readFileSync(join(process.cwd(), 'src/extensions/fixtures', `${name}.md`), 'utf8');
const sealed = (content: string, over: Partial<SealedArtifact> = {}): SealedArtifact => ({ kind: 'github.review', version: 1, hash: 'h', content, sealedAt: 1, verdict: { passed: true, gatesFailed: [], score: 1, checks: [] }, ...over });

test('a review parses into its takeaway, findings, verified and notes', () => {
  const r = parseReview(md('review-changes'));
  expect(r.verdict).toBe('request_changes');
  expect(r.items.map((f) => [f.label, f.anchor, `${f.path}:${f.line}`])).toEqual([
    ['blocking', 'defect', 'v1/packages/index/src/publisher.ts:58'],
    ['suggestion', undefined, 'v1/packages/index/test/publisher.test.ts:105'],
  ]);
  expect(r.items[0]!.title).toMatch(/^If `root.commit` for the direct-spend record rejects, .*…$/);
  expect(r.items[0]!.more).toContain('```ts');
  expect(r.verified).toHaveLength(6);
  expect(r.notes).toHaveLength(3);
  expect(parseReview(md('review-comment')).items.map((f) => f.anchor)).toEqual([undefined, undefined, undefined, 'tests', undefined, undefined]);
  expect(parseReview('just some text').verdict).toBeUndefined();
  expect(parseReview('## Verdict\nApprove\n').verdict).toBe('approve');
});

test('the review card shows the seal, counts, a posted link, findings with their severity and location', () => {
  const link = { label: 'Posted', url: 'https://github.com/o/r/pull/1#pullrequestreview-9' };
  render(<>{reviewCard(sealed(md('review-changes'), { links: [link], verdict: { passed: true, gatesFailed: [], score: 1, checks: [] } }))}</>);
  const card = screen.getByRole('region', { name: 'Review' });
  // Red, not amber, so it can't be mistaken for an approval at a glance.
  expect(within(card).getByText('Changes requested')).toHaveClass('text-danger');
  expect(within(card).getByText('1 blocking')).toBeInTheDocument();
  expect(within(card).getByText('1 suggestion')).toBeInTheDocument();
  expect(within(card).getByRole('link', { name: 'Posted to GitHub ↗' })).toHaveAttribute('href', link.url);
  expect(within(card).getByText('Blocking')).toBeInTheDocument();
  expect(within(card).getByText('defect')).toBeInTheDocument();
  expect(within(card).getByText('v1/packages/index/src/publisher.ts:58')).toBeInTheDocument();
  // A finding with more to say is its own closed disclosure, with no label to read.
  expect(within(card).getByText('Blocking').closest('summary')?.parentElement?.tagName).toBe('DETAILS');
  expect(within(card).queryByText('Why and a fix')).toBeNull();
  expect(within(card).getByText('Suggestion').closest('summary')?.parentElement?.tagName).toBe('DETAILS');
  expect(within(card).getByText('Verified', { selector: 'summary span' }).parentElement).toHaveTextContent('Verified 6');
  expect(within(card).getByText('Notes', { selector: 'summary span' }).parentElement).toHaveTextContent('Notes 3');
  expect(within(card).getByRole('img', { name: 'Double-checked' }).parentElement).toHaveTextContent('Changes requested');
  // Verified, Notes and the full review start closed.
  expect(card.querySelectorAll('details[open]')).toHaveLength(0);
});

test('an approval with only a nit is approved, and a failed gate says so', () => {
  render(<>{reviewCard(sealed(md('review-approve'), { verdict: { passed: false, gatesFailed: [], score: 0.54, checks: [{ criterion: 'c', id: 'tests', label: 'Tests cover the change', weight: 1, met: 0, notes: [] }] } }))}</>);
  const card = screen.getByRole('region', { name: 'Review' });
  expect(within(card).getByText('Approved')).toBeInTheDocument();
  expect(card).toHaveTextContent('1 nit');
  expect(card).toHaveTextContent("Didn't pass its checks");
  expect(card).not.toHaveTextContent('0.54');
  expect(within(card).getByText('Tests cover the change')).toBeInTheDocument();
  expect(within(card).queryByRole('link', { name: /Posted/ })).toBeNull();
});

test('text that is not a review stays a plain line', () => {
  expect(reviewCard(sealed('draft one'))).toBeUndefined();
});

const OPENING = [
  'Review pull request fagerbergj/quack#2002 (label quack:review).',
  'Title: Cost per run',
  'Head: 9f43b50aaaa on feat/v1-cost-per-run; base: v1',
  '',
  '## What\n- `deployment.json` model entries take an optional `price`.',
].join('\n');

const META: PrMeta = {
  id: '9f43b50aaaa',
  files: [{ path: 'index/src/facts.ts', additions: 12, deletions: 6 }, { path: 'session/src/definition.ts', additions: 13, deletions: 5 }],
  checks: [{ name: 'check', status: 'completed', conclusion: 'success' }, { name: 'deploy', status: 'completed', conclusion: 'skipped' }],
  linked: [{ number: 2001, title: 'Cost per run' }],
};

test('the opening text parses, with or without a head line', () => {
  expect(parseOpening(OPENING)).toMatchObject({ repo: 'fagerbergj/quack', number: '2002', why: 'label quack:review', title: 'Cost per run', head: '9f43b50aaaa', headRef: 'feat/v1-cost-per-run', baseRef: 'v1' });
  expect(parseOpening('Review pull request o/r#3 (/review by ann).\nTitle: T\n\nBody')).toMatchObject({ why: '/review by ann', head: undefined, body: 'Body' });
  expect(parseOpening('Please look at this')).toBeUndefined();
});

test('skill-prefixed review, re-review, Dependabot, and URL-only openings all parse into PrCard data', () => {
  const labeled = [
    'Load the pr-review skill and review pull request fagerbergj/quack#2718 (label quack:review).',
    'Title: feat(distributor,web): dismiss notifications',
    'Head: 8fc6260914e on feat/notification-actions-and-dismiss; base: main',
    '',
    '## Summary',
    'Improves notifications.',
  ].join('\n');
  expect(parseOpening(labeled)).toEqual({
    repo: 'fagerbergj/quack',
    number: '2718',
    why: 'label quack:review',
    title: 'feat(distributor,web): dismiss notifications',
    head: '8fc6260914e',
    headRef: 'feat/notification-actions-and-dismiss',
    baseRef: 'main',
    body: '## Summary\nImproves notifications.',
  });

  const reReview = 'Load the pr-review skill and re-review pull request o/r#9 (new commits pushed to a quack:review PR).\nTitle: Fix bug\nHead: deadbeef on fix/x; base: main';
  expect(parseOpening(reReview)).toMatchObject({ repo: 'o/r', number: '9', why: 'new commits pushed to a quack:review PR', title: 'Fix bug', head: 'deadbeef', headRef: 'fix/x', baseRef: 'main', body: '' });

  const dependabot = 'Load the pr-review skill and review Dependabot pull request o/r#12 (GitHub Actions CI passed).\nTitle: Bump vitest\nHead: abc1234 on dependabot/npm/vitest; base: main\nURL: https://github.com/o/r/pull/12';
  expect(parseOpening(dependabot)).toMatchObject({ repo: 'o/r', number: '12', why: 'GitHub Actions CI passed', title: 'Bump vitest', head: 'abc1234', headRef: 'dependabot/npm/vitest', baseRef: 'main', body: '' });

  const fromHome = 'Load the pr-review skill and review pull request o/r#7 (requested from home).\nURL: https://github.com/o/r/pull/7';
  const parsedHome = parseOpening(fromHome)!;
  expect(parsedHome).toMatchObject({ repo: 'o/r', number: '7', why: 'requested from home', title: '', head: undefined, body: '' });

  const cleanFromHome = 'Review pull request o/r#7 (requested from home).\nURL: https://github.com/o/r/pull/7';
  expect(parseOpening(cleanFromHome)).toEqual(parsedHome);

  const withMeta = render(<PrCard o={parsedHome} meta={{ id: 'h1', title: 'Meta title' }} />);
  expect(within(withMeta.container).getByRole('heading', { name: 'Meta title' })).toBeInTheDocument();
  withMeta.unmount();

  render(<PrCard o={parsedHome} />);
  expect(screen.getByRole('heading', { name: '#7' })).toBeInTheDocument();
});

test('the opening card shows the PR with collapsible description, changes, checks and linked issue', () => {
  render(<PrCard o={parseOpening(OPENING)!} meta={META} />);
  const card = screen.getByRole('region', { name: 'Pull request' });
  expect(within(card).getByRole('heading', { name: 'Cost per run' })).toBeInTheDocument();
  expect(within(card).getByText('fagerbergj/quack')).toBeInTheDocument();
  expect(within(card).getByText('label quack:review')).toBeInTheDocument();
  expect(within(card).getByRole('link', { name: 'GitHub ↗' })).toHaveAttribute('href', 'https://github.com/fagerbergj/quack/pull/2002');
  expect(within(card).getByText('feat/v1-cost-per-run')).toBeInTheDocument();
  expect(within(card).getByText('9f43b50')).toBeInTheDocument();
  expect(within(card).getByText('2 files')).toBeInTheDocument();
  expect(within(card).getByText('+25')).toBeInTheDocument();
  expect(within(card).getByText('−11')).toBeInTheDocument();
  expect(within(card).getByText('1 passing')).toBeInTheDocument();
  expect(within(card).getByText('1 skipped')).toBeInTheDocument();
  expect(within(card).getByRole('link', { name: '#2001 Cost per run' })).toHaveAttribute('href', 'https://github.com/fagerbergj/quack/issues/2001');
  // Description and Changes start open, Checks and Linked issue closed; the description renders as markdown.
  expect(card.querySelectorAll('details[open]')).toHaveLength(2);
  expect(card.querySelector('code')).toHaveTextContent('deployment.json');
});

test('without meta the card still shows the header and description, and no empty sections', () => {
  render(<PrCard o={parseOpening(OPENING)!} />);
  const card = screen.getByRole('region', { name: 'Pull request' });
  expect(within(card).getByText('Description')).toBeInTheDocument();
  for (const name of ['Changes', 'Checks', 'Linked issue']) expect(within(card).queryByText(name)).toBeNull();
});

test('the opening card takes the record for its own head only; the newest record stands in only when the text names no head', () => {
  const rec = (id: string, path: string): PrMeta => ({ id, files: [{ path, additions: 1, deletions: 0 }] });
  const records = [rec('aaa1111', 'old/a.ts'), rec('bbb2222', 'new/b.ts')];
  const show = (text: string) => {
    const { unmount } = render(<>{github.opening!(text, records)}</>);
    const files = within(screen.getByRole('region', { name: 'Pull request' })).queryAllByText(/\.ts$/).map((e) => e.textContent);
    unmount();
    return files;
  };
  const text = (head: string) => `Review pull request o/r#3 (label quack:review).\nTitle: T\nHead: ${head} on f; base: v1\n\nBody`;
  expect(show(text('aaa1111'))).toEqual(['old/a.ts']);
  expect(show(text('bbb2222'))).toEqual(['new/b.ts']);
  expect(show(text('ccc3333'))).toEqual([]);
  expect(show('Review pull request o/r#3 (/review by ann).\nTitle: T\n\nBody')).toEqual(['new/b.ts']);
});

test('a draft written against an earlier head is marked and dimmed while a run reviews the latest', () => {
  const a = sealed(md('review-changes'), { basis: 'old' });
  const marker = 'About an earlier commit — reviewing the latest';
  const show = (head: string) => render(<>{github.card!(a, { running: true, meta: [{ id: 'x', headSha: 'old' }, { id: head, headSha: head }] })}</>);
  const view = show('new');
  expect(screen.getByText(marker)).toBeInTheDocument();
  expect(screen.getByText('Blocking').closest('.opacity-60')).not.toBeNull();
  view.unmount();
  show('old');
  expect(screen.queryByText(marker)).toBeNull();
});

test('no marker once the run ends, or for a draft that never recorded its head', () => {
  const meta = [{ id: 'new', headSha: 'new' }];
  render(<>{github.card!(sealed(md('review-changes'), { basis: 'old' }), { running: false, meta })}{github.card!(sealed(md('review-changes')), { running: true, meta })}</>);
  expect(screen.queryByText(/About an earlier commit/)).toBeNull();
});

test('a one-sentence finding has nothing to open, so it is a plain row with no chevron', () => {
  render(<>{reviewCard(sealed(['## Takeaway', 'Fine.', '', '## Verdict', 'approve', '', '## Findings', '- nit: app/x.ts:1 — a single-sentence note.'].join('\n')))}</>);
  const card = screen.getByRole('region', { name: 'Review' });
  // The first match is the finding; the full review further down repeats it inside its own disclosure.
  expect(within(card).getAllByText(/single-sentence note/)[0]!.closest('details')).toBeNull();
});

test('a review still being double-checked has no empty verdict row above Full review', () => {
  render(<>{reviewCard(sealed(md('review-approve'), { verdict: null }))}</>);
  const card = screen.getByRole('region', { name: 'Review' });
  expect(within(card).getByText('Full review').closest('details')?.previousElementSibling).toBeNull();
});
