import type { ExtensionManifest, ProxiedService } from '@quack/sdk';
import type { CredentialBroker } from './credentials.ts';
export { proxyProviders } from './proxy-providers.ts';

type Proxy = { broker: CredentialBroker; distributorUrl: string; token: string };
const route = (p: Proxy, name: string) => `${p.distributorUrl}/proxy/${name}`;
// Two manifests naming the same proxied service would both map to one /proxy/<name> route; refuse the deployment.
export const assertServiceNames = (services: readonly ProxiedService[]) => {
  const dup = services.find((s, i) => services.findIndex((t) => t.name === s.name) !== i);
  if (dup) throw new Error(`proxied service ${dup.name} is declared by two extensions`);
  return services;
};
export const servicesFromManifests = (manifests: readonly ExtensionManifest[]) =>
  assertServiceNames(manifests.flatMap((m) => m.proxiedServices ?? []));

let cachedDefaultServices: Promise<readonly ProxiedService[]> | undefined;
/** Lazy-loads proxied services declared by built-in manifests without pulling @quack/runtime/catalog at module import. */
export function loadDefaultServices(): Promise<readonly ProxiedService[]> {
  if (!cachedDefaultServices) {
    cachedDefaultServices = import('@quack/runtime/catalog')
      .then((m) => servicesFromManifests(m.manifests))
      .catch((err) => { cachedDefaultServices = undefined; throw err; });
  }
  return cachedDefaultServices;
}

/** Services that take an API key: the session gets the broker route and its launch token in the slots its client reads; the real key is added server-side. Callers supply `services` explicitly (e.g. via `servicesFromManifests` or `loadDefaultServices`). */
export function proxyKeyedServices(inherited: NodeJS.ProcessEnv, p: Proxy, services: readonly ProxiedService[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const s of services) {
    const url = inherited[s.urlEnv] ?? s.defaultUrl;
    const secret = inherited[s.secretEnv];
    if (!url || !secret) continue;
    if ('auth' in s) {
      const user = inherited[s.userEnv];
      if (!user) continue;
      p.broker.register(s.name, url, { authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` });
      // The public key is not secret, but the real one stays server-side with its pair.
      Object.assign(env, { [s.urlEnv]: route(p, s.name), [s.userEnv]: s.userPlaceholder, [s.secretEnv]: p.token });
    } else {
      p.broker.register(s.name, url, { [s.header]: secret });
      Object.assign(env, { [s.urlEnv]: route(p, s.name), [s.secretEnv]: p.token });
    }
  }
  return env;
}
