import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { tempDirs } from '@quack/sdk/testing';
import { fauxSession, serveSession } from './helpers.ts';
import { nextFrame, type WsFrame } from './ws-helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

test('the first view holds the newest window and an earlier request pages the rest, so no entry is lost', async () => {
  const { session } = await fauxSession({ dir: dirs.make('quack-live-window-') });
  await session.root.commit(async (tx) => {
    for (let i = 1; i <= 120; i++) await tx.appendEntry(session.root.id, { kind: 'pi.user', model: [{ role: 'user', content: `n${i}`, timestamp: i }] } as never);
  }, BACKGROUND_CONTEXT);
  const srv = await serveSession(session);
  const ws = srv.openWs();

  const first = await nextFrame(ws, (f) => f.type === 'view');
  const texts = (frame: WsFrame): string[] => frame.items.flatMap((i) => (i.kind === 'entry' && i.entry ? [i.entry.model[0].content] : []));
  assert.equal(first.items[0].kind, 'earlier');
  assert.equal(texts(first).at(-1), 'n120');
  assert.ok(texts(first).length <= 100);

  const paged = nextFrame(ws, (f) => f.type === 'view' && f.items !== undefined && texts(f).length > texts(first).length);
  ws.send(JSON.stringify({ type: 'earlier' }));
  const more = texts(await paged);
  assert.equal(more.at(-1), 'n120');
  assert.ok(more.length > texts(first).length);

  ws.close();
  await srv.stop();
  await session.close();
});
