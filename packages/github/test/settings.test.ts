import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkedSettings } from '@quack/sdk';
import { settingsProblems, type GithubSettings } from '../src/settings.ts';

test('github settings accept issueBase and publicBaseUrl, and refuse unknown or malformed fields', () => {
  assert.deepEqual(checkedSettings<GithubSettings>('github', { issueBase: { 'acme/widgets': 'v1' } }, settingsProblems), { issueBase: { 'acme/widgets': 'v1' } });
  assert.equal(checkedSettings<GithubSettings>('github', undefined, settingsProblems), undefined);
  assert.throws(() => checkedSettings('github', { issueBase: 'v1' }, settingsProblems), /issueBase must map owner\/repo to a branch name/);
  assert.throws(() => checkedSettings('github', { issueBase: { widgets: 'v1' } }, settingsProblems), /issueBase must map/);
  assert.throws(() => checkedSettings('github', { issuebase: 'v1' }, settingsProblems), /issuebase is not a github setting/);
  assert.throws(() => checkedSettings('github', { webhookRouting: 'events' }, settingsProblems), /webhookRouting is not a github setting/);
  assert.throws(() => checkedSettings('github', { implementerAgent: 'implementer' }, settingsProblems), /implementerAgent is not a github setting/);
  assert.deepEqual(checkedSettings<GithubSettings>('github', { publicBaseUrl: 'https://quack.example.com' }, settingsProblems), { publicBaseUrl: 'https://quack.example.com' });
  assert.throws(() => checkedSettings('github', { publicBaseUrl: 'not-a-url' }, settingsProblems), /publicBaseUrl must be an http\(s\) URL/);

  const validAutoMerge = { authors: ['dependabot[bot]'], repos: ['acme/widgets'], methods: ['squash'], requireChecksPass: true, requireAppApproval: true, deleteBranch: true };
  assert.deepEqual(checkedSettings<GithubSettings>('github', { autoMerge: validAutoMerge }, settingsProblems), { autoMerge: validAutoMerge });
  assert.throws(() => checkedSettings('github', { autoMerge: { authors: [] } }, settingsProblems), /autoMerge\.authors/);
  assert.throws(() => checkedSettings('github', { autoMerge: { authors: ['dependabot[bot]'], methods: ['fast-forward'] } }, settingsProblems), /autoMerge\.methods/);
  assert.throws(() => checkedSettings('github', { autoMerge: { authors: ['dependabot[bot]'], repos: ['not-a-repo'] } }, settingsProblems), /autoMerge\.repos/);
  assert.throws(() => checkedSettings('github', { autoMerge: { authors: ['dependabot[bot]'], unknownFlag: true } }, settingsProblems), /autoMerge\.unknownFlag/);
});
