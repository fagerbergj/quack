import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import type { Approval, SealedArtifact } from '../api.ts';
import { formatPlanFeedback, parsePlanFeedback, parsePlanMarkdown, PLAN_APPROVED_KIND, PLAN_CHANGES_KIND, PLAN_KIND, PlanCard, PlanDecisionCard, PlanStudio } from './PlanStudio.tsx';
import { github } from './github.ts';

afterEach(() => vi.restoreAllMocks());

const PLAN_MD = `# Add webhook retry queue

## Goal
Persist failed webhook deliveries and retry them with exponential backoff.

## Approach
Store pending deliveries in SQLite and drain them on a periodic timer.

## Files & Changes
- \`packages/github/src/queue.ts\`: add SQLite retry queue.

## Verification
- \`node --test packages/github/test/queue.test.ts\`
`;

test('PlanCard and PlanDecisionCard render structured sections and formatted review feedback', () => {
  const plan: SealedArtifact = { kind: PLAN_KIND, version: 1, hash: 'h1', content: PLAN_MD, sealedAt: 100 };
  render(<PlanCard artifact={plan} />);
  expect(screen.getByRole('heading', { name: 'Add webhook retry queue' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Goal' })).toHaveTextContent(/exponential backoff/);
  expect(screen.getByRole('region', { name: 'Verification' })).toHaveTextContent(/queue\.test\.ts/);

  const feedback = formatPlanFeedback('Please tighten the backoff cap.', [{ id: '1', section: 'Approach', body: 'Cap backoff at 5 minutes.' }]);
  expect(parsePlanFeedback(feedback)).toEqual({
    note: 'Please tighten the backoff cap.',
    comments: [{ section: 'Approach', body: 'Cap backoff at 5 minutes.' }],
  });

  const changes: SealedArtifact = {
    kind: PLAN_CHANGES_KIND,
    version: 1,
    hash: 'h2',
    content: JSON.stringify({ version: 1, note: feedback }),
    sealedAt: 200,
  };
  render(<PlanDecisionCard artifact={changes} />);
  expect(screen.getByText('Plan changes requested')).toBeInTheDocument();
  expect(screen.getByText('Cap backoff at 5 minutes.')).toBeInTheDocument();

  const approved: SealedArtifact = {
    kind: PLAN_APPROVED_KIND,
    version: 1,
    hash: 'h3',
    content: JSON.stringify({ version: 2, note: 'Approved v2' }),
    sealedAt: 300,
  };
  render(<PlanDecisionCard artifact={approved} />);
  expect(screen.getByText('Plan approved')).toBeInTheDocument();
  expect(screen.getByText('v2')).toBeInTheDocument();
});

test('PlanStudio lets a reviewer pin section comments, request changes, or approve the plan', async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') });
    return Response.json({ resolved: true });
  }));

  const decided = vi.fn();
  const artifacts: SealedArtifact[] = [{ kind: PLAN_KIND, version: 1, hash: 'h1', content: PLAN_MD, sealedAt: 100 }];
  const approvals: Approval[] = [{ id: 'app-1', tool: 'propose_plan', args: { version: 1, title: 'Add webhook retry queue' }, requestedAt: 100 }];

  render(
    <PlanStudio
      sessionKey="impl:acme/app#10"
      artifacts={artifacts}
      approvals={approvals}
      running={false}
      decided={decided}
      questions={[]}
      activity=""
      stand={() => undefined}
    />,
  );

  expect(screen.getByText('Awaiting approval')).toBeInTheDocument();
  const approach = screen.getByRole('region', { name: 'Approach' });
  await userEvent.click(within(approach).getByRole('button', { name: 'Comment' }));
  await userEvent.type(within(approach).getByPlaceholderText(/Comment on Approach/i), 'Use jittered backoff');
  await userEvent.click(within(approach).getByRole('button', { name: 'Add comment' }));

  await userEvent.type(screen.getByPlaceholderText(/Optional note or requested changes/i), 'One tweak');
  await userEvent.click(screen.getByRole('button', { name: 'Request changes' }));

  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toContain('asks/app-1');
  const r0 = requests[0]!.body.resolution as { choice?: string; reason?: string };
  expect(r0.choice).toBe('reject');
  expect(String(r0.reason)).toContain('Use jittered backoff');
  expect(decided).toHaveBeenCalledWith('app-1');

  await userEvent.click(screen.getByRole('button', { name: 'Approve plan' }));
  expect(requests).toHaveLength(2);
  const r1 = requests[1]!.body.resolution as { choice?: string };
  expect(r1.choice).toBe('approve');
});

test('PlanStudio keeps draft comment IDs unique across removals and ignores headings inside unterminated fences', async () => {
  const parsed = parsePlanMarkdown('# Title\n\n## Approach\n```ts\n## Not a heading\n');
  expect(parsed.sections).toHaveLength(1);
  expect(parsed.sections[0]!.heading).toBe('Approach');

  const artifacts: SealedArtifact[] = [{ kind: PLAN_KIND, version: 1, hash: 'h1', content: PLAN_MD, sealedAt: 100 }];
  const approvals: Approval[] = [{ id: 'app-1', tool: 'propose_plan', args: { version: 1 }, requestedAt: 100 }];
  render(
    <PlanStudio
      sessionKey="impl:acme/app#10"
      artifacts={artifacts}
      approvals={approvals}
      running={false}
      decided={vi.fn()}
      questions={[]}
      activity=""
      stand={() => undefined}
    />,
  );

  const addOn = async (section: string, text: string) => {
    const region = screen.getByRole('region', { name: section });
    await userEvent.click(within(region).getByRole('button', { name: 'Comment' }));
    await userEvent.type(within(region).getByPlaceholderText(new RegExp(`Comment on ${section}`, 'i')), text);
    await userEvent.click(within(region).getByRole('button', { name: 'Add comment' }));
  };

  await addOn('Goal', 'First goal note');
  await addOn('Approach', 'First approach note');
  await userEvent.click(screen.getByRole('button', { name: 'Remove comment on Goal' }));
  await addOn('Approach', 'Second approach note');

  // Removing the first Approach comment must leave the second intact (no id collision).
  const removeApproach = screen.getAllByRole('button', { name: 'Remove comment on Approach' });
  expect(removeApproach).toHaveLength(2);
  await userEvent.click(removeApproach[0]!);
  expect(screen.queryByText('First approach note')).not.toBeInTheDocument();
  expect(screen.getByText('Second approach note')).toBeInTheDocument();
});

test('PlanStudio displays judge rubric check results when the plan carries a verdict', () => {
  const artifacts: SealedArtifact[] = [{
    kind: PLAN_KIND,
    version: 1,
    hash: 'h-verdict',
    content: PLAN_MD,
    sealedAt: 100,
    verdict: {
      passed: true,
      gatesFailed: [],
      score: 1,
      checks: [
        { criterion: 'codebase_grounding', id: 'paths_grounded', label: 'Cited repository path does not exist', weight: 'gate', met: 1, notes: [] },
      ],
    },
  }];
  render(
    <PlanStudio
      sessionKey="impl:acme/app#10"
      artifacts={artifacts}
      approvals={[]}
      running={false}
      decided={vi.fn()}
      questions={[]}
      activity=""
      stand={() => undefined}
    />,
  );
  expect(screen.getByText('Double-check passed')).toBeInTheDocument();
});

test('github extension matches implementation.plan artifact kinds and lazily renders plan cards', async () => {
  expect(github.studio?.kinds).toEqual(['implementation.plan']);
  const plan: SealedArtifact = { kind: 'implementation.plan', version: 1, hash: 'h1', content: PLAN_MD, sealedAt: 100 };
  const approved: SealedArtifact = { kind: 'implementation.plan.approved', version: 1, hash: 'h2', content: JSON.stringify({ version: 1, note: 'Looks good' }), sealedAt: 200 };
  const changes: SealedArtifact = { kind: 'implementation.plan.changes', version: 1, hash: 'h3', content: JSON.stringify({ version: 1, note: 'Fix retry cap' }), sealedAt: 300 };

  expect(github.artifact?.(plan, false)).toEqual({ name: 'Plan' });
  expect(github.artifact?.(approved, false)).toEqual({ name: 'Plan approved' });
  expect(github.artifact?.(changes, false)).toEqual({ name: 'Plan changes' });

  const planCard = github.card?.(plan);
  expect(planCard).toBeTruthy();
  render(<>{planCard}</>);
  expect(await screen.findByRole('heading', { name: 'Add webhook retry queue' })).toBeInTheDocument();

  const decisionCard = github.card?.(approved);
  expect(decisionCard).toBeTruthy();
  render(<>{decisionCard}</>);
  expect(await screen.findByText('Plan approved')).toBeInTheDocument();
});
