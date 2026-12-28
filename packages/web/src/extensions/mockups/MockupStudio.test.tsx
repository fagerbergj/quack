import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

const SAMPLE_HTML = `<!doctype html>\n<html lang="en">\n<head><title>Settings Redesign</title></head>\n<body><main data-mockup-id="hero"><h1>Settings</h1></main></body>\n</html>`;
const ARTIFACT_V1: SealedArtifact = { kind: 'mockup.html', version: 1, hash: 'h1', content: SAMPLE_HTML, sealedAt: 1_700_000_000_000, verdict: null };
const PROPOSAL_V1: Approval = { id: 'app-1', tool: 'propose_mockup', args: { version: 1, title: 'Settings Redesign', hash: 'h1' }, requestedAt: 1_700_000_001_000 };
const TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const mkRow = (over: Partial<Row> & Pick<Row, 'key' | 'title'>): Row => ({
  agent: 'mockups', state: 'idle', createdAt: '2026-12-10T00:00:00Z', lastActivity: '2026-12-10T00:00:00Z',
  pendingAsks: 0, cost: { currencyCode: 'USD', amountMicros: '0' }, tokens: TOKENS, failures: [], multiRepo: false,
  spend: { cost: 0, tokens: TOKENS }, ...over,
});

function renderStudio(over: { artifacts?: SealedArtifact[]; approvals?: Approval[]; decided?: (id: string) => void } = {}) {
  const decided = over.decided ?? vi.fn<(id: string) => void>();
  render(
    <MockupStudio
      sessionKey="mockups:m1"
      artifacts={over.artifacts ?? [ARTIFACT_V1]}
      approvals={over.approvals ?? [PROPOSAL_V1]}
      running={false}
      decided={decided}
      questions={[]}
      activity=""
      stand={() => ({ mark: 'you', status: 'Waiting on you', state: 'proposed' })}
    />,
  );
  return decided;
}

afterEach(() => {
  delete document.documentElement.dataset.theme;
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
    for (const s of ['Content-Security-Policy', "default-src 'none'", '--color-canvas', 'data-theme="dark"', 'quack-mockup-pick']) {
      expect(doc).toContain(s);
    }
  });

  test('Mockups page separates In progress and Approved mockups and launches a new session from the modal', async () => {
    render(<Mockups rows={[
      mkRow({ key: 'mockups:m1', title: 'Settings Redesign', pendingAsks: 1 }),
      mkRow({ key: 'mockups:m2', title: 'Budget Tracker' }),
      mkRow({ key: 'home:main', agent: 'quack', title: 'Home' }),
    ]} />);
    expect(await screen.findByRole('link', { name: /Settings Redesign/ })).toHaveAttribute('href', '#/s/mockups%3Am1');
    expect(screen.getByRole('link', { name: /Budget Tracker/ })).toHaveAttribute('href', '#/s/mockups%3Am2');
    expect(screen.getByRole('link', { name: /Inline Prototype/ })).toHaveAttribute('href', '#/s/home%3Amain');

    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-0000-0000-000000000001');
    routes['POST /sessions/mockups%3A00000000-0000-0000-0000-000000000001/invocations?agent=quack'] = { status: 'accepted' };

    fireEvent.click(screen.getByRole('button', { name: 'New mockup' }));
    fireEvent.change(screen.getByLabelText(/What screen or flow/i), { target: { value: 'A calendar timeline screen' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(location.hash).toBe('#/s/mockups%3A00000000-0000-0000-0000-000000000001'));
  });

  test('MockupStudio previews inside a sandboxed iframe, pins click-to-comment notes, and sends structured review feedback', async () => {
    const decided = renderStudio();
    expect((screen.getByTitle('Settings Redesign') as HTMLIFrameElement).getAttribute('sandbox')).toBe('allow-scripts');

    fireEvent.click(screen.getByRole('button', { name: 'Mobile' }));
    fireEvent.click(screen.getByRole('button', { name: /Switch to (light|dark) theme/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Mockup actions' }));
    expect(screen.getByRole('menuitem', { name: 'Copy HTML' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Download HTML' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'View HTML' }));
    expect(screen.getByText(/<title>Settings Redesign<\/title>/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mockup actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Show preview' }));

    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
    const liveFrame = screen.getByTitle('Settings Redesign') as HTMLIFrameElement;
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: liveFrame.contentWindow,
        data: { type: 'quack-mockup-pick', anchor: '[data-mockup-id="hero"]', label: 'hero', snippet: 'Settings' },
      }));
    });
    expect(await screen.findByText('Pin on hero')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/What should change here/i), { target: { value: 'Make the header more compact' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
    expect(screen.getByText('hero: Make the header more compact')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Request changes (1)' }));
    fireEvent.change(screen.getByPlaceholderText(/Optional overall note/i), { target: { value: 'Tighter spacing overall.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 comment' }));

    await waitFor(() => expect(decided).toHaveBeenCalledWith('app-1'));
    const call = fetchMock.mock.calls.find(([u, i]) => String(u) === 'sessions/mockups%3Am1/asks/app-1' && i?.method === 'PATCH');
    const body = typeof call?.[1]?.body === 'string' ? JSON.parse(call[1].body) : null;
    expect(body?.resolution?.choice).toBe('reject');
    const parsed = parseMockupReview(body?.resolution?.reason ?? '');
    expect(parsed.note).toBe('Tighter spacing overall.');
    expect(parsed.comments).toEqual([{ anchor: '[data-mockup-id="hero"]', label: 'hero', snippet: 'Settings', body: 'Make the header more compact' }]);
  });

  test('MockupStudio approves pending proposal and ChangesRequestedCard renders formatted review blocks', async () => {
    const decided = renderStudio();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(decided).toHaveBeenCalledWith('app-1'));

    const formatted = formatMockupReview('Good start.', [{ id: '1', anchor: '#nav', label: 'nav', body: 'Use ```ts\nconst x = 1;\n``` style' }]);
    expect(parseMockupReview(formatted).comments[0]?.body).toBe('Use ```ts\nconst x = 1;\n``` style');
    const parsedTrailing = parseMockupReview(`${formatted}\n\nPlease update before Friday.`);
    expect(parsedTrailing.comments[0]?.body).toBe('Use ```ts\nconst x = 1;\n``` style');
    expect(parsedTrailing.note).toContain('Good start.');
    expect(parsedTrailing.note).toContain('Please update before Friday.');
    render(<ChangesRequestedCard content={JSON.stringify({ version: 1, note: formatted })} />);
    expect(screen.getByText('Good start.')).toBeInTheDocument();
    expect(screen.getByText(/Use ```ts/)).toBeInTheDocument();
  });

  test('MockupStudio binds Comment mode and approval bar to the newest version when browsing older versions', async () => {
    const artifactV2: SealedArtifact = { ...ARTIFACT_V1, version: 2, hash: 'h2' };
    const proposalV2: Approval = { ...PROPOSAL_V1, id: 'app-2', args: { version: 2, title: 'Settings Redesign', hash: 'h2' } };
    routes['GET /sessions/mockups%3Am1/artifacts/mockup.html/1'] = { content: SAMPLE_HTML };
    renderStudio({ artifacts: [ARTIFACT_V1, artifactV2], approvals: [proposalV2] });

    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
    expect(screen.getByRole('button', { name: 'Commenting' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Add general note' }));
    expect(screen.getByPlaceholderText(/What should change here/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Version: v2/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /v1/ }));
    expect(screen.queryByPlaceholderText(/What should change here/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Comment' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('v2 waits on you')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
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
    routes['PATCH /sessions/mockups%3Am1/asks/app-1'] = new Fail(409, { detail: 'already decided' });
    const decided = renderStudio();

    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add general note' }));
    fireEvent.change(screen.getByPlaceholderText(/What should change here/i), { target: { value: 'Keep this draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
    fireEvent.click(screen.getByRole('button', { name: 'Request changes (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 comment' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/no longer waiting/i);
    expect(screen.getByText('Whole page: Keep this draft')).toBeInTheDocument();
    expect(decided).not.toHaveBeenCalled();

    expect(mockupRows([mkRow({ key: 'mockups:old', agent: 'quack', title: '', state: 'archived' })], new Map())).toEqual([]);
  });

  test('MockupStudio respects explicit document data-theme before falling back to prefers-color-scheme', () => {
    const origMatchMedia = window.matchMedia;
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query === '(prefers-color-scheme: dark)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    try {
      document.documentElement.dataset.theme = 'light';
      const first = render(
        <MockupStudio
          sessionKey="mockups:m-light"
          artifacts={[ARTIFACT_V1]}
          approvals={[]}
          running={false}
          decided={vi.fn()}
          questions={[]}
          activity=""
          stand={() => ({ mark: 'draft', status: 'Draft', state: 'draft' })}
        />,
      );
      expect(screen.getByRole('button', { name: 'Switch to dark theme' })).toBeInTheDocument();
      expect((screen.getByTitle('Settings Redesign') as HTMLIFrameElement).srcdoc).toContain('data-theme="light"');
      first.unmount();

      delete document.documentElement.dataset.theme;
      render(
        <MockupStudio
          sessionKey="mockups:m-os-dark"
          artifacts={[ARTIFACT_V1]}
          approvals={[]}
          running={false}
          decided={vi.fn()}
          questions={[]}
          activity=""
          stand={() => ({ mark: 'draft', status: 'Draft', state: 'draft' })}
        />,
      );
      expect(screen.getByRole('button', { name: 'Switch to light theme' })).toBeInTheDocument();
      expect((screen.getByTitle('Settings Redesign') as HTMLIFrameElement).srcdoc).toContain('data-theme="dark"');
    } finally {
      vi.stubGlobal('matchMedia', origMatchMedia);
    }
  });
});
