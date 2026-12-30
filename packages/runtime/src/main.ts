import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { agentSpec, buildModels, CURRENT_AGENT_FILE, decisionModelOf, parseDefinition, providersNeedingDiscovery, readModelChoice, readPermissionsMode, withCurrentExtensions, createSessionServer, exitOnStop, listenReporting, declaredEnv, deploymentEnv, openSession, outageHoursOf, priceOf, resolveDeployment, parseDeployment, LAUNCH_ENV, sessionFacts, startLifecycleSender, takeLaunchEndpoint, takeLaunchToken } from '@quack/session';
import { createAutoApprover, modelResolver, primeSessionEndpoint, registerAutoApprover } from '@quack/sdk';
import { buildCatalog, loadManifestsFor, neededExtensionNames } from './loader.ts';

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
}

function readJson(path: string) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`reading ${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}
// Taken first, before a resumed run can start a shell; extensions reach their apps through the primed endpoint as the agent loads.
const token = await takeLaunchToken();
const launch = await takeLaunchEndpoint();
primeSessionEndpoint(launch);
const config = parseDeployment(readJson(env('QUACK_CONFIG')));
const currentPath = join(env('QUACK_SESSION_DIR'), CURRENT_AGENT_FILE);
const current = existsSync(currentPath) ? readJson(currentPath) : undefined;
const agentPath = env('QUACK_AGENT');
const rawAgent = readJson(agentPath);
const needed = neededExtensionNames(rawAgent, current);
const { catalog, deploymentExtensions } = buildCatalog(await loadManifestsFor(needed.names, { workflow: needed.workflow }));
const definition = withCurrentExtensions(rawAgent, current, catalog);
const choice = readModelChoice(env('QUACK_SESSION_DIR'));
// Skip live /models discovery when every referenced model is already explicitly configured in deployment.json.
const toDiscover = providersNeedingDiscovery(definition, config, choice);
const deployment = toDiscover.length ? await resolveDeployment(config, fetch, toDiscover) : config;
const parsed = parseDefinition(rawAgent, deployment, catalog, current, choice);
const instructions = parsed.prompt ? readFileSync(resolve(dirname(agentPath), parsed.prompt), 'utf8') : undefined;
const agent = { ...(await agentSpec(parsed, catalog, deploymentExtensions)), instructions };
const { extensions } = parsed;
const decisionRef = decisionModelOf(extensions);
if (decisionRef) {
  const sessionDir = env('QUACK_SESSION_DIR');
  registerAutoApprover(createAutoApprover({
    resolver: modelResolver(decisionRef.provider, decisionRef.modelId),
    isEnabled: () => readPermissionsMode(sessionDir) === 'auto',
  }));
}

const session = await openSession({ dir: env('QUACK_SESSION_DIR'), models: buildModels(deployment), agent, timeZone: deployment.timeZone, exec: deployment.exec, outageHours: outageHoursOf(deployment), key: env('QUACK_SESSION_KEY') });
// The lifecycle channel feeds the session catalog.
const sender = launch
  ? await startLifecycleSender(session, {
    ...launch, key: env('QUACK_SESSION_KEY'), facts: () => sessionFacts(env('QUACK_SESSION_DIR')), priceOf: priceOf(deployment),
    lastMessage: async () => (await session.messages(8)).filter((m) => m.role === 'assistant').at(-1)?.text, sweep: session.withdrawEnded,
  })
  : undefined;
// Everything above read what it needs; dropping it keeps child processes (tool shells) from inheriting service secrets.
for (const name of [...declaredEnv(extensions, catalog), ...deploymentEnv(deploymentExtensions), ...LAUNCH_ENV]) delete process.env[name];
const server = createSessionServer(session, { token });
// Loopback unless the host says otherwise: a container listens on its own interface, where only its distributor can reach it.
listenReporting(server, Number(env('PORT', '8080')), env('QUACK_SESSION_HOST', '127.0.0.1'));

// A caller cut off mid-invocation re-sends the same requestId to rejoin the run.
exitOnStop(server, async () => {
  await sender?.stop();
  await session.close();
});
