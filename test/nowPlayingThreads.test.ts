import test from 'node:test';
import assert from 'node:assert/strict';

import { NowPlayingThreads } from '../src/bot/nowPlayingThreads.ts';

function threadRest() {
  const started: Array<{ channelId: string; body: Record<string, unknown> }> = [];
  const archived: string[] = [];
  return {
    started,
    archived,
    async startThread(channelId: string, body: Record<string, unknown>) {
      started.push({ channelId, body });
      return { id: `thread-${started.length}` };
    },
    async modifyThread(threadId: string, body: { archived?: boolean }) {
      if (body.archived) archived.push(threadId);
      return {};
    },
  };
}

test('a session gets one thread that later tracks reuse', async () => {
  const rest = threadRest();
  const threads = new NowPlayingThreads(rest, null, null);

  assert.equal(await threads.target('s1', 'g1', 'text', true, 'Now playing'), 'thread-1');
  assert.equal(await threads.target('s1', 'g1', 'text', true, 'Now playing'), 'thread-1');
  assert.equal(rest.started.length, 1);
  assert.equal(rest.started[0]?.body.type, 11);

  await threads.close('s1');
  assert.deepEqual(rest.archived, ['thread-1']);
  assert.equal(await threads.target('s1', 'g1', 'text', true, 'Now playing'), 'thread-2');
});

test('follow-up notices go to the open thread without starting one', async () => {
  const rest = threadRest();
  const threads = new NowPlayingThreads(rest, null, null);

  assert.equal(threads.current('s1', 'text'), 'text');
  await threads.target('s1', 'g1', 'text', true, 'Now playing');
  assert.equal(threads.current('s1', 'text'), 'thread-1');
  assert.equal(threads.current('s1', 'other'), 'other');
  await threads.close('s1');
  assert.equal(threads.current('s1', 'text'), 'text');
  assert.equal(rest.started.length, 1);
});

test('the text channel is used when the setting is off or threads are not allowed', async () => {
  const rest = threadRest();
  assert.equal(await new NowPlayingThreads(rest, null, null).target('s1', 'g1', 'text', false, 'x'), 'text');

  const denied = new NowPlayingThreads(rest, { canBotStartThreads: async () => false }, null);
  assert.equal(await denied.target('s2', 'g1', 'text', true, 'x'), 'text');
  assert.equal(rest.started.length, 0);
});

test('a failed thread start falls back once and does not retry for the session', async () => {
  let attempts = 0;
  const threads = new NowPlayingThreads({
    async startThread() { attempts += 1; throw new Error('MISSING_PERMISSIONS'); },
  }, null, null);

  assert.equal(await threads.target('s1', 'g1', 'text', true, 'x'), 'text');
  assert.equal(await threads.target('s1', 'g1', 'text', true, 'x'), 'text');
  assert.equal(attempts, 1);
});
