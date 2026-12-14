import { memo, Suspense, useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref, type SubmitEvent } from 'react';
import { abortRun, archiveSession, deleteSession, exportUrl, getMeta, probeSignIn, renameSession, sealedFrom, socketUrl, type Approval, type Failure, type ModelWait, type Question, type SealedArtifact, type Spend } from './api.ts';
import { DeleteDialog, RenameDialog } from './Housekeeping.tsx';
import { AttachButton, Pending, useAttachments, type Img } from './Attach.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import { ApprovalCards, useApprovals } from './Approvals.tsx';
import { SessionQuestions } from './Questions.tsx';
import { SessionFailures } from './Failures.tsx';
import { artifactName } from './Artifacts.tsx';
import { CheckProgress, liveChecks, progressLabel } from './CheckResult.tsx';
import { SessionKeyContext, type StudioProps } from './extension.ts';
import { ArtifactView, paneVersions } from './ArtifactPane.tsx';
import { useSplit } from './Split.tsx';
import { ContextRail, openingOf, useDetails } from './Rail.tsx';
import { useVisualViewportHeight } from './useVisualViewportHeight.ts';
import { useMenu } from './useMenu.ts';
import { useDesktop } from './useDesktop.ts';
import { useStickToBottom } from './useStickToBottom.ts';
import { stepLabel } from './step.ts';
import { Waiting } from './Waiting.tsx';
import { externalLink, pendingInput } from './sessions.ts';
import { SpendChip } from './SpendChip.tsx';
import { MoreIcon } from './MoreIcon.tsx';
import { SessionChips, studioFor } from './slots.tsx';
import { APPROVING, type SessionTitle } from './kinds.ts';
import { Transcript, Working } from './Transcript.tsx';
import { useStanding } from './delivered.ts';
import { useLoad } from './useLoad.ts';
import { applyView, emptyView, type View, type ViewFrame } from './view.ts';
import { composerKeyDown } from './composer.ts';

type Standing = { questions: Question[]; failures: Failure[]; approvals: Approval[] };
// `failed`: the distributor gave up starting the session for it; Send now retries it.
type Queued = { id: string; text: string; failed?: string };
type Frame = { type: 'queued'; items: Queued[] } | { type: 'waiting'; waiting: ModelWait | null } | { type: 'artifacts'; artifacts: SealedArtifact[] } | ViewFrame | ({ type: 'standing' } & Standing) | { type: 'error'; error: string; requestId?: string } | { type: 'accepted'; requestId?: string };

let nextRequest = 0;

type SocketState = 'connecting' | 'open' | 'reconnecting';

function useSocket(key: string, agent: string | undefined) {
  const ws = useRef<WebSocket | null>(null);
  const held = useRef<View>(emptyView);
  const [view, setView] = useState<View>(emptyView);
  const [state, setState] = useState<SocketState>('connecting');
  const [error, setError] = useState('');
  const [standing, setStanding] = useState<Standing>({ questions: [], failures: [], approvals: [] });
  const [artifacts, setArtifacts] = useState<SealedArtifact[]>([]);
  const [queued, setQueued] = useState<Queued[]>([]);
  const [wait, setWait] = useState<ModelWait | null>(null);
  // One per input in flight, keyed by the requestId the server echoes on its `accepted` or `error`; it handles inputs concurrently, so answers can arrive out of order.
  const acks = useRef(new Map<string, (ok: boolean) => void>());
  const settle = (id: string | undefined, ok: boolean) => {
    acks.current.get(id ?? '')?.(ok);
    acks.current.delete(id ?? '');
  };
  useEffect(() => {
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const connect = () => {
      held.current = emptyView;
      const sock = new WebSocket(socketUrl(key, agent));
      ws.current = sock;
      sock.onopen = () => {
        attempt = 0;
        setState('open');
      };
      // Every connect starts with a full view that replaces the one held, so a reconnect cannot duplicate lines.
      sock.onclose = () => {
        acks.current.forEach((done) => done(false));
        acks.current.clear();
        if (disposed) return;
        setState('reconnecting');
        void probeSignIn();
        timer = setTimeout(connect, Math.min(1000 * 2 ** attempt++, 30_000));
      };
      sock.onmessage = (ev) => {
        let frame: Frame;
        try {
          frame = JSON.parse(String(ev.data)) as Frame;
        } catch {
          return; // one malformed frame must not stop the ones after it
        }
        if (frame.type === 'view') {
          const next = applyView(held.current, frame);
          held.current = next;
          setView(next);
        } else if (frame.type === 'standing') setStanding(frame);
        else if (frame.type === 'artifacts') setArtifacts(sealedFrom(frame.artifacts));
        else if (frame.type === 'queued') setQueued(frame.items);
        else if (frame.type === 'waiting') setWait(frame.waiting);
        else if (frame.type === 'error') { setError(frame.error); settle(frame.requestId, false); }
        else if (frame.type === 'accepted') settle(frame.requestId, true);
      };
    };
    connect();
    return () => {
      disposed = true;
      clearTimeout(timer);
      ws.current?.close();
    };
  }, [key, agent]);
  // Resolves true once the server accepts the input, false when it rejects it or the socket drops, so a composer clears only on true.
  const send = useCallback((input: string, whenBusy?: 'steer' | 'followUp', images: Img[] = []): Promise<boolean> => {
    if (ws.current?.readyState !== WebSocket.OPEN) {
      setError('Disconnected: reconnecting. Your message was not sent.');
      return Promise.resolve(false);
    }
    setError('');
    // Not randomUUID: it is missing on a page served over plain http.
    const requestId = `${Date.now().toString(36)}-${(nextRequest += 1)}`;
    const done = new Promise<boolean>((resolve) => acks.current.set(requestId, resolve));
    ws.current.send(JSON.stringify({ type: 'input', requestId, input, images: images.length ? images : undefined, whenBusy }));
    return done;
  }, []);
  // withdraw drops a queued follow-up on the server; steer takes it back and sends it into the running work.
  const unqueue = useCallback((type: 'withdraw' | 'steer', id: string) => {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify({ type, id }));
  }, []);
  // An earlier or gap row asks the server for the entries the window does not hold.
  const load = useCallback((req: { type: 'earlier' } | { type: 'gap'; after: number; upTo: number }) => {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(req));
  }, []);
  return { view, state, error, setError, standing, artifacts, queued, wait, send, unqueue, load };
}

const chipBtn = 'h-11 flex-none cursor-pointer rounded-[10px] border-0 bg-transparent text-[13px] lg:h-8';

// A message sent while a run works is a follow-up queued in the session, so a reload or a closed tab keeps it.
function QueuedChip({ text, failed, onNow, onRemove }: { text: string; failed?: string; onNow: () => void; onRemove: () => void }) {
  return (
    <div className="pointer-events-auto flex max-w-[92%] items-center gap-1 self-end rounded-2xl border border-line-strong bg-soft py-0.5 pr-0.5 pl-3">
      {failed === undefined
        ? <span className="flex-none text-[12px] text-muted">Queued</span>
        : <span className="flex-none text-[12px] text-danger" title={failed}>Couldn't send<span className="sr-only">: {failed}</span></span>}
      <span className="min-w-0 truncate text-[13.5px]">{text}</span>
      <button type="button" onClick={onNow} className={`${chipBtn} px-2.5 text-link`}>{failed === undefined ? 'Send now' : 'Retry'}</button>
      <button type="button" aria-label={failed === undefined ? 'Remove queued message' : 'Discard message'} onClick={onRemove} className={`${chipBtn} grid w-11 place-items-center text-muted hover:text-ink lg:w-8`}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>
  );
}

type Unqueue = (type: 'withdraw' | 'steer', id: string) => void;

type Send = (i: string, w?: 'steer' | 'followUp', images?: Img[]) => Promise<boolean>;

// The composer owns its draft, so a keystroke re-renders it alone, never the transcript.
const Composer = memo(function Composer({ sessionKey, state, busy, send, queued, unqueue, onStop }: { sessionKey: string; state: SocketState; busy: boolean; send: Send; queued: Queued[]; unqueue: Unqueue; onStop: () => Promise<unknown> }) {
  const { input, setInput, attach } = useSeed(sessionKey, state, send);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (sending || (!input.trim() && !attach.images.length)) return;
    setSending(true);
    // A rejected send keeps the text and images so the person can fix it and send again.
    if (await send(input, busy ? 'followUp' : undefined, attach.images)) {
      setInput('');
      attach.clear();
    }
    setSending(false);
  };
  const empty = !input.trim() && !attach.images.length;
  const stop = async () => {
    setStopping(true);
    setStopError('');
    try { await onStop(); } catch (e) { setStopError((e as Error).message); } finally { setStopping(false); }
  };
  const btn = 'grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink text-on-ink hover:bg-ink-2 disabled:cursor-not-allowed disabled:opacity-50';
  return (
    <>
      {queued.map((q) => <QueuedChip key={q.id} text={q.text} failed={q.failed} onNow={() => unqueue('steer', q.id)} onRemove={() => unqueue('withdraw', q.id)} />)}
      <Pending attach={attach} />
      {stopError && <p role="alert" className="pointer-events-auto m-0 rounded-xl border border-danger-line bg-danger-bg/60 px-3.5 py-2 text-[13px] text-danger">{stopError}</p>}
      <form onSubmit={submit} {...attach.handlers} className="focus-ring pointer-events-auto flex flex-col rounded-[26px] bg-soft py-1.5 shadow-lift ring-1 ring-line-strong transition">
        <div className="flex items-center gap-1 pr-1.5 pl-1">
          <AttachButton attach={attach} />
          <label htmlFor="steer" className="sr-only">Message</label>
          <textarea id="steer" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => composerKeyDown(e, setInput)} rows={1} placeholder={busy ? 'Message · sends after this step' : 'Message'} className="field-grow max-h-[220px] min-h-[40px] min-w-0 flex-1 resize-none bg-transparent px-1 py-2 text-[15px] leading-relaxed outline-none placeholder:text-muted" />
          {busy && empty ? (
            <button type="button" onClick={stop} disabled={state !== 'open' || stopping} aria-busy={stopping} aria-label="Stop" title={queued.length ? 'Stop this run; queued messages still send' : 'Stop this run'} className={btn}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2" /></svg>
            </button>
          ) : (
            <button type="submit" disabled={state !== 'open' || empty || sending} aria-label="Send" className={btn}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" /></svg>
            </button>
          )}
        </div>
        <ModelPicker sessionKey={sessionKey} />
      </form>
    </>
  );
});

type Tone = 'wait' | 'run' | 'idle' | 'fail';
const TONES: Record<Tone, string> = { wait: 'text-warning', run: 'text-info', idle: '', fail: 'text-danger' };

function StatusText({ text, tone }: { text: string; tone: Tone }) {
  const why = text === APPROVING.line ? APPROVING.why : undefined;
  return (
    <span role="status" title={why} aria-description={why} className={`flex flex-none items-center gap-1.5 ${TONES[tone]}`}>
      {tone === 'run' && <span aria-hidden="true" className="live-dot h-1.5 w-1.5 rounded-full bg-info" />}
      {text}
    </span>
  );
}

const ICON = { width: 18, height: 18, viewBox: '0 0 24 24', 'aria-hidden': true } as const;
// Every header action is this one 44px icon button; text actions live in the overflow menu.
const iconBtn = 'grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-ink-2 no-underline hover:bg-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link';
const dot = "before:mr-1.5 before:content-['·']";

type Facts = { sessionKey: string; name: SessionTitle; status: string; tone: Tone; spend?: Spend; archived?: boolean };

// Line 1 identifies the session (a review's whole PR title, its number read only by screen readers since the badge shows it), cut by width alone; line 2 holds facts that may truncate.
function Title({ sessionKey, name, status, tone, spend, archived }: Facts) {
  return (
    <div className="flex min-w-0 flex-1 flex-col justify-center">
      <h1 className="m-0 truncate font-sans text-[15px] leading-5 font-semibold" title={name.full}>
        {name.number && <><span className="sr-only">{name.number}</span>{' '}</>}
        {name.full}
      </h1>
      {/* Clipped across only, so a chip's hit area can reach past the 18px line to the 24px minimum target without growing the bar. */}
      <p className="m-0 flex min-w-0 items-center gap-1.5 overflow-x-clip text-[12px] leading-[18px] whitespace-nowrap text-muted">
        <StatusText text={status} tone={tone} />
        <span className="contents [&>*]:relative [&>*]:before:absolute [&>*]:before:inset-x-0 [&>*]:before:-inset-y-1 [&>*]:before:content-['']"><SessionChips sessionKey={sessionKey} /></span>
        {name.scope && <span className={`min-w-0 truncate ${dot}`}>{name.scope}</span>}
        <SpendChip spend={spend} className={`flex-none ${dot}`} />
        {archived && <span className={`flex-none ${dot}`}>Archived</span>}
      </p>
    </div>
  );
}

type Manage = { archived: boolean; changed: () => void };

type Entry = { label: string; run?: () => void; href?: string; external?: boolean; danger?: boolean };
type Link = { url: string; label: string };

function MenuEntry({ e, close }: { e: Entry; close: () => void }) {
  const cls = `flex min-h-11 w-full cursor-pointer items-center border-0 bg-transparent px-3 text-left text-[13px] no-underline hover:bg-soft lg:min-h-8 ${e.danger ? 'text-danger' : 'text-ink'}`;
  return e.href
    ? <a role="menuitem" tabIndex={-1} href={e.href} {...(e.external ? { target: '_blank', rel: 'noopener noreferrer' } : { download: true })} onClick={() => close()} className={cls}>{e.label}</a>
    : <button type="button" role="menuitem" tabIndex={-1} onClick={() => { close(); e.run?.(); }} className={cls}>{e.label}</button>;
}

type MenuActions = { archived: boolean; exportHref: string; rename: () => void; archive: () => void; remove: () => void };

// Grouped from harmless to destructive: stop the run, everyday actions, reversible archive, then delete last.
function groupsOf(running: boolean, onAbort: () => void, manage?: MenuActions, link?: Link): Entry[][] {
  return [
    running ? [{ label: 'Stop', run: onAbort }] : [],
    [
      ...(link ? [{ label: link.label, href: link.url, external: true }] : []),
      ...(manage ? [{ label: 'Rename', run: manage.rename }, { label: 'Export', href: manage.exportHref }] : []),
    ],
    manage ? [manage.archived ? { label: 'Unarchive', run: manage.archive } : { label: 'Archive', run: manage.archive }] : [],
    manage ? [{ label: 'Delete', run: manage.remove, danger: true }] : [],
  ].filter((g) => g.length);
}

// Stopping the run, opening the source page, and housekeeping live behind one quiet menu; absent when none applies.
function More({ running, onAbort, manage, link }: { running: boolean; onAbort: () => void; manage?: MenuActions; link?: Link }) {
  const menu = useMenu();
  if (!running && !manage && !link) return null;
  return (
    <div ref={menu.root} onKeyDown={menu.keys} className="relative">
      <button ref={menu.button} type="button" aria-label="More actions" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle} title="More actions" className={iconBtn}><MoreIcon /></button>
      {menu.open && (
        <div role="menu" aria-label="More actions" className="absolute right-0 z-20 mt-1 min-w-44 rounded-xl border border-line-strong bg-surface py-1 shadow-float">
          {groupsOf(running, onAbort, manage, link).map((g, i) => (
            <div key={i} role="group" className={i ? 'mt-1 border-t border-line pt-1' : ''}>{g.map((e) => <MenuEntry key={e.label} e={e} close={menu.close} />)}</div>
          ))}
        </div>
      )}
    </div>
  );
}

type ArtifactToggle = { label: string; open: boolean; toggle: () => void };
type HeaderProps = Facts & { back: { href: string; label: string }; artifact?: ArtifactToggle; artifactRef?: Ref<HTMLButtonElement>; onDetails?: () => void; children: ReactNode };

function Header({ back, artifact, artifactRef, onDetails, children, ...facts }: HeaderProps) {
  return (
    <div className="flex min-h-[calc(3.5rem+env(safe-area-inset-top,0px))] items-center gap-0.5 border-b border-line bg-canvas/70 px-1 pt-[env(safe-area-inset-top,0px)] lg:gap-1 lg:px-3">
      <a href={back.href} aria-label={back.label} title={back.label} className={`${iconBtn} lg:hidden`}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
      </a>
      <span aria-hidden="true" className="hidden h-11 w-9 flex-none place-items-center text-link lg:grid">
        <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={facts.name.icon} /></svg>
      </span>
      <Title {...facts} />
      {artifact && (
        <button ref={artifactRef} type="button" aria-label={artifact.label} title={artifact.label} aria-expanded={artifact.open} onClick={artifact.toggle} className={`${iconBtn} aria-expanded:bg-soft aria-expanded:text-ink`}>
          <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 13h6M9 17h4" /></svg>
        </button>
      )}
      {/* Below 1440px the rail is a sheet and this is its only way in, so it stays one tap away, not in the menu. */}
      {onDetails && (
        <button type="button" aria-label="Details" title="Details" onClick={onDetails} className={iconBtn}>
          <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 5h16v14H4zM15 5v14" /></svg>
        </button>
      )}
      {children}
    </div>
  );
}

function statusOf(state: SocketState, waiting: number, running: boolean, failed?: Failure, approving?: boolean): [string, Tone] {
  if (state !== 'open') return [state === 'reconnecting' ? 'Reconnecting' : 'Connecting', 'idle'];
  if (waiting) return ['Waiting on you', 'wait'];
  if (approving) return [APPROVING.line, 'run'];
  if (failed && !running) return [`Failed · ${failed.step}`, 'fail'];
  return running ? ['Running', 'run'] : ['Idle', 'idle'];
}

// Below lg the pane is the visible viewport above the 48px tab bar (Shell) and draws the only top bar, so the composer stays above the keyboard.
function usePaneStyle(): CSSProperties | undefined {
  const vv = useVisualViewportHeight();
  if (vv === undefined) return undefined;
  const chrome = vv < window.innerHeight - 150 ? '0px' : '48px - var(--safe-b)';
  return { '--ws-h': `calc(${vv}px - ${chrome})` } as CSSProperties;
}

// The landing composer's text and images seed this composer; they are sent once when the socket opens (queued behind a run if the session, like Home's standing chat, is busy), and only while
// the composer still holds the untouched seed, so an edit or a failed connect leaves them to the user.
function useSeed(sessionKey: string, state: SocketState, send: Send) {
  const [seed] = useState(() => pendingInput.get(sessionKey));
  const [input, setInput] = useState(seed?.text ?? '');
  const attach = useAttachments(seed?.images);
  const tried = useRef(false);
  useEffect(() => { pendingInput.delete(sessionKey); }, [sessionKey]);
  useEffect(() => {
    if (tried.current || state !== 'open' || !seed) return;
    tried.current = true;
    if (input !== seed.text || attach.images !== seed.images) return;
    void send(input, 'followUp', seed.images).then((ok) => {
      if (!ok) return;
      setInput('');
      attach.clear();
    });
  }, [state, seed, input, attach, send]);
  return { input, setInput, attach };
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
  return { studio, label, paneOpen, tabbed, headerToggle, toggleRef, tab, setTab, open, close, focus, setFocus, shown, asks, id, panel, send: steer, busy: running && !asks.owned.length };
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
    <section aria-label={live.panel('pane').role ? undefined : live.label} {...live.panel('pane')} className={`min-h-0 min-w-0 flex-1 overflow-y-auto ${live.tab === 'pane' ? '' : 'max-lg:hidden'}`}>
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

// Below lg the chat fills the width on its tab and hides on the other; from lg it is a resizable column when the pane is open.
const chatClass = (live: Live) => [live.paneOpen && 'lg:w-(--chat-w) lg:max-w-[calc(100%-360px)] lg:min-w-[320px] lg:flex-none', live.label && live.tab !== 'chat' && 'max-lg:hidden'].filter(Boolean).join(' ');

export function SessionView({ sessionKey, agent, name, spend, manage, about }: { sessionKey: string; agent?: string; name: SessionTitle; spend?: Spend; manage?: Manage; about?: { agent: string; created: string; activity: string } }) {
  const { view, state, error, setError, standing, artifacts: items, queued, wait, send, unqueue, load } = useSocket(sessionKey, agent);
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
      <Header sessionKey={sessionKey} name={name} back={sessionKey.startsWith('home:') ? { href: '#/', label: 'Home' } : { href: '#/sessions', label: 'Sessions' }} status={status} tone={tone} spend={spend ?? view.spend} archived={manage?.archived} artifact={live.headerToggle} artifactRef={live.toggleRef} onDetails={details.show}>
        <More link={externalLink(sessionKey)} running={state === 'open' && view.running} onAbort={abort} manage={manage && { archived: manage.archived, exportHref: exportUrl(sessionKey), rename: () => setDialog('rename'), remove: () => setDialog('delete'), archive: () => { void archiveSession(sessionKey, !manage.archived).then(manage.changed, (e: Error) => setError(e.message)); } }} />
      </Header>
      {manage && dialog === 'rename' && <RenameDialog current={name.full} save={(t) => renameSession(sessionKey, t).then(manage.changed)} onClose={() => setDialog(null)} />}
      {manage && dialog === 'delete' && <DeleteDialog name={name.full} queued={queued.length} remove={() => deleteSession(sessionKey)} onClose={() => setDialog(null)} onDone={() => { location.hash = '#/'; manage.changed(); }} />}
      <PaneTabs live={live} />
      <div ref={split.row} style={split.style} className="flex min-h-0 flex-1">
      <div {...live.panel('chat')} className={`relative flex min-h-0 min-w-0 flex-1 flex-col ${chat}`}>
        <div ref={bottom.scroller} onScroll={bottom.onScroll} className="relative mx-auto flex min-h-0 w-full max-w-[860px] min-w-0 flex-1 flex-col overflow-y-auto px-4 pt-5 pb-36 sm:px-5">
          <div ref={bottom.content} className="flex min-w-0 flex-col gap-5 [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto">
            {error && <p role="alert" className="m-0 rounded-xl border border-danger-line bg-danger-bg/60 px-3.5 py-2.5 text-[13px] text-danger">{error}</p>}
            <SessionKeyContext value={sessionKey}>
              <Transcript view={view} meta={meta} load={load} artifacts={items} running={tone === 'run'} onOpen={live.open} markOf={markOf} />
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
      {live.paneOpen && <div {...split.separator} className="relative hidden w-px flex-none cursor-col-resize bg-line outline-none before:absolute before:inset-y-0 before:-inset-x-1.5 before:content-[''] hover:bg-line-strong focus-visible:bg-link focus-visible:ring-2 focus-visible:ring-link lg:block" />}
      <Side live={live} meta={meta} sessionKey={sessionKey} artifacts={items} approvals={approvals} running={view.running} decided={pending.decide} questions={standing.questions} brief={openingOf(view)} activity={activityOf(status, tone, view, queuedWait)} stand={stand} rail={<ContextRail {...rail} details={details} placement="rail" />} />
      </div>
      <ContextRail {...rail} details={details} placement="sheet" />
    </div>
  );
}
