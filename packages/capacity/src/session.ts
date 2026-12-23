import { randomUUID } from 'node:crypto';
import { AgentDoc, defineExtension, GenerationTask, hook, type Extension } from '@earendil-works/pi-durable';
import { appEndpoint, gateGenerations, modelWait, onRunEnded, onWaiting, transientModelError } from '@quack/sdk';
import { CapacityGate, httpClient, type GatedCall } from './gate.ts';

export type CapacityConfig = { serviceUrl?: string; serviceToken?: string; holder?: string };

/** The deployment's gate: installed for every session the runtime primed with a distributor to reach, otherwise nothing. */
export function capacityFromEnv(env: Record<string, string | undefined> = process.env) {
  const app = reachable();
  return capacitySessionExtensions({ serviceUrl: app?.url, serviceToken: app?.token, holder: env.QUACK_SESSION_KEY });
}

// An unprimed endpoint is a session launched without a distributor, which runs ungated.
function reachable() {
  try {
    return appEndpoint('capacity');
  } catch {
    return undefined;
  }
}

/** The session half: a lease on the model endpoint per run, taken before a request and kept until the run ends or waits on a person or a child run. Without a service it installs nothing. */
export function capacitySessionExtensions(config: CapacityConfig, gate?: CapacityGate): Extension[] {
  const holder = config.holder ?? randomUUID();
  if (!gate && !(config.serviceUrl && config.serviceToken)) return [];
  const g = gate ?? new CapacityGate({ ...config, holder, client: httpClient(config.serviceUrl!, config.serviceToken!), setWait: (w) => modelWait.set(w) });
  onWaiting((n) => g.setWaiting(n > 0));
  // Direct completions (the judge, workflow model steps, classifiers) bypass GenerationTask, so they take the same lease.
  gateGenerations({ before: (provider, signal, shared, modelId) => g.begin(modelId ? `${provider}/${modelId}` : provider, signal, shared), after: (call) => g.end(call as GatedCall) });
  // A generation's lease is paired with its task, so calls finishing out of order free their own.
  const calls = new Map<string, GatedCall>();
  // The run's end gives every lease back, the one kept between generations included.
  onRunEnded(() => (calls.clear(), void g.release()));
  return [defineExtension({
    name: 'capacity',
    hooks: [hook(GenerationTask, {
      // The lease is keyed by `provider/modelId`, which the ledger resolves to a per-model limit or falls back to the provider limit.
      async beforeRequest(_request, api, ctx) {
        const model = (await api.snapshot(AgentDoc, api.conversationId, ctx))?.model;
        const endpoint = model?.provider ? (model.modelId ? `${model.provider}/${model.modelId}` : model.provider) : undefined;
        if (!endpoint) return undefined;
        const key = String(api.taskId);
        const stale = calls.get(key);
        if (stale) g.end(stale);
        const call = await g.begin(endpoint, ctx.abortSignal);
        calls.set(key, call);
        // The signal aborts when the invocation ends, also when an abort throws before afterResponse, so the call ends with it.
        const close = () => (calls.get(key) === call && calls.delete(key), g.end(call));
        if (ctx.abortSignal?.aborted) close();
        else ctx.abortSignal?.addEventListener('abort', close, { once: true });
        return undefined;
      },
      afterResponse: (message, api) => {
        const call = calls.get(String(api.taskId));
        calls.delete(String(api.taskId));
        if (call) g.end(call);
        // A failed try sleeps in its backoff, which can last hours on a dead endpoint: the slot goes back and the next try asks again.
        if (transientModelError(message)) void g.idle();
      },
    })],
  })];
}
