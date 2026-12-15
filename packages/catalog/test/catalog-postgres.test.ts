import { after, afterEach } from 'node:test';
import pg from 'pg';
import { postgresCatalog } from '../src/index.ts';
import { around, conformance, tempDir } from './conformance.ts';

const url = process.env.QUACK_TEST_DATABASE_URL;
const admin = url ? new pg.Pool({ connectionString: url, max: 1 }) : undefined;
const schemas: string[] = [];
const perTest: Array<() => Promise<unknown>> = [];
const cleanups: Array<() => Promise<unknown>> = [];
let seq = 0;

afterEach(async () => { for (const c of perTest.splice(0).reverse()) await c(); });
after(async () => {
  for (const c of perTest.splice(0).reverse()) await c();
  if (admin) {
    try {
      if (schemas.length) await admin.query(`drop schema if exists ${schemas.join(', ')} cascade`);
    } finally {
      await admin.end();
    }
  }
  for (const c of cleanups.reverse()) await c();
});

// Each test gets its own schema in the throwaway database, sharing one admin pool for schema lifecycle.
conformance('postgres', async () => {
  const schema = `catalog_${++seq}_${Math.random().toString(36).slice(2, 8)}`;
  await admin!.query(`create schema ${schema}`);
  schemas.push(schema);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const store = postgresCatalog(pool, { currency: 'USD' });
  perTest.push(() => store.close());
  return around(store, await tempDir(cleanups));
}, !url && 'QUACK_TEST_DATABASE_URL is not set');
