import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { ROOT_CONVERSATION_ID, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { MAX_STORED_SOURCE_CHARS, recordFetchedSource, sourcePath, SourcesDoc, type SourceRecord } from '../src/index.ts';

function makeFakeApi(nowStart = 1_000) {
  let tick = nowStart;
  const files = new Map<string, string>();
  const doc: { sources: SourceRecord[]; found?: Array<{ url: string; at: number }> } = { sources: [], found: [] };
  const api = {
    now: () => (tick += 10),
    env: {
      writeFile: async (path: string, content: string) => {
        files.set(path, content);
        return { ok: true as const };
      },
      readTextFile: async (path: string) => {
        const value = files.get(path);
        return value !== undefined ? { ok: true as const, value } : { ok: false as const, error: 'missing' };
      },
    },
    commit: async <T>(fn: (tx: { doc: (def: unknown, id: string) => Promise<typeof doc> }) => Promise<T>) =>
      fn({
        doc: async (def, id) => {
          assert.equal(def, SourcesDoc);
          assert.equal(id, ROOT_CONVERSATION_ID);
          return doc;
        },
      }),
  };
  return { api: api as unknown as ToolExecutionApi, files, doc };
}

test('recordFetchedSource assigns sequential ids, persists text to sources/<hash>.txt, and formats truncation hints', async () => {
  const { api, files, doc } = makeFakeApi();

  const first = await recordFetchedSource(api, ctx, {
    url: 'https://example.com/final',
    asked: 'https://example.com/start',
    text: 'Hello world',
  });
  assert.equal(first.id, 's1');
  assert.equal(first.record.url, 'https://example.com/final');
  assert.equal(first.record.asked, 'https://example.com/start');
  assert.equal(first.formatted, '[s1] https://example.com/final\n\nHello world');
  assert.equal(files.get(sourcePath(first.record.hash)), 'Hello world');

  const second = await recordFetchedSource(api, ctx, {
    url: 'https://example.com/long',
    asked: 'https://example.com/long',
    text: 'abcdefghij',
    maxChars: 4,
  });
  assert.equal(second.id, 's2');
  assert.equal(second.record.asked, undefined);
  assert.equal(
    second.formatted,
    '[s2] https://example.com/long\n\nabcd\n… cut at 4 of 10 characters; read the rest with read_source id "s2" offset 4',
  );
  assert.equal(files.get(sourcePath(second.record.hash)), 'abcdefghij');
  assert.equal(doc.sources.length, 2);

  const huge = 'z'.repeat(MAX_STORED_SOURCE_CHARS + 50);
  const third = await recordFetchedSource(api, ctx, {
    url: 'https://example.com/huge',
    text: huge,
    maxChars: 10,
  });
  assert.equal(third.id, 's3');
  assert.equal(files.get(sourcePath(third.record.hash))?.length, MAX_STORED_SOURCE_CHARS);
  assert.match(third.formatted, new RegExp(`only the first ${MAX_STORED_SOURCE_CHARS} are kept`));
});

test('recordFetchedSource ignores writeFile failures and still records the source', async () => {
  const { api, doc } = makeFakeApi();
  api.env!.writeFile = async () => {
    throw new Error('disk full');
  };
  const res = await recordFetchedSource(api, ctx, {
    url: 'https://example.com/resilient',
    text: 'Keep going',
  });
  assert.equal(res.id, 's1');
  assert.equal(res.formatted, '[s1] https://example.com/resilient\n\nKeep going');
  assert.equal(doc.sources.length, 1);
});
