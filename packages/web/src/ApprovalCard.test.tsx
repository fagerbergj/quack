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
