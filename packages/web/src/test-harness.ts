import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { forgetVersion } from './api.ts';
import { navigation, signInStuck } from './auth.ts';
import { forgetContent } from './useContent.tsx';

/** A route that answers with an error status instead of a JSON body. */
export class Fail {
  status: number;
  body: object;
  constructor(status: number, body: object = { title: 'Not Found', detail: 'not found' }) {
    this.status = status;
    this.body = body;
  }
}
export const notFound = new Fail(404);

export type Routes = Record<string, unknown>;
// The build stamp is off unless a test turns it on; its 404 is how the app learns that.
const OFF: Routes = {
  'GET /version': notFound,
  'GET /models': { models: [] },
  'GET /settings': {},
  'GET /config': {
    onboardingNeeded: false,
    general: { defaultPermissions: 'auto' },
    providers: [],
    extensions: [],
    secrets: [],
    masterKey: { source: 'auto', keyVersion: 1 },
  },
};
// A session's own meta answers empty, and an extension's service is not connected, unless a test routes them.
const QUIET = /^GET \/sessions\/[^/?]+\/meta$/;
const APP = /^GET \/apps\//;
// A session's own row, which the model picker reads for the session's pick.
const ROW = /^GET \/sessions\/[^/?]+$/;

/** The answers for this test; a test adds or deletes entries in place. */
export const routes: Routes = {};
const unexpected: string[] = [];
/** What each session's socket reports on connect, by its key as the URL encodes it. */
export const live: Record<string, { artifacts?: object[]; approvals?: object[] }> = {};

/** A per-session artifact list that answers `q=...version:N` with that version alone, as the Sessions API does. */
export const byVersion = <T extends { version: number }>(rows: T[]) => (url: string) => {
  const n = /version:(\d+)/.exec(decodeURIComponent(url))?.[1];
  return { artifacts: n ? rows.filter((r) => r.version === Number(n)) : rows };
};

/** Builds a JSON Response (with problem+json content-type on error statuses). */
export const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json', ...headers },
  });

/** Parses the JSON request body sent to a `vi.fn` fetch spy at `callIndex` (default: last call). */
export function sentJson<T = Record<string, unknown>>(mock: ReturnType<typeof vi.fn>, callIndex?: number): T {
  const calls = mock.mock.calls;
  const call = callIndex === undefined ? calls.at(-1) : calls[callIndex];
  const init = call?.[1] as RequestInit | undefined;
  return JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as T;
}

const reply = (hit: unknown) => {
  const fail = hit instanceof Fail ? hit : undefined;
  return jsonRes(fail ? fail.body : hit, fail?.status ?? 200);
};

// A request no test routed is a failure, not a silent 404: an extra fetch is a defect the test should see.
export const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  const route = `${init?.method ?? 'GET'} /${url}`;
  // A list routed without its query answers every query; a test that cares about q reads the call.
  const hit = routes[route] ?? routes[route.replace(/^(GET [^?]+)\?.*/, '$1')] ?? OFF[route];
  if (hit !== undefined) return reply(typeof hit === 'function' ? hit(url) : hit);
  if (QUIET.test(route)) return reply({ [route.split('/').at(-1)!]: [] });
  if (APP.test(route)) return reply(notFound);
  if (ROW.test(route)) return reply({});
  unexpected.push(route);
  return reply(notFound);
});

export class FakeSocket {
  static all: FakeSocket[] = [];
  static OPEN = 1;
  sent: unknown[] = [];
  readyState = 1;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (e: { data: string }) => void;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {}
  // Like the session, an open socket first reports the artifacts and what waits on a person.
  open() {
    act(() => this.onopen?.());
    const held = live[/\/sessions\/([^/]+)\/ws/.exec(this.url)?.[1] ?? ''];
    if (held?.artifacts) this.frame({ type: 'artifacts', artifacts: held.artifacts });
    if (held?.approvals) this.frame({ type: 'standing', questions: [], failures: [], approvals: held.approvals });
  }
  frame(f: object) {
    act(() => this.onmessage?.({ data: JSON.stringify(f) }));
  }
}

/** An EventSource a test drives: `open()` as the server's headers arrive, `emit` a named event, `fail` as a non-200 answer does. */
export class FakeEventSource {
  static all: FakeEventSource[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  readyState = 0;
  url: string;
  onopen?: () => void;
  onerror?: () => void;
  private listeners: Record<string, Array<(e: { data: string }) => void>> = {};
  constructor(url: string) {
    this.url = url;
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, fn: (e: { data: string }) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  close() {
    this.readyState = 2;
  }
  open() {
    act(() => ((this.readyState = 1), this.onopen?.()));
  }
  emit(type: string, data: object) {
    act(() => this.listeners[type]?.forEach((fn) => fn({ data: JSON.stringify(data) })));
  }
  fail() {
    act(() => ((this.readyState = 2), this.onerror?.()));
  }
}

/** The EventSources opened on one URL, oldest first: the page also holds the Sessions API change stream. */
export const streamsOf = (url: string) => FakeEventSource.all.filter((s) => s.url === url);

/** An IntersectionObserver a test drives: an observed element is on screen unless `offScreen` says otherwise; `scroll()` reports each one again. */
export class FakeIntersectionObserver {
  static all: FakeIntersectionObserver[] = [];
  static offScreen = (_el: Element) => false;
  private els = new Set<Element>();
  private fn: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;
  constructor(fn: FakeIntersectionObserver['fn']) {
    this.fn = fn;
    FakeIntersectionObserver.all.push(this);
  }
  observe(el: Element) {
    this.els.add(el);
    this.fn([{ target: el, isIntersecting: !FakeIntersectionObserver.offScreen(el) }]);
  }
  disconnect() {
    this.els.clear();
  }
  static scroll() {
    act(() => FakeIntersectionObserver.all.forEach((o) => o.els.forEach((el) => o.fn([{ target: el, isIntersecting: !FakeIntersectionObserver.offScreen(el) }]))));
  }
}

/** Stubs fetch, WebSocket and the viewport for each test, and fails a test that made a request it did not route. */
export function useHarness(base: () => Routes) {
  beforeEach(() => {
    FakeSocket.all = [];
    FakeEventSource.all = [];
    FakeIntersectionObserver.all = [];
    FakeIntersectionObserver.offScreen = () => false;
    for (const k of Object.keys(routes)) delete routes[k];
    Object.assign(routes, base());
    for (const k of Object.keys(live)) delete live[k];
    unexpected.length = 0;
    fetchMock.mockClear();
    forgetVersion();
    forgetContent();
    signInStuck.forget();
    sessionStorage.clear();
    // No test leaves the page; one that expects a sign-in reads this spy.
    vi.spyOn(navigation, 'reload').mockReset().mockImplementation(() => {});
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('crypto', { randomUUID: () => 'uuid-1' });
    stubViewport(true);
    location.hash = '';
  });
  afterEach(() => {
    // Unmount first, so a failure below cannot leave this test's page in the next one.
    cleanup();
    vi.unstubAllGlobals();
    expect(unexpected.join('\n'), 'requests no route answered').toBe('');
  });
}

// Desktop puts the session list in the sidebar beside the main column; a phone shows one at a time.
export const stubViewport = (desktop: boolean, wide = false) =>
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('1440') ? wide : q.includes('coarse') ? !desktop : desktop, addEventListener() {}, removeEventListener() {} }));

/** Overrides an object or prototype property and returns a restore callback. */
export function stubProp(obj: object, key: PropertyKey, value: unknown): () => void {
  const prev = Object.getOwnPropertyDescriptor(obj, key);
  Object.defineProperty(obj, key, { value, configurable: true, writable: true });
  return () => {
    if (prev) Object.defineProperty(obj, key, prev);
    else Reflect.deleteProperty(obj, key);
  };
}

export const usage = {};
export const entry = (id: string, model: object[]) => ({ id, conversationId: 'c', kind: 'x', model });
export const item = (e: object) => ({ kind: 'entry', entry: e });
// The conversation view as the socket sends it; omitted `entries` leave the transcript the client holds as it is.
export const view = (o: { entries?: object[]; run?: boolean | object; message?: object; tools?: object[]; usage?: object } = {}) => ({
  type: 'view',
  items: o.entries?.map(item),
  live: { ...(o.run ? { run: { taskId: 1, inputs: [], turns: 0 } } : {}), ...(o.message ? { generation: { attempt: 1, message: o.message } } : {}), ...(o.tools ? { tools: o.tools } : {}) },
  usage: o.usage ?? usage,
});
export const snapshot = (o: Parameters<typeof view>[0] = {}) => view({ entries: [], ...o });
export const assistant = (content: object[]) => ({ role: 'assistant', content, api: 'a', provider: 'p', model: 'm', usage, stopReason: 'stop', timestamp: 1 });
/** A Sessions API row: stopped, nothing pending, nothing spent, unless `over` says otherwise. */
export const sess = (key: string, over: object = {}) => ({
  key, agent: 'reviewer', state: 'stopped', createdAt: '2026-11-01T01:00:00.000Z', lastActivity: '2026-11-01T01:00:00.000Z',
  cost: { currencyCode: 'USD', amountMicros: '0' }, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, pendingAsks: 0, ...over,
});
/** A pending ask as GET /asks lists it. */
export const ask = (session: string, id: string, over: object = {}) => ({ session, id, type: 'approval', state: 'pending', createdAt: '1970-01-01T00:00:00.001Z', toolCall: { tool: 'push', args: {} }, ...over });
/** A session whose last run failed at `step`. */
export const failedRun = (step: string, error: string) => ({ lastRun: { outcome: 'failed', endedAt: '2026-11-01T01:00:00.000Z', failedSteps: [{ step, error }] } });
