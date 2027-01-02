import { memo, useEffect, useRef, useState, type SubmitEvent } from 'react';
import { AttachButton, Pending, useAttachments } from './Attach.tsx';
import { COMPOSER_PILL, COMPOSER_TEXTAREA, ComposerActions, ComposerMeta } from './ComposerBar.tsx';
import { composerKeyDown } from './composer.ts';
import { errMsg } from './format.ts';
import { ModelPicker } from './ModelPicker.tsx';
import { PermissionsPicker } from './PermissionsPicker.tsx';
import { composeDraft, usePaste } from './paste.ts';
import { PasteTray } from './PasteTray.tsx';
import { pendingInput } from './sessions.ts';
import { Alert } from './ui/index.ts';
import type { Queued, Send, SocketState, Unqueue, UnqueueAll } from './useSessionSocket.ts';
import { appendTranscript, useVoiceInput, VoiceNotice } from './VoiceInput.tsx';

const chipBtn = 'focus-ring h-11 flex-none cursor-pointer whitespace-nowrap rounded-[10px] border-0 bg-transparent text-[13px] lg:h-8';

// A message sent while a run works is a follow-up queued in the session, so a reload or a closed tab keeps it.
function QueuedChip({ text, failed, onNow, onRemove, fullWidth }: { text: string; failed?: string; onNow: () => void; onRemove: () => void; fullWidth?: boolean }) {
  return (
    <div className={`pointer-events-auto flex items-center gap-1 rounded-2xl border border-line-strong bg-soft py-0.5 pr-0.5 pl-3 ${fullWidth ? 'w-full' : 'max-w-[92%] self-end'}`}>
      {failed === undefined
        ? <span className="flex-none text-[12px] text-muted">Queued</span>
        : <span className="flex-none text-[12px] text-danger" title={failed}>Couldn't send<span className="sr-only">: {failed}</span></span>}
      <span className="min-w-0 flex-1 truncate text-[13.5px]">{text}</span>
      <button type="button" onClick={onNow} className={`${chipBtn} px-2.5 text-link`}>{failed === undefined ? 'Send now' : 'Retry'}</button>
      <button type="button" aria-label={failed === undefined ? 'Remove queued message' : 'Discard message'} onClick={onRemove} className={`${chipBtn} grid w-11 place-items-center text-muted hover:text-ink lg:w-8`}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>
  );
}

// Multiple queued items collapse into a single summary bar with a bounded scrollable list so bursts never bury mobile chat;
// mounting only while queued.length >= 2 naturally resets `expanded` when the queue drains back to 0 or 1.
function QueuedMulti({ queued, unqueue, unqueueAll }: { queued: Queued[]; unqueue: Unqueue; unqueueAll: UnqueueAll }) {
  const [expanded, setExpanded] = useState(false);
  const failedCount = queued.filter((q) => q.failed !== undefined).length;
  const allFailed = failedCount === queued.length;
  return (
    <div className="pointer-events-auto flex w-full flex-col gap-1.5 self-end sm:max-w-[92%]">
      {expanded && (
        <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto rounded-2xl border border-line bg-surface/95 p-1.5 shadow-sm">
          {queued.map((q) => <QueuedChip key={q.id} text={q.text} failed={q.failed} fullWidth onNow={() => unqueue('steer', q.id)} onRemove={() => unqueue('withdraw', q.id)} />)}
        </div>
      )}
      <div className="flex items-center gap-1.5 rounded-2xl border border-line-strong bg-soft py-0.5 pr-0.5 pl-3">
        <span className="flex-none text-[12px] font-medium text-muted">{queued.length} queued</span>
        {failedCount > 0 && <span className="flex-none text-[12px] font-medium text-danger">{failedCount} failed</span>}
        <span className="min-w-0 flex-1 truncate text-[13.5px]">{queued[0]!.text}</span>
        <button type="button" onClick={() => unqueueAll('steer_all')} className={`${chipBtn} px-2.5 text-link`}>{allFailed ? 'Retry all' : 'Send all'}</button>
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} className={`${chipBtn} px-2 text-muted hover:text-ink`}>{expanded ? 'Hide' : 'Show'}</button>
        <button type="button" aria-label="Clear all queued messages" onClick={() => unqueueAll('withdraw_all')} className={`${chipBtn} grid w-11 place-items-center text-muted hover:text-ink lg:w-8`}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </div>
    </div>
  );
}

function QueuedTray({ queued, unqueue, unqueueAll }: { queued: Queued[]; unqueue: Unqueue; unqueueAll: UnqueueAll }) {
  if (queued.length === 0) return null;
  if (queued.length === 1) {
    const q = queued[0]!;
    return <QueuedChip key={q.id} text={q.text} failed={q.failed} onNow={() => unqueue('steer', q.id)} onRemove={() => unqueue('withdraw', q.id)} />;
  }
  return <QueuedMulti queued={queued} unqueue={unqueue} unqueueAll={unqueueAll} />;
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

// The composer owns its draft, so a keystroke re-renders it alone, never the transcript.
export const Composer = memo(function Composer({ sessionKey, state, busy, send, queued, unqueue, unqueueAll, onStop }: { sessionKey: string; state: SocketState; busy: boolean; send: Send; queued: Queued[]; unqueue: Unqueue; unqueueAll: UnqueueAll; onStop: () => Promise<unknown> }) {
  const { input, setInput, attach } = useSeed(sessionKey, state, send);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const paste = usePaste();
  const voice = useVoiceInput((text) => {
    setInput((prev) => appendTranscript(prev, text));
    inputRef.current?.focus();
  });
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const draft = composeDraft(input, paste.links, paste.blocks);
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (sending || (!draft && !attach.images.length)) return;
    setSending(true);
    // A rejected send keeps the text, pasted chips, and images so the person can fix it and send again.
    if (await send(draft, busy ? 'followUp' : undefined, attach.images)) {
      setInput('');
      attach.clear();
      paste.clear();
    }
    setSending(false);
  };
  const empty = !draft && !attach.images.length;
  const stop = async () => {
    setStopping(true);
    setStopError('');
    try { await onStop(); } catch (e) { setStopError(errMsg(e)); } finally { setStopping(false); }
  };
  return (
    <>
      <QueuedTray queued={queued} unqueue={unqueue} unqueueAll={unqueueAll} />
      <PasteTray paste={paste} />
      <Pending attach={attach} />
      <VoiceNotice voice={voice} />
      {stopError && <Alert className="pointer-events-auto">{stopError}</Alert>}
      <form onSubmit={submit} {...attach.handlers} className="pointer-events-auto flex flex-col">
        <div className={COMPOSER_PILL}>
          <AttachButton attach={attach} />
          <label htmlFor="steer" className="sr-only">Message</label>
          <textarea ref={inputRef} id="steer" value={input} onChange={(e) => setInput(e.target.value)} onPaste={(e) => { paste.handlePaste(e, input, setInput); }} onKeyDown={(e) => { if (!paste.handleKeyDown(e)) composerKeyDown(e, setInput); }} rows={1} placeholder={busy ? 'Message (sends after this step)' : 'Message'} className={COMPOSER_TEXTAREA} />
          <ComposerActions empty={empty} voice={voice} disabled={state !== 'open'} sending={sending} busy={busy} stopping={stopping} stopTitle={queued.length ? 'Stop this run; queued messages still send' : 'Stop this run'} onStop={stop} />
        </div>
        <ComposerMeta>
          <ModelPicker sessionKey={sessionKey} />
          <PermissionsPicker sessionKey={sessionKey} />
        </ComposerMeta>
      </form>
    </>
  );
});
