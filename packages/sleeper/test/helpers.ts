import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, type FauxResponseStep } from '@earendil-works/pi-ai';
import type { SetTimer } from '@earendil-works/pi-durable';
import { createAutomationsService } from '@quack/automations';
import { readSession } from '@quack/eval';
import { buildEvidence, type Declaration, type Inputs, type Rubric } from '@quack/judge';
import { Artifacts, serveApp } from '@quack/sdk';
import { appClient, jsonRes } from '@quack/sdk/testing';
import { openSession } from '@quack/session';
import { runWorkflow, workflowExtension, type Workflow } from '@quack/workflows';
import { createSleeperClient, createSleeperService } from '../src/index.ts';
import type { SleeperClient } from '../src/ports.ts';
import { sleeperJudge } from './judge.ts';

export type Fixtures = Record<string, unknown>;
export type CardVerdict = { passed: boolean; rubric: string; gatesFailed: string[]; checks: Array<{ id: string; units: number; met: unknown }> };
type ListedSchedule = { id: string; times: string[]; deadline?: string; sessionKey?: string; input?: string; workflow?: string };

export const loadFixture = <T = Fixtures>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as T;

function fixtureFetch(fx: Fixtures | (() => Fixtures), opts: { seen?: string[]; fail?: Set<string> } = {}): typeof fetch {
  return (async (input: string) => {
    const path = new URL(input).pathname;
    opts.seen?.push(path);
    if (opts.fail?.has(path)) return new Response('boom', { status: 500 });
    const map = typeof fx === 'function' ? fx() : fx;
    return path in map ? new Response(JSON.stringify(map[path])) : new Response('null');
  }) as unknown as typeof fetch;
}

export const fixtureClient = (fx: Fixtures | (() => Fixtures), now: number | (() => number) = 0, opts: { seen?: string[]; fail?: Set<string>; sleep?: (ms: number) => Promise<void> } = {}) =>
  createSleeperClient({ fetch: fixtureFetch(fx, opts), now: typeof now === 'number' ? () => now : now, ...(opts.sleep && { sleep: opts.sleep }) });

export const checkRubricGate = async <F>(
  rubric: Rubric,
  declaration: Declaration,
  inputsOf: (f: F, content: string) => Inputs,
  id: string,
  f: F,
  card: unknown,
) => {
  const check = rubric.criteria.flatMap((c) => c.checks).find((c) => c.id === id)!;
  const content = JSON.stringify(card);
  return check.code!(content, buildEvidence(declaration, inputsOf(f, content)).evidence);
};

export async function withCardSession<T>(
  opts: {
    workflow: Workflow;
    responses: FauxResponseStep[];
    instructions?: string;
    prefix?: string;
    withJudge?: boolean;
    now?: () => Date;
    setTimer?: SetTimer;
  },
  drive: (s: Awaited<ReturnType<typeof openSession>>, dir: string) => Promise<T>,
): Promise<T> {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(opts.responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const dir = await mkdtemp(join(tmpdir(), opts.prefix ?? 'quack-sleeper-'));
  const extensions = [...(opts.withJudge === false ? [] : await sleeperJudge()), workflowExtension([opts.workflow])];
  const s = await openSession({
    dir, models,
    ...(opts.now && { now: opts.now }),
    ...(opts.setTimer && { setTimer: opts.setTimer }),
    agent: { model: { provider: m.provider, modelId: m.id }, ...(opts.instructions && { instructions: opts.instructions }), extensions },
  });
  try {
    return await drive(s, dir);
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function runCardWorkflow(opts: {
  workflow: Workflow;
  input: object;
  decision: unknown;
  instructions: string;
  prefix?: string;
  pitfall?: RegExp;
  onDecide?: (prompt: string) => void;
}) {
  const judged: string[] = [];
  const responses: FauxResponseStep[] = [
    (c: { messages: Array<{ content: unknown }> }) => (opts.onDecide?.(String(c.messages.at(-1)!.content)), fauxAssistantMessage(JSON.stringify(opts.decision))),
    ...Array.from({ length: 40 }, () => (c: { messages: Array<{ content: unknown }> }) => {
      const asked = String(c.messages.at(-1)!.content);
      if (/failed its checks/.test(asked)) return fauxAssistantMessage(JSON.stringify(opts.decision));
      judged.push(asked);
      return fauxAssistantMessage(JSON.stringify({ choice: opts.pitfall?.test(asked) ? 'no' : 'yes', confidence: 1, reason: 'ok' }));
    }),
  ];
  return withCardSession({ workflow: opts.workflow, responses, instructions: opts.instructions, prefix: opts.prefix }, async (s, dir) => {
    const outcome = await runWorkflow(s.harness, s.root, opts.workflow, JSON.stringify(opts.input));
    assert.equal(outcome.status, 'completed', JSON.stringify(outcome));
    const sealed = (await s.harness.snapshot(Artifacts, s.root.id, ctx))!.kinds['sleeper.cards'].versions[0];
    await s.close();
    return { record: await readSession(dir), sealed, judged, verdict: sealed.verdict as CardVerdict };
  });
}

export async function withSchedules<T>(
  run: (h: { url: string; list: () => Promise<ListedSchedule[]>; clock: { at: number }; fired: string[]; tick: () => Promise<void> }) => Promise<T>,
  opts: { at?: number; distributorUrl?: string } = {},
): Promise<T> {
  const clock = { at: opts.at ?? Date.parse('2026-11-06T15:00:00Z') };
  const fired: string[] = [];
  const fake = (async (u: string) => (fired.push(decodeURIComponent(u)), new Response('{}'))) as unknown as typeof fetch;
  const schedules = createAutomationsService({ distributorUrl: opts.distributorUrl ?? 'http://d', dbPath: ':memory:', now: () => new Date(clock.at), fetch: fake });
  const server = serveApp(schedules).listen(0);
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const list = async () => ((await (await fetch(url)).json()) as { automations: ListedSchedule[] }).automations;
  try {
    return await run({ url, list, clock, fired, tick: () => schedules.tick() });
  } finally {
    server.close();
    await schedules.stop();
  }
}

export async function withSleeperApp<T>(
  opts: Omit<Parameters<typeof createSleeperService>[0], 'dbPath'> & { dbPath?: string },
  run: (h: { client: ReturnType<typeof appClient>; calls: Array<{ url: string; body: Record<string, unknown> }>; app: ReturnType<typeof createSleeperService> }) => Promise<T>,
): Promise<T> {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fakeFetch = (async (u: string, init?: { body?: string }) => {
    calls.push({ url: u, body: init?.body ? JSON.parse(init.body) : {} });
    return jsonRes({}, 202);
  }) as unknown as typeof fetch;
  const app = createSleeperService({ dbPath: ':memory:', fetch: fakeFetch, ...opts });
  try {
    return await run({ client: appClient(app, { authorization: 'Bearer t' }), calls, app });
  } finally {
    await app.stop();
  }
}

export const stubSleeperClient = (overrides: Partial<SleeperClient> = {}): SleeperClient => ({
  state: async () => ({ season: '2026', week: 1, season_type: 'regular' }),
  league: async () => ({}),
  users: async () => [],
  rosters: async () => [],
  matchups: async () => [],
  draftPicks: async () => [],
  winnersBracket: async () => [],
  seasonStats: async () => ({}),
  projections: async () => ({}),
  schedule: async () => [],
  scores: async () => [],
  players: async () => ({}),
  trending: async () => [],
  stats: async () => ({}),
  research: async () => ({}),
  transactions: async () => [],
  ...overrides,
});
