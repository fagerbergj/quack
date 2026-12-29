import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { Ask, Session } from './api.ts';
import { ApprovalCard, classifyApprovalRisk, describe, Needs } from './Needs.tsx';
import { rowOf, type Row } from './sessions.ts';
import { ask, jsonRes, sess } from './test-harness.ts';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const T0 = 1_700_000_000_000;

test('ApprovalCard renders approvalSummary and a scannable expandable preview list while keeping raw args clean in Raw parameters', () => {
  const preview = Array.from({ length: 8 }, (_, i) => ({ title: `Promo email #${i + 1}`, subtitle: `deals${i + 1}@store.example` }));
  const args = { account: 'me@gmail.com', messageIds: preview.map((_, i) => `m-${i + 1}`), approvalSummary: 'Move 8 emails to Trash (me@gmail.com)', preview };
  expect(describe(args)).toBe('Move 8 emails to Trash (me@gmail.com)');
  expect(describe({ summary: 'Fallback summary' })).toBe('Fallback summary');

  render(<ApprovalCard sessionKey="home:main" title="quack" a={{ id: 'ask-1', tool: 'gmail_trash', args, requestedAt: T0 }} now={T0} done={vi.fn()} />);
  for (const t of ['Move 8 emails to Trash (me@gmail.com)', 'High risk', 'Promo email #1', 'deals1@store.example']) {
    expect(screen.getByText(t)).toBeInTheDocument();
  }
  expect(screen.queryByText('Why it paused')).not.toBeInTheDocument();
  expect(screen.queryByText('What happens next')).not.toBeInTheDocument();
  expect(screen.queryByText('Promo email #7')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Show all 8 items (+2 more)' }));
  expect(screen.getByText('Promo email #8')).toBeInTheDocument();

  const details = screen.getByText('Raw parameters').closest('details')!;
  expect(within(details).queryByText('approvalSummary')).toBeNull();
  expect(within(details).queryByText('preview')).toBeNull();
  expect(within(details).getByText('me@gmail.com')).toBeInTheDocument();
});

test('ApprovalCard splits long labeled summaries into readable body sections and hides redundant session link inside a session', () => {
  const longSummary = 'Dependency path: packages/web depends on @a2ui/react. Reachability: only validates internal cards. Upstream status: latest @a2ui still uses zod 3.';
  render(
    <ApprovalCard
      sessionKey="dependabot-alert:fagerbergj/quack#21" title="Dependabot alert #21 (zod)"
      a={{ id: 'ask-2', tool: 'dismiss_dependabot_alert', args: { repository: 'fagerbergj/quack', number: 21, reason: 'tolerable_risk', summary: longSummary }, requestedAt: T0 }}
      now={T0} done={vi.fn()} inSession
    />,
  );
  expect(screen.getByRole('heading', { name: 'Dismiss dependabot alert' })).toBeInTheDocument();
  for (const l of ['Dependency path:', 'Reachability:', 'Upstream status:']) expect(screen.getByText(l)).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Dependabot alert #21 (zod)' })).toBeNull();
});

test('ApprovalCard shows approvalSummary as headline and summary as body when both are provided', () => {
  render(
    <ApprovalCard
      sessionKey="dependabot-alert:fagerbergj/quack#21" title="Dependabot alert #21 (zod)"
      a={{
        id: 'ask-3', tool: 'dismiss_dependabot_alert', requestedAt: T0,
        args: {
          repository: 'fagerbergj/quack', number: 21, reason: 'tolerable_risk',
          approvalSummary: 'Dismiss Dependabot alert #21 (tolerable risk) on fagerbergj/quack',
          summary: 'Only used internally by A2UI.',
          preview: [{ title: 'GitHub dismissal comment', subtitle: 'Nested under @a2ui only.' }],
        },
      }}
      now={T0} done={vi.fn()}
    />,
  );
  expect(screen.getByRole('heading', { name: 'Dismiss Dependabot alert #21 (tolerable risk) on fagerbergj/quack' })).toBeInTheDocument();
  expect(screen.getByText('Only used internally by A2UI.')).toBeInTheDocument();
  expect(screen.getByText('Nested under @a2ui only.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Dependabot alert #21 (zod)' })).toBeInTheDocument();
});

test('classifyApprovalRisk separates destructive/external mutations from routine non-destructive actions', () => {
  for (const tool of ['gmail_delete', 'gmail_trash', 'gmail_create_filter', 'gmail_unsubscribe', 'discard_draft', 'github_merge_pr', 'git_push', 'gmail_send', 'bash', 'deploy_prod', 'rotate_secret']) {
    expect(classifyApprovalRisk(tool)).toBe('high');
  }
  for (const tool of ['file_read', 'gmail_label', 'gmail_modify_labels', 'gmail_archive', 'gmail_create_draft', 'hold_email']) {
    expect(classifyApprovalRisk(tool)).toBe('routine');
  }
});

test('Needs stratifies high-risk vs routine approvals, batches routine selections, preserves Questions/FailedCard, and tracks Waiting | Resolved audit trail', async () => {
  const now = T0 + 60_000;
  const patched: Array<{ url: string; body: unknown }> = [];
  const isoAt = (agoMs: number) => new Date(now - agoMs).toISOString();

  const asks = [
    ask('gh:1', 'high-1', { createdAt: isoAt(60_000), toolCall: { tool: 'git_push', args: { approvalSummary: 'Force push release branch' } } }),
    ask('mail:1', 'routine-1', { createdAt: isoAt(30_000), toolCall: { tool: 'gmail_label', args: { approvalSummary: 'Label 4 receipts' } } }),
    ask('mail:2', 'routine-2', { createdAt: isoAt(20_000), toolCall: { tool: 'gmail_archive', args: { approvalSummary: 'Archive 3 newsletters' } } }),
    ask('home:main', 'q-1', { type: 'question', createdAt: isoAt(10_000), toolCall: undefined, prompt: { title: 'Pick triage lane', question: 'Pick triage lane', options: ['Archive', 'Keep in inbox', 'You decide'], suggested: 0, evidence: null, freeText: false } }),
  ] as Ask[];

  const makeRow = (key: string, agent: string, title: string, over: Partial<Row> = {}): Row => ({
    ...rowOf(sess(key, { agent, title, state: 'idle', createdAt: isoAt(0), lastActivity: isoAt(0), pendingAsks: 1 }) as Session, false),
    ...over,
  });

  const rows: Row[] = [
    makeRow('gh:1', 'impl', 'Release PR', { oldestAskAt: isoAt(60_000) }),
    makeRow('mail:1', 'mail', 'Receipts triage', { oldestAskAt: isoAt(30_000) }),
    makeRow('mail:2', 'mail', 'Newsletter cleanup', { oldestAskAt: isoAt(20_000) }),
    makeRow('home:main', 'quack', 'Home', { oldestAskAt: isoAt(10_000) }),
    makeRow('job:fail', 'doctor', 'Broken job', { pendingAsks: 0, failures: [{ step: 'scan', error: 'timeout' }] }),
  ];

  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'PATCH') { patched.push({ url, body: JSON.parse(init.body as string) }); return jsonRes({ resolved: true }); }
    return jsonRes(url.startsWith('asks') ? { asks } : {});
  }));

  render(<Needs rows={rows} now={now} reload={vi.fn()} />);

  expect(await screen.findByRole('heading', { name: 'Needs careful review 1' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Routine 2' })).toBeInTheDocument();

  const highCard = screen.getByRole('heading', { name: 'Force push release branch' }).closest('section')!;
  expect(within(highCard).queryByRole('checkbox')).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Select approval Label 4 receipts' })).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'Select approval Archive 3 newsletters' })).toBeInTheDocument();

  const qCard = screen.getByRole('region', { name: 'Question' });
  expect(within(qCard).getByText('Suggested')).toBeInTheDocument();
  expect(within(qCard).getByRole('button', { name: 'You decide' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Broken job' })).toHaveAttribute('href', '#/s/job%3Afail');

  fireEvent.click(screen.getByRole('button', { name: 'Select all routine' }));
  fireEvent.click(screen.getByRole('button', { name: 'Approve 2 selected' }));

  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Routine 2' })).toBeNull());
  expect(patched.map((p) => p.url).sort()).toEqual(['sessions/mail%3A1/asks/routine-1', 'sessions/mail%3A2/asks/routine-2']);
  expect(screen.getByRole('status')).toHaveTextContent('Approved 2 routine actions');
  expect(screen.getByRole('heading', { name: 'Force push release branch' })).toBeInTheDocument();

  fireEvent.click(within(highCard).getByRole('button', { name: 'Reject Release PR' }));
  fireEvent.change(within(highCard).getByRole('textbox', { name: 'Reason' }), { target: { value: 'wait for QA' } });
  fireEvent.click(within(highCard).getByRole('button', { name: 'Confirm reject Release PR' }));

  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Force push release branch' })).toBeNull());
  expect(screen.getByRole('status')).toHaveTextContent('Rejected Force push release branch');

  fireEvent.click(screen.getByRole('tab', { name: /Resolved/ }));
  for (const t of ['Force push release branch', 'wait for QA', 'Label 4 receipts', 'Archive 3 newsletters']) expect(screen.getByText(t)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Force push release branch/ })).toHaveAttribute('href', '#/s/gh%3A1');
});
