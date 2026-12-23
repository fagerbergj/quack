import type { IncomingMessage, ServerResponse } from 'node:http';
import { extensionDbPath, inProcessFetch, matchesEventPattern, minTrust, resolvePluginGraph, sendProblem, SESSION_CALL_HEADER, type App, type AppContext, type DeploymentFile, type DomainEvent, type ExtensionManifest, type LoopEvent, type TrustLevel } from '@quack/sdk';
import { sessionToken } from './credentials.ts';

const sendFailure = (res: ServerResponse, err: unknown) => (res.headersSent ? res.destroy() : sendProblem(res, 500, err instanceof Error ? err.message : String(err)));

const isPage = (app: App, method: string, path: string) => !!app.pages?.some((r) => r.method === method && (typeof r.path === 'string' ? r.path === path : r.path.test(path)));

/** Why a request may not reach the app: a credential-free one needs a declared page route (401), a session needs the app granted (403). */
async function refuse(app: App, name: string, session: string | undefined, method: string, path: string, granted: (session: string) => Promise<ReadonlySet<string>>): Promise<[number, string] | undefined> {
  if (session === undefined) return isPage(app, method, path) ? undefined : [401, 'unauthorized'];
  return (await granted(session)).has(name) ? undefined : [403, 'agent has no grant for this app'];
}

/** Dispatches /apps/<name>[/...] to the mounted app in this process, with the path relative to its mount. A credential-free request reaches only the app's declared page and ingress routes; any other route needs a current launch credential (401), and the session may reach only the apps `granted` lists (403). */
export function appsGateway(apps: Record<string, App>, sessionOf: (token: string) => string | undefined, granted: (session: string) => Promise<ReadonlySet<string>>) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const name = /^\/apps\/([^/?]+)(?=[/?]|$)/.exec(req.url ?? '')?.[1];
    if (!name) return false;
    const presented = sessionToken(req);
    const session = presented === undefined ? undefined : sessionOf(presented);
    if (presented !== undefined && session === undefined) {
      res.setHeader('www-authenticate', 'Bearer');
      return sendProblem(res, 401, 'unauthorized'), true;
    }
    // The resolved session rides on the request so the app can scope a session's call to the caller's own data; a client-presented value never does.
    if (session === undefined) delete req.headers[SESSION_CALL_HEADER];
    else req.headers[SESSION_CALL_HEADER] = session;
    const app = Object.hasOwn(apps, name) ? apps[name] : undefined;
    // URL resolves `..` and `%2e`; a path leaving /apps/<name> would reach another app's routes.
    const target = new URL(req.url!, 'http://x');
    const mount = `/apps/${name}`;
    if (!app || !`${target.pathname}/`.startsWith(`${mount}/`)) return sendProblem(res, 404, 'no such app'), true;
    const path = target.pathname.slice(mount.length) || '/';
    const refusal = await refuse(app, name, session, req.method ?? 'GET', path, granted);
    if (refusal) {
      if (refusal[0] === 401) res.setHeader('www-authenticate', 'Bearer');
      return sendProblem(res, refusal[0], refusal[1]), true;
    }
    req.url = `${path}${target.search}`;
    await app.handle(req, res).catch((err) => sendFailure(res, err));
    return true;
  };
}

type Listener = { name: string; listen?: readonly string[]; on: (session: string, event: LoopEvent) => void };

/** The session leg of the stream for mounted apps: a core type an app's `listen` names comes from every session, a namespaced one
 * (the app's own when `listen` is absent) only from sessions `installed` says have the app. */
export function appStream(installed: (session: string) => Promise<ReadonlySet<string>>, trustOf?: (session: string) => Promise<TrustLevel>) {
  const listeners = new Set<Listener>();
  const heard = (l: Listener, type: string) => (l.listen ? l.listen.some((p) => matchesEventPattern(p, type)) : type.startsWith(`${l.name}.`));
  const deliver = (session: string, event: LoopEvent, apps?: ReadonlySet<string>, extension?: boolean) => {
    for (const l of listeners) {
      if (!heard(l, event.type) || (extension && !apps?.has(l.name))) continue;
      try {
        l.on(session, event);
      } catch (err) {
        console.error(`app ${l.name}: listener failed on ${event.type}:`, err);
      }
    }
  };
  return {
    subscriber: (name: string, listen?: readonly string[]): AppContext['subscribe'] => (on) => {
      const l = { name, listen, on };
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    // Only trusted in-process mounted extensions receive AppContext.emit; public sessions cannot reach private apps via appsGateway (403).
    emit(event: DomainEvent) {
      const loopEvent: LoopEvent = { seq: 0, id: event.id, at: event.at ?? Date.now(), type: event.type, ...(event.trust && { trust: event.trust }), data: event.data };
      deliver(event.session ?? '', loopEvent);
    },
    async publish(session: string, events: ReadonlyArray<LoopEvent & { extension?: true }>) {
      let apps: ReadonlySet<string> | undefined;
      const sessionTrust = trustOf && session ? await trustOf(session) : undefined;
      for (const { extension, ...event } of events) {
        if (extension) apps ??= await installed(session);
        const trust = minTrust(event.trust, sessionTrust);
        deliver(session, { ...event, ...(trust && { trust }) } as LoopEvent, apps, extension);
      }
    },
  };
}

/** Builds the shared in-process distributor fetch, peer fetch, and cross-app trigger action invoker over a live `apps` map. */
export function createAppBridge(apps: Record<string, App>, distributor: (req: IncomingMessage, res: ServerResponse) => unknown) {
  const peerFetch = (name: string): typeof fetch => (input, init) =>
    apps[name] ? inProcessFetch((req, res) => apps[name].handle(req, res))(input, init) : Promise.resolve(new Response('{"error":"no such app"}', { status: 404 }));
  const fetch = inProcessFetch(distributor);
  const invokeAction: AppContext['invokeAction'] = async (action, params, ctx) => {
    const dot = action.indexOf('.');
    const appName = dot > 0 ? action.slice(0, dot) : '';
    const actionName = dot > 0 ? action.slice(dot + 1) : '';
    const target = appName && Object.hasOwn(apps, appName) ? apps[appName] : undefined;
    if (!target?.invokeAction || !actionName) return { ok: false, status: 404, detail: `no such trigger action: ${action}` };
    return target.invokeAction(actionName, params, ctx);
  };
  return { fetch, peerFetch, invokeAction };
}

/** Builds the app of every extension the deployment file lists; an unlisted extension is not mounted, and a listed name nothing mounts is refused. Apps reach the distributor and each other through in-process fetches, resolved when called. */
export async function mountApps(deployment: DeploymentFile, manifests: ExtensionManifest[], o: { distributorUrl: string; distributor: (req: IncomingMessage, res: ServerResponse) => unknown; env?: NodeJS.ProcessEnv; stream?: ReturnType<typeof appStream> }): Promise<Record<string, App>> {
  const env = o.env ?? process.env;
  const apps: Record<string, App> = {};
  const { fetch, peerFetch, invokeAction } = createAppBridge(apps, o.distributor);
  const stream = o.stream ?? appStream(async () => new Set());
  const names = Object.keys(deployment.extensions ?? {});
  for (const name of names) {
    const manifest = manifests.find((m) => m.name === name);
    if (!manifest?.app) throw new Error(`extensions.${name}: no extension named ${name} mounts an app`);
    const missing = (manifest.peers ?? []).filter((p) => !(p in (deployment.extensions ?? {})));
    if (missing.length) throw new Error(`extensions.${name}: needs ${missing.join(', ')} listed too, which it calls`);
  }
  const graph = resolvePluginGraph(manifests, names);
  const hardProblems = graph.problems.filter((p) => p.includes('cycle') || p.includes('requires'));
  if (hardProblems.length) throw new Error(hardProblems[0]!);
  for (const name of graph.loadOrder) {
    const entry = deployment.extensions![name]!;
    const manifest = manifests.find((m) => m.name === name)!;
    const app = await manifest.app!({ settings: entry.settings, dbPath: extensionDbPath(deployment, name, env), distributorUrl: o.distributorUrl, fetch, peerFetch, deployment, env, subscribe: stream.subscriber(name, manifest.listen), emit: (ev) => stream.emit(ev), invokeAction, manifests });
    apps[name] = Object.assign(app, { pages: manifest.pages });
  }
  return apps;
}
