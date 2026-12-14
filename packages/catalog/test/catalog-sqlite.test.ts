import { join } from 'node:path';
import { after } from 'node:test';
import { sqliteCatalog } from '../src/index.ts';
import { around, conformance, tempDir } from './conformance.ts';

const cleanups: Array<() => Promise<unknown>> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

conformance('sqlite', async () => {
  const dir = await tempDir(cleanups);
  const store = sqliteCatalog(join(dir, 'catalog.sqlite'), { currency: 'USD' });
  cleanups.push(() => store.close());
  return around(store, dir);
});
