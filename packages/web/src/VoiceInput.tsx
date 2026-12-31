import { useCallback, useEffect, useRef, useState } from 'react';
import { listModels, transcribeAudio, type ModelInfo } from './api.ts';
import { blobToWav16kMono } from './audio.ts';
import { errMsg } from './format.ts';
import { Alert } from './ui/index.ts';
import { useLoad } from './useLoad.ts';

const NONE: { models: ModelInfo[]; defaultModel?: string; transcription?: boolean } = { models: [] };
const MAX_RECORDING_SECONDS = 300;
const PREFERRED_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

export type VoiceStatus = 'idle' | 'recording' | 'transcribing';

export type VoiceInput = {
  available: boolean;
  status: VoiceStatus;
  elapsed: number;
  message: string;
  error: string;
  start: () => void;
  stop: () => void;
  cancel: () => void;
  clearNotice: () => void;
};

/** Appends a dictated transcript onto an existing composer draft with clean whitespace separation. */
export function appendTranscript(prev: string, text: string): string {
  const clean = text.trim();
  if (!clean) return prev;
  if (!prev.trim()) return clean;
  return /\s$/.test(prev) ? `${prev}${clean}` : `${prev} ${clean}`;
}

/** Formats elapsed recording seconds as `m:ss`. */
export function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function hasBrowserRecording(): boolean {
  return typeof navigator !== 'undefined'
    && typeof navigator.mediaDevices?.getUserMedia === 'function'
    && typeof MediaRecorder !== 'undefined';
}

function preferredMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return undefined;
  return PREFERRED_MIMES.find((m) => MediaRecorder.isTypeSupported(m));
}

function micErrorMessage(err: unknown): string {
  const name = typeof err === 'object' && err !== null && 'name' in err ? String((err as { name: unknown }).name) : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'Microphone access was denied.';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No microphone was found.';
  return errMsg(err);
}

/** Manages browser mic capture, 16 kHz WAV encoding, and `/transcribe` submission with strict track cleanup. */
export function useVoiceInput(onTranscript: (text: string) => void): VoiceInput {
  const { data: list } = useLoad(listModels, [], NONE);
  const available = Boolean(list.transcription) && hasBrowserRecording();

  const [status, setStatus] = useState<VoiceStatus>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const onTranscriptRef = useRef(onTranscript);
  useEffect(() => { onTranscriptRef.current = onTranscript; }, [onTranscript]);

  const mountedRef = useRef(true);
  const startingRef = useRef(false);
  const cancelledRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const stopTracks = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) for (const track of stream.getTracks()) track.stop();
  }, []);

  const releaseMedia = useCallback(() => {
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec) {
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      if (rec.state !== 'inactive') {
        try { rec.stop(); } catch { /* already inactive */ }
      }
    }
    stopTracks();
    chunksRef.current = [];
  }, [stopTracks]);

  const transcribeRecorded = useCallback(async (raw: Blob) => {
    if (!raw.size) {
      if (mountedRef.current) { setStatus('idle'); setMessage('No speech detected.'); }
      return;
    }
    if (mountedRef.current) setStatus('transcribing');
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const wav = await blobToWav16kMono(raw);
      if (cancelledRef.current || !mountedRef.current) return;
      const text = (await transcribeAudio(wav, controller.signal)).trim();
      if (cancelledRef.current || !mountedRef.current) return;
      if (!text) setMessage('No speech detected.');
      else onTranscriptRef.current(text);
    } catch (err) {
      if (cancelledRef.current || !mountedRef.current) return;
      setError(errMsg(err));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (mountedRef.current && !cancelledRef.current) {
        setStatus('idle');
        setElapsed(0);
      }
    }
  }, []);

  const stop = useCallback(() => {
    const rec = recorderRef.current;
    if (!rec || rec.state === 'inactive') return;
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    cancelledRef.current = false;
    rec.stop();
  }, []);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    abortRef.current?.abort();
    abortRef.current = null;
    releaseMedia();
    if (mountedRef.current) {
      setStatus('idle');
      setElapsed(0);
    }
  }, [releaseMedia]);

  const start = useCallback(() => {
    if (!available || startingRef.current || status !== 'idle') return;
    startingRef.current = true;
    cancelledRef.current = false;
    setError('');
    setMessage('');
    void navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
      startingRef.current = false;
      if (!mountedRef.current || cancelledRef.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      streamRef.current = stream;
      chunksRef.current = [];
      const mime = preferredMimeType();
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      recorderRef.current = rec;
      rec.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      rec.onerror = () => {
        releaseMedia();
        if (mountedRef.current && !cancelledRef.current) {
          setStatus('idle');
          setElapsed(0);
          setError('Audio recording failed.');
        }
      };
      rec.onstop = () => {
        const type = rec.mimeType || chunksRef.current[0]?.type || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type });
        recorderRef.current = null;
        chunksRef.current = [];
        stopTracks();
        if (cancelledRef.current || !mountedRef.current) return;
        void transcribeRecorded(blob);
      };
      rec.start();
      setStatus('recording');
      setElapsed(0);
      const startedAt = Date.now();
      timerRef.current = setInterval(() => {
        const secs = Math.floor((Date.now() - startedAt) / 1000);
        if (mountedRef.current) setElapsed(secs);
        if (secs >= MAX_RECORDING_SECONDS) stop();
      }, 500);
    }, (err: unknown) => {
      startingRef.current = false;
      if (mountedRef.current && !cancelledRef.current) setError(micErrorMessage(err));
    });
  }, [available, status, releaseMedia, stopTracks, transcribeRecorded, stop]);

  useEffect(() => {
    if (status === 'idle') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [status, cancel]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelledRef.current = true;
      abortRef.current?.abort();
      abortRef.current = null;
      releaseMedia();
    };
  }, [releaseMedia]);

  const clearNotice = useCallback(() => {
    setError('');
    setMessage('');
  }, []);

  return { available, status, elapsed, message, error, start, stop, cancel, clearNotice };
}

const VOICE_SLOT = 'focus-ring grid h-10 w-10 flex-none place-items-center rounded-full border-0 transition lg:h-9 lg:w-9';

/** Microphone / stop-recording action button for the composer's right-hand slot. */
export function VoiceButton({ voice, disabled = false, secondary = false }: { voice: VoiceInput; disabled?: boolean; secondary?: boolean }) {
  if (!voice.available) return null;
  if (voice.status === 'recording') {
    return (
      <button
        type="button"
        onClick={voice.stop}
        aria-label="Stop recording and transcribe"
        title="Stop recording and transcribe"
        className={`${VOICE_SLOT} cursor-pointer bg-danger-bg text-danger ring-1 ring-danger-line hover:bg-danger/15`}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 6L9 17l-5-5" />
        </svg>
      </button>
    );
  }
  if (voice.status === 'transcribing') {
    return (
      <button
        type="button"
        disabled
        aria-busy="true"
        aria-label="Transcribing audio"
        className={`${VOICE_SLOT} cursor-wait bg-soft text-accent-ink`}
      >
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" className="animate-spin" aria-hidden="true">
          <path d="M12 3a9 9 0 1 0 9 9" />
        </svg>
      </button>
    );
  }
  const idleClass = secondary
    ? 'focus-ring hidden h-8 w-8 flex-none cursor-pointer place-items-center self-center rounded-full border-0 bg-transparent text-muted transition hover:bg-soft hover:text-ink disabled:cursor-not-allowed disabled:opacity-45 sm:grid'
    : `${VOICE_SLOT} cursor-pointer bg-transparent text-ink-2 hover:bg-soft hover:text-ink disabled:cursor-not-allowed disabled:opacity-45`;
  return (
    <button type="button" onClick={voice.start} disabled={disabled} aria-label="Voice input" title="Voice input" className={idleClass}>
      <svg width={secondary ? 16 : 18} height={secondary ? 16 : 18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="9" y="2" width="6" height="12" rx="3" />
        <path d="M5 10a7 7 0 0 0 14 0" />
        <path d="M12 17v5M8 22h8" />
      </svg>
    </button>
  );
}

/** Calm recording/transcribing status pill or error alert rendered right above the composer input. */
export function VoiceNotice({ voice }: { voice: VoiceInput }) {
  if (voice.status === 'recording') {
    return (
      <div role="status" aria-label="Voice input status" aria-live="polite" className="pointer-events-auto flex items-center gap-2.5 rounded-2xl border border-danger-line bg-danger-bg py-1.5 pr-1.5 pl-3.5 text-[13px] text-danger">
        <span aria-hidden="true" className="live-dot size-2 flex-none rounded-full bg-danger" />
        <span className="font-medium">Recording</span>
        <span className="font-mono text-xs tabular-nums">{formatElapsed(voice.elapsed)}</span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={voice.cancel}
          aria-label="Cancel recording"
          className="focus-ring flex h-8 cursor-pointer items-center gap-1 rounded-xl border-0 bg-transparent px-2.5 text-[13px] font-medium text-danger hover:bg-danger/10"
        >
          <span>Cancel</span>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </div>
    );
  }
  if (voice.status === 'transcribing') {
    return (
      <div role="status" aria-label="Voice input status" aria-live="polite" className="pointer-events-auto flex items-center gap-2.5 rounded-2xl border border-line-strong bg-soft py-1.5 pr-1.5 pl-3.5 text-[13px] text-ink-2">
        <span aria-hidden="true" className="live-dot size-2 flex-none rounded-full bg-accent" />
        <span>Transcribing audio…</span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={voice.cancel}
          aria-label="Cancel transcription"
          className="focus-ring flex h-8 cursor-pointer items-center gap-1 rounded-xl border-0 bg-transparent px-2.5 text-[13px] text-muted hover:text-ink"
        >
          <span>Cancel</span>
        </button>
      </div>
    );
  }
  if (voice.error) return <Alert onDismiss={voice.clearNotice} className="pointer-events-auto">{voice.error}</Alert>;
  if (voice.message) {
    return (
      <div role="status" aria-label="Voice input status" aria-live="polite" className="pointer-events-auto flex items-center justify-between gap-2 rounded-2xl border border-line bg-surface py-1.5 pr-1.5 pl-3.5 text-[13px] text-muted">
        <span>{voice.message}</span>
        <button type="button" aria-label="Dismiss" onClick={voice.clearNotice} className="focus-ring grid h-8 w-8 flex-none cursor-pointer place-items-center rounded-lg border-0 bg-transparent text-muted hover:text-ink">
          ×
        </button>
      </div>
    );
  }
  return null;
}
