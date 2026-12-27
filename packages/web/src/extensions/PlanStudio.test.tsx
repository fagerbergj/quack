import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { Approval, SealedArtifact } from '../api.ts';
import { jsonRes } from '../test-harness.ts';
import { github } from './github.ts';
import { formatPlanFeedback, parsePlanFeedback, parsePlanMarkdown, PLAN_APPROVED_KIND, PLAN_CHANGES_KIND, PLAN_KIND, PlanCard, PlanDecisionCard, PlanStudio } from './PlanStudio.tsx';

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

const PLAN_ARTIFACT: SealedArtifact = { kind: PLAN_KIND, version: 1, hash: 'h1', content: PLAN_MD, sealedAt: 100 };
const PLAN_APPROVAL: Approval = { id: 'app-1', tool: 'propose_plan', args: { version: 1, title: 'Add webhook retry queue' }, requestedAt: 100 };

function renderPlanStudio(over: { artifacts?: SealedArtifact[]; approvals?: Approval[]; decided?: (id: string) => void } = {}) {
  const decided = over.decided ?? vi.fn<(id: string) => void>();
  render(
    <PlanStudio
      sessionKey="impl:acme/app#10"
      artifacts={over.artifacts ?? [PLAN_ARTIFACT]}
      approvals={over.approvals ?? [PLAN_APPROVAL]}
      running={false} decided={decided} questions={[]} activity="" stand={() => undefined}
    />,
  );
  return decided;
}

test('PlanCard and PlanDecisionCard render structured sections and formatted review feedback', () => {
  render(<PlanCard artifact={PLAN_ARTIFACT} />);
  expect(screen.getByRole('heading', { name: 'Add webhook retry queue' })).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Goal' })).toHaveTextContent(/exponential backoff/);
  expect(screen.getByRole('region', { name: 'Verification' })).toHaveTextContent(/queue\.test\.ts/);

  const feedback = formatPlanFeedback('Please tighten the backoff cap.', [{ id: '1', section: 'Approach', body: 'Cap backoff at 5 minutes.' }]);
  expect(parsePlanFeedback(feedback)).toEqual({ note: 'Please tighten the backoff cap.', comments: [{ section: 'Approach', body: 'Cap backoff at 5 minutes.' }] });

  render(<PlanDecisionCard artifact={{ kind: PLAN_CHANGES_KIND, version: 1, hash: 'h2', content: JSON.stringify({ version: 1, note: feedback }), sealedAt: 200 }} />);
  expect(screen.getByText('Plan changes requested')).toBeInTheDocument();
  expect(screen.getByText('Cap backoff at 5 minutes.')).toBeInTheDocument();

  render(<PlanDecisionCard artifact={{ kind: PLAN_APPROVED_KIND, version: 1, hash: 'h3', content: JSON.stringify({ version: 2, note: 'Approved v2' }), sealedAt: 300 }} />);
  expect(screen.getByText('Plan approved')).toBeInTheDocument();
  expect(screen.getByText('v2')).toBeInTheDocument();
});

test('PlanStudio lets a reviewer pin section comments, request changes, or approve the plan', async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') });
    return jsonRes({ resolved: true });
  }));
  try {
    const decided = renderPlanStudio();
    expect(screen.getByText('Awaiting approval')).toBeInTheDocument();
    const approach = screen.getByRole('region', { name: 'Approach' });
    fireEvent.click(within(approach).getByRole('button', { name: 'Comment' }));
    fireEvent.change(within(approach).getByPlaceholderText(/Comment on Approach/i), { target: { value: 'Use jittered backoff' } });
    fireEvent.click(within(approach).getByRole('button', { name: 'Add comment' }));

    fireEvent.change(screen.getByPlaceholderText(/Optional note or requested changes/i), { target: { value: 'One tweak' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]!.url).toContain('asks/app-1');
    const r0 = requests[0]!.body.resolution as { choice?: string; reason?: string };
    expect(r0.choice).toBe('reject');
    expect(String(r0.reason)).toContain('Use jittered backoff');
    expect(decided).toHaveBeenCalledWith('app-1');

    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect((requests[1]!.body.resolution as { choice?: string }).choice).toBe('approve');
  } finally { vi.unstubAllGlobals(); }
});

test('PlanStudio keeps draft comment IDs unique across removals and ignores headings inside unterminated fences', () => {
  const parsed = parsePlanMarkdown('# Title\n\n## Approach\n```ts\n## Not a heading\n');
  expect(parsed.sections).toHaveLength(1);
  expect(parsed.sections[0]!.heading).toBe('Approach');

  renderPlanStudio();
  const addOn = (section: string, text: string) => {
    const region = screen.getByRole('region', { name: section });
    fireEvent.click(within(region).getByRole('button', { name: 'Comment' }));
    fireEvent.change(within(region).getByPlaceholderText(new RegExp(`Comment on ${section}`, 'i')), { target: { value: text } });
    fireEvent.click(within(region).getByRole('button', { name: 'Add comment' }));
  };

  addOn('Goal', 'First goal note');
  addOn('Approach', 'First approach note');
  fireEvent.click(screen.getByRole('button', { name: 'Remove comment on Goal' }));
  addOn('Approach', 'Second approach note');

  const removeApproach = screen.getAllByRole('button', { name: 'Remove comment on Approach' });
  expect(removeApproach).toHaveLength(2);
  fireEvent.click(removeApproach[0]!);
  expect(screen.queryByText('First approach note')).not.toBeInTheDocument();
  expect(screen.getByText('Second approach note')).toBeInTheDocument();
});

test('PlanStudio displays judge rubric check results when the plan carries a verdict', () => {
  renderPlanStudio({
    artifacts: [{
      ...PLAN_ARTIFACT, hash: 'h-verdict',
      verdict: { passed: true, gatesFailed: [], score: 1, checks: [{ criterion: 'codebase_grounding', id: 'paths_grounded', label: 'Cited repository path does not exist', weight: 'gate', met: 1, notes: [] }] },
    }],
    approvals: [],
  });
  expect(screen.getByText('Double-check passed')).toBeInTheDocument();
});

test('github extension matches implementation.plan artifact kinds and lazily renders plan cards', async () => {
  expect(github.studio?.kinds).toEqual(['implementation.plan']);
  const approved: SealedArtifact = { kind: 'implementation.plan.approved', version: 1, hash: 'h2', content: JSON.stringify({ version: 1, note: 'Looks good' }), sealedAt: 200 };
  const changes: SealedArtifact = { kind: 'implementation.plan.changes', version: 1, hash: 'h3', content: JSON.stringify({ version: 1, note: 'Fix retry cap' }), sealedAt: 300 };

  expect(github.artifact?.(PLAN_ARTIFACT, false)).toEqual({ name: 'Plan' });
  expect(github.artifact?.(approved, false)).toEqual({ name: 'Plan approved' });
  expect(github.artifact?.(changes, false)).toEqual({ name: 'Plan changes' });

  const planCard = github.card?.(PLAN_ARTIFACT);
  expect(planCard).toBeTruthy();
  render(<>{planCard}</>);
  expect(await screen.findByRole('heading', { name: 'Add webhook retry queue' })).toBeInTheDocument();

  const decisionCard = github.card?.(approved);
  expect(decisionCard).toBeTruthy();
  render(<>{decisionCard}</>);
  expect(await screen.findByText('Plan approved')).toBeInTheDocument();
});
