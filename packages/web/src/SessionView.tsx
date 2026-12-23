import { Suspense, useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { abortRun, archiveSession, deleteSession, exportUrl, getMeta, renameSession, type Approval, type ModelWait, type Question, type SealedArtifact, type Spend } from './api.ts';
import { DeleteDialog, RenameDialog } from './Housekeeping.tsx';
import { ApprovalCards, useApprovals } from './Approvals.tsx';
import { SessionQuestions } from './Questions.tsx';
import { SessionFailures } from './Failures.tsx';
import { artifactName, ledgerId } from './Artifacts.tsx';
import { CheckProgress, liveChecks, progressLabel } from './CheckResult.tsx';
import { SessionKeyContext, type StudioProps } from './extension.ts';
import { ArtifactView, paneVersions } from './ArtifactPane.tsx';
import { useSplit } from './Split.tsx';
import { ContextRail, openingOf, useDetails } from './Rail.tsx';
import { useVisualViewportHeight } from './useVisualViewportHeight.ts';
import { useDesktop } from './useDesktop.ts';
import { useStickToBottom } from './useStickToBottom.ts';
import { stepLabel } from './step.ts';
import { Waiting } from './Waiting.tsx';
import { externalLink } from './sessions.ts';
import { studioFor } from './slots.tsx';
import type { SessionTitle } from './kinds.ts';
import { Transcript, Working } from './Transcript.tsx';
import { useStanding } from './delivered.ts';
import { useLoad } from './useLoad.ts';
import type { View } from './view.ts';
import { Composer } from './SessionComposer.tsx';
import { Header, iconBtn, More, statusOf, type ArtifactToggle, type Tone } from './SessionHeader.tsx';
import { useSessionSocket, type Send } from './useSessionSocket.ts';

type Manage = { archived: boolean; changed: () => void };

// Below lg the pane is the visible viewport above the 48px tab bar (Shell) and draws the only top bar, so the composer stays above the keyboard.
function usePaneStyle(): CSSProperties | undefined {
  const vv = useVisualViewportHeight();
  if (vv === undefined) return undefined;
  const chrome = vv < window.innerHeight - 150 ? '0px' : '48px - var(--safe-b)';
  return { '--ws-h': `calc(${vv}px - ${chrome})` } as CSSProperties;
}

// While the judge runs, its criteria and each result as it lands replace the bare step label.
function Running({ view, waiting, active, queued }: { view: View; waiting: boolean; active: boolean; queued?: ModelWait }) {
  if (waiting) return <Working label="Waiting for you" />;
  if (!active) return null;
  const checks = liveChecks(view.tool?.details);
  // Queued for a model slot nothing generates, so the line is still: no paddling duck. The checks keep their rows.
  const head = queued
    ? <p className="m-0 text-[13px] text-muted"><Waiting w={queued} /></p>
    : <Working label={checks ? progressLabel(checks) : stepLabel(view)} />;
  return (
    <>
      {head}
      {checks && <CheckProgress checks={checks} />}
    </>
  );
}

const NO_META: Array<Record<string, unknown>> = [];
// A running step names itself; waiting, idle or failed reads as the header's status.
const activityOf = (status: string, tone: Tone, view: View, queued?: ModelWait) => (tone === 'run' ? (queued ? 'Waiting…' : stepLabel(view)) : status);

type Tab = 'pane' | 'chat';

// Where the person answers what waits on them: a studio pane takes its questions and the approvals it owns, the chat everything else.
function asksOf(studio: ReturnType<typeof studioFor>, approvals: Approval[], questions: Question[]) {
  const owned = studio ? approvals.filter(studio.owns) : [];
  const cards = approvals.filter((a) => !owned.includes(a));
  const asking = (list: Approval[]) => list.filter((a) => !a.approving).length;
  return { owned, cards, inPane: asking(owned) + (studio ? questions.length : 0), inChat: asking(cards) + (studio ? 0 : questions.length) };
}

const tabFor = (label: string | undefined, picked: Tab | undefined, studio: ReturnType<typeof studioFor>, asks: ReturnType<typeof asksOf>): Tab =>
  !label ? 'chat' : (picked ?? (studio && !(asks.inChat && !asks.inPane) ? 'pane' : 'chat'));

// A studio pane opens beside the chat by default; other sessions start collapsed on desktop and expand on demand.
// Below lg, a studio opens on its pane unless an ask waits on the chat; other sessions open on the chat tab.
function usePane(sessionKey: string, items: SealedArtifact[], approvals: Approval[], questions: Question[], send: Send, running: boolean) {
  const studio = studioFor(sessionKey, items);
  const [picked, setTab] = useState<Tab>();
  const [expanded, setExpanded] = useState(false);
  const [focus, setFocus] = useState<SealedArtifact>();
  const open = useCallback((a: SealedArtifact) => {
    setFocus(a);
    setExpanded(true);
    setTab('pane');
  }, [setFocus, setTab]);
  const toggle = useCallback(() => setExpanded((v) => !v), []);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => {
    setExpanded(false);
    // The close button unmounts with the pane, so land focus on the header toggle that stays.
    toggleRef.current?.focus();
  }, []);
  const id = useId();
  // Below lg the tabs show one column at a time, so each column is the tab panel its tab controls.
  const tabbed = !useDesktop();
  const asks = asksOf(studio, approvals, questions);
  const shown = studio ? undefined : paneVersions(items, focus);
  const label = studio?.label ?? (shown && artifactName(shown.a));
  const paneOpen = Boolean(studio || (shown && expanded));
  const tab = tabFor(label, picked, studio, asks);
  const owned = useRef(asks.owned);
  useEffect(() => {
    owned.current = asks.owned;
  }, [asks.owned]);
  // Steered, the message withdraws the approvals it waits on and reaches the run at once, instead of queueing behind a wait.
  const steer: Send = useCallback((input, whenBusy, images) => send(input, owned.current.length ? 'steer' : whenBusy, images), [send]);
  const panel = (t: Tab) => (label && tabbed ? { id: `${id}${t}`, role: 'tabpanel', 'aria-labelledby': `${id}${t}-tab` } : {});
  const headerToggle: ArtifactToggle | undefined = !studio && shown && !tabbed
    ? { label: `${paneOpen ? 'Hide' : 'Show'} ${label}`, open: paneOpen, toggle }
    : undefined;
  const viewingId = paneOpen && !tabbed && shown ? ledgerId(shown.a) : undefined;
  return { studio, label, paneOpen, tabbed, viewingId, headerToggle, toggleRef, tab, setTab, open, close, focus, setFocus, shown, asks, id, panel, send: steer, busy: running && !asks.owned.length };
}
type Live = ReturnType<typeof usePane>;

const count = (n: number) => n > 0 && <span className="rounded-full bg-warning-bg px-1.5 text-[11px] leading-4 font-semibold text-warning">{n}</span>;

// Below lg a session with a pane is one tab at a time; each tab counts the asks answered on it.
function PaneTabs({ live: { label, tab, setTab, asks, id } }: { live: Live }) {
  if (!label) return null;
  const cls = 'flex min-h-11 flex-1 cursor-pointer items-center justify-center gap-1.5 border-0 border-b-2 border-transparent bg-transparent text-[13.5px] text-muted aria-selected:border-ink aria-selected:font-semibold aria-selected:text-ink';
  // Two tabs, so either arrow moves to the other one.
  const arrows = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next = tab === 'pane' ? 'chat' : 'pane';
    setTab(next);
    document.getElementById(`${id}${next}-tab`)?.focus();
  };
  const props = (t: Tab) => ({ id: `${id}${t}-tab`, type: 'button', role: 'tab', 'aria-selected': tab === t, 'aria-controls': `${id}${t}`, tabIndex: tab === t ? 0 : -1, onClick: () => setTab(t), className: cls }) as const;
  return (
    <div role="tablist" aria-label="Show" onKeyDown={arrows} className="flex border-b border-line lg:hidden">
      <button {...props('pane')}>{label}{asks.inPane > 0 && ' '}{count(asks.inPane)}</button>
      <button {...props('chat')}>Chat{asks.inChat > 0 && ' '}{count(asks.inChat)}</button>
    </div>
  );
}

type SideProps = StudioProps & { live: Live; rail: ReactNode; meta: readonly Record<string, unknown>[] };

// Beside the chat: the studio's pane or an expanded artifact pane (always mounted as a tabpanel below lg), else the context rail.
function Side({ live, rail, meta, ...props }: SideProps) {
  if (!live.paneOpen && !(live.label && live.tabbed)) return rail;
  const Pane = live.studio?.Pane;
  return (
    <section aria-label={live.panel('pane').role ? undefined : live.label} {...live.panel('pane')} className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto ${live.tab === 'pane' ? '' : 'max-lg:hidden'}`}>
      {/* Questions come first in a studio pane, so the person answers them there instead of on the chat tab. */}
      {Pane && props.questions.length > 0 && <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-4 px-4 pt-4 sm:px-5"><SessionQuestions sessionKey={props.sessionKey} items={props.questions} /></div>}
      {Pane ? <Suspense fallback={<p role="status" className="m-0 px-4 py-4 text-[13px] text-muted">Loading…</p>}><Pane {...props} /></Suspense>
        : live.shown && <ArtifactView sessionKey={props.sessionKey} {...live.shown} onPick={live.setFocus} onFollow={live.focus && (() => live.setFocus(undefined))} onClose={live.tabbed ? undefined : live.close} now={{ running: props.running, meta }} />}
    </section>
  );
}

function JumpToLatest({ away, onClick }: { away: boolean; onClick: () => void }) {
  if (!away) return null;
  return <button type="button" aria-label="Jump to latest" title="Jump to latest" onClick={onClick} className={`${iconBtn} pointer-events-auto self-end bg-soft shadow-lift ring-1 ring-line-strong`}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6" /></svg></button>;
}

const backLink = (key: string) => (key.startsWith('home:') ? { href: '#/', label: 'Home' } : { href: '#/sessions', label: 'Sessions' });

// Below lg the chat fills the width on its tab and hides on the other; from lg it is a resizable column when the pane is open.
const chatClass = (live: Live) => [live.paneOpen && 'lg:w-(--chat-w) lg:max-w-[calc(100%-360px)] lg:min-w-[320px] lg:flex-none', live.label && live.tab !== 'chat' && 'max-lg:hidden'].filter(Boolean).join(' ');

export function SessionView({ sessionKey, agent, name, spend, manage, about }: { sessionKey: string; agent?: string; name: SessionTitle; spend?: Spend; manage?: Manage; about?: { agent: string; created: string; activity: string } }) {
  const { view, state, error, setError, standing, artifacts: items, queued, wait, send, unqueue, load } = useSessionSocket(sessionKey, agent);
  const [dialog, setDialog] = useState<'rename' | 'delete' | null>(null);
  const stopRun = useCallback(() => abortRun(sessionKey), [sessionKey]);
  const abort = () => stopRun().catch((e: Error) => setError(e.message));
  const pending = useApprovals(standing.approvals);
  const approvals = pending.items;
  // An approve being checked waits on no one.
  const waiting = approvals.filter((a) => !a.approving).length + standing.questions.length;
  const live = usePane(sessionKey, items, approvals, standing.questions, send, view.running);
  const split = useSplit();
  // The pane takes the room the rail would; the rail then opens as the Details sheet at any width.
  const details = useDetails(!live.paneOpen);
  const [status, tone] = statusOf(state, waiting, view.running, standing.failures[0], approvals.some((a) => a.approving));
  const queuedWait = wait && tone === 'run' ? wait : undefined;
  const paneStyle = usePaneStyle();
  const bottom = useStickToBottom();
  // A new invocation records its meta before its run starts, so a run starting is when to look again.
  const { data: meta } = useLoad(() => getMeta(sessionKey), [sessionKey, view.running], NO_META);
  const { stand, markOf } = useStanding(sessionKey, items, approvals, view.running);
  const rail = { sessionKey, title: name.text, view, meta, items, approvals, questions: standing.questions, spend: spend ?? view.spend, agent, about, markOf };
  const chat = chatClass(live);
  return (
    <div style={paneStyle} className="group/pane flex h-(--ws-h) min-h-0 flex-col lg:h-auto lg:flex-1">
      <Header sessionKey={sessionKey} name={name} back={backLink(sessionKey)} status={status} tone={tone} spend={spend ?? view.spend} archived={manage?.archived} artifact={live.headerToggle} artifactRef={live.toggleRef} onDetails={details.show}>
        <More link={externalLink(sessionKey)} running={state === 'open' && view.running} onAbort={abort} manage={manage && { archived: manage.archived, exportHref: exportUrl(sessionKey), rename: () => setDialog('rename'), remove: () => setDialog('delete'), archive: () => { void archiveSession(sessionKey, !manage.archived).then(manage.changed, (e: Error) => setError(e.message)); } }} />
      </Header>
      {manage && dialog === 'rename' && <RenameDialog current={name.full} save={(t) => renameSession(sessionKey, t).then(manage.changed)} onClose={() => setDialog(null)} />}
      {manage && dialog === 'delete' && <DeleteDialog name={name.full} queued={queued.length} remove={() => deleteSession(sessionKey)} onClose={() => setDialog(null)} onDone={() => { location.hash = '#/'; manage.changed(); }} />}
      <PaneTabs live={live} />
      <div ref={split.row} style={split.style} className="flex min-h-0 flex-1">
        <div {...live.panel('chat')} className={`relative flex min-h-0 min-w-0 flex-1 flex-col ${chat}`}>
          <div ref={bottom.scroller} onScroll={bottom.onScroll} className="relative mx-auto flex min-h-0 w-full max-w-[860px] min-w-0 flex-1 flex-col overflow-y-auto px-4 pt-5 pb-48 sm:px-5">
            <div ref={bottom.content} className="flex min-w-0 flex-col gap-5 [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto">
              {error && <p role="alert" className="m-0 rounded-xl border border-danger-line bg-danger-bg/60 px-3.5 py-2.5 text-[13px] text-danger">{error}</p>}
              <SessionKeyContext value={sessionKey}>
                <Transcript view={view} meta={meta} load={load} artifacts={items} autoApproved={standing.autoApproved} running={tone === 'run'} viewingId={live.viewingId} onOpen={live.open} markOf={markOf} />
              </SessionKeyContext>
              <ApprovalCards sessionKey={sessionKey} title={name.text} items={live.asks.cards} decide={pending.decide} />
              {/* A studio pane answers its session's questions above the contract, so the chat does not repeat them. */}
              {!live.studio && <SessionQuestions sessionKey={sessionKey} items={standing.questions} />}
              <SessionFailures sessionKey={sessionKey} items={standing.failures} />
              <Running view={view} waiting={waiting > 0} active={tone === 'run'} queued={queuedWait} />
            </div>
          </div>
          {/* On a phone the keyboard leaves room for an open answer field or the composer, not both; focus would flicker it under a tap. */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 max-lg:group-has-[[data-answer]]/pane:hidden bg-linear-to-b from-canvas/0 via-canvas/90 via-40% to-canvas px-3 pt-10 pb-[max(0.75rem,var(--safe-b))] sm:px-4">
            <div className="mx-auto flex max-w-[860px] flex-col gap-2">
              <JumpToLatest away={bottom.away} onClick={bottom.jump} />
              <Composer sessionKey={sessionKey} state={state} busy={live.busy} send={live.send} queued={queued} unqueue={unqueue} onStop={stopRun} />
            </div>
          </div>
        </div>
        {live.paneOpen && <div {...split.separator} className="relative hidden w-px flex-none cursor-col-resize bg-line outline-none before:absolute before:inset-y-0 before:-inset-x-1.5 before:content-[''] hover:bg-line-strong focus-visible:bg-accent-ink focus-visible:ring-2 focus-visible:ring-accent-ink lg:block" />}
        <Side live={live} meta={meta} sessionKey={sessionKey} artifacts={items} approvals={approvals} running={view.running} decided={pending.decide} questions={standing.questions} brief={openingOf(view)} activity={activityOf(status, tone, view, queuedWait)} stand={stand} rail={<ContextRail {...rail} details={details} placement="rail" />} />
      </div>
      <ContextRail {...rail} details={details} placement="sheet" />
    </div>
  );
}
