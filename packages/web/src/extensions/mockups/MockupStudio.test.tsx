import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Approval, SealedArtifact } from '../../api.ts';
import type { Row } from '../../sessions.ts';
import { studioFor } from '../../slots.tsx';
import { Fail, fetchMock, routes, useHarness } from '../../test-harness.ts';
import { mockupRows } from './api.ts';
import { buildPreviewDoc } from './MockupFrame.tsx';
import { Mockups } from './Mockups.tsx';
import { formatMockupReview, parseMockupReview } from './review.ts';
import { ChangesRequestedCard, MockupStudio } from './Studio.tsx';

const SAMPLE_HTML = `<!doctype html>
<html lang="en">
<head><title>Settings Redesign</title></head>
<body><main data-mockup-id="hero"><h1>Settings</h1></main></body>
</html>`;

const ARTIFACT_V1: SealedArtifact = {
  kind: 'mockup.html',
  version: 1,
  hash: 'h1',
  content: SAMPLE_HTML,
  sealedAt: 1_700_000_000_000,
  verdict: null,
};

const PROPOSAL_V1: Approval = {
  id: 'app-1',
  tool: 'propose_mockup',
  args: { version: 1, title: 'Settings Redesign', hash: 'h1' },
  requestedAt: 1_700_000_001_000,
};

afterEach(() => {
  sessionStorage.clear();
  location.hash = '';
  vi.restoreAllMocks();
});

describe('Mockup Studio extension', () => {
  useHarness(() => ({
    'GET /apps/mockups/mockups': {
      mockups: [
        { key: 'mockups:m1', title: 'Settings Redesign', draft: 1, proposed: 1, pendingApproval: true },
        { key: 'mockups:m2', title: 'Budget Tracker', draft: 2, proposed: 2, approved: 2, pendingApproval: false },
        { key: 'home:main', title: 'Inline Prototype', draft: 1, pendingApproval: false },
      ],
    },
    'PATCH /sessions/mockups%3Am1/asks/app-1': { ok: true },
  }));

  test('buildPreviewDoc injects strict CSP, Mallard theme tokens, and the Studio bridge script', () => {
    const doc = buildPreviewDoc(SAMPLE_HTML, 'dark');
    expect(doc).toContain("Content-Security-Policy");
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain('--color-canvas');
    expect(doc).toContain('data-theme="dark"');
    expect(doc).toContain('quack-mockup-pick');
  });

  test('Mockups page separates In progress and Approved mockups and launches a new session from the modal', async () => {
    const user = userEvent.setup();
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const base = {
      agent: 'mockups',
      state: 'idle' as const,
      createdAt: '2026-12-10T00:00:00Z',
      lastActivity: '2026-12-10T00:00:00Z',
      cost: { currencyCode: 'USD', amountMicros: '0' },
      tokens,
      failures: [],
      multiRepo: false,
      spend: { cost: 0, tokens },
    };
    const rows: Row[] = [
      { ...base, key: 'mockups:m1', title: 'Settings Redesign', pendingAsks: 1 },
      { ...base, key: 'mockups:m2', title: 'Budget Tracker', pendingAsks: 0 },
      { ...base, key: 'home:main', agent: 'quack', title: 'Home', pendingAsks: 0 },
    ];
    render(<Mockups rows={rows} />);
    expect(await screen.findByRole('link', { name: /Settings Redesign/ })).toHaveAttribute('href', '#/s/mockups%3Am1');
    expect(screen.getByRole('link', { name: /Budget Tracker/ })).toHaveAttribute('href', '#/s/mockups%3Am2');
    expect(screen.getByRole('link', { name: /Inline Prototype/ })).toHaveAttribute('href', '#/s/home%3Amain');

    // Intercept the generated UUID session POST regardless of UUID suffix.
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-0000-0000-000000000001');
    routes['POST /sessions/mockups%3A00000000-0000-0000-0000-000000000001/invocations?agent=quack'] = { status: 'accepted' };

    await user.click(screen.getByRole('button', { name: 'New mockup' }));
    await user.type(screen.getByLabelText(/What screen or flow/i), 'A calendar timeline screen');
    await user.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(location.hash).toBe('#/s/mockups%3A00000000-0000-0000-0000-000000000001'));
  });

  test('MockupStudio previews inside a sandboxed iframe, pins click-to-comment notes, and sends structured review feedback', async () => {
    const user = userEvent.setup();
    const decided = vi.fn();
    render(
      <MockupStudio
        sessionKey="mockups:m1"
        artifacts={[ARTIFACT_V1]}
        approvals={[PROPOSAL_V1]}
        running={false}
        decided={decided}
        questions={[]}
        activity=""
        stand={() => ({ mark: 'you', status: 'Waiting on you', state: 'proposed' })}
      />,
    );

    const frame = screen.getByTitle('Settings Redesign') as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');

    // Switch viewport & theme and inspect raw HTML source via Mockup actions menu.
    await user.click(screen.getByRole('button', { name: 'Mobile' }));
    await user.click(screen.getByRole('button', { name: /Switch to (light|dark) theme/i }));
    await user.click(screen.getByRole('button', { name: 'Mockup actions' }));
    expect(screen.getByRole('menuitem', { name: 'Copy HTML' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Download HTML' })).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'View HTML' }));
    expect(screen.getByText(/<title>Settings Redesign<\/title>/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mockup actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Show preview' }));

    // Enable Comment mode and simulate a pick event from the sandboxed iframe.
    await user.click(screen.getByRole('button', { name: 'Comment' }));
    const liveFrame = screen.getByTitle('Settings Redesign') as HTMLIFrameElement;
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: liveFrame.contentWindow,
        data: { type: 'quack-mockup-pick', anchor: '[data-mockup-id="hero"]', label: 'hero', snippet: 'Settings' },
      }));
    });
    expect(await screen.findByText('Pin on hero')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/What should change here/i), 'Make the header more compact');
    await user.click(screen.getByRole('button', { name: 'Add comment' }));
    expect(screen.getByText('Make the header more compact')).toBeInTheDocument();

    // Send Request changes with the pinned comment + an overall note.
    await user.click(screen.getByRole('button', { name: 'Request changes (1)' }));
    await user.type(screen.getByPlaceholderText(/Optional overall note/i), 'Tighter spacing overall.');
    await user.click(screen.getByRole('button', { name: 'Send 1 comment' }));

    await waitFor(() => expect(decided).toHaveBeenCalledWith('app-1'));
    const call = fetchMock.mock.calls.find(([u, i]) => String(u) === 'sessions/mockups%3Am1/asks/app-1' && i?.method === 'PATCH');
    const body = typeof call?.[1]?.body === 'string' ? JSON.parse(call[1].body) : null;
    expect(body?.resolution?.choice).toBe('reject');
    const parsed = parseMockupReview(body?.resolution?.reason ?? '');
    expect(parsed.note).toBe('Tighter spacing overall.');
    expect(parsed.comments).toEqual([{ anchor: '[data-mockup-id="hero"]', label: 'hero', snippet: 'Settings', body: 'Make the header more compact' }]);
  });

  test('MockupStudio approves pending proposal and ChangesRequestedCard renders formatted review blocks', async () => {
    const user = userEvent.setup();
    const decided = vi.fn();
    render(
      <MockupStudio
        sessionKey="mockups:m1"
        artifacts={[ARTIFACT_V1]}
        approvals={[PROPOSAL_V1]}
        running={false}
        decided={decided}
        questions={[]}
        activity=""
        stand={() => ({ mark: 'you', status: 'Waiting on you', state: 'proposed' })}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(decided).toHaveBeenCalledWith('app-1'));

    const formatted = formatMockupReview('Good start.', [{ id: '1', anchor: '#nav', label: 'nav', body: 'Use ```ts\nconst x = 1;\n``` style' }]);
    expect(parseMockupReview(formatted).comments[0]?.body).toBe('Use ```ts\nconst x = 1;\n``` style');
    // Trailing text after the closing fence must still preserve structured comments.
    const withTrailing = `${formatted}\n\nPlease update before Friday.`;
    const parsedTrailing = parseMockupReview(withTrailing);
    expect(parsedTrailing.comments[0]?.body).toBe('Use ```ts\nconst x = 1;\n``` style');
    expect(parsedTrailing.note).toContain('Good start.');
    expect(parsedTrailing.note).toContain('Please update before Friday.');
    render(<ChangesRequestedCard content={JSON.stringify({ version: 1, note: formatted })} />);
    expect(screen.getByText('Good start.')).toBeInTheDocument();
    expect(screen.getByText(/Use ```ts/)).toBeInTheDocument();
  });

  test('MockupStudio binds Comment mode and approval bar to the newest version when browsing older versions', async () => {
    const user = userEvent.setup();
    const artifactV2: SealedArtifact = { ...ARTIFACT_V1, version: 2, hash: 'h2' };
    const proposalV2: Approval = { ...PROPOSAL_V1, id: 'app-2', args: { version: 2, title: 'Settings Redesign', hash: 'h2' } };
    routes['GET /sessions/mockups%3Am1/artifacts/mockup.html/1'] = { content: SAMPLE_HTML };
    render(
      <MockupStudio
        sessionKey="mockups:m1"
        artifacts={[ARTIFACT_V1, artifactV2]}
        approvals={[proposalV2]}
        running={false}
        decided={vi.fn()}
        questions={[]}
        activity=""
        stand={() => ({ mark: 'you', status: 'Waiting on you', state: 'proposed' })}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Comment' }));
    expect(screen.getByRole('button', { name: 'Commenting' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Add general note' }));
    expect(screen.getByPlaceholderText(/What should change here/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Version: v2/ }));
    await user.click(screen.getByRole('menuitem', { name: /v1/ }));
    // Switching to an older version closes the composer, exits comment mode, and keeps the approval bar bound to v2.
    expect(screen.queryByPlaceholderText(/What should change here/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Comment' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('v2 waits on you')).toBeInTheDocument();

    // Re-enabling Comment snaps back to v2 so comments never attach to an older version.
    await user.click(screen.getByRole('button', { name: 'Comment' }));
    expect(screen.getByRole('button', { name: 'Commenting' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Version: v2/ })).toBeInTheDocument();
  });

  test('studioFor opens Mockup or Contract studio for any generalist session that sealed that artifact kind', () => {
    expect(studioFor('home:main', [])).toBeUndefined();
    expect(studioFor('home:main', [ARTIFACT_V1])?.label).toBe('Mockup');

    const newerContract: SealedArtifact = { kind: 'contract.spec', version: 1, hash: 'c1', content: '{}', sealedAt: ARTIFACT_V1.sealedAt + 5000, verdict: null };
    expect(studioFor('s:feature-1', [ARTIFACT_V1, newerContract])?.label).toBe('Contract');
    expect(studioFor('mockups:empty', [])?.label).toBe('Mockup');
  });

  test('MockupStudio preserves draft comments when decideApproval returns false (already decided / 409) and mockupRows excludes archived sessions', async () => {
    const user = userEvent.setup();
    const decided = vi.fn();
    routes['PATCH /sessions/mockups%3Am1/asks/app-1'] = new Fail(409, { detail: 'already decided' });
    render(
      <MockupStudio
        sessionKey="mockups:m1"
        artifacts={[ARTIFACT_V1]}
        approvals={[PROPOSAL_V1]}
        running={false}
        decided={decided}
        questions={[]}
        activity=""
        stand={() => ({ mark: 'you', status: 'Waiting on you', state: 'proposed' })}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Comment' }));
    await user.click(screen.getByRole('button', { name: 'Add general note' }));
    await user.type(screen.getByPlaceholderText(/What should change here/i), 'Keep this draft');
    await user.click(screen.getByRole('button', { name: 'Add comment' }));
    await user.click(screen.getByRole('button', { name: 'Request changes (1)' }));
    await user.click(screen.getByRole('button', { name: 'Send 1 comment' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/no longer waiting/i);
    expect(screen.getByText('Keep this draft')).toBeInTheDocument();
    expect(decided).not.toHaveBeenCalled();

    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const archived = { key: 'mockups:old', agent: 'quack', state: 'archived', createdAt: '', lastActivity: '', pendingAsks: 0, cost: { currencyCode: 'USD', amountMicros: '0' }, tokens, failures: [], multiRepo: false, spend: { cost: 0, tokens } } as Row;
    expect(mockupRows([archived], new Map())).toEqual([]);
  });
});
