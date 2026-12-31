import { Suspense, useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { abortRun, archiveSession, deleteSession, exportUrl, getMeta, renameSession, updateSessionMetadata, type Approval, type ModelWait, type Question, type SealedArtifact, type SessionDeliverable, type SessionLabel, type SessionLabelSuggestion, type SessionMetadataPatch, type SessionTicket, type Spend } from './api.ts';
import { DeleteDialog, RenameDialog } from './Housekeeping.tsx';
import { AiSuggestionStrip, SessionMetaStrip } from './SessionMetaStrip.tsx';
import { GroupDialog, TicketDeliverablesDialog } from './SessionOrgDialogs.tsx';
import { ApprovalCards, useApprovals } from './Approvals.tsx';
import { SessionQuestions } from './Questions.tsx';
import { SessionFailures } from './Failures.tsx';
import { artifactName, ledgerId } from './Artifacts.tsx';
import { CheckProgress, liveChecks, progressLabel } from './CheckResult.tsx';
import { SessionKeyContext, type StudioProps } from './extension.ts';
import { errMsg } from './format.ts';
import { ArtifactView, paneVersions } from './ArtifactPane.tsx';
import { useSplit } from './Split.tsx';
import { ContextRail, openingOf, useDetails } from './Rail.tsx';
import { useVisualViewportHeight } from './useVisualViewportHeight.ts';
import { useDesktop } from './useDesktop.ts';
import { useStickToBottom } from './useStickToBottom.ts';
import { stepLabel } from './step.ts';
import { Waiting } from './Waiting.tsx';
import { externalLink, SESSION_FILTER_KEYS } from './sessions.ts';
import { routeHref } from './urlFilters.ts';
import { studioFor } from './slots.tsx';
import type { SessionTitle } from './kinds.ts';
import { Transcript, Working } from './Transcript.tsx';
import { Alert, Badge, IconButton } from './ui/index.ts';
import { useStanding } from './delivered.ts';
import { useLoad } from './useLoad.ts';
import type { View } from './view.ts';
import { Composer } from './SessionComposer.tsx';
import { Header, More, statusOf, type ArtifactToggle, type Tone } from './SessionHeader.tsx';
import { useSessionSocket, type Send } from './useSessionSocket.ts';

type Manage = {
  archived: boolean;
  pinned?: boolean;
  group?: string;
  ticket?: SessionTicket;
  expectedDeliverables?: SessionDeliverable[];
  labels?: SessionLabel[];
  labelSuggestions?: SessionLabelSuggestion[];
  dismissedLabels?: string[];
  allLabels?: string[];
  groups?: string[];
  changed: () => void;
};
type About = {
  agent: string;
  created: string;
  activity: string;
  group?: string;
  ticket?: SessionTicket;
  expectedDeliverables?: SessionDeliverable[];
};
type ManageDialogKind = 'rename' | 'delete' | 'group' | 'ticket' | null;
type Tab = 'pane' | 'chat';

function Running({ view, waiting, active, queued }: { view: View; waiting: boolean; active: boolean; queued?: ModelWait }) {
  if (waiting) return <Working label="Waiting for you" />;
  if (!active) return null;
  const checks = liveChecks(view.tool?.details);
  const head = queued
    ? <p className="m-0 text-[13px] text-muted"><Waiting w={queued} /></p>
    : <Working label={checks ? progressLabel(checks) : stepLabel(view)} />;
  return <>{head}{checks && <CheckProgress checks={checks} />}</>;
}

const NO_META: Array<Record<string, unknown>> = [];
const activityOf = (status: string, tone: Tone, view: View, queued?: ModelWait) => (tone === 'run' ? (queued ? 'Waiting…' : stepLabel(view)) : status);

function asksOf(studio: ReturnType<typeof studioFor>, approvals: Approval[], questions: Question[]) {
  const owned = studio ? approvals.filter(studio.owns) : [];
  const cards = approvals.filter((a) => !owned.includes(a));
  const asking = (list: Approval[]) => list.filter((a) => !a.approving).length;
  return { owned, cards, inPane: asking(owned) + (studio ? questions.length : 0), inChat: asking(cards) + (studio ? 0 : questions.length) };
}

const tabFor = (label: string | undefined, picked: Tab | undefined, studio: ReturnType<typeof studioFor>, asks: ReturnType<typeof asksOf>): Tab =>
  !label ? 'chat' : (picked ?? (studio && !(asks.inChat && !asks.inPane) ? 'pane' : 'chat'));

function usePane(sessionKey: string, items: SealedArtifact[], approvals: Approval[], questions: Question[], send: Send, running: boolean) {
  const studio = studioFor(sessionKey, items);
  const [picked, setTab] = useState<Tab>();
  const [expanded, setExpanded] = useState(false);
  const [focus, setFocus] = useState<SealedArtifact>();
  const open = useCallback((a: SealedArtifact) => { setFocus(a); setExpanded(true); setTab('pane'); }, [setFocus, setTab]);
  const toggle = useCallback(() => setExpanded((v) => !v), []);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => { setExpanded(false); toggleRef.current?.focus(); }, []);
  const id = useId();
  const tabbed = !useDesktop();
  const asks = asksOf(studio, approvals, questions);
  const shown = studio ? undefined : paneVersions(items, focus);
  const label = studio?.label ?? (shown && artifactName(shown.a));
  const paneOpen = Boolean(studio || (shown && expanded));
  const tab = tabFor(label, picked, studio, asks);
  const owned = useRef(asks.owned);
  useEffect(() => { owned.current = asks.owned; }, [asks.owned]);
  const steer: Send = useCallback((input, whenBusy, images) => send(input, owned.current.length ? 'steer' : whenBusy, images), [send]);
  const panel = (t: Tab) => (label && tabbed ? { id: `${id}${t}`, role: 'tabpanel', 'aria-labelledby': `${id}${t}-tab` } : {});
  const headerToggle: ArtifactToggle | undefined = !studio && shown && !tabbed ? { label: `${paneOpen ? 'Hide' : 'Show'} ${label}`, open: paneOpen, toggle } : undefined;
  const viewingId = paneOpen && !tabbed && shown ? ledgerId(shown.a) : undefined;
  return { studio, label, paneOpen, tabbed, viewingId, headerToggle, toggleRef, tab, setTab, open, close, focus, setFocus, shown, asks, id, panel, send: steer, busy: running && !asks.owned.length };
}
type Live = ReturnType<typeof usePane>;

const count = (n: number) => n > 0 && <Badge tone="warning" className="tabular-nums">{n}</Badge>;

function PaneTabs({ live: { label, tab, setTab, asks, id } }: { live: Live }) {
  if (!label) return null;
  const cls = 'focus-ring flex min-h-11 flex-1 cursor-pointer items-center justify-center gap-1.5 border-0 border-b-2 border-transparent bg-transparent text-[13.5px] font-medium text-muted transition hover:text-ink focus-visible:outline-offset-[-2px] aria-selected:border-accent aria-selected:font-semibold aria-selected:text-ink';
  const arrows = (e: KeyboardEvent) => {
    const next: Tab | undefined = e.key === 'ArrowLeft' || e.key === 'ArrowRight'
      ? (tab === 'pane' ? 'chat' : 'pane')
      : e.key === 'Home' ? 'pane' : e.key === 'End' ? 'chat' : undefined;
    if (!next) return;
    e.preventDefault();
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

function Side({ live, rail, meta, ...props }: SideProps) {
  if (!live.paneOpen && !(live.label && live.tabbed)) return rail;
  const Pane = live.studio?.Pane;
  return (
    <section aria-label={live.panel('pane').role ? undefined : live.label} {...live.panel('pane')} className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto ${live.tab === 'pane' ? '' : 'max-lg:hidden'}`}>
      {Pane && props.questions.length > 0 && <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-4 px-4 pt-4 sm:px-5"><SessionQuestions sessionKey={props.sessionKey} items={props.questions} /></div>}
      {Pane ? <Suspense fallback={<p role="status" className="m-0 px-4 py-4 text-[13px] text-muted">Loading…</p>}><Pane {...props} /></Suspense>
        : live.shown && <ArtifactView sessionKey={props.sessionKey} {...live.shown} onPick={live.setFocus} onFollow={live.focus && (() => live.setFocus(undefined))} onClose={live.tabbed ? undefined : live.close} now={{ running: props.running, meta }} />}
    </section>
  );
}

function JumpToLatest({ away, onClick }: { away: boolean; onClick: () => void }) {
  if (!away) return null;
  return (
    <IconButton label="Jump to latest" title="Jump to latest" onClick={onClick} className="pointer-events-auto self-end bg-soft text-ink-2 shadow-lift ring-1 ring-line-strong">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6" /></svg>
    </IconButton>
  );
}

function ManageDialogs({ sessionKey, name, queued, manage, dialog, onClose }: {
  sessionKey: string; name: string; queued: number; manage?: Manage; dialog: ManageDialogKind; onClose: () => void;
}) {
  if (!manage || !dialog) return null;
  if (dialog === 'rename') return <RenameDialog current={name} save={(t) => renameSession(sessionKey, t).then(manage.changed)} onClose={onClose} />;
  if (dialog === 'group') return <GroupDialog current={manage.group} existing={manage.groups ?? []} save={(g) => updateSessionMetadata(sessionKey, { group: g }).then(manage.changed)} onClose={onClose} />;
  if (dialog === 'ticket') return <TicketDeliverablesDialog ticket={manage.ticket} expectedDeliverables={manage.expectedDeliverables} save={(patch) => updateSessionMetadata(sessionKey, patch).then(manage.changed)} onClose={onClose} />;
  return <DeleteDialog name={name} queued={queued} remove={() => deleteSession(sessionKey)} onClose={onClose} onDone={() => { location.hash = '#/'; manage.changed(); }} />;
}

function SessionMetaBanners({ sessionKey, manage, onError }: {
  sessionKey: string;
  manage?: Manage;
  onError: (msg: string) => void;
}) {
  if (!manage) return null;
  const onPatch = (patch: SessionMetadataPatch) =>
    updateSessionMetadata(sessionKey, patch).then(manage.changed, (e) => { onError(errMsg(e)); });
  return (
    <>
      <SessionMetaStrip
        labels={manage.labels}
        expectedDeliverables={manage.expectedDeliverables}
        dismissedLabels={manage.dismissedLabels}
        knownLabels={manage.allLabels ?? []}
        onPatch={onPatch}
      />
      <AiSuggestionStrip
        suggestions={manage.labelSuggestions}
        labels={manage.labels}
        dismissedLabels={manage.dismissedLabels}
        onPatch={onPatch}
      />
    </>
  );
}

const backLink = (key: string) => (key.startsWith('home:') ? { href: '#/', label: 'Home' } : { href: routeHref('sessions', SESSION_FILTER_KEYS), label: 'Sessions' });
const chatClass = (live: Live) => [live.paneOpen && 'lg:w-(--chat-w) lg:max-w-[calc(100%-360px)] lg:min-w-[320px] lg:flex-none', live.label && live.tab !== 'chat' && 'max-lg:hidden'].filter(Boolean).join(' ');

export function SessionView({ sessionKey, agent, name, spend, manage, about }: { sessionKey: string; agent?: string; name: SessionTitle; spend?: Spend; manage?: Manage; about?: About }) {
  const { view, state, error, setError, standing, artifacts: items, queued, wait, send, unqueue, load } = useSessionSocket(sessionKey, agent);
  const [dialog, setDialog] = useState<ManageDialogKind>(null);
  const stopRun = useCallback(() => abortRun(sessionKey), [sessionKey]);
  const abort = () => stopRun().catch((e) => setError(errMsg(e)));
  const togglePin = manage && (() => {
    void updateSessionMetadata(sessionKey, { pinned: !manage.pinned }).then(manage.changed, (e) => setError(errMsg(e)));
  });
  const pending = useApprovals(standing.approvals);
  const approvals = pending.items;
  const waiting = approvals.filter((a) => !a.approving).length + standing.questions.length;
  const live = usePane(sessionKey, items, approvals, standing.questions, send, view.running);
  const split = useSplit();
  const details = useDetails(!live.paneOpen);
  const [status, tone] = statusOf(state, waiting, view.running, standing.failures[0], approvals.some((a) => a.approving));
  const queuedWait = wait && tone === 'run' ? wait : undefined;
  const vv = useVisualViewportHeight();
  const paneStyle = vv === undefined ? undefined : ({ '--ws-h': `${vv}px` } as CSSProperties);
  const bottom = useStickToBottom();
  const { data: meta } = useLoad(() => getMeta(sessionKey), [sessionKey, view.running], NO_META);
  const { stand, markOf } = useStanding(sessionKey, items, approvals, view.running);
  const rail = { sessionKey, title: name.text, view, meta, items, approvals, questions: standing.questions, spend: spend ?? view.spend, agent, about, markOf };
  return (
    <div style={paneStyle} className="group/pane flex h-(--ws-h) min-h-0 flex-col lg:h-auto lg:flex-1">
      <Header sessionKey={sessionKey} name={name} back={backLink(sessionKey)} status={status} tone={tone} spend={spend ?? view.spend} archived={manage?.archived} group={manage?.group} ticket={manage?.ticket} artifact={live.headerToggle} artifactRef={live.toggleRef} onDetails={details.show} pin={manage && togglePin ? { pinned: Boolean(manage.pinned), toggle: togglePin } : undefined}>
        <More link={externalLink(sessionKey)} running={state === 'open' && view.running} onAbort={abort} manage={manage && { archived: manage.archived, pinned: Boolean(manage.pinned), exportHref: exportUrl(sessionKey), pin: togglePin, group: () => setDialog('group'), ticket: () => setDialog('ticket'), rename: () => setDialog('rename'), remove: () => setDialog('delete'), archive: () => { void archiveSession(sessionKey, !manage.archived).then(manage.changed, (e) => setError(errMsg(e))); } }} />
      </Header>
      <SessionMetaBanners sessionKey={sessionKey} manage={manage} onError={setError} />
      <ManageDialogs sessionKey={sessionKey} name={name.full} queued={queued.length} manage={manage} dialog={dialog} onClose={() => setDialog(null)} />
      <PaneTabs live={live} />
      <div ref={split.row} style={split.style} className="flex min-h-0 flex-1">
        <div {...live.panel('chat')} className={`relative flex min-h-0 min-w-0 flex-1 flex-col ${chatClass(live)}`}>
          <div ref={bottom.scroller} onScroll={bottom.onScroll} className="relative mx-auto flex min-h-0 w-full max-w-[860px] min-w-0 flex-1 flex-col overflow-y-auto px-4 pt-5 pb-48 sm:px-5">
            <div ref={bottom.content} className="flex min-w-0 flex-col gap-5 [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto">
              {error && <Alert>{error}</Alert>}
              <SessionKeyContext value={sessionKey}>
                <Transcript view={view} meta={meta} load={load} artifacts={items} autoApproved={standing.autoApproved} running={tone === 'run'} viewingId={live.viewingId} onOpen={live.open} markOf={markOf} />
              </SessionKeyContext>
              <ApprovalCards sessionKey={sessionKey} title={name.text} items={live.asks.cards} decide={pending.decide} />
              {!live.studio && <SessionQuestions sessionKey={sessionKey} items={standing.questions} />}
              <SessionFailures sessionKey={sessionKey} items={standing.failures} />
              <Running view={view} waiting={waiting > 0} active={tone === 'run'} queued={queuedWait} />
            </div>
          </div>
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
