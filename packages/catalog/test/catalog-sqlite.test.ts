import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { parseQuery, sqliteCatalog } from '../src/index.ts';
import { compileWhere } from '../src/compile.ts';
import { around, conformance, tempDir } from './conformance.ts';

const cleanups: Array<() => Promise<unknown>> = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });

conformance('sqlite', async () => {
  const dir = await tempDir(cleanups);
  const store = sqliteCatalog(join(dir, 'catalog.sqlite'), { currency: 'USD' });
  cleanups.push(() => store.close());
  return around(store, dir);
});

test('positive catalog queries seek SQLite indexes and FTS5 rowids rather than scanning tables', async () => {
  const dir = await tempDir(cleanups);
  const file = join(dir, 'plan.sqlite');
  const store = sqliteCatalog(file, { currency: 'USD' });
  await store.migrate();
  await store.close();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const dialect = {
      FALSE: '0',
      regex: (expr: string) => `${expr} regexp ?`,
      fts: (table: string, alias: string, q: { tokens: string[]; prefix: boolean }) => ({
        sql: `${alias}.rowid in (select rowid from catalog_${table}_fts where catalog_${table}_fts match ?)`,
        params: [`"${q.tokens.join(' ')}"${q.prefix ? ' *' : ''}`],
      }),
    };
    const plan = (table: 'sessions' | 'asks', alias: string, q: string) => {
      const w = compileWhere(dialect, table, alias, parseQuery(table, q));
      return (db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM catalog_${table} ${alias} WHERE ${w.sql}`).all(...(w.params as string[])) as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join('\n');
    };
    assert.match(plan('asks', 'a', 'state:pending'), /SEARCH a USING (COVERING )?INDEX catalog_asks_state/);
    assert.match(plan('asks', 'a', 'session:s1'), /SEARCH a USING (COVERING )?INDEX sqlite_autoindex_catalog_asks_1/);
    assert.match(plan('sessions', 's', 'agent:coder'), /SEARCH s USING (COVERING )?INDEX catalog_sessions_agent_activity/);
    assert.match(plan('sessions', 's', 'pinned:true'), /SEARCH s USING (COVERING )?INDEX catalog_sessions_pinned_group/);
    assert.match(plan('sessions', 's', 'ticket.ref:"github.issue:acme/app#1"'), /SEARCH s USING (COVERING )?INDEX catalog_sessions_ticket_ref/);
    assert.match(plan('sessions', 's', 'label:quack'), /SEARCH catalog_session_labels USING (COVERING )?INDEX catalog_session_labels_path/);
    assert.match(plan('sessions', 's', 'refactor'), /SEARCH s USING INTEGER PRIMARY KEY/);
  } finally {
    db.close();
  }
});
