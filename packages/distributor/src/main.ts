import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { workflowBundles, type DeploymentFile } from '@quack/sdk';
import { fileURLToPath } from 'node:url';
import { catalogStore, eventsRoute, openCatalog } from '@quack/catalog';
import { parseDeployment, priceOf, type DeploymentConfig } from '@quack/session';
import { backfillCatalog } from './catalog-sync.ts';
import { createConfigRoutes } from './config-routes.ts';
import { openConfigStore } from './config-store.ts';
import { createDistributor } from './server.ts';
import { openOutbox } from './outbox.ts';
import { artifactLabelFrom, openNotifications } from './notifications.ts';
import { pinnedAgentPath, readSessionTrust } from './process-driver.ts';
import { credentialBroker } from './credentials.ts';
import { sessionDriver } from './session-driver.ts';
import { servicesFromManifests } from './keyed-services.ts';
import { crossSession, declaredApps, loadManifests } from '@quack/runtime/catalog';
import { rubricFrom } from './rubrics.ts';
import { appStream, appsGateway } from './apps.ts';
import { appManifestNames, createExtensionManager } from './extension-manager.ts';
import { build } from './http-utils.ts';
import { sessionModels } from './models.ts';
import { initSentry, sentryRoutes } from './sentry.ts';

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const DRAIN_MS = 20_000;
const runtime = fileURLToPath(new URL('../../runtime/src/main.ts', import.meta.url));
const port = Number(env('PORT', '8080'));
// The listener sessions are given; the public PORT serves the reverse proxy and the tailnet.
const sessionPort = Number(env('QUACK_SESSION_PORT', String(port + 1)));
const dataDir = env('QUACK_DATA_DIR');
const manifests = await loadManifests();
let loadedManifests = () => manifests;
const configStore = openConfigStore({ dataDir, manifests: () => loadedManifests(), env: process.env });
const sentryEnvironment = process.env.QUACK_SENTRY_ENVIRONMENT || 'production';
const sentry = initSentry({
  dsn: process.env.QUACK_SENTRY_DSN || process.env.SENTRY_DSN,
  release: build().commit,
  environment: sentryEnvironment,
  sanitizeError: (msg) => configStore.redactSecrets(msg),
});
const sentryApi = sentryRoutes({
  webDsn: process.env.QUACK_SENTRY_WEB_DSN,
  release: build().commit,
  environment: sentryEnvironment,
});
const toSessionDeployment = (file: DeploymentFile): DeploymentConfig =>
  Object.keys(file.providers ?? {}).length
    ? parseDeployment(file)
    : ({ providers: {}, ...(file.stores && { stores: file.stores }), ...(file.extensions && { extensions: file.extensions }), ...(file.catalog && { catalog: file.catalog }) } as DeploymentConfig);
const deployment = configStore.toDeploymentFile();
// The catalog's store is the one the config store names, otherwise catalog.sqlite in the data dir.
const catalog = openCatalog({ dataDir, store: catalogStore(deployment) });
const broker = credentialBroker();
const parsedDeployment = toSessionDeployment(deployment);
const currentEnv = () => configStore.resolvedEnv(process.env);
const models = sessionModels({ dataDir, deployment: parsedDeployment, getEnv: currentEnv });

// A process that exits, stopped or crashed, is the catalog's stopped; the session cannot report its own end.
const stopped = (key: string) => void catalog.stopped(key).catch((err) => console.error(`catalog: ${key} stop not recorded:`, err.message));
const publicExtensions = new Set(manifests.filter((m) => m.trust === 'public').map((m) => m.name));
let liveDeployment = () => configStore.toDeploymentFile();
const { driver, refuse, listenAddress, ready } = await sessionDriver(process.env, { dataDir, agentsDir: process.env.QUACK_AGENTS_DIR, workflows: workflowBundles(manifests), rubricFor: rubricFrom(manifests), defaultModel: async () => (await models.settings()).defaultModel ?? configStore.getSnapshot(new Set()).general.defaultModel, defaultPermissions: () => models.defaultPermissions(), publicExtensions, runtime, sessionPort, broker, proxiedServices: servicesFromManifests(manifests), getDeployment: () => liveDeployment(), getEnv: currentEnv, onExit: stopped });
// Before any session starts, so each log has one owner while its stream is seeded.
await ready;
const backfilled = await backfillCatalog(catalog, dataDir, priceOf(parsedDeployment));
if (backfilled !== undefined) console.log(`catalog: backfilled ${backfilled} sessions from their logs`);
const pinnedDefinition = (key: string) => readFile(pinnedAgentPath(dataDir, key), 'utf8').then(JSON.parse, () => null);
const granted = async (key: string) => declaredApps(await pinnedDefinition(key), manifests);
const stream = appStream(granted, (key) => readSessionTrust(dataDir, key));
const appDeployment = () => configStore.toDeploymentFile(appManifestNames(extensionsRef?.manifests ?? manifests));
let extensionsRef: Awaited<ReturnType<typeof createExtensionManager>> | undefined;
// The extensions in config.sqlite (plus dynamically loaded/downloaded ones) run in this process in topological dependency order.
const extensions = await createExtensionManager({
  dataDir,
  deployment,
  getDeployment: appDeployment,
  getEnv: currentEnv,
  getExtensionEnv: (name) => configStore.resolvedExtensionEnv(name, process.env),
  sanitizeError: (msg) => configStore.redactSecrets(msg),
  getResolvedExtensionConfig: (name) => {
    const dep = appDeployment();
    const manifest = (extensionsRef?.manifests ?? manifests).find((m) => m.name === name);
    const secrets: Record<string, string | undefined> = {};
    for (const f of manifest?.configSchema ?? []) {
      if (f.kind === 'secret') secrets[f.key] = configStore.resolveSecret(`ext:${name}`, f.key);
    }
    return { settings: (dep.extensions?.[name]?.settings as Record<string, unknown> | undefined) ?? {}, secrets };
  },
  builtinManifests: manifests,
  distributorUrl: 'http://distributor.local',
  distributor: (req, res) => server.serveApp(req, res),
  stream,
});
extensionsRef = extensions;
loadedManifests = () => extensions.manifests;
liveDeployment = () => configStore.toDeploymentFile(extensions.loadedNames());
const configRoutes = createConfigRoutes({
  store: configStore,
  getLoaded: () => extensions.loadedNames(),
  sanitizeError: (msg) => configStore.redactSecrets(msg),
  onGeneralChange: async (g) => {
    await models.setDefaultPermissions(g.defaultPermissions, driver.running());
    await models.setDefault(g.defaultModel ?? null);
  },
  onProviderChange: async (id) => {
    broker.unregisterPrefix(`PROVIDER_${id.replace(/\W/g, '_')}`);
    models.updateDeployment(toSessionDeployment(liveDeployment()));
    if (extensions.loadedNames().has('capacity')) {
      await extensions.reload('capacity').catch((err) => console.error('capacity reload:', err instanceof Error ? err.message : err));
    }
  },
  onExtensionChange: async (name) => {
    const manifest = extensions.manifests.find((m) => m.name === name);
    for (const s of manifest?.proxiedServices ?? []) broker.unregister(s.name);
    await extensions.reload(name);
  },
});
const apps = appsGateway(extensions.apps, broker.sessionOf, granted);
// VAPID keys are made on first boot under the data dir; QUACK_VAPID_PUBLIC_KEY, QUACK_VAPID_PRIVATE_KEY and QUACK_VAPID_SUBJECT override them.
const push = openNotifications({
  dataDir, env: process.env, title: async (key) => (await catalog.getSession(key))?.title,
  artifacts: async (key) => (await catalog.listArtifacts({ session: key, pageSize: 1000 })).rows,
  artifactLabel: artifactLabelFrom(manifests),
});
// QUACK_PROXY_SECRET is the value the reverse proxy sends in x-quack-proxy-secret; without it no identity header is believed.
const sessions = { sessionOf: broker.sessionOf, crossSession: async (key: string) => crossSession(await pinnedDefinition(key), manifests), events: eventsRoute(catalog, async (key, events) => {
  await stream.publish(key, events);
  // Pushes leave after the ack, so a slow push service never holds a session's channel.
  void push.notify(key, events).catch((err) => console.error('push:', err));
}) };
const routes = async (req: IncomingMessage, res: ServerResponse, who?: { kind: string }) =>
  (!!who && ((await configRoutes(req, res, who)) || (await push.routes(req, res)) || (await sentryApi(req, res)) || (await extensions.routes(req, res)))) || (await apps(req, res)) || (await broker.route(req, res));
const server = createDistributor(driver, { refuse, sessions, catalog, models, routes, onError: (err, ctx) => sentry.captureException(err, ctx), outbox: openOutbox(join(dataDir, 'outbox.sqlite')), proxySecret: process.env.QUACK_PROXY_SECRET || undefined, webDir: process.env.QUACK_WEB_DIR }).listen(port);
server.sessions.listen(sessionPort, listenAddress);
// A failed start (an extension finding its agent unpromoted, say) exits so compose restarts it, as the separate service did.
void extensions.startAll().catch(async (err) => {
  console.error('extension failed to start:', err);
  sentry.captureException(err, { phase: 'extensions.startAll' });
  await sentry.flush(2000);
  process.exit(1);
});
const drain = async () => {
  await extensions.stopAll();
  await server.drain();
  configStore.close();
  await sentry.close(2000);
};
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  // Apps stop first so their loops end, then sessions: their logs are durable, so a request cut here is answered after the restart.
  // The deadline beats compose's 30 s stop grace, so a stuck child or an attached viewer cannot hold the exit.
  process.on(signal, () => {
    setTimeout(() => process.exit(1), DRAIN_MS).unref();
    void drain().then(() => server.close(() => process.exit(0)));
  });
}
