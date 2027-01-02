import { isPlainObject, minTrust, submitToSession, type App, type AppContext, type ExtensionManifest, type LoopEvent, type SessionSubmission, type TriggerActionResult, type TrustLevel } from '@quack/sdk';
import { defaultLinkKey, eventVars, matchesEvent, renderStrictTemplate, renderTemplate } from './events.ts';
import { createAutomationsRouter, sweepAutoArchive, sweepIdleRetention } from './http-routes.ts';
import { between, expiry, type ActionParams, type Automation, type RunNowResult } from './automation.ts';
import {
  applyDeterministicTriage, archiveSessionAction, attachIssueTicket, listSessionsForMcp, organizeSessionsForMcp,
  runAiTriageSuggestions, syncIssueTicketLifecycle, type SessionWireSummary,
} from './sessions-lifecycle.ts';
import type { TriageLabelSuggestion } from './triage.ts';
import { openAutomationsStore, PENDING_TTL_MS, type AutomationRow, type PauseState, type PendingTrigger } from './store.ts';

export type ServiceConfig = {
  distributorUrl: string;
  dbPath: string;
  distributorToken?: string;
  retentionSweep?: boolean;
  autoArchive?: boolean;
  aiTriage?: boolean;
  suggestLabels?: (session: SessionWireSummary) => Promise<TriageLabelSuggestion[]>;
  jobs?: Record<string, Omit<Automation, 'id'>>;
  subscribe?: AppContext['subscribe'];
  invokeAction?: AppContext['invokeAction'];
  manifests?: readonly ExtensionManifest[];
  knownSkills?: ReadonlySet<string>;
  now?: () => Date;
  fetch?: typeof fetch;
  tickMs?: number;
};

export type EventDispatchResult = { matched: number; fired: number; queued: number; capped: number; dropped: number };

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i;

type PendingSessionPayload = { kind?: 'session'; submission: SessionSubmission; dedupeKey: string; roundKey?: string; event?: LoopEvent };
type PendingActionPayload = { kind: 'action'; action: string; params: Record<string, unknown>; trust: TrustLevel; event: LoopEvent; dedupeKey: string; roundKey?: string };
type PendingPayload = PendingSessionPayload | PendingActionPayload;
type TimeOutcome = { outcome: 'fired' | 'queued' | 'dropped' | 'retry'; detail?: string; durationMs: number };

const emptyDispatch = (): EventDispatchResult => ({ matched: 0, fired: 0, queued: 0, capped: 0, dropped: 0 });

function resolveActionParams(params: ActionParams | undefined, vars: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params ?? {})) {
    const val = typeof v === 'string' ? renderStrictTemplate(v, vars) : v;
    if (val === undefined) return undefined;
    out[k] = val;
  }
  return out;
}

// Only a busy/mid-run 409 is retryable; agent-mismatch and trust-violation 409s are permanent and never queued.
async function isRetryableConflict(res: Response): Promise<boolean> {
  if (res.status !== 409) return false;
  const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
  return !text || /\b(busy|mid-run)\b/i.test(text);
}

export function createAutomationsService(config: ServiceConfig): App & {
  tick(): Promise<void>;
  dispatchEvent(session: string, event: LoopEvent): Promise<EventDispatchResult>;
  runNow(id: string, overrideParams?: ActionParams): Promise<RunNowResult>;
  whenIdle(): Promise<void>;
  stop(): Promise<void>;
} {
  const now = config.now ?? (() => new Date());
  const doFetch = config.fetch ?? fetch;
  const sessionClient = { distributorUrl: config.distributorUrl, distributorToken: config.distributorToken, doFetch };
  const store = openAutomationsStore(config.dbPath);
  if (config.jobs) store.seedConfigJobs(config.jobs, now().toISOString());

  async function timedSubmit(submission: SessionSubmission): Promise<{ res: Response | null; durationMs: number }> {
    const startMs = +now();
    const res = await submitToSession(config.distributorUrl, submission, doFetch).catch(() => null);
    return { res, durationMs: Math.max(0, +now() - startMs) };
  }

  async function invokeTimedAction(s: Automation): Promise<TimeOutcome> {
    if (!config.invokeAction) return { outcome: 'retry', durationMs: 0 };
    const startMs = +now();
    const res = await config.invokeAction(s.action!, { ...s.params }, { trust: s.trust ?? 'private' }).catch(() => ({ ok: false, status: 500, detail: 'action threw' }));
    return { outcome: res.ok ? 'fired' : 'retry', detail: res.detail ?? (res.ok ? s.action : undefined), durationMs: Math.max(0, +now() - startMs) };
  }

  async function submitTime(s: Automation, occurrence: Date, atIso: string): Promise<TimeOutcome> {
    if (s.action) return invokeTimedAction(s);
    const occIso = occurrence.toISOString();
    const submission: SessionSubmission = {
      key: s.sessionKey!, ...(s.workflow ? { workflow: s.workflow } : { agent: s.agent! }), ...(s.trust && { trust: s.trust }),
      input: s.input!, requestId: `schedule:${s.id}:${occIso}`, ...(s.title && { title: s.title }),
      ...(s.skills?.length && { skills: s.skills }),
      ...(s.whenBusy === 'steer' && { whenBusy: 'steer' }),
    };
    const { res, durationMs } = await timedSubmit(submission);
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
    const floor = cursorFloor(row, store.lastOccurrence(row.id) ?? (s.times ? null : row.created));
    const [newest, ...older] = between(s, floor ? new Date(floor) : new Date(0), at);
    if (newest) {
      const atIso = at.toISOString();
      const sessionKey = s.action ? undefined : s.sessionKey;
      if (+at < expiry(s, newest)) {
        const res = await submitTime(s, newest, atIso);
        if (res.outcome === 'retry') return;
        store.recordRun(row.id, newest.toISOString(), res.outcome, atIso, { sessionKey, title: s.title, detail: res.detail, durationMs: res.durationMs });
      } else {
        store.recordRun(row.id, newest.toISOString(), 'missed', atIso, { sessionKey, title: s.title, detail: 'missed deadline' });
      }
      for (const o of older) store.recordRun(row.id, o.toISOString(), 'missed', atIso, { sessionKey, title: s.title, detail: 'missed deadline' });
    }
    if (s.times?.length) {
      const final = new Date(Math.max(...s.times.map((t) => Date.parse(t)))).toISOString();
      const effective = cursorFloor(row, store.lastOccurrence(row.id));
      if (effective !== null && effective >= final) store.remove(row.id);
    }
  }

  const delivering = new Map<string, Promise<void>>();

  async function invokeEventAction(action: string, params: Record<string, unknown>, ctx: { trust: TrustLevel; event: LoopEvent }) {
    const startMs = +now();
    const res = await config.invokeAction!(action, params, ctx).catch(() => ({ ok: false, status: 500, detail: 'action threw' }));
    return { res, durationMs: Math.max(0, +now() - startMs), atIso: now().toISOString() };
  }

  async function deliverPendingAction(item: PendingTrigger, payload: PendingActionPayload) {
    if (!config.invokeAction) return;
    const { res, durationMs, atIso } = await invokeEventAction(payload.action, payload.params, { trust: payload.trust, event: payload.event });
    if (res.ok) {
      if (!store.deletePending(item.id)) return;
      store.updateRunStatus(item.triggerId, payload.dedupeKey, 'fired', atIso, { detail: res.detail ?? payload.action, durationMs });
      if (payload.roundKey) store.incrementRound(item.triggerId, payload.roundKey, atIso);
    } else if ((res.status ?? 500) < 500) {
      if (!store.deletePending(item.id)) return;
      store.updateRunStatus(item.triggerId, payload.dedupeKey, 'dropped', atIso, { detail: res.detail ?? `HTTP ${res.status}`, durationMs });
    }
  }

  async function deliverPendingSession(item: PendingTrigger, payload: PendingSessionPayload, def: Automation) {
    const { submission, dedupeKey, roundKey } = payload;
    if (def.on?.when?.sessionExists) {
      const check = await doFetch(`${config.distributorUrl}/sessions/${encodeURIComponent(submission.key)}`).catch(() => null);
      if (!check || check.status >= 500) return;
      if (!check.ok) {
        if (!store.deletePending(item.id)) return;
        store.updateRunStatus(item.triggerId, dedupeKey, 'dropped', now().toISOString(), { sessionKey: submission.key, title: submission.title, detail: 'session does not exist' });
        return;
      }
    }
    const { res, durationMs } = await timedSubmit(submission);
    if (!res) return;
    const atIso = now().toISOString();
    if (res.ok) {
      if (!store.deletePending(item.id)) return;
      store.updateRunStatus(item.triggerId, dedupeKey, 'fired', atIso, { sessionKey: submission.key, title: submission.title, durationMs });
      if (roundKey) store.incrementRound(item.triggerId, roundKey, atIso);
      if (payload.event) {
        await attachIssueTicket(sessionClient, submission.key, payload.event);
        await applyDeterministicTriage(sessionClient, submission.key, payload.event);
      }
    } else if (res.status < 500 && !(await isRetryableConflict(res))) {
      if (!store.deletePending(item.id)) return;
      store.updateRunStatus(item.triggerId, dedupeKey, 'dropped', atIso, { sessionKey: submission.key, title: submission.title, detail: `HTTP ${res.status}`, durationMs });
    }
  }

  async function deliverPendingInner(item: PendingTrigger) {
    const payload = item.payload as unknown as PendingPayload;
    const meta = payload.kind === 'action' ? {} : { sessionKey: payload.submission.key, title: payload.submission.title };
    const row = store.rowOf(item.triggerId);
    const def = row ? (JSON.parse(row.def) as Automation) : undefined;
    if (!def || def.enabled === false) {
      store.deletePending(item.id);
      store.updateRunStatus(item.triggerId, payload.dedupeKey, 'dropped', now().toISOString(), { ...meta, detail: 'automation disabled or removed' });
      return;
    }
    const queuedAt = Date.parse(item.at);
    if (!Number.isNaN(queuedAt) && +now() - queuedAt >= PENDING_TTL_MS) {
      store.deletePending(item.id);
      store.updateRunStatus(item.triggerId, payload.dedupeKey, 'expired', now().toISOString(), { ...meta, detail: 'queued trigger expired' });
      return;
    }
    const maxRounds = def.on?.when?.maxRounds;
    if (payload.roundKey && maxRounds && store.getRound(item.triggerId, payload.roundKey) >= maxRounds) {
      store.deletePending(item.id);
      store.updateRunStatus(item.triggerId, payload.dedupeKey, 'capped', now().toISOString(), { ...meta, detail: `maxRounds (${maxRounds}) reached` });
      return;
    }
    if (payload.kind === 'action') return deliverPendingAction(item, payload);
    return deliverPendingSession(item, payload, def);
  }

  function deliverPending(item: PendingTrigger): Promise<void> {
    const active = delivering.get(item.id);
    if (active) return active;
    if (store.getPauseState().paused) return Promise.resolve();
    const p = deliverPendingInner(item).finally(() => void delivering.delete(item.id));
    delivering.set(item.id, p);
    return p;
  }

  const drainPending = async (sessionKey?: string) => {
    for (const item of store.pendingForSession(sessionKey)) await deliverPending(item);
  };

  // Replaces an older pending row when coalesced, marking its superseded run dropped so run history never leaves stale `queued` rows.
  function storePendingTrigger(triggerId: string, sessionKey: string, dedupeKey: string, coalesceKey: string | undefined, payload: PendingPayload, atIso: string, meta?: { sessionKey?: string; title?: string }) {
    const pendingId = coalesceKey ? `${triggerId}:${sessionKey}:coalesce:${coalesceKey}` : `${triggerId}:${dedupeKey}`;
    if (coalesceKey) {
      const prev = store.getPending(pendingId);
      const prevDedupe = (prev?.payload as { dedupeKey?: string } | undefined)?.dedupeKey;
      if (prevDedupe && prevDedupe !== dedupeKey) {
        store.updateRunStatus(triggerId, prevDedupe, 'dropped', atIso, { ...meta, detail: 'superseded by newer coalesced trigger' });
      }
    }
    store.enqueuePending(pendingId, triggerId, sessionKey, payload, atIso, Boolean(coalesceKey));
  }

  async function submitOrQueueTrigger(s: Automation, submission: SessionSubmission, dedupeKey: string, roundKey: string | undefined, out: EventDispatchResult): Promise<'fired' | 'queued' | 'dropped'> {
    const { res, durationMs } = await timedSubmit(submission);
    const atIso = now().toISOString();
    if (res?.ok) {
      store.recordRun(s.id, dedupeKey, 'fired', atIso, { sessionKey: submission.key, title: submission.title, durationMs });
      if (roundKey) store.incrementRound(s.id, roundKey, atIso);
      out.fired++;
      return 'fired';
    }
    const busy = !res || res.status >= 500 || (await isRetryableConflict(res));
    if (busy && (s.whenBusy ?? 'queue') === 'queue') {
      const meta = { sessionKey: submission.key, title: submission.title };
      storePendingTrigger(s.id, submission.key, dedupeKey, submission.coalesceKey, { submission, dedupeKey, ...(roundKey && { roundKey }) }, atIso, meta);
      store.recordRun(s.id, dedupeKey, 'queued', atIso, { ...meta, detail: 'queued while session busy', durationMs });
      out.queued++;
      return 'queued';
    } else if (busy && s.whenBusy === 'drop') {
      store.recordRun(s.id, dedupeKey, 'dropped', atIso, { sessionKey: submission.key, title: submission.title, detail: 'session busy', durationMs });
      out.dropped++;
    }
    return 'dropped';
  }

  async function checkSessionGate(s: Automation, targetKey: string, dedupeKey: string, out: EventDispatchResult, paused: boolean): Promise<boolean> {
    if (paused) return true;
    const checkBusyDrop = s.whenBusy === 'drop';
    if (!s.on?.when?.sessionExists && !checkBusyDrop) return true;
    const res = await doFetch(`${config.distributorUrl}/sessions/${encodeURIComponent(targetKey)}`).catch(() => null);
    const body = res?.ok ? ((await res.json().catch(() => null)) as { state?: string } | null) : null;
    if (s.on?.when?.sessionExists && !res?.ok) return false;
    if (checkBusyDrop && body?.state === 'running') {
      store.recordRun(s.id, dedupeKey, 'dropped', now().toISOString(), { sessionKey: targetKey, detail: 'session busy' });
      out.dropped++;
      return false;
    }
    return true;
  }

  function resolveRoundGate(s: Automation, vars: Record<string, unknown>, defaultKey: string, dedupeKey: string, out: EventDispatchResult, sessionKey?: string): string | undefined | false {
    const maxRounds = s.on?.when?.maxRounds;
    if (!maxRounds) return undefined;
    const roundKey = renderStrictTemplate(s.on?.when?.roundKey ?? defaultKey, vars);
    if (!roundKey) return false;
    if (store.getRound(s.id, roundKey) >= maxRounds) {
      store.recordRun(s.id, dedupeKey, 'capped', now().toISOString(), { ...(sessionKey && { sessionKey }), detail: `maxRounds (${maxRounds}) reached` });
      out.capped++;
      return false;
    }
    return roundKey;
  }

  function enqueuePausedTrigger(s: Automation, sessionKey: string, dedupeKey: string, payload: PendingPayload, out: EventDispatchResult, meta?: { sessionKey?: string; title?: string }) {
    const atIso = now().toISOString();
    const coalesceKey = payload.kind === 'action' ? undefined : payload.submission.coalesceKey;
    storePendingTrigger(s.id, sessionKey, dedupeKey, coalesceKey, payload, atIso, meta);
    store.recordRun(s.id, dedupeKey, 'queued', atIso, { ...meta, detail: 'queued while automations paused' });
    out.queued++;
  }

  async function submitActionTrigger(s: Automation, resolved: Record<string, unknown>, trust: TrustLevel, event: LoopEvent, dedupeKey: string, roundKey: string | undefined, out: EventDispatchResult) {
    const { res, durationMs, atIso } = await invokeEventAction(s.action!, resolved, { trust, event });
    if (res.ok) {
      store.recordRun(s.id, dedupeKey, 'fired', atIso, { detail: res.detail ?? s.action, durationMs });
      if (roundKey) store.incrementRound(s.id, roundKey, atIso);
      out.fired++;
    } else if ((res.status ?? 500) < 500) {
      store.recordRun(s.id, dedupeKey, 'dropped', atIso, { detail: res.detail ?? `HTTP ${res.status}`, durationMs });
      out.dropped++;
    }
  }

  async function fireActionTrigger(s: Automation, vars: Record<string, unknown>, event: LoopEvent, out: EventDispatchResult, paused: boolean) {
    if (!paused && !config.invokeAction) return;
    const resolved = resolveActionParams(s.params, vars);
    const dedupeKey = resolved ? (s.dedupeKey ? renderStrictTemplate(s.dedupeKey, vars) : event.id) : undefined;
    if (!resolved || !dedupeKey || store.hasRun(s.id, dedupeKey)) return;
    const roundKey = resolveRoundGate(s, vars, s.action!, dedupeKey, out);
    if (roundKey === false) return;
    const trust = minTrust(event.trust, s.trust);
    if (paused) {
      enqueuePausedTrigger(s, '', dedupeKey, { kind: 'action', action: s.action!, params: resolved, trust, event, dedupeKey, ...(roundKey && { roundKey }) }, out);
      return;
    }
    await submitActionTrigger(s, resolved, trust, event, dedupeKey, roundKey, out);
  }

  function buildTriggerSubmission(s: Automation, targetKey: string, dedupeKey: string, scopedVars: Record<string, string>, eventTrust: LoopEvent['trust']): SessionSubmission {
    const effectiveTrust = minTrust(eventTrust, s.trust);
    const vars = effectiveTrust ? { ...scopedVars, trust: effectiveTrust } : scopedVars;
    const title = s.title ? renderTemplate(s.title, vars) : undefined;
    const coalesceKey = s.coalesceKey ? renderStrictTemplate(s.coalesceKey, vars)?.trim() || undefined : undefined;
    const target = s.workflow ? { workflow: s.workflow } : { agent: renderTemplate(s.agent!, vars).trim() || s.agent! };
    return {
      key: targetKey, ...target, trust: effectiveTrust, input: renderTemplate(s.input!, vars),
      requestId: `trigger:${s.id}:${dedupeKey}`, ...(title && { title }), ...(s.skills?.length && { skills: s.skills }), ...(coalesceKey && { coalesceKey }), ...(s.whenBusy === 'steer' && { whenBusy: 'steer' }),
    };
  }

  async function fireEventTrigger(s: Automation, session: string, event: LoopEvent, out: EventDispatchResult, paused: boolean) {
    const dataObj = isPlainObject(event.data) ? event.data : {};
    const linkKey = defaultLinkKey(event.type, dataObj);
    const vars = eventVars(event, session, linkKey ? store.getLink(linkKey)?.sessionKey : undefined);
    if (s.action) return fireActionTrigger(s, vars, event, out, paused);
    const targetKey = renderStrictTemplate(s.sessionKey!, vars)?.trim();
    if (!targetKey) return;
    const scopedVars = { ...vars, sessionKey: targetKey };
    const dedupeKey = s.dedupeKey ? renderStrictTemplate(s.dedupeKey, scopedVars) : event.id;
    if (!dedupeKey || store.hasRun(s.id, dedupeKey) || !(await checkSessionGate(s, targetKey, dedupeKey, out, paused))) return;
    const roundKey = resolveRoundGate(s, scopedVars, '{{sessionKey}}', dedupeKey, out, targetKey);
    if (roundKey === false) return;
    const submission = buildTriggerSubmission(s, targetKey, dedupeKey, scopedVars, event.trust);
    if (paused) {
      await attachIssueTicket(sessionClient, submission.key, event);
      await applyDeterministicTriage(sessionClient, submission.key, event);
      return enqueuePausedTrigger(
        s, submission.key, dedupeKey,
        { submission, dedupeKey, ...(roundKey && { roundKey }), ...(event.type.startsWith('github.issue.') && { event }) },
        out, { sessionKey: submission.key, title: submission.title },
      );
    }
    const outcome = await submitOrQueueTrigger(s, submission, dedupeKey, roundKey, out);
    if (outcome === 'fired' || outcome === 'queued') {
      await attachIssueTicket(sessionClient, submission.key, event);
      await applyDeterministicTriage(sessionClient, submission.key, event);
    }
  }

  function autoLinkDeliveredPr(session: string, event: LoopEvent) {
    if (!session || event.type !== 'artifact.delivered' || !isPlainObject(event.data)) return;
    if (event.data.kind !== 'github.pr' && event.data.kind !== 'github.pr_body') return;
    const m = typeof event.data.link === 'string' ? PR_URL_RE.exec(event.data.link) : null;
    if (m) store.setLink(`pr:${m[1]}#${m[2]}`, session, now().toISOString(), { prUrl: event.data.link, kind: event.data.kind });
  }

  const inflight = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.add(p);
    const done = () => void inflight.delete(p);
    p.then(done, done);
    return p;
  };
  let stopped = false;

  async function dispatchEventInner(session: string, event: LoopEvent): Promise<EventDispatchResult> {
    autoLinkDeliveredPr(session, event);
    const dataObj = isPlainObject(event.data) ? event.data : {};
    const linkKey = defaultLinkKey(event.type, dataObj);
    const linkedSession = linkKey ? store.getLink(linkKey)?.sessionKey : undefined;
    // Passive deterministic triage & lifecycle sync (no agent runs); intentionally stays active while paused.
    if (session && (event.type === 'session.created' || event.type === 'artifact.delivered')) {
      await applyDeterministicTriage(sessionClient, session, event).catch((err) => console.error(`automations: triage failed on ${event.type}: ${(err as Error).message}`));
    }
    await syncIssueTicketLifecycle(sessionClient, event, linkedSession).catch((err) => console.error(`automations: issue sync failed on ${event.type}: ${(err as Error).message}`));
    const paused = store.getPauseState().paused;
    if (!paused && event.type === 'run.ended' && session) await drainPending(session);
    const out = emptyDispatch();
    for (const row of store.rows()) {
      const s = JSON.parse(row.def) as Automation;
      if (!s.on || s.enabled === false || !matchesEvent(s.on, event, session)) continue;
      out.matched++;
      try { await fireEventTrigger(s, session, event, out, paused); } catch (err) { console.error(`automations: trigger ${s.id} failed on ${event.type}: ${(err as Error).message}`); }
    }
    return out;
  }

  const dispatchEvent = (session: string, event: LoopEvent) => (stopped ? Promise.resolve(emptyDispatch()) : track(dispatchEventInner(session, event)));
  const unsubscribe = config.subscribe?.((session, event) => void dispatchEvent(session, event).catch((err) => console.error(`automations: event ${event.type}: ${err}`)));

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
    const next: PauseState = { paused: false, pausedAt: null, reason: null };
    if (store.getPauseState().paused) {
      store.setResumedAt(now().toISOString());
      store.setPauseState(next);
      if (!stopped) void track(drainPending().catch((err) => console.error(`automations: resume drain failed: ${err}`)));
    }
    return next;
  }

  let lastSweep = 0;
  let lastAutoArchive = 0;
  const autoArchiveEnabled = config.autoArchive ?? config.retentionSweep === true;
  async function tick() {
    if (store.getPauseState().paused) return;
    if (autoArchiveEnabled && +now() - lastAutoArchive >= HOUR_MS) {
      const at = +now();
      await sweepAutoArchive({ ...sessionClient, now })
        .then(() => (lastAutoArchive = at), (err) => console.error(`automations: auto-archive: ${err}`));
    }
    if (config.retentionSweep && +now() - lastSweep >= DAY_MS) {
      const at = +now();
      await sweepIdleRetention({ ...sessionClient, now })
        .then(() => (lastSweep = at), (err) => console.error(`automations: retention: ${err}`));
    }
    await drainPending();
    const at = now();
    for (const row of store.rows()) {
      try { await runDue(row, at); } catch (err) { console.error(`automations: ${row.id}: ${(err as Error).message}`); }
    }
  }

  let manualSeq = 0;
  const reservedManual = new Set<string>();
  function reserveManualOccurrence(id: string, atIso: string): string {
    const taken = (occ: string) => reservedManual.has(`${id}\0${occ}`) || store.hasRun(id, occ);
    const base = `manual:${atIso}`;
    let occ = base;
    while (taken(occ)) occ = `${base}:${++manualSeq}`;
    reservedManual.add(`${id}\0${occ}`);
    return occ;
  }

  async function runActionNow(id: string, def: Automation, occurrence: string, overrideParams?: ActionParams): Promise<RunNowResult> {
    if (!config.invokeAction) {
      store.recordRun(id, occurrence, 'failed', now().toISOString(), { title: def.title, detail: 'action runner unavailable', durationMs: 0 });
      return { status: 502, body: { ok: false, automationId: id, occurrence, outcome: 'failed', detail: 'action runner unavailable', durationMs: 0 } };
    }
    const startMs = +now();
    const merged = { ...def.params, ...overrideParams };
    const res: TriggerActionResult = await config.invokeAction(def.action!, merged, { trust: def.trust ?? 'private' }).catch((err: unknown) => ({
      ok: false,
      status: 500,
      detail: err instanceof Error ? err.message : 'action threw',
    }));
    const durationMs = Math.max(0, +now() - startMs);
    const outcome = res.ok ? 'fired' : 'failed';
    const detail = res.detail ?? def.action!;
    store.recordRun(id, occurrence, outcome, now().toISOString(), { title: def.title, detail, durationMs });
    return {
      status: res.ok ? 200 : (res.status ?? 502),
      body: { ok: res.ok, automationId: id, occurrence, outcome, detail, durationMs, ...(res.data !== undefined && { data: res.data }) },
    };
  }

  async function runSessionNow(id: string, def: Automation, occurrence: string): Promise<RunNowResult> {
    const submission: SessionSubmission = {
      key: def.sessionKey!,
      ...(def.workflow ? { workflow: def.workflow } : { agent: def.agent! }),
      ...(def.trust && { trust: def.trust }),
      input: def.input!,
      requestId: `manual:${id}:${occurrence.slice('manual:'.length)}`,
      ...(def.title && { title: def.title }),
      ...(def.skills?.length && { skills: def.skills }),
      whenBusy: def.whenBusy === 'steer' ? 'steer' : 'followUp',
    };
    const { res, durationMs } = await timedSubmit(submission);
    const atIso = now().toISOString();
    if (res?.ok) {
      store.recordRun(id, occurrence, 'fired', atIso, { sessionKey: def.sessionKey, title: def.title, detail: 'manual run', durationMs });
      return { status: 200, body: { ok: true, automationId: id, occurrence, outcome: 'fired', sessionKey: def.sessionKey, detail: 'manual run', durationMs } };
    }
    const detail = res ? `session submit failed: HTTP ${res.status}` : 'session submit failed: distributor unreachable';
    store.recordRun(id, occurrence, 'failed', atIso, { sessionKey: def.sessionKey, title: def.title, detail, durationMs });
    return { status: 502, error: detail };
  }

  function runNow(id: string, overrideParams?: ActionParams): Promise<RunNowResult> {
    const row = store.rowOf(id);
    if (!row) return Promise.resolve({ status: 404, error: 'no such automation' });
    const def = JSON.parse(row.def) as Automation;
    if (def.on) return Promise.resolve({ status: 400, error: 'only scheduled automations can be run manually' });
    if (overrideParams !== undefined && !def.action) {
      return Promise.resolve({ status: 400, error: 'params override is only valid for action automations' });
    }
    const occurrence = reserveManualOccurrence(id, now().toISOString());
    const reservation = `${id}\0${occurrence}`;
    const p = (def.action ? runActionNow(id, def, occurrence, overrideParams) : runSessionNow(id, def, occurrence))
      .finally(() => void reservedManual.delete(reservation));
    return track(p);
  }

  let aiTriageEnabled = config.aiTriage ?? store.getAiTriage() ?? false;
  const getAiTriage = () => aiTriageEnabled;
  const setAiTriage = (enabled: boolean) => {
    aiTriageEnabled = enabled;
    store.setAiTriage(enabled);
    return aiTriageEnabled;
  };
  const suggestSessionLabels = (sessionKey: string) =>
    runAiTriageSuggestions(sessionClient, sessionKey, { aiTriageEnabled, suggestLabels: config.suggestLabels });

  const handle = createAutomationsRouter({
    store, manifests: config.manifests, knownSkills: config.knownSkills, now, dispatchEvent, pause, resume, runNow,
    listSessions: (args) => listSessionsForMcp(sessionClient, args),
    organizeSessions: (args) => organizeSessionsForMcp(sessionClient, args),
    getAiTriage, setAiTriage, suggestSessionLabels,
  });
  let timer: NodeJS.Timeout | undefined;
  const loop = (): Promise<void> =>
    track(tick()).catch((err) => console.error(`automations: tick failed: ${err}`)).finally(() => {
      if (!stopped) { timer = setTimeout(() => void loop(), config.tickMs ?? 10_000); timer.unref(); }
    });

  const whenIdle = async (): Promise<void> => {
    while (inflight.size) await Promise.allSettled(inflight);
  };

  async function invokeAction(name: string, params: Record<string, unknown>): Promise<TriggerActionResult> {
    if (name === 'archive_session') return archiveSessionAction(sessionClient, params);
    return { ok: false, status: 404, detail: `unknown automations action: ${name}` };
  }

  return {
    handle, invokeAction, tick, dispatchEvent, runNow, whenIdle, start: loop,
    stop() {
      stopped = true;
      clearTimeout(timer);
      unsubscribe?.();
      if (!inflight.size) { store.close(); return Promise.resolve(); }
      return whenIdle().then(() => store.close());
    },
  };
}
