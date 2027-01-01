import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { primeSessionEndpoint } from '@quack/sdk';
import { reviewPullRequest } from '../src/action.ts';

afterEach(() => primeSessionEndpoint(undefined));

const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
const fakeFetch = (async (url: string, init?: RequestInit) => {
  if (url.endsWith('/pulls/acme/secret/9/head')) return new Response(JSON.stringify({ headSha: 'abc', body: '', private: true }), { status: 200 });
  if (url.endsWith('/pulls/acme/widgets/7/head')) return new Response(JSON.stringify({ headSha: 'abc', body: '', private: false }), { status: 200 });
  if (url.endsWith('/head')) return new Response('{}', { status: 500 });
  sent.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') });
  return new Response('{}', { status: 202 });
}) as unknown as typeof fetch;
const ctx = { distributorUrl: 'http://d', fetch: fakeFetch, env: {} };

test('review_pull_request starts the reviewer under the label\'s session key with repo-derived trust', async () => {
  sent.length = 0;
  primeSessionEndpoint({ url: 'http://d', token: 'tok' });
  const started = await reviewPullRequest.start({ url: 'https://github.com/acme/widgets/pull/7' }, ctx);
  assert.deepEqual(started, { session: 'github:acme/widgets#7', title: 'Review acme/widgets#7' });
  assert.equal(sent[0].url, 'http://d/sessions/github%3Aacme%2Fwidgets%237/invocations?agent=quack&trust=public');
  assert.deepEqual(sent[0].body.skills, ['pr-review']);
  assert.match(String(sent[0].body.input), /^Review pull request acme\/widgets#7/);
  assert.doesNotMatch(String(sent[0].body.input), /Load the/i);
  assert.equal(sent[0].body.title, 'Review acme/widgets#7');
});

test('review_pull_request uses private trust when the PR belongs to a private repository', async () => {
  sent.length = 0;
  primeSessionEndpoint({ url: 'http://d', token: 'tok' });
  await reviewPullRequest.start({ url: 'https://github.com/acme/secret/pull/9' }, ctx);
  assert.equal(sent[0].url, 'http://d/sessions/github%3Aacme%2Fsecret%239/invocations?agent=quack&trust=private');
});

test('review_pull_request fails closed to public trust when repo visibility cannot be read', async () => {
  sent.length = 0;
  primeSessionEndpoint({ url: 'http://d', token: 'tok' });
  await reviewPullRequest.start({ url: 'https://github.com/acme/unknown/pull/4' }, ctx);
  assert.equal(sent[0].url, 'http://d/sessions/github%3Aacme%2Funknown%234/invocations?agent=quack&trust=public');
  primeSessionEndpoint(undefined);
  await reviewPullRequest.start({ url: 'https://github.com/acme/secret/pull/9' }, ctx);
  assert.equal(sent[1].url, 'http://d/sessions/github%3Aacme%2Fsecret%239/invocations?agent=quack&trust=public');
});

test('review_pull_request refuses anything but a github.com pull request URL', async () => {
  for (const url of ['https://example.com/acme/widgets/pull/7', 'https://github.com/acme/widgets/issues/7', 'nonsense']) await assert.rejects(reviewPullRequest.start({ url }, ctx));
});

test('review_pull_request reports a distributor refusal', async () => {
  const refusing = { ...ctx, fetch: (async () => new Response('{}', { status: 502 })) as unknown as typeof fetch };
  await assert.rejects(reviewPullRequest.start({ url: 'https://github.com/acme/widgets/pull/7' }, refusing), /HTTP 502/);
});
