import { minTrust, submitToSession, type App, type AppContext, type ExtensionManifest, type LoopEvent, type SessionSubmission } from '@quack/sdk';
import { createEventCoalescer, type CoalescedItem } from './coalesce.ts';
import { defaultLinkKey, eventVars, matchesEvent, renderStrictTemplate, renderTemplate } from './events.ts';
import { createSchedulesRouter, sweepIdleRetention } from './http-routes.ts';
import { between, expiry, type ActionParams, type Schedule } from './schedule.ts';
import { openSchedulesStore, type PendingTrigger, type ScheduleRow } from './store.ts';

export type ServiceConfig = {
  distributorUrl: string;
  /** SQLite file on the service's volume; ':memory:' for tests. */
  dbPath: string;
  /** The distributor's QUACK_ADMIN_TOKEN, which a retention sweep needs to delete. */
  distributorToken?: string;
  /** Runs the retention sweep daily; off by default, so deleting is opt-in. */
  retentionSweep?: boolean;
  /** Deployment-declared schedules and event triggers synced with source='config' on boot without clobbering user/API overrides. */
  jobs?: Record<string, Omit<Schedule, 'id'>>;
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

type PendingPayload = { submission: SessionSubmission; dedupeKey: string; extraDedupeKeys?: string[]; roundKey?: string };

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

export function createSchedulesService(config: ServiceConfig): App & { tick(): Promise<void>; dispatchEvent(session: string, event: LoopEvent): Promise<EventDispatchResult>; stop(): Promise<void> } {
  const now = config.now ?? (() => new Date());
  const doFetch = config.fetch ?? fetch;
  const store = openSchedulesStore(config.dbPath);
  const coalescer = createEventCoalescer();

  if (config.jobs) store.seedConfigJobs(config.jobs, now().toISOString());

  async function submitTime(s: Schedule, occurrence: Date): Promise<boolean> {
    if (s.action) {
      if (!config.invokeAction) return false;
      const res = await config.invokeAction(s.action, { ...s.params }, { trust: s.trust ?? 'private' }).catch(() => ({ ok: false, status: 500 }));
      return res.ok;
    }
    const requestId = `schedule:${s.id}:${occurrence.toISOString()}`;
    const target = s.workflow ? { workflow: s.workflow } : { agent: s.agent! };
    return (await submitToSession(config.distributorUrl, { key: s.sessionKey!, ...target, ...(s.trust && { trust: s.trust }), input: s.input!, requestId, ...(s.title && { title: s.title }) }, doFetch)).ok;
  }

  async function runDue(row: ScheduleRow, at: Date) {
    const s = JSON.parse(row.def) as Schedule;
    if (s.on || s.enabled === false) return;
    const last = store.lastOccurrence(row.id);
    const after = last ? new Date(last) : s.times ? new Date(0) : new Date(row.created);
    const [newest, ...older] = between(s, after, at);
    if (newest) {
      const useful = +at < expiry(s, newest);
      if (useful && !(await submitTime(s, newest))) return;
      store.recordRun(row.id, newest.toISOString(), useful ? 'fired' : 'missed', at.toISOString());
      for (const o of older) store.recordRun(row.id, o.toISOString(), 'missed', at.toISOString());
    }
    dropIfFinished(row, s);
  }

  function dropIfFinished(row: ScheduleRow, s: Schedule) {
    if (!s.times?.length) return;
    const final = new Date(Math.max(...s.times.map((t) => Date.parse(t)))).toISOString();
    const last = store.lastOccurrence(row.id);
    if (last !== null && last >= final) store.remove(row.id);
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
    const text = await res.text().catch(() => '');
    return !text || /\b(busy|mid-run)\b/i.test(text);
  }

  async function deliverPending(item: PendingTrigger): Promise<boolean> {
    const { submission, dedupeKey, extraDedupeKeys, roundKey } = item.payload as unknown as PendingPayload;
    const keys = [dedupeKey, ...(extraDedupeKeys ?? [])];
    const queuedAt = Date.parse(item.at);
    if (!Number.isNaN(queuedAt) && +now() - queuedAt >= PENDING_TTL_MS) {
      store.deletePending(item.id);
      const atIso = now().toISOString();
      for (const k of keys) store.updateRunStatus(item.triggerId, k, 'expired', atIso);
      return false;
    }
    const res = await submitToSession(config.distributorUrl, submission, doFetch).catch(() => null);
    if (!res) return false;
    if (res.ok) {
      const atIso = now().toISOString();
      store.deletePending(item.id);
      for (const k of keys) store.updateRunStatus(item.triggerId, k, 'fired', atIso);
      if (roundKey) store.incrementRound(item.triggerId, roundKey, atIso);
      return true;
    }
    if (res.status < 500 && !(await isRetryableConflict(res))) store.deletePending(item.id);
    return false;
  }

  // Drained on every run.ended and retried on each periodic tick() if a session was still busy.
  async function drainPending(sessionKey?: string) {
    for (const item of store.pendingForSession(sessionKey)) {
      await deliverPending(item);
    }
  }

  async function submitOrQueueBatch(s: Schedule, submission: SessionSubmission, items: readonly CoalescedItem[], out: EventDispatchResult) {
    const atIso = now().toISOString();
    const keys = items.map((i) => i.dedupeKey);
    const roundKey = items.find((i) => i.roundKey)?.roundKey;
    const res = await submitToSession(config.distributorUrl, submission, doFetch).catch(() => null);
    if (res?.ok) {
      for (const k of keys) store.recordRun(s.id, k, 'fired', atIso);
      if (roundKey) store.incrementRound(s.id, roundKey, atIso);
      out.fired++;
      return;
    }
    const busy = !res || res.status >= 500 || (await isRetryableConflict(res));
    if (busy && (s.whenBusy ?? 'queue') === 'queue') {
      const [firstKey, ...restKeys] = keys;
      store.enqueuePending(`${s.id}:${firstKey}`, s.id, submission.key, { submission, dedupeKey: firstKey!, ...(restKeys.length && { extraDedupeKeys: restKeys }), ...(roundKey && { roundKey }) }, atIso);
      for (const k of keys) store.recordRun(s.id, k, 'queued', atIso);
      out.queued++;
    } else if (busy && s.whenBusy === 'drop') {
      for (const k of keys) store.recordRun(s.id, k, 'dropped', atIso);
      out.dropped++;
    }
  }

  async function flushCoalesced(s: Schedule, merged: SessionSubmission, items: CoalescedItem[]) {
    if (stopped) return;
    const dummyOut: EventDispatchResult = { matched: 0, fired: 0, queued: 0, capped: 0, dropped: 0 };
    if (!(await checkSessionGate(s, merged.key, items[0]!.dedupeKey, dummyOut))) {
      if (dummyOut.dropped > 0) {
        const atIso = now().toISOString();
        for (const extra of items.slice(1)) store.recordRun(s.id, extra.dedupeKey, 'dropped', atIso);
      }
      return;
    }
    await submitOrQueueBatch(s, merged, items, dummyOut);
  }

  function buildEventSubmission(s: Schedule, targetKey: string, scopedVars: Record<string, unknown>, dedupeKey: string, event: LoopEvent): SessionSubmission {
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

  async function checkSessionGate(s: Schedule, targetKey: string, dedupeKey: string, out: EventDispatchResult): Promise<boolean> {
    if (!s.on?.when?.sessionExists && s.whenBusy !== 'drop') return true;
    const state = await fetchSessionState(targetKey);
    if (s.on?.when?.sessionExists && !state.exists) return false;
    if (s.whenBusy === 'drop' && state.running) {
      store.recordRun(s.id, dedupeKey, 'dropped', now().toISOString());
      out.dropped++;
      return false;
    }
    return true;
  }

  function recordActionResult(s: Schedule, dedupeKey: string, roundKey: string | undefined, res: { ok: boolean; status?: number }, out: EventDispatchResult) {
    const atIso = now().toISOString();
    if (res.ok) {
      store.recordRun(s.id, dedupeKey, 'fired', atIso);
      if (roundKey) store.incrementRound(s.id, roundKey, atIso);
      out.fired++;
    } else if ((res.status ?? 500) < 500) {
      store.recordRun(s.id, dedupeKey, 'dropped', atIso);
      out.dropped++;
    }
  }

  async function fireActionTrigger(s: Schedule, vars: Record<string, unknown>, event: LoopEvent, out: EventDispatchResult) {
    if (!config.invokeAction) return;
    const resolved = resolveActionParams(s.params, vars);
    const dedupeKey = resolved ? (s.dedupeKey ? renderStrictTemplate(s.dedupeKey, vars) : event.id) : undefined;
    if (!resolved || !dedupeKey || store.hasRun(s.id, dedupeKey)) return;
    const maxRounds = s.on?.when?.maxRounds;
    const roundKey = maxRounds ? renderStrictTemplate(s.on?.when?.roundKey ?? s.action!, vars) : undefined;
    if (maxRounds && !roundKey) return;
    if (maxRounds && roundKey && store.getRound(s.id, roundKey) >= maxRounds) {
      store.recordRun(s.id, dedupeKey, 'capped', now().toISOString());
      out.capped++;
      return;
    }
    const res = await config.invokeAction(s.action!, resolved, { trust: minTrust(event.trust, s.trust), event }).catch(() => ({ ok: false, status: 500, detail: 'action threw' }));
    recordActionResult(s, dedupeKey, roundKey, res, out);
  }

  function bufferCoalescedEvent(s: Schedule, targetKey: string, item: CoalescedItem, out: EventDispatchResult) {
    const batchKey = `${s.id}\0${targetKey}`;
    if (coalescer.has(batchKey, item.dedupeKey)) return;
    const added = coalescer.enqueue(batchKey, s.id, item, s.coalesceMs!, (merged, items) => {
      void track(flushCoalesced(s, merged, items)).catch((err) => console.error(`schedules: coalesce ${s.id}: ${err}`));
    });
    if (added) out.queued++;
  }

  async function fireEventTrigger(s: Schedule, session: string, event: LoopEvent, out: EventDispatchResult) {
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
      store.recordRun(s.id, dedupeKey, 'capped', now().toISOString());
      out.capped++;
      return;
    }

    const submission = buildEventSubmission(s, targetKey, scopedVars, dedupeKey, event);
    const item: CoalescedItem = { submission, dedupeKey, roundKey };
    if (s.coalesceMs) return bufferCoalescedEvent(s, targetKey, item, out);
    await submitOrQueueBatch(s, submission, [item], out);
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
    if (event.type === 'run.ended' && session) await drainPending(session);
    const out: EventDispatchResult = { matched: 0, fired: 0, queued: 0, capped: 0, dropped: 0 };
    for (const row of store.rows()) {
      const s = JSON.parse(row.def) as Schedule;
      if (!s.on || s.enabled === false || !matchesEvent(s.on, event, session)) continue;
      out.matched++;
      try {
        await fireEventTrigger(s, session, event, out);
      } catch (err) {
        console.error(`schedules: trigger ${s.id} failed on ${event.type}: ${(err as Error).message}`);
      }
    }
    return out;
  }

  const unsubscribe = config.subscribe?.((session, event) => {
    void dispatchEvent(session, event).catch((err) => console.error(`schedules: event ${event.type}: ${err}`));
  });

  let lastSweep = 0;
  async function tick() {
    if (config.retentionSweep && +now() - lastSweep >= DAY_MS) {
      const at = +now();
      await sweepIdleRetention({ distributorUrl: config.distributorUrl, distributorToken: config.distributorToken, doFetch, now })
        .then(() => (lastSweep = at), (err) => console.error(`schedules: retention: ${err}`));
    }
    const at = now();
    for (const row of store.rows()) {
      try {
        await runDue(row, at);
      } catch (err) {
        console.error(`schedules: ${row.id}: ${(err as Error).message}`);
      }
    }
    await drainPending();
  }

  const handle = createSchedulesRouter({ store, manifests: config.manifests, now, dispatchEvent });

  let timer: NodeJS.Timeout | undefined;
  const loop = (): Promise<void> =>
    track(tick())
      .catch((err) => console.error(`schedules: tick failed: ${err}`))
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
      coalescer.stop();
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
