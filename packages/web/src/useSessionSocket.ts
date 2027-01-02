import { useCallback, useEffect, useRef, useState } from 'react';
import { probeSignIn, sealedFrom, socketUrl, type Approval, type AutoApproved, type Failure, type ModelWait, type Question, type SealedArtifact } from './api.ts';
import type { Img } from './Attach.tsx';
import { askTag, syncNotifications } from './notifications.ts';
import { applyView, emptyView, type View, type ViewFrame } from './view.ts';

export type Standing = { questions: Question[]; failures: Failure[]; approvals: Approval[]; autoApproved?: AutoApproved[] };
// `failed`: the distributor gave up starting the session for it; Send now retries it.
export type Queued = { id: string; text: string; failed?: string };
export type SocketState = 'connecting' | 'open' | 'reconnecting';
export type Unqueue = (type: 'withdraw' | 'steer', id: string) => void;
export type UnqueueAll = (type: 'withdraw_all' | 'steer_all') => void;
export type Send = (i: string, w?: 'steer' | 'followUp', images?: Img[]) => Promise<boolean>;

type Frame =
  | { type: 'queued'; items: Queued[] }
  | { type: 'waiting'; waiting: ModelWait | null }
  | { type: 'artifacts'; artifacts: SealedArtifact[] }
  | ViewFrame
  | ({ type: 'standing' } & Standing)
  | { type: 'error'; error: string; requestId?: string }
  | { type: 'accepted'; requestId?: string };

let nextRequest = 0;

export function useSessionSocket(key: string, agent: string | undefined) {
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
        } else if (frame.type === 'standing') {
          setStanding(frame);
          const tags = new Set([
            ...frame.approvals.filter((a) => !a.approving).map((a) => askTag(key, a.id)),
            ...frame.questions.map((q) => askTag(key, q.id)),
          ]);
          void syncNotifications({ scopeSession: key, pendingAskTags: tags });
        }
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
  const unqueueAll = useCallback((type: 'withdraw_all' | 'steer_all') => {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify({ type }));
  }, []);
  // An earlier or gap row asks the server for the entries the window does not hold.
  const load = useCallback((req: { type: 'earlier' } | { type: 'gap'; after: number; upTo: number }) => {
    if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify(req));
  }, []);
  return { view, state, error, setError, standing, artifacts, queued, wait, send, unqueue, unqueueAll, load };
}
