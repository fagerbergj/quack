import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { openSqlite, serviceHttp, type ArtifactNotification, type ExtensionManifest } from '@quack/sdk';
import * as webpush from 'web-push';
import type { CatalogEvent } from '@quack/catalog';

export type Subscription = { endpoint: string; keys: { p256dh: string; auth: string } };
type Send = (sub: Subscription, payload: string) => Promise<unknown>;
export type PushArtifact = { kind: string; version: number; summary?: string; content?: string };
export type ArtifactLabelFor = (artifact: PushArtifact & { session: string }) => string | undefined;
export type PushOptions = {
  dataDir: string;
  env?: { QUACK_VAPID_PUBLIC_KEY?: string; QUACK_VAPID_PRIVATE_KEY?: string; QUACK_VAPID_SUBJECT?: string };
  /** The session's sealed versions, read when a run ends: the newest of each kind notifies once. */
  artifacts?: (session: string) => Promise<PushArtifact[]>;
  /** Kind-specific notification title prefix (contributed by extension manifests); falls back to "Finished". */
  artifactLabel?: ArtifactLabelFor;
  /** The session's display title, for the notification; undefined when it has none. */
  title?: (session: string) => Promise<string | undefined>;
  send?: Send;
  now?: () => number;
};

/** Builds a kind-to-label resolver from loaded extension manifests so the distributor names no extension. */
export function artifactLabelFrom(manifests: readonly ExtensionManifest[]): ArtifactLabelFor {
  const byKind = new Map<string, ArtifactNotification['label']>();
  for (const m of manifests) {
    for (const entry of m.artifactNotifications ?? []) {
      if (!byKind.has(entry.kind)) byKind.set(entry.kind, entry.label);
    }
  }
  return (artifact) => {
    const entry = byKind.get(artifact.kind);
    return typeof entry === 'function' ? entry(artifact) : entry;
  };
}

// An event older than this is a replay or a long outage catching up, not something new to wake a phone for.
const RECENT_MS = 6 * 3600_000;
const SENT_TTL_MS = 7 * 24 * 3600_000;
const { send: reply, problem, json: readJson } = serviceHttp({ maxBody: 16 * 1024 });
const ROUTES = new Set(['GET /push/key', 'POST /push/subscribe', 'POST /push/unsubscribe', 'POST /push/test']);

function vapidKeys(dataDir: string, env: NonNullable<PushOptions['env']>) {
  if (env.QUACK_VAPID_PUBLIC_KEY && env.QUACK_VAPID_PRIVATE_KEY) return { publicKey: env.QUACK_VAPID_PUBLIC_KEY, privateKey: env.QUACK_VAPID_PRIVATE_KEY };
  const file = join(dataDir, 'vapid.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as { publicKey: string; privateKey: string };
  const keys = webpush.generateVAPIDKeys();
  writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  return keys;
}

const oneLine = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 140) : '');
const safeAlertUrl = (v: unknown) => (typeof v === 'string' && (v.startsWith('https://') || v.startsWith('#/')) ? v : undefined);

type AskMeta = { id: string; type: 'approval' | 'question' };
type PushItem = { key: string; what: string; body?: string; tag: string; ask?: AskMeta; url?: string; standaloneTitle?: boolean };

/** Operator alert raised by an extension via `<extension>.alert`; dedupes across sessions per cooldown bucket when dedupeKey is set. */
function extensionAlert(session: string, e: CatalogEvent): PushItem | undefined {
  if (!('extension' in e) || !e.type.endsWith('.alert')) return undefined;
  const title = oneLine(e.data.title);
  if (!title) return undefined;
  const body = oneLine(e.data.body);
  const dedupeKey = typeof e.data.dedupeKey === 'string' && e.data.dedupeKey.trim() ? e.data.dedupeKey.trim() : undefined;
  const key = dedupeKey ? `alert:${dedupeKey}:${Math.floor(e.at / RECENT_MS)}` : `${session}\n${e.id}`;
  const url = safeAlertUrl(e.data.url);
  return { key, what: title, tag: dedupeKey ? `alert:${dedupeKey}` : `alert:${session}:${e.id}`, standaloneTitle: true, ...(body && { body }), ...(url && { url }) };
}

/** What an event asks of the operator in plain words, and the key it is sent once under; undefined when it asks nothing. */
function ask(session: string, e: CatalogEvent): { what: string; body?: string; id: string; tag: string; ask?: AskMeta } | undefined {
  if ('extension' in e) return undefined;
  if (e.type === 'ask.opened') {
    const body = e.data.type === 'approval' ? oneLine((e.data.toolCall?.args as { summary?: unknown } | null)?.summary) : oneLine(e.data.prompt?.question);
    return {
      what: e.data.type === 'approval' ? 'Approval waiting' : 'Question waiting',
      body: body || undefined,
      id: `ask:${e.data.id}`,
      tag: `ask:${session}:${e.data.id}`,
      ask: { id: e.data.id, type: e.data.type },
    };
  }
  if (e.type === 'run.ended' && e.data.outcome === 'failed') {
    return { what: 'Session failed', id: `run:${e.data.run}:failed`, tag: `run:${session}:${e.data.run}:failed` };
  }
  return undefined;
}

const isSubscription = (s: unknown): s is Subscription => {
  const x = s as Subscription | null;
  return typeof x?.endpoint === 'string' && x.endpoint.length < 2048 && x.endpoint.startsWith('https://') && typeof x.keys?.p256dh === 'string' && typeof x.keys.auth === 'string';
};

/** Web push, fed by the catalog's applied events: subscriptions and the record of what was sent live in the data dir. */
export function openNotifications(opts: PushOptions) {
  mkdirSync(opts.dataDir, { recursive: true });
  const now = opts.now ?? Date.now;
  const keys = vapidKeys(opts.dataDir, opts.env ?? {});
  const vapidDetails = { subject: opts.env?.QUACK_VAPID_SUBJECT ?? 'https://github.com/fagerbergj/quack', ...keys };
  const send: Send = opts.send ?? ((sub, payload) => webpush.sendNotification(sub, payload, { vapidDetails, TTL: 86_400, urgency: 'high' }));
  const db = openSqlite(
    join(opts.dataDir, 'push.sqlite'),
    'create table if not exists subscriptions (endpoint text primary key, data text not null); create table if not exists sent (key text primary key, at integer not null)',
  );
  const selectSubs = db.prepare('select data from subscriptions');
  const upsertSub = db.prepare('insert into subscriptions (endpoint, data) values (?, ?) on conflict (endpoint) do update set data = excluded.data');
  const deleteSub = db.prepare('delete from subscriptions where endpoint = ?');
  const insertSent = db.prepare('insert or ignore into sent (key, at) values (?, ?)');
  const pruneSent = db.prepare('delete from sent where at < ?');
  pruneSent.run(now() - SENT_TTL_MS);

  const subscriptions = () => (selectSubs.all() as Array<{ data: string }>).map((r) => JSON.parse(r.data) as Subscription);
  const forget = (endpoint: string) => deleteSub.run(endpoint);

  async function deliver(sub: Subscription, payload: object) {
    try {
      await send(sub, JSON.stringify(payload));
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) forget(sub.endpoint);
      else console.error('push failed:', err instanceof Error ? err.message : err);
    }
  }

  function labelFor(session: string, artifact: PushArtifact): string {
    try {
      return oneLine(opts.artifactLabel?.({ session, ...artifact })) || 'Finished';
    } catch {
      return 'Finished';
    }
  }

  // A run's end is when its sealed outputs are final: the newest version of each kind the session holds, each pushed once.
  async function reports(session: string, events: CatalogEvent[]): Promise<PushItem[]> {
    if (!events.some((e) => !('extension' in e) && e.type === 'run.ended' && e.data.outcome !== 'failed')) return [];
    const newest = new Map<string, PushArtifact>();
    for (const a of (await opts.artifacts?.(session)) ?? []) {
      const prev = newest.get(a.kind);
      if (!prev || a.version > prev.version) newest.set(a.kind, a);
    }
    return [...newest.values()].map((a) => {
      const body = oneLine(a.summary);
      return { key: `${session}\nreport:${a.kind}:${a.version}`, what: labelFor(session, a), tag: `report:${session}:${a.kind}:${a.version}`, ...(body && { body }) };
    });
  }

  // The sent row is written before the send, so a crash can lose a push but never repeat one.
  async function notify(session: string, events: CatalogEvent[]) {
    const subs = subscriptions();
    if (!subs.length) return;
    const at = now();
    pruneSent.run(at - SENT_TTL_MS);
    const recent = events.filter((e) => at - e.at <= RECENT_MS);
    const closed = new Set(recent.flatMap((e) => (!('extension' in e) && (e.type === 'ask.resolved' || e.type === 'ask.cancelled') ? [e.data.id] : [])));
    const asks = recent.flatMap((e): PushItem[] => {
      const what = ask(session, e);
      if (!what || (what.ask && closed.has(what.ask.id))) return [];
      return [{ what: what.what, tag: what.tag, ...(what.body && { body: what.body }), ...(what.ask && { ask: what.ask }), key: `${session}\n${what.id}` }];
    });
    const alerts = recent.flatMap((e) => { const a = extensionAlert(session, e); return a ? [a] : []; });
    const pending = [...asks, ...alerts, ...(await reports(session, recent))].filter((it) => insertSent.run(it.key, at).changes > 0);
    if (!pending.length) return;
    const name = pending.some((it) => !it.standaloneTitle) ? await opts.title?.(session).catch(() => undefined) : undefined;
    for (const it of pending) {
      const payload = {
        title: !it.standaloneTitle && name ? `${it.what}: ${name}` : it.what,
        body: it.body ?? '',
        url: it.url ?? `#/s/${encodeURIComponent(session)}`,
        tag: it.tag,
        session,
        ...(it.ask && { ask: it.ask }),
      };
      await Promise.all(subs.map((s) => deliver(s, payload)));
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<unknown> {
    if (req.method === 'GET' && path === '/push/key') return reply(res, 200, { publicKey: keys.publicKey });
    const body = (await readJson(req)) as { subscription?: unknown; endpoint?: unknown };
    if (path === '/push/subscribe') {
      if (!isSubscription(body.subscription)) return problem(res, 400, 'subscription must have an https endpoint and keys');
      upsertSub.run(body.subscription.endpoint, JSON.stringify(body.subscription));
      return reply(res, 200, { ok: true });
    }
    if (typeof body.endpoint !== 'string') return problem(res, 400, 'endpoint must be a string');
    if (path === '/push/unsubscribe') {
      forget(body.endpoint);
      return reply(res, 200, { ok: true });
    }
    const sub = subscriptions().find((s) => s.endpoint === body.endpoint);
    if (!sub) return problem(res, 404, 'this device is not subscribed');
    await deliver(sub, { title: 'Notifications are on', body: 'You will hear from quack when something needs you.', url: '', tag: 'push:test' });
    reply(res, 200, { ok: true });
  }

  const routes = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = new URL(req.url ?? '', 'http://distributor').pathname;
    if (!path.startsWith('/push/')) return false;
    if (!ROUTES.has(`${req.method} ${path}`)) return problem(res, 404, 'not found'), true;
    try {
      await handle(req, res, path);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      problem(res, message === 'body too large' ? 413 : err instanceof SyntaxError ? 400 : 500, message);
    }
    return true;
  };

  return { notify, routes, close: () => db.close() };
}
