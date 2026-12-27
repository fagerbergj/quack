import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { tempDirs } from '@quack/sdk/testing';
import { takeLaunchEndpoint } from '../src/index.ts';

const dirs = tempDirs();
const dir = dirs.make('quack-launch-');
after(() => dirs.cleanup());

test('the launch endpoint is the listener URL and the token file, which is removed once read', async () => {
  const file = join(dir, 'listener-token');
  await writeFile(file, 'tok\n', { mode: 0o600 });
  assert.deepEqual(await takeLaunchEndpoint({ QUACK_SESSION_LISTENER_URL: 'http://d', QUACK_LAUNCH_TOKEN_FILE: file }), { url: 'http://d', token: 'tok' });
  assert.deepEqual(await readdir(dir), []);
});

test('no pair is a session without a publisher; half a pair or an empty file fails the boot', async () => {
  assert.equal(await takeLaunchEndpoint({}), undefined);
  await assert.rejects(takeLaunchEndpoint({ QUACK_SESSION_LISTENER_URL: 'http://d' }), /set together or not at all/);
  await writeFile(join(dir, 'empty'), '');
  await assert.rejects(takeLaunchEndpoint({ QUACK_SESSION_LISTENER_URL: 'http://d', QUACK_LAUNCH_TOKEN_FILE: join(dir, 'empty') }), /holds no token/);
});
