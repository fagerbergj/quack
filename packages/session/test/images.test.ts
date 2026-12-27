import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { tempDirs } from '@quack/sdk/testing';
import { MAX_IMAGES, parseImages } from '../src/images.ts';
import { fauxSession, openLive } from './helpers.ts';
import { nextFrame, runEnded } from './ws-helpers.ts';

const dirs = tempDirs();
after(() => dirs.cleanup());

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const image = { type: 'image' as const, data: PIXEL, mimeType: 'image/png' };
const open = (sees: boolean) => fauxSession({ dir: dirs.make('quack-images-'), model: { id: 'agent', input: sees ? ['text', 'image'] : ['text'] } });

test('an image reaches a vision model as image content', async () => {
  const { faux, session } = await open(true);
  faux.setResponses([(ctx) => {
    const content = (ctx.messages.find((m) => m.role === 'user' && Array.isArray(m.content)) as { content: Array<{ type: string }> }).content;
    return fauxAssistantMessage(content.map((b) => b.type).join(','));
  }]);
  const result = await session.submit('what is this?', 'v1', true, undefined, [image]);
  assert.equal(result.status === 'done' && result.answer, 'text,image');
  await session.close();
});

test('a text-only model rejects the message', async () => {
  const { session } = await open(false);
  await assert.rejects(session.submit('hi', 'v3', false, undefined, [image]), /cannot see images/);
  await session.close();
});

test('the count and size caps are enforced', () => {
  assert.match(parseImages(Array(MAX_IMAGES + 1).fill(image)) as string, /at most 4 images/);
  assert.match(parseImages([{ ...image, data: 'A'.repeat(3 * 1024 * 1024 + 1) }]) as string, /over 3 MB/);
  assert.match(parseImages([{ data: 'x', mimeType: 'image/gif' }]) as string, /png, jpeg/);
  assert.equal((parseImages([image]) as unknown[]).length, 1);
});

test('the socket takes images with an input, and answers a message with too many by an error frame', async () => {
  const live = await openLive({ dir: dirs.make('quack-images-'), model: { id: 'agent', input: ['text', 'image'] }, responses: [fauxAssistantMessage('seen')] });
  try {
    await nextFrame(live.ws, (f) => f.type === 'view');
    const bad = nextFrame(live.ws, (f) => f.type === 'error');
    live.ws.send(JSON.stringify({ type: 'input', requestId: 'r-bad', input: 'x', images: Array(MAX_IMAGES + 1).fill(image) }));
    const failed = await bad;
    assert.match(failed.error, /at most 4 images/);
    assert.equal(failed.requestId, 'r-bad');
    const ended = nextFrame(live.ws, runEnded());
    const accepted = nextFrame(live.ws, (f) => f.type === 'accepted');
    live.ws.send(JSON.stringify({ type: 'input', requestId: 'r-ok', input: '', images: [image] }));
    assert.equal((await accepted).requestId, 'r-ok');
    assert.match(JSON.stringify((await ended).items), /seen/);
  } finally {
    await live.stop();
  }
});
