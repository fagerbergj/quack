import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, type FauxResponseStep } from '@earendil-works/pi-ai';
import { Artifacts } from '@quack/sdk';
import { githubSessionExtensions } from '../src/index.ts';
import { call, cleanup, fakeClef, fauxJudge, openGithubSession, sh } from './fixtures.ts';

after(cleanup);

const inlined = `The change does what issue #3 asks; approve.

1 nit inline.

<details><summary>What I checked</summary>

**Verified**

- read app.ts:1 on the PR head: \`export const a = 2;\`

</details>`;
const unanchored = inlined.replace('1 nit inline.', '**Not anchored to a diff line**\n- **nit** (`app.ts:1`): a named constant would say why the value is 2.');
const PITFALLS = /contradict this finding|fail to name something that goes wrong|though not labelled blocking|claim a result/;
const clefUnits: string[] = [];

const review = `## Takeaway
The change does what issue #3 asks; approve.
## Verdict
approve
## Findings
- nit: app.ts:1 — a named constant would say why the value is 2.
## Verified
- read app.ts:1 on the PR head: \`export const a = 2;\`
`;

const asksButApproves = (n: number) => review.replace('- nit: app.ts:1 — a named constant would say why the value is 2.', `- question: app.ts:1 — why is the value 2 (draft ${n})?`);
const recorder = (seen: string[]) => (msg: ReturnType<typeof fauxAssistantMessage>) => (c: { messages: unknown[] }) => (seen.push(JSON.stringify(c.messages.at(-1))), msg);
const URL7 = 'https://github.com/acme/widgets/pull/7#pullrequestreview-9';
const write = (content: string) => call('write', { path: 'artifacts/review.md', content });
const checkout = () => call('checkout_pr', { repository: 'acme/widgets', number: 7 });

async function reviewRun(responses: (seen: string[], advance: () => string, steer: (text: string) => Promise<unknown>) => FauxResponseStep[], pr: Record<string, unknown> = {}, faults: { loseFirstReview?: boolean } = {}) {
  const clefUrl = await fakeClef((q) => (PITFALLS.test(q) ? 0.04 : 0.96), { onState: (st) => clefUnits.push(Object.keys(st).join('+')) });
  const judgeModel = fauxJudge((q) => ({ choice: PITFALLS.test(q) ? 'no' : 'yes', confidence: 0.9, reason: 'as the review says' }), 200);
  const res = await openGithubSession({
    pr, faults, clefUrl, judgeModel,
    responses: ({ seen, live, bare, head, session }) => {
      const advance = () => {
        const next = sh(bare, 'commit-tree', '-p', head, '-m', 'later push', `${head}^{tree}`);
        sh(bare, 'update-ref', 'refs/pull/7/head', next);
        return (live.headSha = next);
      };
      return responses(seen, advance, (text) => session().submit(text, 'gh-steer', false, 'steer'));
    },
  });
  const done = await res.session.submit('Review pull request acme/widgets#7', 'gh-1', true);
  return { done, ...res };
}

test('a passing submit posts the checked version once, returns the link, and a repeat submit sends nothing more', async () => {
  const { done, seen, service, head, session } = await reviewRun((seen) => {
    const step = recorder(seen);
    return [checkout(), step(write(review)), step(call('submit_review')), step(call('submit_review')), step(fauxAssistantMessage('Reviewed.'))];
  });
  assert.equal(done.status === 'done' && done.answer, 'Reviewed.');
  assert.match(seen[2]!, /github\.review v1: 100% \(github\.reviewer@23\), passed\./);
  assert.match(seen[2]!, new RegExp(`Posted as APPROVE: ${URL7.replace(/[/.#]/g, '\\$&')}`));
  assert.match(seen[3]!, /Review v1 was already posted; nothing was sent again/);
  assert.equal(service.posted.length, 1);
  assert.match(service.posted[0]!.requestId, /^.+\/v1$/);
  assert.deepEqual(service.posted[0], { commitId: head, event: 'APPROVE', body: inlined, requestId: service.posted[0]!.requestId, fallbackBody: unanchored, comments: [{ path: 'app.ts', line: 1, body: '**nit**: a named constant would say why the value is 2.' }] });

  const doc = await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT);
  const verdict = doc!.kinds['github.review'].versions[0].verdict as { passed: boolean; checks: Array<{ resolvers: Record<string, unknown> }> };
  assert.equal(verdict.passed, true);
  assert.deepEqual(doc!.kinds['github.review'].versions[0].links, [{ label: 'Posted', url: URL7 }]);
  assert.deepEqual([...new Set(verdict.checks.flatMap((c) => Object.keys(c.resolvers)))].sort(), ['clef', 'code']);
  assert.ok(clefUnits.includes('context+items'));
  await session.close();
});

test('a post whose answer was lost after GitHub took it is resubmitted under the same delivery id, so the service returns the first post', async () => {
  const { done, seen, service, session } = await reviewRun((seen) => {
    const step = recorder(seen);
    return [checkout(), step(write(review)), step(call('submit_review')), step(call('submit_review')), step(fauxAssistantMessage('Posted.'))];
  }, {}, { loseFirstReview: true });
  assert.equal(done.status === 'done' && done.answer, 'Posted.');
  assert.match(seen[2]!, /Posting failed: 502 .*Call the submit tool again to retry\./);
  assert.match(seen[3]!, /Posted as APPROVE/);
  assert.deepEqual(service.posted.map((p) => p.requestId), [service.posted[0]!.requestId, service.posted[0]!.requestId]);
  await session.close();
});

test('a failing submit posts nothing; the corrected version is the one that goes out', async () => {
  const { done, seen, service, session } = await reviewRun((seen) => {
    const step = recorder(seen);
    return [checkout(), step(write(asksButApproves(1))), step(call('submit_review')), step(write(review)), step(call('submit_review')), step(fauxAssistantMessage('Posted.'))];
  });
  assert.equal(done.status === 'done' && done.answer, 'Posted.');
  assert.match(seen[2]!, /gate structured_verdict\.verdict_matches_labels[^"]*the findings call for comment, the verdict says approve/);
  assert.doesNotMatch(seen[2]!, /Posted as/);
  assert.deepEqual([service.posted.length, service.posted[0]!.body], [1, inlined]);
  await session.close();
});

test('a review stuck on a failed gate is released at the gate limit and posts with its failures marked', async () => {
  const { done, seen, service, session } = await reviewRun((seen) => {
    const step = recorder(seen);
    return [checkout(), ...[1, 2, 3, 4, 5].flatMap((n) => [step(write(asksButApproves(n))), step(call('submit_review'))]), step(fauxAssistantMessage('Released.'))];
  });
  assert.equal(done.status === 'done' && done.answer, 'Released.');
  assert.ok([2, 4, 6, 8].every((i) => !/Posted as/.test(seen[i]!)));
  assert.match(seen[10]!, /The gate limit is reached: 5 versions in a row failed a code gate/);
  assert.match(seen[10]!, /Posted as APPROVE: /);
  assert.equal(service.posted.length, 1);
  assert.match(service.posted[0]!.body, /\*\*Not fully checked:\*\* the gate limit was reached \(5 versions in a row failed a code gate\)\. Checks that did not pass:\n- /);
  assert.match(service.posted[0]!.comments[0]!.body, /draft 5/);
  assert.ok(service.posted[0]!.body.startsWith('The change does what issue #3 asks'));
  await session.close();
});

test('a PR pushed to while it is reviewed is not posted against the old head; resubmitting the old version stays refused, a new version posts', async () => {
  let moved = '';
  const { done, seen, service, head, session } = await reviewRun((seen, advance) => {
    const step = recorder(seen);
    return [
      checkout(), step(write(review)),
      () => ((moved = advance()), call('submit_review')),
      step(checkout()), step(call('submit_review')),
      step(write(review.replace('approve.', 'approve on the new head.'))),
      step(call('submit_review')), step(fauxAssistantMessage('Posted.')),
    ];
  });
  assert.equal(done.status === 'done' && done.answer, 'Posted.');
  assert.match(seen[1]!, /Nothing was posted: the pull request moved from \w+ to \w+; check out again with checkout_pr/);
  assert.notEqual(moved, head);
  assert.match(seen[3]!, new RegExp(`Nothing was posted: v1 reviewed ${head}; review the new head and submit a new version`));
  assert.match(seen[5]!, /Posted as APPROVE: /);
  assert.deepEqual(service.posted.map((p) => p.commitId), [moved]);
  assert.match(service.posted[0]!.body, /approve on the new head/);
  await session.close();
});

test('a push steered into a running review: the old head is not posted, and the same run checks out and posts the new head', async () => {
  let moved = '';
  const { done, seen, service, session } = await reviewRun((seen, advance, steer) => {
    const step = recorder(seen);
    return [
      checkout(), step(write(review)),
      async () => { moved = advance(); await steer(`New commits were pushed to acme/widgets#7; its head is now ${moved}. Call checkout_pr again.`); return call('submit_review'); },
      (c) => (seen.push(JSON.stringify(c.messages.slice(-2))), checkout()),
      step(write(review.replace('approve.', 'approve on the new head.'))),
      step(call('submit_review')), step(fauxAssistantMessage('Posted.')),
    ];
  });
  assert.equal(done.status === 'done' && done.answer, 'Posted.');
  assert.match(seen[1]!, new RegExp(`Nothing was posted: the pull request moved .*"role":"user".*its head is now ${moved}\\. Call checkout_pr again`));
  assert.deepEqual(service.posted.map((p) => p.commitId), [moved]);
  await session.close();
});

test('a re-review after a push may not end on the review posted for the old head: the run is sent back to submit one for the new head', async () => {
  let push = () => '';
  const { seen, service, head, session } = await reviewRun((seen, advance) => {
    push = advance;
    const step = recorder(seen);
    return [
      checkout(), step(write(review)), step(call('submit_review')), step(fauxAssistantMessage('Posted.')),
      checkout(), step(write(review.replace('approve.', 'approve on the new head.'))),
      step(fauxAssistantMessage('Re-review posted as approve.')),
      step(call('submit_review')), step(fauxAssistantMessage('Posted.')),
    ];
  });
  const moved = push();
  const again = await session.submit('Review pull request acme/widgets#7 (new commits pushed)', 'gh-2', true);
  assert.equal(again.status === 'done' && again.answer, 'Posted.');
  assert.match(seen[5]!, new RegExp(`github\\.review v1 was written against ${head}, not ${moved}\\. Write artifacts/review\\.md for ${moved} and call submit_review before you finish\\.`));
  assert.deepEqual(service.posted.map((p) => p.commitId), [head, moved]);
  assert.match(service.posted[1]!.body, /approve on the new head/);
  await session.close();
});

async function rereview(script: (step: ReturnType<typeof recorder>) => FauxResponseStep[]) {
  const thread = { id: 1, path: 'app.ts', line: 1, commit: 'a'.repeat(40), at: '2026-11-09T22:58:17Z', outdated: false, body: '**question**: is the route exposed?', replies: [] as object[], repliesCut: 0 };
  const feedback = { reviews: [], comments: [], ownThreads: [thread], ownThreadsCut: 0 };
  const run = await reviewRun((seen) => {
    const step = recorder(seen);
    return [checkout(), step(write(review)), step(call('submit_review')), step(fauxAssistantMessage('Posted.')), checkout(), ...script(step)];
  }, { feedback });
  run.live.feedback = { ...feedback, ownThreads: [{ ...thread, replies: [{ author: 'dev', at: '2026-11-09T23:01:23Z', body: 'It 302s to the login.' }] }] };
  const again = await run.session.submit('Review pull request acme/widgets#7 (label quack:review)', 'gh-2', true);
  return { ...run, again };
}
const resolved = review.replace('approve.', 'approve; the earlier question is resolved.');

test('a re-review of an unchanged head that writes a new review and stops without submitting is sent back to submit it', async () => {
  const { again, seen, service, head, session } = await rereview((step) => [step(write(resolved)), step(fauxAssistantMessage('Approve, 0 findings.')), step(call('submit_review')), step(fauxAssistantMessage('Posted.'))]);
  assert.equal(again.status === 'done' && again.answer, 'Posted.');
  assert.match(seen[5]!, /artifacts\/review\.md changed after github\.review v1 and this run has not submitted it, so the change is not delivered: v1 is still the newest version\. Call submit_review to submit it before you finish\./);
  assert.deepEqual(service.posted.map((p) => p.commitId), [head, head]);
  assert.match(service.posted[1]!.body, /the earlier question is resolved/);
  await session.close();
});

test('a re-review of an unchanged head that writes a new review and submits it posts it and ends', async () => {
  const { again, seen, service, head, session } = await rereview((step) => [step(write(resolved)), step(call('submit_review')), step(fauxAssistantMessage('Posted.'))]);
  assert.equal(again.status === 'done' && again.answer, 'Posted.');
  assert.match(seen[5]!, /github\.review v2: .*passed\..*Posted as APPROVE: /);
  assert.deepEqual([seen.length, service.posted.map((p) => p.commitId)], [6, [head, head]]);
  await session.close();
});

test('a reply linking a review the app did not post is sent back with the link the submit result gave', async () => {
  const { again, seen, session } = await rereview((step) => [
    step(write(resolved)), step(call('submit_review')),
    step(fauxAssistantMessage('Approve: https://github.com/acme/widgets/pull/7#pullrequestreview-5949693520')),
    step(fauxAssistantMessage(`Approve: ${URL7}`)),
  ]);
  assert.equal(again.status === 'done' && again.answer, `Approve: ${URL7}`);
  assert.match(seen[6]!, new RegExp(`Your reply links https://github\\.com/acme/widgets/pull/7#pullrequestreview-5949693520, but this session posted no such review\\. The reviews it posted: ${URL7.replace(/[/.#]/g, '\\$&')}\\. Reply again without that link\\.`));
  await session.close();
});

test('a request naming an old head reviews the live head and says so', async () => {
  const { seen, service, head, session } = await reviewRun((seen) => [
    call('checkout_pr', { repository: 'acme/widgets', number: 7, head: 'a30f00a' }),
    recorder(seen)(fauxAssistantMessage('Stopped.')),
  ]);
  assert.match(seen[0]!, new RegExp(`The request was for a30f00a, an older head; this reviews the live head ${head}.*Checked out ${head}`));
  assert.equal(service.posted.length, 0);
  await session.close();
});

test('a re-review checkout shows the reviewer its own earlier inline comments with their replies', async () => {
  const ownThreads = [{ id: 1, path: 'app.ts', line: 1, commit: 'a'.repeat(40), at: '2026-11-09T22:58:17Z', outdated: false, body: '**question**: is the route exposed?', replies: [{ author: 'dev', at: '2026-11-09T23:01:23Z', body: 'Checked on prod: it 302s to the login.' }], repliesCut: 0 }];
  const { seen, session } = await reviewRun((seen) => [checkout(), recorder(seen)(fauxAssistantMessage('Stopped.'))], { feedback: { reviews: [], comments: [], ownThreads, ownThreadsCut: 0 } });
  assert.match(seen[0]!, /Your earlier inline comments on this pull request, newest first.*### app\.ts:1, commented on aaaaaaaa at 2026-11-09T22:58:17Z; the commented line is unchanged in the current diff\\n\*\*question\*\*: is the route exposed\?\\n- reply by dev at 2026-11-09T23:01:23Z:\\n  Checked on prod/);
  await session.close();
});

test('a second version after the posted one is refused and not sealed; a later request for the reviewed head ends without checkout unless the description or CI changed', async () => {
  const { done, seen, service, session, live } = await reviewRun((seen) => {
    const step = recorder(seen);
    return [
      checkout(), step(write(review)), step(call('submit_review')), step(write(review.replace('approve.', 'approve, with one nit.'))), step(call('submit_review')), step(fauxAssistantMessage('Posted.')),
      checkout(), step(fauxAssistantMessage('Nothing to do.')), checkout(), step(fauxAssistantMessage('Looking again.')),
    ];
  });
  assert.equal(done.status === 'done' && done.answer, 'Posted.');
  assert.match(seen[4]!, /github\.review v1 passed and is delivered, so it is final for this run/);
  const doc = await session.harness.snapshot(Artifacts, session.root.id, BACKGROUND_CONTEXT);
  assert.deepEqual([doc!.kinds['github.review'].versions.length, service.posted.length, service.posted[0]!.body], [1, 1, inlined]);

  const again = await session.submit('/review', 'gh-2', true);
  assert.equal(again.status === 'done' && again.answer, 'Nothing to do.');
  assert.match(seen[5]!, /already reviewed \w{40}: nothing to do this turn/);
  assert.doesNotMatch(seen[5]!, /Checked out/);
  assert.equal(service.posted.length, 1);

  live.body = 'Fixes #3, described right this time';
  await session.submit('/review', 'gh-3', true);
  assert.match(seen[6]!, /Checked out \w{40}.*described right this time/);
  await session.close();
});

test('a reply to an own comment on the reviewed head is worth another look: the next request checks out and shows it', async () => {
  const thread = { id: 1, path: 'app.ts', line: 1, commit: 'a'.repeat(40), at: '2026-11-09T22:58:17Z', outdated: false, body: '**question**: is the route exposed?', replies: [] as object[], repliesCut: 0 };
  const feedback = { reviews: [], comments: [], ownThreads: [thread], ownThreadsCut: 0 };
  const { seen, session, live } = await reviewRun((seen) => {
    const step = recorder(seen);
    return [checkout(), step(write(review)), step(call('submit_review')), step(fauxAssistantMessage('Posted.')), checkout(), step(fauxAssistantMessage('Nothing to do.')), checkout(), step(fauxAssistantMessage('Looking again.'))];
  }, { feedback });
  await session.submit('/review', 'gh-2', true);
  assert.match(seen[3]!, /already reviewed \w{40}: nothing to do this turn/);
  live.feedback = { ...feedback, ownThreads: [{ ...thread, replies: [{ author: 'dev', at: '2026-11-09T23:01:23Z', body: 'Checked on prod: it 302s to the login.' }] }] };
  await session.submit('/review', 'gh-3', true);
  assert.match(seen[4]!, /Checked out \w{40}.*- reply by dev at 2026-11-09T23:01:23Z:\\n  Checked on prod/);
  await session.close();
});

test('checkout_pr shows other reviewers\' open reviews and unresolved comments, and a new human comment triggers another look on the same head', async () => {
  const feedback = {
    reviews: [{ author: 'maria', state: 'CHANGES_REQUESTED' as const, commit: 'a'.repeat(40), current: true, body: 'Please guard the empty-list case.' }],
    comments: [{ author: 'maria', path: 'app.ts', line: 1, body: 'Off by one on empty input.' }],
    ownThreads: [], ownThreadsCut: 0,
  };
  const { seen, session, live } = await reviewRun((seen) => {
    const step = recorder(seen);
    return [checkout(), step(write(review)), step(call('submit_review')), step(fauxAssistantMessage('Posted.')), checkout(), step(fauxAssistantMessage('Looking again.'))];
  }, { feedback });
  assert.match(seen[0]!, /Other reviewers' open feedback:/);
  assert.match(seen[0]!, /maria CHANGES_REQUESTED/);
  assert.match(seen[0]!, /Off by one on empty input/);
  live.feedback = { ...feedback, comments: [...feedback.comments, { author: 'lee', path: 'app.ts', line: 2, body: 'Also check null timeout.' }] };
  await session.submit('/review', 'gh-2', true);
  assert.match(seen[3]!, /Checked out \w{40}.*Also check null timeout/);
  await session.close();
});

test('a fresh reviewer session deduplicates inline comments against live unresolved ownThreads from post.ts', async () => {
  const thread = { id: 9, path: 'app.ts', line: 1, commit: 'a'.repeat(40), at: '2026-11-09T22:58:17Z', outdated: false, resolved: false, body: '**nit**: a named constant would explain why the value is 2.', replies: [], repliesCut: 0 };
  const { service, session } = await reviewRun((seen) => {
    const step = recorder(seen);
    return [checkout(), step(write(review)), step(call('submit_review')), step(fauxAssistantMessage('Posted.'))];
  }, { feedback: { reviews: [], comments: [], ownThreads: [thread], ownThreadsCut: 0 } });
  assert.deepEqual([service.posted.length, service.posted[0]!.comments?.length ?? 0], [1, 0]);
  assert.match(service.posted[0]!.body, /1 still open in earlier threads\./);
  await session.close();
});

const loop = (first: ReturnType<typeof call>, seen: string[], counter: { turns: number }): FauxResponseStep[] => [
  ...Array.from({ length: 60 }, (_, i) => () => (counter.turns++, i === 0 ? first : i % 2 === 1 ? write(review.replace('constant', `constant${i}`)) : call('submit_review'))),
  recorder(seen)(fauxAssistantMessage('never')),
];

test('a closed PR ends the run at the first submit: it is refused for good, not sent back for revision', async () => {
  const counter = { turns: 0 };
  const { done, service, session } = await reviewRun((seen) => loop(checkout(), seen, counter), { state: 'closed' });
  assert.deepEqual([done.status, counter.turns, service.posted.length], ['done', 3, 0]);
  await session.close();
});

test('submits that keep failing a gate stop at the gate limit: the version released there is final, and the second change after it ends the run', async () => {
  const counter = { turns: 0 };
  const steps = Array.from({ length: 40 }, (_, i) => () => (counter.turns++, i === 0 ? checkout() : i % 2 === 1 ? write(asksButApproves(i)) : call('submit_review')));
  const { done, service, session } = await reviewRun(() => steps);
  assert.deepEqual([done.status, counter.turns, service.posted.length], ['done', 1 + 2 * 7, 1]);
  await session.close();
});

test('non-https and scheme-less made-up review links are caught, and repeated bad links stop at the retry bound', async () => {
  const { again, seen, session } = await rereview((step) => [
    step(write(resolved)), step(call('submit_review')),
    step(fauxAssistantMessage('Approve: http://github.com/acme/widgets/pull/7#pullrequestreview-111')),
    step(fauxAssistantMessage('Approve: github.com/acme/widgets/pull/7#pullrequestreview-222')),
    step(fauxAssistantMessage('Approve: github.com/acme/widgets/pull/7#pullrequestreview-333')),
  ]);
  assert.equal(again.status === 'done' && again.answer, 'Approve: github.com/acme/widgets/pull/7#pullrequestreview-333');
  assert.match(seen[6]!, /Your reply links http:\/\/github\.com\/acme\/widgets\/pull\/7#pullrequestreview-111/);
  assert.match(seen[7]!, /Your reply links github\.com\/acme\/widgets\/pull\/7#pullrequestreview-222/);
  assert.equal(seen.length, 8);
  await session.close();
});

test('a review file edited via bash is caught as unsubmitted, and repeated unsubmitted yields stop at the retry bound', async () => {
  const { again, seen, service, session } = await rereview((step) => [
    step(call('bash', { command: `printf '%s\n' ${JSON.stringify(resolved)} > artifacts/review.md` })),
    step(fauxAssistantMessage('Approve 1.')), step(fauxAssistantMessage('Approve 2.')), step(fauxAssistantMessage('Approve 3.')),
  ]);
  assert.equal(again.status === 'done' && again.answer, 'Approve 3.');
  assert.match(seen[5]!, /artifacts\/review\.md changed after github\.review v1/);
  assert.match(seen[6]!, /artifacts\/review\.md changed after github\.review v1/);
  assert.deepEqual([seen.length, service.posted.length], [7, 1]);
  await session.close();
});

test('unified github session posts judged PR reviews while leaving plan and PR yield hooks inert', async () => {
  const run = await reviewRun((seen) => {
    const step = recorder(seen);
    return [checkout(), step(write(review)), step(call('submit_review')), step(fauxAssistantMessage('Approved.'))];
  });
  assert.deepEqual([run.done.status, run.service.posted.length, run.service.posted[0]?.event], ['done', 1, 'APPROVE']);
  await run.session.close();
});

test('githubSessionExtensions honors deferred flag on GitHub and artifact tools', () => {
  const base = { serviceUrl: 'http://127.0.0.1:1', serviceToken: 'tok', repoDir: '/tmp/repo' };
  const toolsOf = (deferred?: boolean) => githubSessionExtensions({ ...base, ...(deferred !== undefined && { deferred }) }).flatMap((e) => e.tools ?? []);
  const eager = Object.fromEntries(toolsOf().map((t) => [t.name, Boolean(t.deferred)]));
  const lazy = Object.fromEntries(toolsOf(true).map((t) => [t.name, Boolean(t.deferred)]));
  for (const name of ['checkout_pr', 'checkout_task', 'deliver', 'submit_review', 'submit_plan']) {
    assert.deepEqual([eager[name], lazy[name]], [false, true], name);
  }
});
