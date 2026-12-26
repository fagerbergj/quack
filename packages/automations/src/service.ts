import { minTrust, submitToSession, type App, type AppContext, type ExtensionManifest, type LoopEvent, type SessionSubmission } from '@quack/sdk';
import { defaultLinkKey, eventVars, matchesEvent, renderStrictTemplate, renderTemplate } from './events.ts';
import { createAutomationsRouter, sweepIdleRetention } from './http-routes.ts';
import { between, expiry, type ActionParams, type Automation } from './automation.ts';
import { openAutomationsStore, type AutomationRow, type PauseState, type PendingTrigger } from './store.ts';

export type ServiceConfig = {
  distributorUrl: string;
  /** SQLite file on the service's volume; ':memory:' for tests. */
  dbPath: string;
  /** The distributor's QUACK_ADMIN_TOKEN, which a retention sweep needs to delete. */
  distributorToken?: string;
  /** Runs the retention sweep daily; off by default, so deleting is opt-in. */
  retentionSweep?: boolean;
  /** Deployment-declared schedules and event triggers synced with source='config' on boot without clobbering user/API overrides. */
  jobs?: Record<string, Omit<Automation, 'id'>>;
  /** Subscribes to the distributor event stream for event-driven triggers and run.ended queue draining. */
  subscribe?: AppContext['subscribe'];
  /** Invokes a deterministic trigger action declared by a mounted extension app. */
  invokeAction?: AppContext['invokeAction'];
  /** Mounted extension manifests used to build the `/catalog` of events and actions. */
  manifests?: readonly ExtensionManifest[];
  now?: () => Date;
  fetch?: typeof fetch;
  tickMs?: number;
};

export type EventDispatchResult = { matched: number; fired: number; queued: number; capped: number; dropped: number };

const DAY_MS = 86_400_000;
const PENDING_TTL_MS = 6 * 3_600_000;

type PendingPayload = { submission: SessionSubmission; dedupeKey: string; roundKey?: string };

function resolveActionParams(params: ActionParams | undefined, vars: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params ?? {})) {
    if (typeof v !== 'string') {
      out[k] = v;
      continue;
    }
    const rendered = renderStrictTemplate(v, vars);
    if (rendered === undefined) return undefined;
    out[k] = rendered;
  }
  return out;
}

export function createAutomationsService(config: ServiceConfig): App & { tick(): Promise<void>; dispatchEvent(session: string, event: LoopEvent): Promise<EventDispatchResult>; stop(): Promise<void> } {
  const now = config.now ?? (() => new Date());
  const doFetch = config.fetch ?? fetch;
  const store = openAutomationsStore(config.dbPath);

  if (config.jobs) store.seedConfigJobs(config.jobs, now().toISOString());

  type TimeOutcome = { outcome: 'fired' | 'queued' | 'dropped' | 'retry'; detail?: string; durationMs: number };

  async function submitTimeAction(s: Automation): Promise<TimeOutcome> {
    if (!config.invokeAction) return { outcome: 'retry', durationMs: 0 };
    const startMs = +now();
    const res = await config.invokeAction(s.action!, { ...s.params }, { trust: s.trust ?? 'private' }).catch(() => ({ ok: false, status: 500, detail: 'action threw' }));
    const durationMs = Math.max(0, +now() - startMs);
    return { outcome: res.ok ? 'fired' : 'retry', detail: res.detail ?? (res.ok ? s.action : undefined), durationMs };
  }

  async function submitTime(s: Automation, occurrence: Date, atIso: string): Promise<TimeOutcome> {
    if (s.action) return submitTimeAction(s);
    const occIso = occurrence.toISOString();
    const target = s.workflow ? { workflow: s.workflow } : { agent: s.agent! };
    const submission: SessionSubmission = {
      key: s.sessionKey!, ...target, ...(s.trust && { trust: s.trust }),
      input: s.input!, requestId: `schedule:${s.id}:${occIso}`, ...(s.title && { title: s.title }),
      ...(s.whenBusy === 'steer' && { whenBusy: 'steer' }),
    };
    const startMs = +now();
    const res = await submitToSession(config.distributorUrl, submission, doFetch).catch(() => null);
    const durationMs = Math.max(0, +now() - startMs);
    if (res?.ok) return { outcome: 'fired', durationMs };
    if (res && (await isRetryableConflict(res))) {
      const mode = s.whenBusy ?? 'queue';
      if (mode === 'drop') return { outcome: 'dropped', detail: 'session busy', durationMs };
      if (mode === 'queue') {
        store.enqueuePending(`${s.id}:${occIso}`, s.id, submission.key, { submission, dedupeKey: occIso }, atIso);
        return { outcome: 'queued', detail: 'queued while session busy', durationMs };
      }
    }
    return { outcome: 'retry', durationMs };
  }

  function cursorFloor(row: AutomationRow, baseIso: string | null): string | null {
    const resumedAt = store.getResumedAt();
    if (!resumedAt || row.created > resumedAt) return baseIso;
    return !baseIso || resumedAt > baseIso ? resumedAt : baseIso;
  }

  async function runDue(row: AutomationRow, at: Date) {
    const s = JSON.parse(row.def) as Automation;
    if (s.on || s.enabled === false) return;
    const baseIso = store.lastOccurrence(row.id) ?? (s.times ? null : row.created);
    const floor = cursorFloor(row, baseIso);
    const after = floor ? new Date(floor) : new Date(0);
    const [newest, ...older] = between(s, after, at);
    if (newest) {
      const atIso = at.toISOString();
      const useful = +at < expiry(s, newest);
      const sessionKey = s.action ? undefined : s.sessionKey;
      if (useful) {
        const res = await submitTime(s, newest, atIso);
        if (res.outcome === 'retry') return;
        store.recordRun(row.id, newest.toISOString(), res.outcome, atIso, { sessionKey, title: s.title, detail: res.detail, durationMs: res.durationMs });
      } else {
        store.recordRun(row.id, newest.toISOString(), 'missed', atIso, { sessionKey, title: s.title, detail: 'missed deadline' });
      }
      for (const o of older) store.recordRun(row.id, o.toISOString(), 'missed', atIso, { sessionKey, title: s.title, detail: 'missed deadline' });
    }
    dropIfFinished(row, s);
  }

  function dropIfFinished(row: AutomationRow, s: Automation) {
    if (!s.times?.length) return;
    const final = new Date(Math.max(...s.times.map((t) => Date.parse(t)))).toISOString();
    const effective = cursorFloor(row, store.lastOccurrence(row.id));
    if (effective !== null && effective >= final) store.remove(row.id);
  }

  async function fetchSessionState(key: string): Promise<{ exists: boolean; running: boolean }> {
    const res = await doFetch(`${config.distributorUrl}/sessions/${encodeURIComponent(key)}`).catch(() => null);
    if (!res?.ok) return { exists: false, running: false };
    const body = await res.json().catch(() => null) as { state?: string } | null;
    return { exists: true, running: body?.state === 'running' };
  }

  // Only a busy/mid-run 409 is retryable; agent-mismatch and trust-violation 409s are permanent and never queued.
  async function isRetryableConflict(res: Response): Promise<boolean> {
    if (res.status !== 409) return false;
    const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    return !text || /\b(busy|mid-run)\b/i.test(text);
  }

  async function deliverPending(item: PendingTrigger): Promise<boolean> {
    const { submission, dedupeKey, roundKey } = item.payload as unknown as PendingPayload;
    const queuedAt = Date.parse(item.at);
    if (!Number.isNaN(queuedAt) && +now() - queuedAt >= PENDING_TTL_MS) {
      store.deletePending(item.id);
      store.updateRunStatus(item.triggerId, dedupeKey, 'expired', now().toISOString(), { sessionKey: submission.key, title: submission.title, detail: 'queued trigger expired' });
      return false;
    }
    const startMs = +now();
    const res = await submitToSession(config.distributorUrl, submission, doFetch).catch(() => null);
    const durationMs = Math.max(0, +now() - startMs);
    if (!res) return false;
    if (res.ok) {
      const atIso = now().toISOString();
      store.deletePending(item.id);
      store.updateRunStatus(item.triggerId, dedupeKey, 'fired', atIso, { sessionKey: submission.key, title: submission.title, durationMs });
      if (roundKey) store.incrementRound(item.triggerId, roundKey, atIso);
      return true;
    }
    if (res.status < 500 && !(await isRetryableConflict(res))) {
      store.deletePending(item.id);
      store.updateRunStatus(item.triggerId, dedupeKey, 'dropped', now().toISOString(), { sessionKey: submission.key, title: submission.title, detail: `HTTP ${res.status}`, durationMs });
    }
    return false;
  }

  // Drained on every run.ended and retried on each periodic tick() if a session was still busy.
  async function drainPending(sessionKey?: string) {
    for (const item of store.pendingForSession(sessionKey)) {
      await deliverPending(item);
    }
  }

  async function submitOrQueueTrigger(s: Automation, submission: SessionSubmission, dedupeKey: string, roundKey: string | undefined, out: EventDispatchResult) {
    const startMs = +now();
    const res = await submitToSession(config.distributorUrl, submission, doFetch).catch(() => null);
    const atIso = now().toISOString();
    const durationMs = Math.max(0, +now() - startMs);
    if (res?.ok) {
      store.recordRun(s.id, dedupeKey, 'fired', atIso, { sessionKey: submission.key, title: submission.title, durationMs });
      if (roundKey) store.incrementRound(s.id, roundKey, atIso);
      out.fired++;
      return;
    }
    const busy = !res || res.status >= 500 || (await isRetryableConflict(res));
    if (busy && (s.whenBusy ?? 'queue') === 'queue') {
      store.enqueuePending(`${s.id}:${dedupeKey}`, s.id, submission.key, { submission, dedupeKey, ...(roundKey && { roundKey }) }, atIso);
      store.recordRun(s.id, dedupeKey, 'queued', atIso, { sessionKey: submission.key, title: submission.title, detail: 'queued while session busy', durationMs });
      out.queued++;
    } else if (busy && s.whenBusy === 'drop') {
      store.recordRun(s.id, dedupeKey, 'dropped', atIso, { sessionKey: submission.key, title: submission.title, detail: 'session busy', durationMs });
      out.dropped++;
    }
  }

  function buildEventSubmission(s: Automation, targetKey: string, scopedVars: Record<string, unknown>, dedupeKey: string, event: LoopEvent): SessionSubmission {
    const effectiveTrust = minTrust(event.trust, s.trust);
    const vars = effectiveTrust ? { ...scopedVars, trust: effectiveTrust } : scopedVars;
    const title = s.title ? renderTemplate(s.title, vars) : undefined;
    const target = s.workflow ? { workflow: s.workflow } : { agent: renderTemplate(s.agent!, vars).trim() || s.agent! };
    return {
      key: targetKey, ...target, trust: effectiveTrust,
      input: renderTemplate(s.input!, vars), requestId: `trigger:${s.id}:${dedupeKey}`,
      ...(title && { title }), ...(s.whenBusy === 'steer' && { whenBusy: 'steer' }),
    };
  }

  function resolveEventVars(session: string, event: LoopEvent): Record<string, unknown> {
    const dataObj = event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? (event.data as Record<string, unknown>) : {};
    const linkKey = defaultLinkKey(event.type, dataObj);
    return eventVars(event, session, linkKey ? store.getLink(linkKey)?.sessionKey : undefined);
  }

  async function checkSessionGate(s: Automation, targetKey: string, dedupeKey: string, out: EventDispatchResult): Promise<boolean> {
    if (!s.on?.when?.sessionExists && s.whenBusy !== 'drop') return true;
    const state = await fetchSessionState(targetKey);
    if (s.on?.when?.sessionExists && !state.exists) return false;
    if (s.whenBusy === 'drop' && state.running) {
      store.recordRun(s.id, dedupeKey, 'dropped', now().toISOString(), { sessionKey: targetKey, detail: 'session busy' });
      out.dropped++;
      return false;
    }
    return true;
  }

  function recordActionResult(s: Automation, dedupeKey: string, roundKey: string | undefined, res: { ok: boolean; status?: number; detail?: string }, durationMs: number, out: EventDispatchResult) {
    const atIso = now().toISOString();
    if (res.ok) {
      store.recordRun(s.id, dedupeKey, 'fired', atIso, { detail: res.detail ?? s.action, durationMs });
      if (roundKey) store.incrementRound(s.id, roundKey, atIso);
      out.fired++;
    } else if ((res.status ?? 500) < 500) {
      store.recordRun(s.id, dedupeKey, 'dropped', atIso, { detail: res.detail ?? `HTTP ${res.status}`, durationMs });
      out.dropped++;
    }
  }

  async function fireActionTrigger(s: Automation, vars: Record<string, unknown>, event: LoopEvent, out: EventDispatchResult) {
    if (!config.invokeAction) return;
    const resolved = resolveActionParams(s.params, vars);
    const dedupeKey = resolved ? (s.dedupeKey ? renderStrictTemplate(s.dedupeKey, vars) : event.id) : undefined;
    if (!resolved || !dedupeKey || store.hasRun(s.id, dedupeKey)) return;
    const maxRounds = s.on?.when?.maxRounds;
    const roundKey = maxRounds ? renderStrictTemplate(s.on?.when?.roundKey ?? s.action!, vars) : undefined;
    if (maxRounds && !roundKey) return;
    if (maxRounds && roundKey && store.getRound(s.id, roundKey) >= maxRounds) {
      store.recordRun(s.id, dedupeKey, 'capped', now().toISOString(), { detail: `maxRounds (${maxRounds}) reached` });
      out.capped++;
      return;
    }
    const startMs = +now();
    const res = await config.invokeAction(s.action!, resolved, { trust: minTrust(event.trust, s.trust), event }).catch(() => ({ ok: false, status: 500, detail: 'action threw' }));
    recordActionResult(s, dedupeKey, roundKey, res, Math.max(0, +now() - startMs), out);
  }

  async function fireEventTrigger(s: Automation, session: string, event: LoopEvent, out: EventDispatchResult) {
    const vars = resolveEventVars(session, event);
    if (s.action) return fireActionTrigger(s, vars, event, out);
    const targetKey = renderStrictTemplate(s.sessionKey!, vars)?.trim();
    if (!targetKey) return;
    const scopedVars = { ...vars, sessionKey: targetKey };
    const dedupeKey = s.dedupeKey ? renderStrictTemplate(s.dedupeKey, scopedVars) : event.id;
    if (!dedupeKey || store.hasRun(s.id, dedupeKey)) return;
    if (!(await checkSessionGate(s, targetKey, dedupeKey, out))) return;

    const maxRounds = s.on?.when?.maxRounds;
    const roundKey = maxRounds ? renderStrictTemplate(s.on?.when?.roundKey ?? '{{sessionKey}}', scopedVars) : undefined;
    if (maxRounds && !roundKey) return;
    if (maxRounds && roundKey && store.getRound(s.id, roundKey) >= maxRounds) {
      store.recordRun(s.id, dedupeKey, 'capped', now().toISOString(), { sessionKey: targetKey, detail: `maxRounds (${maxRounds}) reached` });
      out.capped++;
      return;
    }

    await submitOrQueueTrigger(s, buildEventSubmission(s, targetKey, scopedVars, dedupeKey, event), dedupeKey, roundKey, out);
  }

  const PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i;

  function autoLinkDeliveredPr(session: string, event: LoopEvent) {
    if (!session || event.type !== 'artifact.delivered' || !event.data || typeof event.data !== 'object') return;
    const d = event.data as { kind?: unknown; link?: unknown };
    if (d.kind !== 'github.pr' && d.kind !== 'github.pr_body') return;
    const m = typeof d.link === 'string' ? PR_URL_RE.exec(d.link) : null;
    if (!m) return;
    store.setLink(`pr:${m[1]}#${m[2]}`, session, now().toISOString(), { prUrl: d.link, kind: d.kind });
  }

  const inflight = new Set<Promise<unknown>>();
  function track<T>(p: Promise<T>): Promise<T> {
    inflight.add(p);
    const done = () => { inflight.delete(p); };
    p.then(done, done);
    return p;
  }

  let stopped = false;

  function dispatchEvent(session: string, event: LoopEvent): Promise<EventDispatchResult> {
    if (stopped) return Promise.resolve({ matched: 0, fired: 0, queued: 0, capped: 0, dropped: 0 });
    return track(dispatchEventInner(session, event));
  }

  async function dispatchEventInner(session: string, event: LoopEvent): Promise<EventDispatchResult> {
    autoLinkDeliveredPr(session, event);
    if (store.getPauseState().paused) return { matched: 0, fired: 0, queued: 0, capped: 0, dropped: 0 };
    if (event.type === 'run.ended' && session) await drainPending(session);
    const out: EventDispatchResult = { matched: 0, fired: 0, queued: 0, capped: 0, dropped: 0 };
    for (const row of store.rows()) {
      const s = JSON.parse(row.def) as Automation;
      if (!s.on || s.enabled === false || !matchesEvent(s.on, event, session)) continue;
      out.matched++;
      try {
        await fireEventTrigger(s, session, event, out);
      } catch (err) {
        console.error(`automations: trigger ${s.id} failed on ${event.type}: ${(err as Error).message}`);
      }
    }
    return out;
  }

  const unsubscribe = config.subscribe?.((session, event) => {
    void dispatchEvent(session, event).catch((err) => console.error(`automations: event ${event.type}: ${err}`));
  });

  function pause(reason?: string): PauseState {
    const cur = store.getPauseState();
    const trimmed = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
    const next: PauseState = cur.paused
      ? { paused: true, pausedAt: cur.pausedAt ?? now().toISOString(), reason: reason !== undefined ? trimmed : cur.reason }
      : { paused: true, pausedAt: now().toISOString(), reason: trimmed };
    store.setPauseState(next);
    return next;
  }

  function resume(): PauseState {
    const cur = store.getPauseState();
    const next: PauseState = { paused: false, pausedAt: null, reason: null };
    if (cur.paused) {
      store.setResumedAt(now().toISOString());
      store.setPauseState(next);
    }
    return next;
  }

  let lastSweep = 0;
  async function tick() {
    if (store.getPauseState().paused) return;
    if (config.retentionSweep && +now() - lastSweep >= DAY_MS) {
      const at = +now();
      await sweepIdleRetention({ distributorUrl: config.distributorUrl, distributorToken: config.distributorToken, doFetch, now })
        .then(() => (lastSweep = at), (err) => console.error(`automations: retention: ${err}`));
    }
    // Drain previously queued triggers first so a time job queued in this tick waits for run.ended or the next tick.
    await drainPending();
    const at = now();
    for (const row of store.rows()) {
      try {
        await runDue(row, at);
      } catch (err) {
        console.error(`automations: ${row.id}: ${(err as Error).message}`);
      }
    }
  }

  const handle = createAutomationsRouter({ store, manifests: config.manifests, now, dispatchEvent, pause, resume });

  let timer: NodeJS.Timeout | undefined;
  const loop = (): Promise<void> =>
    track(tick())
      .catch((err) => console.error(`automations: tick failed: ${err}`))
      .finally(() => {
        if (!stopped) {
          timer = setTimeout(() => { void loop(); }, config.tickMs ?? 10_000);
          timer.unref();
        }
      });
  return {
    handle,
    tick,
    dispatchEvent,
    start: loop,
    stop() {
      stopped = true;
      clearTimeout(timer);
      unsubscribe?.();
      if (inflight.size === 0) {
        store.close();
        return Promise.resolve();
      }
      return (async () => {
        while (inflight.size > 0) await Promise.allSettled(inflight);
        store.close();
      })();
    },
  };
}
