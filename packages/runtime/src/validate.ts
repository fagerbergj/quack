import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { agentSpec, bundleProblems, declaredEnv, deploymentEnv, loadAgent, parseDefinition, parseDeployment, resolveDeployment, type DeploymentConfig } from '@quack/session';
import { expandProfiles, primeSessionEndpoint, resolveWorkflowBundle, workflowBundles, type ExtensionManifest, type WorkflowBundle } from '@quack/sdk';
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

type RepoDef = { path: string; name: string; def: Record<string, unknown> & { aliases?: string[] } };

async function checkSynthesized(bundle: WorkflowBundle, deployment: DeploymentConfig) {
  const bad = bundleProblems(bundle.definition);
  if (bad.length) throw new Error(`breaks the agent bundle contract:\n- ${bad.join('\n- ')}`);
  const extensions = (bundle.definition.extensions as Record<string, unknown>) ?? {};
  for (const name of declaredEnv(extensions, catalog)) process.env[name] ??= 'placeholder';
  await agentSpec(parseDefinition(bundle.definition, deployment, catalog), catalog, deploymentExtensions);
}

function readRepoProfiles(repoDefs: readonly RepoDef[]): WorkflowBundle[] {
  return repoDefs.flatMap((r) => {
    if (bundleProblems(r.def).length) return [];
    const promptPath = typeof r.def.prompt === 'string' ? join(dirname(r.path), r.def.prompt) : undefined;
    const basePrompt = promptPath && existsSync(promptPath) ? readFileSync(promptPath, 'utf8') : '';
    return expandProfiles(r.def, basePrompt);
  });
}

function duplicateTargetFailures(repoDefs: readonly RepoDef[], profiles: readonly WorkflowBundle[], wfs: readonly WorkflowBundle[]): string[] {
  const owners = new Map<string, string>();
  const failures: string[] = [];
  const claim = (id: string, owner: string) => {
    const existing = owners.get(id);
    if (existing) failures.push(`duplicate target "${id}" claimed by both ${existing} and ${owner}`);
    else owners.set(id, owner);
  };
  for (const r of repoDefs) {
    if (bundleProblems(r.def).length) continue;
    claim(r.name, `agent:${r.name}`);
    for (const a of r.def.aliases ?? []) claim(a, `agent:${r.name}`);
  }
  for (const p of profiles) {
    claim(p.name, `profile:${p.name}`);
    for (const a of p.aliases ?? []) claim(a, `profile:${p.name}`);
  }
  for (const w of wfs) {
    claim(w.name, `workflow:${w.name}`);
    for (const a of w.aliases ?? []) claim(a, `workflow:${w.name}`);
  }
  return failures;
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

async function checkBundlePath(path: string, isRepo: boolean, repoDefs: RepoDef[], synthesized: readonly WorkflowBundle[], deployment: DeploymentConfig) {
  // Factories throw on unset service env; a placeholder lets them build without contacting anything.
  const def = JSON.parse(readFileSync(path, 'utf8'));
  // Only repo bundles meet the strict contract; a session's pinned copy is history and loads through the shims.
  const bad = isRepo ? bundleProblems(def) : [];
  if (bad.length) throw new Error(`breaks the agent bundle contract:\n- ${bad.join('\n- ')}`);
  for (const name of declaredEnv(def.extensions ?? {}, catalog)) process.env[name] ??= 'placeholder';
  // A session runs on its agent's current bundle (including aliases, profiles, and contributed workflows) for model and judge, so that is what is checked.
  const current = isRepo
    ? undefined
    : (repoDefs.find((r) => r.name === def.name) ?? repoDefs.find((r) => r.def.aliases?.includes(def.name)))?.def
      ?? resolveWorkflowBundle(synthesized, def.name)?.definition;
  await loadAgent(path, deployment, catalog, deploymentExtensions, current);
}

/** Loads every bundle under agentsDir, its profiles, every contributed workflow spec, and every session's pinned agent-def/agent.json under dataDir the way main.ts does. */
export async function validate(opts: { config: string; agentsDir: string; dataDir: string; fetch?: typeof fetch; workflows?: readonly WorkflowBundle[] }): Promise<Validation> {
  // Models are listed from the providers; a provider that cannot be reached falls back to its hand-written entries.
  const deployment = await resolveDeployment(parseDeployment(JSON.parse(readFileSync(opts.config, 'utf8'))), opts.fetch);
  const settingsProblems = extensionProblems(deployment.extensions);
  if (settingsProblems.length) throw new Error(`invalid deployment config:\n- ${settingsProblems.join('\n- ')}`);
  const repo = subdirs(opts.agentsDir).map((d) => join(d, 'agent.json'));
  const repoDefs: RepoDef[] = repo.filter(existsSync).flatMap((p) => {
    try { return [{ path: p, name: basename(dirname(p)), def: JSON.parse(readFileSync(p, 'utf8')) as RepoDef['def'] }]; }
    catch { return []; }
  });
  const wfs = opts.workflows ?? workflowBundles(manifests);
  const profiles = readRepoProfiles(repoDefs);
  const paths = [...repo, ...subdirs(opts.dataDir).map((d) => join(d, 'agent-def', 'agent.json'))].filter(existsSync);
  const result: Validation = { loaded: 0, failures: [] };
  for (const name of deploymentEnv(deploymentExtensions)) process.env[name] ??= 'placeholder';
  // Extensions reach their apps through the endpoint a launch primes; a placeholder one is never called here.
  primeSessionEndpoint({ url: 'http://placeholder', token: 'placeholder' });
  await checkSynthesizedList(wfs, 'workflow', deployment, result);
  await checkSynthesizedList(profiles, 'profile', deployment, result);
  result.failures.push(...duplicateTargetFailures(repoDefs, profiles, wfs));
  const synthesized = [...profiles, ...wfs];
  for (const path of paths) {
    try {
      await checkBundlePath(path, repo.includes(path), repoDefs, synthesized, deployment);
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
