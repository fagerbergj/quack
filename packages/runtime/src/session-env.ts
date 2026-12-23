import { readFileSync } from 'node:fs';
import type { DeploymentFile } from '@quack/sdk';
import { declaredEnv, deploymentEnv, parseDeployment, providerEnv, shellEnv } from '@quack/session';
import { catalog, deploymentExtensions } from './catalog.ts';

/** What a session process inherits from the host: toolchain basics, its model keys, and what its agent's extensions declare. */
export function sessionEnv(agentPath: string | undefined, source: NodeJS.ProcessEnv = process.env, deployment?: DeploymentFile): NodeJS.ProcessEnv {
  const rawConfig = deployment ?? (source.QUACK_CONFIG ? (JSON.parse(readFileSync(source.QUACK_CONFIG, 'utf8')) as DeploymentFile) : undefined);
  const config = rawConfig && Object.keys(rawConfig.providers ?? {}).length ? parseDeployment(rawConfig) : undefined;
  const extensions = agentPath ? (JSON.parse(readFileSync(agentPath, 'utf8')).extensions ?? {}) : {};
  const names = [...(config ? providerEnv(config) : []), ...declaredEnv(extensions, catalog), ...deploymentEnv(deploymentExtensions)];
  return { ...shellEnv(source, names), ...(source.QUACK_CONFIG && { QUACK_CONFIG: source.QUACK_CONFIG }) };
}
