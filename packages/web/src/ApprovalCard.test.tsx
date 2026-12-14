import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { ApprovalCard, describe } from './Needs.tsx';

test('ApprovalCard renders approvalSummary and a scannable expandable preview list while keeping raw args clean in Details', async () => {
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
  expect(screen.getByText('Promo email #1')).toBeInTheDocument();
  expect(screen.getByText('deals1@store.example')).toBeInTheDocument();
  expect(screen.queryByText('Promo email #7')).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Show all 8 items (+2 more)' }));
  expect(screen.getByText('Promo email #8')).toBeInTheDocument();

  const details = screen.getByText('Details').closest('details')!;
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
