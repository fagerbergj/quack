// Usage: QUACK_DATA_DIR=... [QUACK_CONFIG=deployment.json] node packages/distributor/src/catalog-rebuild.ts   (stop the distributor first: a log has one owner)
// The first-boot backfill marks itself done even when single sessions fail to rebuild (each is logged); this tool recovers them.
import { readDeploymentFile, type DeploymentFile } from '@quack/sdk';
import { catalogStore, openCatalog } from '@quack/catalog';
import { loadManifests } from '@quack/runtime/catalog';
import { parseDeployment, priceOf, type DeploymentConfig } from '@quack/session';
import { rebuildCatalog } from './catalog-sync.ts';
import { openConfigStore } from './config-store.ts';

async function loadDeployment(dataDir: string): Promise<DeploymentFile> {
  if (process.env.QUACK_CONFIG) return readDeploymentFile();
  const store = openConfigStore({ dataDir, manifests: await loadManifests(), env: process.env });
  try {
    return store.toDeploymentFile();
  } finally {
    store.close();
  }
}

const dataDir = process.env.QUACK_DATA_DIR;
if (!dataDir) throw new Error('QUACK_DATA_DIR is required');
const deployment = await loadDeployment(dataDir);
const parsed = Object.keys(deployment.providers ?? {}).length ? parseDeployment(deployment) : ({ providers: {} } as DeploymentConfig);
const catalog = openCatalog({ dataDir, store: catalogStore(deployment) });
try {
  await catalog.ensure();
  console.log(`rebuilt ${await rebuildCatalog(catalog, dataDir, priceOf(parsed))} sessions`);
} finally {
  await catalog.close();
}
