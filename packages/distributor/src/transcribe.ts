import type { IncomingMessage, ServerResponse } from 'node:http';
import { isPlainObject, methodNotAllowed, sendProblem, serviceHttp, tooLarge, type Principal } from '@quack/sdk';
import { firstHeader, readBoundedText } from './http-utils.ts';
import type { SessionModels, TranscriptionTarget } from './models.ts';

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 1024 * 1024;

type AudioFormat = { mime: string; filename: string };

const ALLOWED_AUDIO: Record<string, AudioFormat> = {
  'audio/wav': { mime: 'audio/wav', filename: 'audio.wav' },
  'audio/x-wav': { mime: 'audio/wav', filename: 'audio.wav' },
  'audio/wave': { mime: 'audio/wav', filename: 'audio.wav' },
  'audio/mpeg': { mime: 'audio/mpeg', filename: 'audio.mp3' },
  'audio/mp3': { mime: 'audio/mpeg', filename: 'audio.mp3' },
  'audio/flac': { mime: 'audio/flac', filename: 'audio.flac' },
  'audio/x-flac': { mime: 'audio/flac', filename: 'audio.flac' },
};

function audioFormatOf(req: IncomingMessage): AudioFormat | undefined {
  const base = firstHeader(req.headers['content-type'])?.split(';', 1)[0]?.trim().toLowerCase();
  return base ? ALLOWED_AUDIO[base] : undefined;
}

function upstreamErrorDetail(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (isPlainObject(parsed)) {
      const nested = isPlainObject(parsed.error) ? parsed.error.message : parsed.error;
      const msg = [parsed.detail, nested, parsed.message].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (msg) return msg.replace(/\s+/g, ' ').trim().slice(0, 200);
    }
  } catch { /* non-JSON error body */ }
  return `speech-to-text upstream returned ${status}`;
}

function parseTranscript(res: Response, raw: string): string | undefined {
  const ct = res.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (ct === 'text/plain') return raw.trim();
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) && typeof parsed.text === 'string' ? parsed.text.trim() : undefined;
  } catch {
    return undefined;
  }
}

async function readAudioBody(req: IncomingMessage, readBody: (r: IncomingMessage) => Promise<Buffer>, maxBytes: number): Promise<Buffer | { status: number; detail: string }> {
  const declared = Number(firstHeader(req.headers['content-length']) ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    return { status: 413, detail: 'audio body exceeds size limit' };
  }
  try {
    const bytes = await readBody(req);
    return bytes.length ? bytes : { status: 400, detail: 'audio body is required' };
  } catch (err) {
    return tooLarge(err) ? { status: 413, detail: 'audio body exceeds size limit' } : { status: 400, detail: 'could not read audio body' };
  }
}

async function callUpstream(
  target: TranscriptionTarget,
  bytes: Buffer,
  audio: AudioFormat,
  fetchFn: typeof fetch,
  timeoutMs: number,
  clientSignal: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; status: number; detail: string }> {
  const form = new FormData();
  form.set('model', target.model);
  form.set('file', new Blob([new Uint8Array(bytes)], { type: audio.mime }), audio.filename);
  const timeout = AbortSignal.timeout(timeoutMs);
  const url = `${target.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`;
  let upRes: Response;
  try {
    upRes = await fetchFn(url, {
      method: 'POST',
      headers: target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : undefined,
      body: form,
      redirect: 'error',
      signal: AbortSignal.any([timeout, clientSignal]),
    });
  } catch (err) {
    if (timeout.aborted || (err instanceof Error && err.name === 'TimeoutError')) {
      return { ok: false, status: 504, detail: 'speech-to-text timed out' };
    }
    return { ok: false, status: 502, detail: 'speech-to-text service could not be reached' };
  }
  let raw: string;
  try {
    raw = await readBoundedText(upRes, MAX_UPSTREAM_RESPONSE_BYTES);
  } catch {
    return { ok: false, status: 502, detail: 'speech-to-text returned an unreadable response' };
  }
  if (!upRes.ok) return { ok: false, status: 502, detail: upstreamErrorDetail(upRes.status, raw) };
  const text = parseTranscript(upRes, raw);
  return text === undefined ? { ok: false, status: 502, detail: 'speech-to-text returned an invalid response' } : { ok: true, text };
}

/** `POST /transcribe`: proxies bounded WAV/MP3/FLAC audio to the first discovered OpenAI-compatible ASR model. */
export function transcribeRoutes(models: SessionModels, opts: { fetch?: typeof fetch; maxBytes?: number; timeoutMs?: number } = {}) {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = opts.fetch ?? fetch;
  const { send, readBody } = serviceHttp({ maxBody: maxBytes });

  return async (req: IncomingMessage, res: ServerResponse, _who?: Principal): Promise<boolean> => {
    const { pathname } = new URL(req.url ?? '', 'http://distributor');
    if (pathname !== '/transcribe') return false;
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST'), true;
    if (firstHeader(req.headers['sec-fetch-site'])?.trim().toLowerCase() === 'cross-site') {
      return sendProblem(res, 403, 'cross-site mutation refused'), true;
    }
    const audio = audioFormatOf(req);
    if (!audio) return sendProblem(res, 415, 'Content-Type must be audio/wav, audio/mpeg, or audio/flac'), true;

    const body = await readAudioBody(req, readBody, maxBytes);
    if (!Buffer.isBuffer(body)) return sendProblem(res, body.status, body.detail), true;

    const target = await models.transcriptionTarget();
    if (!target) return sendProblem(res, 503, 'No speech-to-text model is available'), true;

    const clientAbort = new AbortController();
    const onClose = () => { if (!res.writableFinished) clientAbort.abort(); };
    res.on('close', onClose);
    try {
      const result = await callUpstream(target, body, audio, fetchFn, timeoutMs, clientAbort.signal);
      if (clientAbort.signal.aborted || res.destroyed) return true;
      if (!result.ok) sendProblem(res, result.status, result.detail);
      else send(res, 200, { text: result.text });
    } finally {
      res.off('close', onClose);
    }
    return true;
  };
}
