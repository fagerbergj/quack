import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentSpec, bundleProblems, declaredEnv, deploymentEnv, loadAgent, parseDefinition, parseDeployment, resolveDeployment, type DeploymentConfig } from '@quack/session';
import { duplicateTargetProblems, loadAgentBundles, primeSessionEndpoint, resolveTargetBundle, workflowBundles, type AgentBundleRecord, type ExtensionManifest, type WorkflowBundle } from '@quack/sdk';
import { catalog, deploymentExtensions, manifests } from './catalog.ts';

export interface Validation { loaded: number; failures: string[] }

const subdirs = (root: string) => (existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(root, d.name)) : []);

/** Each extension's settings against the check its manifest publishes, and each listed name against an extension that mounts an app; the app runs the same settings check at boot. */
export function extensionProblems(extensions: DeploymentConfig['extensions'], list: ExtensionManifest[] = manifests): string[] {
  return Object.entries(extensions ?? {}).flatMap(([name, e]) => {
    const m = list.find((x) => x.name === name);
    if (!m?.app) return [`extensions.${name}: no extension named ${name} mounts an app`];
    return m.settings ? m.settings(e.settings).map((p) => `extensions.${name}.settings: ${p}`) : e.settings && Object.keys(e.settings).length ? [`extensions.${name}.settings: ${name} takes no settings`] : [];
  });
}

async function checkSynthesized(bundle: WorkflowBundle, deployment: DeploymentConfig) {
  const bad = bundleProblems(bundle.definition);
  if (bad.length) throw new Error(`breaks the agent bundle contract:\n- ${bad.join('\n- ')}`);
  const extensions = (bundle.definition.extensions as Record<string, unknown>) ?? {};
  for (const name of declaredEnv(extensions, catalog)) process.env[name] ??= 'placeholder';
  await agentSpec(parseDefinition(bundle.definition, deployment, catalog), catalog, deploymentExtensions);
}

async function checkSynthesizedList(list: readonly WorkflowBundle[], kind: 'workflow' | 'profile', deployment: DeploymentConfig, result: Validation) {
  for (const item of list) {
    try {
      await checkSynthesized(item, deployment);
      result.loaded++;
    } catch (err) {
      result.failures.push(`${kind}:${item.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function checkBundlePath(path: string, isRepo: boolean, bundles: readonly AgentBundleRecord[], wfs: readonly WorkflowBundle[], deployment: DeploymentConfig) {
  // Factories throw on unset service env; a placeholder lets them build without contacting anything.
  const def = JSON.parse(readFileSync(path, 'utf8'));
  // Only repo bundles meet the strict contract; a session's pinned copy is history and loads through the shims.
  const bad = isRepo ? bundleProblems(def) : [];
  if (bad.length) throw new Error(`breaks the agent bundle contract:\n- ${bad.join('\n- ')}`);
  for (const name of declaredEnv(def.extensions ?? {}, catalog)) process.env[name] ??= 'placeholder';
  // A session runs on its agent's current bundle (including aliases, profiles, and contributed workflows) for model and judge, so that is what is checked.
  const resolved = isRepo ? undefined : resolveTargetBundle(bundles, wfs, String(def.name ?? ''));
  const current = resolved ? (resolved.kind === 'agent' ? resolved.bundle.def : resolved.bundle.definition) : undefined;
  await loadAgent(path, deployment, catalog, deploymentExtensions, current);
}

/** Loads every bundle under agentsDir, its profiles, every contributed workflow spec, and every session's pinned agent-def/agent.json under dataDir the way main.ts does. */
export async function validate(opts: { config: string; agentsDir: string; dataDir: string; fetch?: typeof fetch; workflows?: readonly WorkflowBundle[] }): Promise<Validation> {
  // Models are listed from the providers; a provider that cannot be reached falls back to its hand-written entries.
  const deployment = await resolveDeployment(parseDeployment(JSON.parse(readFileSync(opts.config, 'utf8'))), opts.fetch);
  const settingsProblems = extensionProblems(deployment.extensions);
  if (settingsProblems.length) throw new Error(`invalid deployment config:\n- ${settingsProblems.join('\n- ')}`);
  const repo = subdirs(opts.agentsDir).map((d) => join(d, 'agent.json'));
  const bundles = loadAgentBundles(opts.agentsDir, (def) => bundleProblems(def).length === 0);
  const wfs = opts.workflows ?? workflowBundles(manifests);
  const profiles = bundles.flatMap((b) => b.profiles);
  const paths = [...repo, ...subdirs(opts.dataDir).map((d) => join(d, 'agent-def', 'agent.json'))].filter(existsSync);
  const result: Validation = { loaded: 0, failures: [] };
  for (const name of deploymentEnv(deploymentExtensions)) process.env[name] ??= 'placeholder';
  // Extensions reach their apps through the endpoint a launch primes; a placeholder one is never called here.
  primeSessionEndpoint({ url: 'http://placeholder', token: 'placeholder' });
  await checkSynthesizedList(wfs, 'workflow', deployment, result);
  await checkSynthesizedList(profiles, 'profile', deployment, result);
  result.failures.push(...duplicateTargetProblems(bundles, wfs));
  for (const path of paths) {
    try {
      await checkBundlePath(path, repo.includes(path), bundles, wfs, deployment);
      result.loaded++;
    } catch (err) {
      result.failures.push(`${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

if (import.meta.main) {
  const env = (name: string) => process.env[name] ?? (console.error(`${name} is required`), process.exit(2));
  const { loaded, failures } = await validate({ config: env('QUACK_CONFIG'), agentsDir: env('QUACK_AGENTS_DIR'), dataDir: env('QUACK_DATA_DIR') });
  for (const f of failures) console.log(`FAIL ${f.replaceAll('\n', ' ')}`);
  console.log(`${loaded} loaded, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
}
