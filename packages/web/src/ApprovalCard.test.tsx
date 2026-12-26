import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import type { Ask } from './api.ts';
import { ApprovalCard, classifyApprovalRisk, describe, Needs } from './Needs.tsx';
import type { Row } from './sessions.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('ApprovalCard renders approvalSummary and a scannable expandable preview list while keeping raw args clean in Raw parameters', async () => {
  const preview = Array.from({ length: 8 }, (_, i) => ({ title: `Promo email #${i + 1}`, subtitle: `deals${i + 1}@store.example` }));
  const args = {
    account: 'me@gmail.com',
    messageIds: preview.map((_, i) => `m-${i + 1}`),
    approvalSummary: 'Move 8 emails to Trash (me@gmail.com)',
    preview,
  };
  expect(describe(args)).toBe('Move 8 emails to Trash (me@gmail.com)');
  expect(describe({ summary: 'Fallback summary' })).toBe('Fallback summary');

  render(
    <ApprovalCard
      sessionKey="home:main"
      title="quack"
      a={{ id: 'ask-1', tool: 'gmail_trash', args, requestedAt: 1_700_000_000_000 }}
      now={1_700_000_000_000}
      done={vi.fn()}
    />,
  );

  expect(screen.getByText('Move 8 emails to Trash (me@gmail.com)')).toBeInTheDocument();
  expect(screen.getByText('Why it paused')).toBeInTheDocument();
  expect(screen.getByText('What happens next')).toBeInTheDocument();
  expect(screen.getByText('High risk')).toBeInTheDocument();
  expect(screen.getByText('Promo email #1')).toBeInTheDocument();
  expect(screen.getByText('deals1@store.example')).toBeInTheDocument();
  expect(screen.queryByText('Promo email #7')).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Show all 8 items (+2 more)' }));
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
      sessionKey="dependabot-alert:fagerbergj/quack#21"
      title="Dependabot alert #21 (zod)"
      a={{
        id: 'ask-2',
        tool: 'dismiss_dependabot_alert',
        args: { repository: 'fagerbergj/quack', number: 21, reason: 'tolerable_risk', summary: longSummary },
        requestedAt: 1_700_000_000_000,
      }}
      now={1_700_000_000_000}
      done={vi.fn()}
      inSession
    />,
  );

  expect(screen.getByRole('heading', { name: 'Dismiss dependabot alert' })).toBeInTheDocument();
  expect(screen.getByText('Dependency path:')).toBeInTheDocument();
  expect(screen.getByText('Reachability:')).toBeInTheDocument();
  expect(screen.getByText('Upstream status:')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Dependabot alert #21 (zod)' })).toBeNull();
});

test('ApprovalCard shows approvalSummary as headline and summary as body when both are provided', () => {
  render(
    <ApprovalCard
      sessionKey="dependabot-alert:fagerbergj/quack#21"
      title="Dependabot alert #21 (zod)"
      a={{
        id: 'ask-3',
        tool: 'dismiss_dependabot_alert',
        args: {
          repository: 'fagerbergj/quack',
          number: 21,
          reason: 'tolerable_risk',
          approvalSummary: 'Dismiss Dependabot alert #21 (tolerable risk) on fagerbergj/quack',
          summary: 'Only used internally by A2UI.',
          preview: [{ title: 'GitHub dismissal comment', subtitle: 'Nested under @a2ui only.' }],
        },
        requestedAt: 1_700_000_000_000,
      }}
      now={1_700_000_000_000}
      done={vi.fn()}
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
  const user = userEvent.setup();
  const now = 1_700_000_060_000;
  const patched: Array<{ url: string; body: unknown }> = [];

  const asks: Ask[] = [
    {
      id: 'high-1',
      session: 'gh:1',
      type: 'approval',
      state: 'pending',
      createdAt: new Date(now - 60_000).toISOString(),
      toolCall: { tool: 'git_push', args: { approvalSummary: 'Force push release branch' } },
    },
    {
      id: 'routine-1',
      session: 'mail:1',
      type: 'approval',
      state: 'pending',
      createdAt: new Date(now - 30_000).toISOString(),
      toolCall: { tool: 'gmail_label', args: { approvalSummary: 'Label 4 receipts' } },
    },
    {
      id: 'routine-2',
      session: 'mail:2',
      type: 'approval',
      state: 'pending',
      createdAt: new Date(now - 20_000).toISOString(),
      toolCall: { tool: 'gmail_archive', args: { approvalSummary: 'Archive 3 newsletters' } },
    },
    {
      id: 'q-1',
      session: 'home:main',
      type: 'question',
      state: 'pending',
      createdAt: new Date(now - 10_000).toISOString(),
      prompt: {
        title: 'Pick triage lane',
        question: 'Pick triage lane',
        options: ['Archive', 'Keep in inbox', 'You decide'],
        suggested: 0,
        evidence: null,
        freeText: false,
      },
    },
  ];

  const makeRow = (key: string, agent: string, title: string, over: Partial<Row> = {}): Row => ({
    key,
    agent,
    title,
    state: 'idle',
    createdAt: new Date(now).toISOString(),
    lastActivity: new Date(now).toISOString(),
    cost: { currencyCode: 'USD', amountMicros: '0' },
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    spend: { cost: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    multiRepo: false,
    pendingAsks: 1,
    failures: [],
    ...over,
  });

  const rows: Row[] = [
    makeRow('gh:1', 'impl', 'Release PR', { oldestAskAt: new Date(now - 60_000).toISOString() }),
    makeRow('mail:1', 'mail', 'Receipts triage', { oldestAskAt: new Date(now - 30_000).toISOString() }),
    makeRow('mail:2', 'mail', 'Newsletter cleanup', { oldestAskAt: new Date(now - 20_000).toISOString() }),
    makeRow('home:main', 'quack', 'Home', { oldestAskAt: new Date(now - 10_000).toISOString() }),
    makeRow('job:fail', 'doctor', 'Broken job', { pendingAsks: 0, failures: [{ step: 'scan', error: 'timeout' }] }),
  ];

  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'PATCH') {
      patched.push({ url, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify({ resolved: true }), { status: 200 });
    }
    if (url.startsWith('asks')) {
      return new Response(JSON.stringify({ asks }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));

  const reload = vi.fn();
  render(<Needs rows={rows} now={now} reload={reload} />);

  expect(await screen.findByRole('heading', { name: 'Needs careful review 1' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Routine 2' })).toBeInTheDocument();

  // High-risk approval has no checkbox (locked out of bulk selection); routine approvals have checkboxes.
  const highCard = screen.getByRole('heading', { name: 'Force push release branch' }).closest('section')!;
  expect(within(highCard).queryByRole('checkbox')).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Select approval Label 4 receipts' })).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'Select approval Archive 3 newsletters' })).toBeInTheDocument();

  // QuestionCard preserves 1-tap options + Suggested + You decide, and FailedCard keeps its deep link.
  const qCard = screen.getByRole('region', { name: 'Question' });
  expect(within(qCard).getByText('Suggested')).toBeInTheDocument();
  expect(within(qCard).getByRole('button', { name: 'You decide' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Broken job' })).toHaveAttribute('href', '#/s/job%3Afail');

  // Batch-select and approve all routine items; high-risk stays waiting.
  await user.click(screen.getByRole('button', { name: 'Select all routine' }));
  await user.click(screen.getByRole('button', { name: 'Approve 2 selected' }));

  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Routine 2' })).toBeNull());
  expect(patched.map((p) => p.url).sort()).toEqual([
    'sessions/mail%3A1/asks/routine-1',
    'sessions/mail%3A2/asks/routine-2',
  ]);
  expect(screen.getByRole('status')).toHaveTextContent('Approved 2 routine actions');
  expect(screen.getByRole('heading', { name: 'Force push release branch' })).toBeInTheDocument();

  // Reject the high-risk item with a reason, then inspect the Resolved tab audit trail.
  await user.click(within(highCard).getByRole('button', { name: 'Reject Release PR' }));
  await user.type(within(highCard).getByRole('textbox', { name: 'Reason' }), 'wait for QA');
  await user.click(within(highCard).getByRole('button', { name: 'Confirm reject Release PR' }));

  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Force push release branch' })).toBeNull());
  expect(screen.getByRole('status')).toHaveTextContent('Rejected Force push release branch');

  await user.click(screen.getByRole('tab', { name: /Resolved/ }));
  expect(screen.getByText('Force push release branch')).toBeInTheDocument();
  expect(screen.getByText('wait for QA')).toBeInTheDocument();
  expect(screen.getByText('Label 4 receipts')).toBeInTheDocument();
  expect(screen.getByText('Archive 3 newsletters')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Force push release branch/ })).toHaveAttribute('href', '#/s/gh%3A1');
});
