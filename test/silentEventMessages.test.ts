import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { CommandRouter } from '../src/bot/commandRouter.ts';
import { SUPPRESS_NOTIFICATIONS_FLAG } from '../src/bot/messageFormatter.ts';
import type { MessagePayload } from '../src/types/core.ts';

function createRouter(sessions: EventEmitter, sent: MessagePayload[], options: { minimalMode?: boolean } = {}) {
  Object.assign(sessions, { get: () => null });
  const router = new CommandRouter({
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
      async sendMessage(_channelId: string, payload: MessagePayload) {
        sent.push(payload);
        return { id: `message-${sent.length}` };
      },
      async editMessage() {},
    },
    gateway: { on() {}, off() {} },
    sessions: sessions as unknown as ConstructorParameters<typeof CommandRouter>[0]['sessions'],
    guildConfigs: options.minimalMode
      ? { async get() { return { prefix: '!', settings: { minimalMode: true } }; } }
      : null,
    voiceStateStore: { countUsersInChannel() { return 1; } },
    lyrics: null,
    library: null,
    permissionService: null,
    botUserId: 'bot-1',
    startedAt: Date.now(),
  } as unknown as ConstructorParameters<typeof CommandRouter>[0]);
  return router;
}

function stop(router: CommandRouter) {
  if (router.weeklySweepHandle) clearInterval(router.weeklySweepHandle);
  if (router.ephemeralCleanupHandle) clearInterval(router.ephemeralCleanupHandle);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function session(settings: Record<string, unknown> = {}) {
  return {
    sessionId: 'session-1',
    guildId: 'guild-1',
    textChannelId: 'text-1',
    connection: { channelId: 'voice-1' },
    settings,
    player: { playing: false, currentTrack: null, pendingTracks: [] },
  };
}

test('now playing, track errors, queue empty and session closed are sent silently', async () => {
  const sessions = new EventEmitter();
  const sent: MessagePayload[] = [];
  const router = createRouter(sessions, sent);
  try {
    sessions.emit('trackStart', { session: session(), track: { title: 'Song', duration: '3:00', url: 'https://example.com/a' } });
    await settle();
    await router.handleMessage({ id: 'later', channel_id: 'text-1', guild_id: 'guild-1', content: 'hi', author: { id: 'user-1' } } as never);
    sessions.emit('trackError', { session: session(), track: { title: 'Song' }, error: new Error('boom') });
    await settle();
    sessions.emit('queueEmpty', { session: session() });
    await settle();
    sessions.emit('destroyed', { session: session(), reason: 'idle_timeout' });
    await settle();
  } finally {
    stop(router);
  }

  assert.ok(sent.length >= 3);
  for (const payload of sent) assert.equal(payload.flags, SUPPRESS_NOTIFICATIONS_FLAG);
});

test('silent event messages stay silent in minimal mode', async () => {
  const sessions = new EventEmitter();
  const sent: MessagePayload[] = [];
  const router = createRouter(sessions, sent, { minimalMode: true });
  try {
    sessions.emit('trackError', { session: session({ minimalMode: true }), track: { title: 'Song' }, error: new Error('boom') });
    await settle();
  } finally {
    stop(router);
  }

  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.flags, SUPPRESS_NOTIFICATIONS_FLAG);
  assert.equal(typeof sent[0]?.content, 'string');
});

test('direct command replies are not suppressed', async () => {
  const sessions = new EventEmitter();
  const sent: MessagePayload[] = [];
  const router = createRouter(sessions, sent);
  try {
    await router.handleMessage({
      id: 'cmd-1',
      channel_id: 'text-1',
      guild_id: 'guild-1',
      content: '!ping',
      author: { id: 'user-1' },
    } as never);
  } finally {
    stop(router);
  }

  assert.ok(sent.length >= 1);
  for (const payload of sent) assert.equal(payload.flags, undefined);
});
