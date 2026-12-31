import { memo, useEffect, useRef, useState, type SubmitEvent } from 'react';
import { AttachButton, Pending, useAttachments } from './Attach.tsx';
import { composerKeyDown } from './composer.ts';
import { errMsg } from './format.ts';
import { ModelPicker } from './ModelPicker.tsx';
import { PermissionsPicker } from './PermissionsPicker.tsx';
import { composeDraft, usePaste } from './paste.ts';
import { PasteTray } from './PasteTray.tsx';
import { pendingInput } from './sessions.ts';
import { Alert } from './ui/index.ts';
import type { Queued, Send, SocketState, Unqueue } from './useSessionSocket.ts';
import { appendTranscript, useVoiceInput, VoiceButton, VoiceNotice } from './VoiceInput.tsx';

const chipBtn = 'focus-ring h-11 flex-none cursor-pointer rounded-[10px] border-0 bg-transparent text-[13px] lg:h-8';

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
export const Composer = memo(function Composer({ sessionKey, state, busy, send, queued, unqueue, onStop }: { sessionKey: string; state: SocketState; busy: boolean; send: Send; queued: Queued[]; unqueue: Unqueue; onStop: () => Promise<unknown> }) {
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
  const btn = 'focus-ring grid h-11 w-11 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink text-on-ink hover:bg-ink-2 disabled:cursor-not-allowed disabled:opacity-50';
  return (
    <>
      {queued.map((q) => <QueuedChip key={q.id} text={q.text} failed={q.failed} onNow={() => unqueue('steer', q.id)} onRemove={() => unqueue('withdraw', q.id)} />)}
      <PasteTray paste={paste} />
      <Pending attach={attach} />
      <VoiceNotice voice={voice} />
      {stopError && <Alert className="pointer-events-auto">{stopError}</Alert>}
      <form onSubmit={submit} {...attach.handlers} className="focus-ring pointer-events-auto flex flex-col rounded-[26px] bg-soft py-1.5 shadow-lift ring-1 ring-line-strong transition">
        <div className="flex items-center gap-1 pr-1.5 pl-1">
          <AttachButton attach={attach} />
          <label htmlFor="steer" className="sr-only">Message</label>
          <textarea ref={inputRef} id="steer" value={input} onChange={(e) => setInput(e.target.value)} onPaste={(e) => { paste.handlePaste(e, input, setInput); }} onKeyDown={(e) => { if (!paste.handleKeyDown(e)) composerKeyDown(e, setInput); }} rows={1} placeholder={busy ? 'Message (sends after this step)' : 'Message'} className="field-grow max-h-[220px] min-h-[40px] min-w-0 flex-1 resize-none bg-transparent px-1 py-2 text-[15px] leading-relaxed outline-none placeholder:text-muted" />
          <VoiceButton voice={voice} disabled={state !== 'open'} />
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
        <div className="flex flex-wrap items-center justify-between gap-x-2">
          <ModelPicker sessionKey={sessionKey} />
          <PermissionsPicker sessionKey={sessionKey} />
        </div>
      </form>
    </>
  );
});
