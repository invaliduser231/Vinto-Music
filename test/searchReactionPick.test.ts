import test from 'node:test';
import assert from 'node:assert/strict';

import { applySearchReactionSelection } from '../src/bot/commandRouterOperations.ts';

class FakePlayer {
  playing = false;
  queue: Array<Record<string, unknown>> = [];
  started = 0;

  _buildTrack(input: Record<string, unknown>) {
    return { ...input };
  }

  createTrackFromData(data: Record<string, unknown>, requestedBy: string) {
    return this._buildTrack({ ...data, requestedBy });
  }

  enqueueResolvedTracks(tracks: Array<Record<string, unknown>>) {
    this.queue.push(...tracks);
    return tracks;
  }

  async play() {
    this.started += 1;
    this.playing = true;
  }
}

function createRouter(player: FakePlayer) {
  const replies: Array<{ type: string; text: string }> = [];
  const reply = (type: string) => async (_channelId: string, text: string) => {
    replies.push({ type, text });
  };
  const router = {
    config: {},
    rest: { async sendMessage() { return null; } },
    library: null,
    helpPaginations: new Map(),
    searchReactionSelections: new Map(),
    voiceStateStore: { resolveMemberVoiceChannel: () => 'voice-1' },
    sessions: {
      get: () => ({ connection: { channelId: 'voice-1' }, player, settings: {} }),
      destroy: async () => null,
      sessions: new Map(),
    },
    responder: {
      info: reply('info'),
      success: reply('success'),
      warning: reply('warning'),
      error: reply('error'),
      plain: reply('plain'),
    },
    _withGuildOpLock: async (_guildId: string, _key: string, fn: () => Promise<unknown>) => fn(),
    _resolveGuildLocale: async () => 'de' as const,
  };
  return { router, replies };
}

test('picking a search result by reaction queues it and starts playback', async () => {
  const player = new FakePlayer();
  const { router, replies } = createRouter(player);

  await applySearchReactionSelection(
    router as unknown as Parameters<typeof applySearchReactionSelection>[0],
    {
      guildId: 'guild-1',
      channelId: 'text-1',
      messageId: 'message-1',
      userId: 'user-1',
      tracks: [{ title: 'First', duration: '3:00' }, { title: 'Second', duration: '4:00' }],
      expiresAt: Date.now() + 60_000,
    } as unknown as Parameters<typeof applySearchReactionSelection>[1],
    2,
    'user-1',
  );

  assert.equal(player.queue.length, 1);
  assert.equal(player.queue[0]?.title, 'Second');
  assert.equal(player.queue[0]?.requestedBy, 'user-1');
  assert.equal(player.started, 1);
  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.type, 'success');
  assert.ok(!replies[0]?.text.startsWith('Added to queue'), replies[0]?.text);
});

test('a search pick turns the result message into the added message', async () => {
  const player = new FakePlayer();
  const { router, replies } = createRouter(player);
  const edits: Array<{ channelId: string; messageId: string; payload: Record<string, unknown> }> = [];
  Object.assign(router.rest, {
    async editMessage(channelId: string, messageId: string, payload: Record<string, unknown>) {
      edits.push({ channelId, messageId, payload });
      return { id: messageId };
    },
  });

  await applySearchReactionSelection(
    router as unknown as Parameters<typeof applySearchReactionSelection>[0],
    {
      guildId: 'guild-1',
      channelId: 'text-1',
      messageId: 'message-1',
      userId: 'user-1',
      tracks: [{ title: 'First', duration: '3:00' }],
      expiresAt: Date.now() + 60_000,
    } as unknown as Parameters<typeof applySearchReactionSelection>[1],
    1,
    'user-1',
  );

  assert.equal(replies.length, 0);
  assert.equal(edits.length, 1);
  assert.equal(edits[0]?.channelId, 'text-1');
  assert.equal(edits[0]?.messageId, 'message-1');
  assert.match(JSON.stringify(edits[0]?.payload), /First/);
});
