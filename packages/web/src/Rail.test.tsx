import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { setSessionModel } from './api.ts';
import { RailBody } from './Rail.tsx';
import { needId } from './sessions.ts';

afterEach(() => (vi.unstubAllGlobals(), document.querySelector('section[id]')?.remove()));

async function jumpTo(reduce: boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: reduce && q.includes('prefers-reduced-motion'), addEventListener() {}, removeEventListener() {} }));
  const target = document.body.appendChild(document.createElement('section'));
  target.id = needId('q1');
  const scroll = (target.scrollIntoView = vi.fn());
  const q = { id: 'q1', question: 'Ship it?', options: [], evidence: null, askedAt: 1 };
  render(<RailBody sessionKey="ui:u1" title="t" view={{ items: [] } as never} meta={[]} items={[]} approvals={[]} questions={[q]} />);
  await userEvent.click(screen.getByRole('button', { name: 'Ship it?' }));
  return scroll;
}

test('a jump from the rail scrolls smoothly', async () => {
  expect(await jumpTo(false)).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
});

test('a jump from the rail does not animate for a person who asked for reduced motion', async () => {
  expect(await jumpTo(true)).toHaveBeenCalledWith({ behavior: 'auto', block: 'start' });
});

const sealed = (n: number) => ({ kind: 'review', version: n, sealedAt: n * 1000, content: '', summary: '' }) as never;
const versionsOf = (n: number) => render(<RailBody sessionKey="ui:u1" title="t" view={{ items: [] } as never} meta={[]} items={Array.from({ length: n }, (_, i) => sealed(i + 1))} approvals={[]} questions={[]} />);

test('a long version history shows the latest three, newest first, and expands and collapses on request', async () => {
  versionsOf(8);
  const list = () => screen.getAllByRole('button', { name: /^v\d/ }).map((b) => b.textContent);
  expect(list()).toEqual(['v8', 'v7', 'v6']);
  const more = screen.getByRole('button', { name: 'Older…' });
  expect(more).toHaveAttribute('aria-expanded', 'false');
  expect(more).toHaveAttribute('aria-controls', 'rail-version-list');
  await userEvent.click(more);
  expect(list()).toHaveLength(8);
  const fewer = screen.getByRole('button', { name: 'Fewer' });
  expect(fewer).toHaveAttribute('aria-expanded', 'true');
  await userEvent.click(fewer);
  expect(list()).toHaveLength(3);
  expect(screen.getByRole('button', { name: 'Older…' })).toHaveAttribute('aria-expanded', 'false');
});

test('a version sealed again counts once, by its newest seal', () => {
  const again = { kind: 'review', version: 2, sealedAt: 2500, content: '', summary: '' } as never;
  render(<RailBody sessionKey="ui:u1" title="t" view={{ items: [] } as never} meta={[]} items={[sealed(1), sealed(2), again, sealed(3), sealed(4)]} approvals={[]} questions={[]} />);
  expect(screen.getAllByRole('button', { name: /^v\d/ })).toHaveLength(3);
  expect(screen.getByRole('button', { name: 'Older…' })).toBeInTheDocument();
});

test('a row shows only its number and mark; what the mark means, the count to fix and the date are its tooltip and label', () => {
  const check = { criterion: 'c', id: 'c', label: 'c', weight: -3, met: 1, notes: [] };
  const failed = { kind: 'review', version: 1, sealedAt: 1000, content: '', summary: '', verdict: { passed: false, gatesFailed: [], score: 0.5, checks: [check, check] } } as never;
  render(<RailBody sessionKey="ui:u1" title="t" view={{ items: [] } as never} meta={[]} items={[failed]} approvals={[]} questions={[]} />);
  const row = screen.getByRole('button', { name: /v1/ });
  expect(row).toHaveAccessibleName(/^v1, failed checks, 2 to fix, /);
  expect(row).toHaveAttribute('title', row.getAttribute('aria-label'));
  expect(row).toHaveTextContent(/^v1$/);
});

test('three versions or fewer have no disclosure', () => {
  versionsOf(3);
  expect(screen.getAllByRole('button', { name: /^v\d/ })).toHaveLength(3);
  expect(screen.queryByRole('button', { name: /older|fewer/i })).toBeNull();
});

test("a version whose extension gives a standing (a contract's decision) is marked by it, not by its verdict", () => {
  const passed = { kind: 'contract.spec', version: 1, sealedAt: 1000, content: '', summary: '', verdict: { passed: true, gatesFailed: [], score: 1, checks: [] } } as never;
  render(<RailBody sessionKey="contracts:c1" title="t" view={{ items: [] } as never} meta={[]} items={[passed]} approvals={[]} questions={[]} markOf={() => ({ mark: 'bad', status: 'changes asked' })} />);
  const row = screen.getByRole('button', { name: /^v1, changes asked, / });
  expect(row.querySelector('[data-mark]')).toHaveAttribute('data-mark', 'bad');
});

test('SessionInfo shows the active session model from GET /sessions/<key> even when the agent has no model, and updates on setSessionModel', async () => {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === 'agents') return Response.json({ agents: [{ name: 'reviewer', version: 20, status: 'promoted' }] });
    if (url === 'sessions/ui%3Am1' && init?.method === 'PATCH') {
      return Response.json({ model: 'local/qwen3.8-27b', resolvedModel: 'local/qwen3.8-27b' });
    }
    if (url === 'sessions/ui%3Am1') return Response.json({ resolvedModel: 'local/qwen4-35b' });
    return new Response(null, { status: 404 });
  });
  render(<RailBody sessionKey="ui:m1" title="t" agent="reviewer" view={{ items: [] } as never} meta={[]} items={[]} approvals={[]} questions={[]} />);
  const info = within(await screen.findByRole('region', { name: 'Session' }));
  expect((await info.findByText('Model')).nextElementSibling).toHaveTextContent('qwen4-35b');
  expect(info.getByText('qwen4-35b')).toHaveAttribute('title', 'local/qwen4-35b');
  await setSessionModel('ui:m1', 'local/qwen3.8-27b');
  expect(await info.findByText('qwen3.8-27b')).toBeInTheDocument();
  expect(info.getByText('Model').nextElementSibling).toHaveTextContent('qwen3.8-27b');
  expect(info.getByText('qwen3.8-27b')).toHaveAttribute('title', 'local/qwen3.8-27b');
  expect(info.getByRole('link', { name: 'reviewer' })).toHaveAttribute('href', '#/agents/reviewer');
});

test('RailBody renders ticket link, expected deliverables checklist, and group in Session info', () => {
  render(
    <RailBody
      sessionKey="ui:t1"
      title="Tree UI"
      agent="quack"
      about={{
        agent: 'quack',
        created: '2026-12-30T10:00:00.000Z',
        activity: '2026-12-31T10:00:00.000Z',
        group: 'Web UI',
        ticket: { ref: 'quack#2841', url: 'https://github.com/fagerbergj/quack/issues/2841' },
        expectedDeliverables: [
          { kind: 'mockup.html', deliveredAt: '2026-12-30T12:00:00.000Z' },
          { kind: 'github.pr' },
        ],
      }}
      view={{ items: [] } as never}
      meta={[]}
      items={[]}
      approvals={[]}
      questions={[]}
    />,
  );
  const tracking = within(screen.getByRole('region', { name: 'Tracking' }));
  expect(tracking.getByRole('link', { name: 'quack#2841' })).toHaveAttribute('href', 'https://github.com/fagerbergj/quack/issues/2841');
  expect(tracking.getByText('1 of 2 delivered')).toBeInTheDocument();
  expect(tracking.getByText('mockup.html')).toBeInTheDocument();
  expect(tracking.getByText('github.pr')).toBeInTheDocument();
  expect(tracking.getByText('Delivered')).toBeInTheDocument();
  expect(tracking.getByText('Pending')).toBeInTheDocument();
  const info = within(screen.getByRole('region', { name: 'Session' }));
  expect(info.getByText('Group').nextElementSibling).toHaveTextContent('Web UI');
});

test('RailBody drops unsafe ticket URLs and renders plain ref text', () => {
  render(
    <RailBody
      sessionKey="ui:t2"
      title="Unsafe"
      about={{
        agent: 'quack',
        created: '2026-12-30T10:00:00.000Z',
        activity: '2026-12-31T10:00:00.000Z',
        ticket: { ref: 'ENG-9', url: 'javascript:alert(1)' },
      }}
      view={{ items: [] } as never}
      meta={[]}
      items={[]}
      approvals={[]}
      questions={[]}
    />,
  );
  const ticketRegion = within(screen.getByRole('region', { name: 'Ticket' }));
  expect(ticketRegion.getByText('ENG-9')).toBeInTheDocument();
  expect(ticketRegion.queryByRole('link')).toBeNull();
});
