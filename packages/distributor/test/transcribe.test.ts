import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseDeployment } from '@quack/session';
import { createDistributor, credentialBroker, processDriver } from '../src/index.ts';
import { sessionModels } from '../src/models.ts';
import { transcribeRoutes } from '../src/transcribe.ts';
import { PERSON, PROXY_SECRET } from './fixtures/proxy.ts';

const cleanups: Array<() => Promise<unknown> | void> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

async function temp() {
  const dir = await mkdtemp(join(tmpdir(), 'quack-transcribe-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const srv = createServer(handler);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

function tinyWav(): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(48);
  const view = new DataView(buf);
  const write = (off: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  write(0, 'RIFF');
  view.setUint32(4, 40, true);
  write(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, 4, true);
  return new Uint8Array(buf);
}

const NEMOTRON_MODEL = {
  id: 'nemotron-asr',
  architecture: { input_modalities: ['audio'], modality: 'audio->text', output_modalities: ['text'] },
  capabilities: { audio_transcriptions: true },
};

test('GET /models reports transcription: true even when the ASR model is in hide, and omits it when absent', async () => {
  const dataDir = await temp();
  const withAsr = parseDeployment({
    providers: {
      local: {
        baseUrl: 'http://swap/v1',
        hide: ['qwen3-embed', 'nemotron-asr'],
        models: { chat: { contextWindow: 8192 } },
      },
    },
  });
  const asrFetch = (async () => ({
    ok: true,
    json: async () => ({ data: [{ id: 'chat', context_length: 8192 }, NEMOTRON_MODEL] }),
  })) as unknown as typeof fetch;

  const modelsWithAsr = sessionModels({ dataDir, deployment: withAsr, fetch: asrFetch });
  assert.deepEqual(await modelsWithAsr.list(), {
    models: [{ name: 'local/chat', contextWindow: 8192 }],
    defaultModel: 'local/chat',
    transcription: true,
  });
  assert.deepEqual(await modelsWithAsr.transcriptionTarget(), {
    providerId: 'local',
    baseUrl: 'http://swap/v1',
    model: 'nemotron-asr',
  });

  const noAsrFetch = (async () => ({
    ok: true,
    json: async () => ({ data: [{ id: 'chat', context_length: 8192 }] }),
  })) as unknown as typeof fetch;
  const modelsNoAsr = sessionModels({ dataDir, deployment: withAsr, fetch: noAsrFetch });
  const listed = await modelsNoAsr.list();
  assert.equal('transcription' in listed, false, 'transcription key is omitted when no ASR model exists');
  assert.equal(await modelsNoAsr.transcriptionTarget(), undefined);
});

test('POST /transcribe enforces auth, forwards multipart audio with Bearer key, and returns trimmed text', async () => {
  const dataDir = await temp();
  const webDir = await temp();
  await writeFile(join(webDir, 'index.html'), '<html>SPA</html>');

  let seenAuth: string | undefined;
  let seenModel: string | null = null;
  let seenFileName: string | null = null;
  let seenFileType: string | null = null;
  let seenFileSize = 0;

  const providerBase = await listen((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'chat', context_length: 8192 }, NEMOTRON_MODEL] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
      seenAuth = req.headers.authorization;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        void (async () => {
          const ct = req.headers['content-type'] ?? '';
          const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': ct } }).formData();
          const modelField = form.get('model');
          seenModel = typeof modelField === 'string' ? modelField : null;
          const file = form.get('file');
          if (file instanceof File) {
            seenFileName = file.name;
            seenFileType = file.type;
            seenFileSize = file.size;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ text: '  hello from nemotron  \n' }));
        })();
      });
      return;
    }
    res.writeHead(404).end();
  });

  const deployment = parseDeployment({
    providers: {
      local: {
        baseUrl: `${providerBase}/v1`,
        apiKeyEnv: 'QUACK_TRANSCRIBE_TEST_KEY',
        hide: ['nemotron-asr'],
        models: { chat: { contextWindow: 8192 } },
      },
    },
  });
  const models = sessionModels({ dataDir, deployment, getEnv: () => ({ QUACK_TRANSCRIBE_TEST_KEY: 'secret-asr-key' }) });
  const broker = credentialBroker();
  const sessToken = broker.mint('s:1');
  const driver = processDriver({ command: [], dataDir });
  const server = createDistributor(driver, {
    proxySecret: PROXY_SECRET,
    models,
    webDir,
    sessions: { sessionOf: broker.sessionOf, crossSession: async () => false },
    setTimer: () => () => {},
    now: () => 0,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => server.sessions.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sessionBase = `http://127.0.0.1:${(server.sessions.address() as AddressInfo).port}`;

  // Forged identity without proxy proof is refused with 401.
  const forged = await fetch(`${base}/transcribe`, {
    method: 'POST',
    headers: { 'x-authentik-username': 'jason', 'content-type': 'audio/wav' },
    body: tinyWav(),
  });
  assert.equal(forged.status, 401);

  // Session listener refuses /transcribe with 403.
  const fromSession = await fetch(`${sessionBase}/transcribe`, {
    method: 'POST',
    headers: { authorization: `Bearer ${sessToken}`, 'content-type': 'audio/wav' },
    body: tinyWav(),
  });
  assert.equal(fromSession.status, 403);

  // GET /transcribe returns 405, never SPA index.html.
  const getRes = await fetch(`${base}/transcribe`, { headers: PERSON });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST');

  // Authenticated POST /transcribe forwards multipart WAV with Bearer token and returns trimmed text.
  const wav = tinyWav();
  const ok = await fetch(`${base}/transcribe`, {
    method: 'POST',
    headers: { ...PERSON, 'content-type': 'audio/wav; charset=binary' },
    body: wav,
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { text: 'hello from nemotron' });
  assert.equal(seenAuth, 'Bearer secret-asr-key');
  assert.equal(seenModel, 'nemotron-asr');
  assert.equal(seenFileName, 'audio.wav');
  assert.equal(seenFileType, 'audio/wav');
  assert.equal(seenFileSize, wav.byteLength);
});

test('POST /transcribe validates content-type (415), empty body (400), size cap (413), and missing ASR model (503)', async () => {
  const dataDir = await temp();
  const deployment = parseDeployment({
    providers: { local: { baseUrl: 'http://swap/v1', models: { chat: { contextWindow: 8192 } } } },
  });
  let withAsr = true;
  const mockFetch = (async () => ({
    ok: true,
    json: async () => ({ data: withAsr ? [{ id: 'chat' }, NEMOTRON_MODEL] : [{ id: 'chat' }] }),
  })) as unknown as typeof fetch;

  const models = sessionModels({ dataDir, deployment, fetch: mockFetch });
  const handler = transcribeRoutes(models, {
    maxBytes: 64,
    fetch: async () => new Response('plain fallback text\n', { status: 200, headers: { 'content-type': 'text/plain' } }),
  });
  const base = await listen((req, res) => { void handler(req, res, { kind: 'person', name: 'jason' }); });

  // Unsupported content-type -> 415.
  for (const ct of ['audio/webm', 'audio/mp4', 'application/json', '']) {
    const res = await fetch(`${base}/transcribe`, {
      method: 'POST',
      headers: ct ? { 'content-type': ct } : {},
      body: tinyWav(),
    });
    assert.equal(res.status, 415, `expected 415 for content-type "${ct}"`);
    assert.equal(res.headers.get('content-type'), 'application/problem+json');
  }

  // Empty body -> 400.
  const empty = await fetch(`${base}/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'audio/wav' },
    body: new Uint8Array(0),
  });
  assert.equal(empty.status, 400);

  // Oversized body -> 413.
  const tooBig = await fetch(`${base}/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'audio/mpeg' },
    body: new Uint8Array(65),
  });
  assert.equal(tooBig.status, 413);

  // Valid small audio with text/plain upstream -> 200 trimmed.
  const plain = await fetch(`${base}/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'audio/flac' },
    body: new Uint8Array(32),
  });
  assert.equal(plain.status, 200);
  assert.deepEqual(await plain.json(), { text: 'plain fallback text' });

  // Missing ASR model -> 503.
  withAsr = false;
  models.updateDeployment(deployment);
  const missing = await fetch(`${base}/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'audio/wav' },
    body: tinyWav(),
  });
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).detail, /No speech-to-text model/i);
});

test('POST /transcribe maps upstream errors to 502 and upstream timeouts to 504 without leaking secrets', async () => {
  const dataDir = await temp();
  await mkdir(dataDir, { recursive: true });
  const deployment = parseDeployment({
    providers: { local: { baseUrl: 'http://swap/v1', apiKeyEnv: 'ASR_SECRET', models: { chat: { contextWindow: 8192 } } } },
  });
  const models = sessionModels({
    dataDir,
    deployment,
    getEnv: () => ({ ASR_SECRET: 'super-secret-token-value' }),
    fetch: (async () => ({ ok: true, json: async () => ({ data: [NEMOTRON_MODEL] }) })) as unknown as typeof fetch,
  });

  // Upstream non-2xx -> 502.
  const errHandler = transcribeRoutes(models, {
    fetch: async () => new Response(JSON.stringify({ detail: 'Unsupported audio codec' }), { status: 422, headers: { 'content-type': 'application/json' } }),
  });
  const errBase = await listen((req, res) => { void errHandler(req, res, { kind: 'person', name: 'jason' }); });
  const badUp = await fetch(`${errBase}/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'audio/wav' },
    body: tinyWav(),
  });
  assert.equal(badUp.status, 502);
  const badBody = await badUp.json();
  assert.match(badBody.detail, /Unsupported audio codec/);
  assert.doesNotMatch(JSON.stringify(badBody), /super-secret-token-value/);

  // Upstream network failure -> 502.
  const downHandler = transcribeRoutes(models, {
    fetch: async () => { throw new Error('ECONNREFUSED'); },
  });
  const downBase = await listen((req, res) => { void downHandler(req, res, { kind: 'person', name: 'jason' }); });
  const downRes = await fetch(`${downBase}/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'audio/wav' },
    body: tinyWav(),
  });
  assert.equal(downRes.status, 502);

  // Upstream timeout -> 504.
  const slowHandler = transcribeRoutes(models, {
    timeoutMs: 30,
    fetch: async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')), { once: true });
    }),
  });
  const slowBase = await listen((req, res) => { void slowHandler(req, res, { kind: 'person', name: 'jason' }); });
  const timedOut = await fetch(`${slowBase}/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'audio/wav' },
    body: tinyWav(),
  });
  assert.equal(timedOut.status, 504);
  assert.match((await timedOut.json()).detail, /timed out/i);
});
