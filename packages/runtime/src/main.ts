import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildModels, CURRENT_AGENT_FILE, decisionModelOf, readModelChoice, readPermissionsMode, withCurrentExtensions, createSessionServer, exitOnStop, listenReporting, declaredEnv, deploymentEnv, loadAgent, openSession, outageHoursOf, parseDeployment, priceOf, referencedProviders, resolveDeployment, LAUNCH_ENV, sessionFacts, startLifecycleSender, takeLaunchEndpoint, takeLaunchToken } from '@quack/session';
import { createAutoApprover, modelResolver, primeSessionEndpoint, registerAutoApprover } from '@quack/sdk';
import { catalog, deploymentExtensions } from './catalog.ts';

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
const definition = withCurrentExtensions(readJson(env('QUACK_AGENT')), current, catalog);
const choice = readModelChoice(env('QUACK_SESSION_DIR'));
// Only the providers this agent names are asked for their models, so one that is down cannot slow an agent that never uses it.
const deployment = await resolveDeployment(config, fetch, referencedProviders(definition, config, choice));
const agent = await loadAgent(env('QUACK_AGENT'), deployment, catalog, deploymentExtensions, current, choice);
const { extensions } = definition;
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
