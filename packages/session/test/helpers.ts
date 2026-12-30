import type { AddressInfo } from 'node:net';
import { createModels, fauxProvider, type FauxResponseStep, type Provider } from '@earendil-works/pi-ai';
import { defineTool, type Extension, type SetTimer } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { decide, person } from '@quack/sdk';
import { createFakeClock, listenServer } from '@quack/sdk/testing';
import { createSessionServer, openSession, type AgentSpec } from '../src/index.ts';

type FauxModelOpts = { id?: string; contextWindow?: number; maxTokens?: number; input?: Array<'text' | 'image'> };

type FauxAgentOpts = {
  responses?: FauxResponseStep[];
  extensions?: Extension[];
  model?: FauxModelOpts;
  wrapProvider?: (provider: Provider) => Provider;
  compaction?: AgentSpec['compaction'];
  instructions?: string;
};

export function fauxAgent(opts: FauxAgentOpts = {}) {
  const m = opts.model ?? {};
  const faux = fauxProvider({ models: [{ id: m.id ?? 'faux-1', ...(m.contextWindow !== undefined && { contextWindow: m.contextWindow }), ...(m.maxTokens !== undefined && { maxTokens: m.maxTokens }), ...(m.input && { input: m.input }) }] });
  if (opts.responses) faux.setResponses(opts.responses);
  const models = createModels();
  models.setProvider(opts.wrapProvider ? opts.wrapProvider(faux.provider) : faux.provider);
  const picked = faux.getModel();
  const agent: AgentSpec = {
    model: { provider: picked.provider, modelId: picked.id },
    ...(opts.extensions && { extensions: opts.extensions }),
    ...(opts.compaction && { compaction: opts.compaction }),
    ...(opts.instructions !== undefined && { instructions: opts.instructions }),
  };
  return { faux, models, agent, provider: picked.provider };
}

export async function fauxSession(
  opts: FauxAgentOpts & Omit<Parameters<typeof openSession>[0], 'models' | 'agent'>,
) {
  const { responses, extensions, model, wrapProvider, compaction, instructions, ...openOpts } = opts;
  const built = fauxAgent({ responses, extensions, model, wrapProvider, compaction, instructions });
  const session = await openSession({ ...openOpts, models: built.models, agent: built.agent });
  return { session, ...built };
}

export async function serveSession(
  session: Awaited<ReturnType<typeof openSession>>,
  opts?: Parameters<typeof createSessionServer>[1],
) {
  const server = createSessionServer(session, opts).listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  return { server, port, base, wsUrl, openWs: () => new WebSocket(wsUrl), stop: () => server.shutdown() };
}

export async function openLive(
  opts: FauxAgentOpts & Omit<Parameters<typeof openSession>[0], 'models' | 'agent'>,
) {
  const { session, faux, models, provider } = await fauxSession(opts);
  const srv = await serveSession(session);
  const ws = srv.openWs();
  const stop = async () => {
    ws.close();
    await srv.stop();
    await session.close();
  };
  return { session, faux, models, provider, ...srv, ws, stop };
}

/** Deterministic clock with timer scheduling for retry/outage/idle-compaction tests. */
export class SessionClock {
  #clock = createFakeClock(1_700_000_000_000);
  #queue: Array<{ due: number; run: () => void }> = [];

  get t() { return this.#clock.now(); }
  set t(ms: number) { this.#clock.set(ms); }

  now = () => this.#clock.date();

  setTimer: SetTimer = (fn, delay) => {
    const entry = { due: this.t + Math.max(0, delay), run: fn };
    this.#queue.push(entry);
    return () => {
      const idx = this.#queue.indexOf(entry);
      if (idx >= 0) this.#queue.splice(idx, 1);
    };
  };

  async settle(ticks = 20) {
    for (let i = 0; i < ticks; i++) await new Promise((r) => setImmediate(r));
  }

  async advance(deltaMs: number) {
    const target = this.t + deltaMs;
    while (this.#queue.length > 0) {
      let best = -1;
      for (let i = 0; i < this.#queue.length; i++) {
        if (this.#queue[i]!.due <= target && (best < 0 || this.#queue[i]!.due < this.#queue[best]!.due)) best = i;
      }
      if (best < 0) break;
      const [fired] = this.#queue.splice(best, 1);
      if (fired!.due > this.t) this.t = fired!.due;
      fired!.run();
      await this.settle();
    }
    this.t = target;
    await this.settle();
  }

  async until(done: () => Promise<boolean>, limitMs: number, stepMs = 60_000) {
    for (let elapsed = 0; elapsed <= limitMs; elapsed += stepMs) {
      if (await done()) return true;
      await this.advance(stepMs);
    }
    return done();
  }
}

export const escalateTool = (options = ['Pollard', 'Stevenson']) => defineTool({
  name: 'escalate',
  description: 'ask a person',
  parameters: obj({}, { open: true }),
  replay: 'safe',
  execute: async (_a, api, c) => {
    const d = await decide(api, { name: 'flex', question: 'Who starts?', options }, [person()], c);
    return { output: [{ type: 'text', text: d?.choice ?? 'none' }] };
  },
});

export const userTexts = (context: { messages: Array<{ role: string; content: unknown }> }) =>
  context.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));

const DEFAULT_SSE = `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;

export async function captureChatServer(sse = DEFAULT_SSE, onGet?: () => unknown) {
  const bodies: Array<Record<string, unknown>> = [];
  const rawBodies: string[] = [];
  const headers: Array<Record<string, string | string[] | undefined>> = [];
  const srv = await listenServer((req, res) => {
    if (req.method === 'GET' && onGet) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(onGet()));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      rawBodies.push(raw);
      headers.push({ ...req.headers });
      try { bodies.push(JSON.parse(raw) as Record<string, unknown>); } catch { /* non-JSON */ }
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse);
    });
  });
  return { ...srv, baseUrl: `${srv.url}/v1`, bodies, rawBodies, headers };
}
