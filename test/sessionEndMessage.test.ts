import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { CommandRouter } from '../src/bot/commandRouter.ts';
import type { MessagePayload } from '../src/types/core.ts';

type Sent = { channelId: string; payload: MessagePayload };
type Edit = { channelId: string; messageId: string; payload: MessagePayload };

function createRouter(sessions: EventEmitter, sent: Sent[], edits: Edit[]) {
  Object.assign(sessions, { get: () => null });
  return new CommandRouter({
    config: {
      prefix: '!',
      enableEmbeds: true,
      commandRateLimitEnabled: false,
      commandUserWindowMs: 10_000,
      commandUserMax: 10,
      commandGuildWindowMs: 10_000,
      commandGuildMax: 100,
      commandRateLimitBypass: [],
      sessionIdleMs: 300_000,
      nowPlayingCardEnabled: false,
    },
    rest: {
      async sendTyping() {},
      async sendMessage(channelId: string, payload: MessagePayload) {
        sent.push({ channelId, payload });
        return { id: `sent-${sent.length}` };
      },
      async editMessage(channelId: string, messageId: string, payload: MessagePayload) {
        edits.push({ channelId, messageId, payload });
        return { id: messageId };
      },
    },
    gateway: { on() {}, off() {} },
    sessions: sessions as unknown as ConstructorParameters<typeof CommandRouter>[0]['sessions'],
    guildConfigs: null,
    voiceStateStore: { countUsersInChannel() { return 1; } },
    lyrics: null,
    library: null,
    permissionService: null,
    botUserId: 'bot-1',
    startedAt: Date.now(),
  } as unknown as ConstructorParameters<typeof CommandRouter>[0]);
}

function stop(router: CommandRouter) {
  if (router.weeklySweepHandle) clearInterval(router.weeklySweepHandle);
  if (router.ephemeralCleanupHandle) clearInterval(router.ephemeralCleanupHandle);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const session = {
  sessionId: 'session-1',
  guildId: 'guild-1',
  textChannelId: 'text-1',
  connection: { channelId: 'voice-1' },
  settings: {},
  player: { playing: false, currentTrack: null, pendingTracks: [] },
};

async function playThenEnd(router: CommandRouter, sessions: EventEmitter, between?: () => Promise<void>) {
  sessions.emit('trackStart', { session, track: { title: 'Song', duration: '3:00', url: 'https://example.com/a' } });
  await settle();
  await router.handleMessage({ id: 'sent-1', channel_id: 'text-1', guild_id: 'guild-1', content: '', author: { id: 'bot-1', bot: true } } as never);
  if (between) await between();
  sessions.emit('queueEmpty', { session });
  await settle();
  sessions.emit('destroyed', { session, reason: 'idle_timeout' });
  await settle();
}

test('queue end and session close edit the now playing message while it is the latest one', async () => {
  const sessions = new EventEmitter();
  const sent: Sent[] = [];
  const edits: Edit[] = [];
  const router = createRouter(sessions, sent, edits);
  try {
    await playThenEnd(router, sessions);
  } finally {
    stop(router);
  }

  assert.equal(sent.length, 1);
  assert.equal(edits.length, 2);
  assert.ok(edits.every((entry) => entry.messageId === 'sent-1'));
  const queueEnd = edits[0]?.payload.embeds?.[0];
  const closed = edits[1]?.payload.embeds?.[0];
  assert.equal(queueEnd?.title, 'Last played');
  assert.match(String(queueEnd?.description), /Song/);
  assert.match(String(queueEnd?.description), /Queue is empty/);
  assert.match(String(closed?.description), /inactivity/);
  assert.doesNotMatch(String(closed?.description), /Queue is empty/);
  assert.equal(router.channelLastMessageIds.size, 0);
});

test('queue end and session close are posted when someone wrote after the now playing message', async () => {
  const sessions = new EventEmitter();
  const sent: Sent[] = [];
  const edits: Edit[] = [];
  const router = createRouter(sessions, sent, edits);
  try {
    await playThenEnd(router, sessions, async () => {
      await router.handleMessage({ id: 'user-msg', channel_id: 'text-1', guild_id: 'guild-1', content: 'nice song', author: { id: 'user-1' } } as never);
    });
  } finally {
    stop(router);
  }

  assert.equal(edits.length, 0);
  assert.equal(sent.length, 3);
  assert.match(JSON.stringify(sent[1]?.payload), /Queue is empty/);
  assert.match(JSON.stringify(sent[2]?.payload), /inactivity/);
});
