import test from 'node:test';
import assert from 'node:assert/strict';

import { CommandRouter } from '../src/bot/commandRouter.ts';

function createRouter(restOverrides: Record<string, unknown> = {}) {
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
    },
    rest: {
      async sendTyping() {},
      async editMessage() {},
      async sendMessage() { return { id: 'message-1' }; },
      ...restOverrides,
    } as ConstructorParameters<typeof CommandRouter>[0]['rest'],
    gateway: {
      on() {},
      off() {},
    },
    sessions: {
      on() {},
      sessions: new Map(),
      has() { return false; },
      bindTextChannel() { return null; },
      get() { return null; },
      destroy() { return Promise.resolve(null); },
    } as ConstructorParameters<typeof CommandRouter>[0]['sessions'],
    guildConfigs: null,
    voiceStateStore: {
      resolveMemberVoiceChannel() { return null; },
      countUsersInChannel() { return 1; },
    },
    lyrics: null,
    library: null,
    permissionService: null,
    botUserId: 'bot-1',
    startedAt: Date.now(),
  } as ConstructorParameters<typeof CommandRouter>[0]);
}

function cleanupRouter(router: CommandRouter) {
  if (router.weeklySweepHandle) clearInterval(router.weeklySweepHandle);
  if (router.ephemeralCleanupHandle) clearInterval(router.ephemeralCleanupHandle);
}

test('pagination reactions are removed after page navigation', async () => {
  const removed: Array<{ channelId: string; messageId: string; emoji: string; userId: string }> = [];
  const edited: Array<{ channelId: string; messageId: string; payload: unknown }> = [];
  const router = createRouter({
    async removeUserReactionFromMessage(channelId: string, messageId: string, emoji: string, userId: string) {
      removed.push({ channelId, messageId, emoji, userId });
      return null;
    },
    async editMessage(channelId: string, messageId: string, payload: unknown) {
      edited.push({ channelId, messageId, payload });
      return null;
    },
  });

  try {
    router.helpPaginations.set('message-1', {
      channelId: 'channel-1',
      messageId: 'message-1',
      pages: [{ content: 'page-1' }, { content: 'page-2' }],
      index: 0,
      updatedAt: 0,
    });

    await router.handleReactionAdd({
      guild_id: 'guild-1',
      channel_id: 'channel-1',
      message_id: 'message-1',
      user_id: 'user-1',
      emoji: { name: '➡️' },
    });
  } finally {
    cleanupRouter(router);
  }

  assert.deepEqual(removed, [{
    channelId: 'channel-1',
    messageId: 'message-1',
    emoji: '➡️',
    userId: 'user-1',
  }]);
  assert.equal(edited.length, 1);
});

test('search reaction picks clear every reaction on the result message', async () => {
  const cleared: string[] = [];
  const router = createRouter({
    async removeAllReactions(channelId: string, messageId: string) {
      cleared.push(`${channelId}:${messageId}`);
      return null;
    },
  });

  let picked: { pickedIndex: number; userId: string } | null = null;
  router._applySearchReactionSelection = async (_state, pickedIndex, userId) => {
    picked = { pickedIndex, userId };
  };

  try {
    router.searchReactionSelections.set('message-2', {
      guildId: 'guild-1',
      channelId: 'channel-1',
      messageId: 'message-2',
      userId: 'user-1',
      tracks: [{ title: 'Track 1' }],
      expiresAt: Date.now() + 10_000,
    });

    await router.handleReactionAdd({
      guild_id: 'guild-1',
      channel_id: 'channel-1',
      message_id: 'message-2',
      user_id: 'user-1',
      emoji: { name: '1️⃣' },
    });
  } finally {
    cleanupRouter(router);
  }

  assert.deepEqual(cleared, ['channel-1:message-2']);
  assert.deepEqual(picked, { pickedIndex: 1, userId: 'user-1' });
  assert.equal(router.searchReactionSelections.has('message-2'), false);
});

test('without manage messages only the bot reactions are removed', async () => {
  const own: string[] = [];
  const router = createRouter({
    async removeAllReactions() {
      throw Object.assign(new Error('missing permissions'), { status: 403 });
    },
    async removeOwnReaction(_channelId: string, _messageId: string, emoji: string) {
      own.push(emoji);
      return null;
    },
  });
  router._applySearchReactionSelection = async () => {};

  try {
    router.searchReactionSelections.set('message-3', {
      guildId: 'guild-1',
      channelId: 'channel-1',
      messageId: 'message-3',
      userId: 'user-1',
      tracks: [{ title: 'Track 1' }, { title: 'Track 2' }, { title: 'Track 3' }],
      expiresAt: Date.now() + 10_000,
    });

    await router.handleReactionAdd({
      guild_id: 'guild-1',
      channel_id: 'channel-1',
      message_id: 'message-3',
      user_id: 'user-1',
      emoji: { name: '2️⃣' },
    });
  } finally {
    cleanupRouter(router);
  }

  assert.deepEqual(own, ['1️⃣', '2️⃣', '3️⃣']);
});

test('expired search picks and idle pagers lose their reactions', async () => {
  const cleared: string[] = [];
  const router = createRouter({
    async removeAllReactions(_channelId: string, messageId: string) {
      cleared.push(messageId);
      return null;
    },
  });

  try {
    await router._registerSearchReactionSelection({
      guildId: 'guild-1',
      channelId: 'channel-1',
      messageId: 'search-1',
      userId: 'user-1',
      tracks: [{ title: 'Track 1' }],
      timeoutMs: 5_000,
    });
    const searchState = router.searchReactionSelections.get('search-1');
    assert.ok(searchState);
    searchState.expiresAt = Date.now() - 1;

    await router.handleReactionAdd({
      guild_id: 'guild-1',
      channel_id: 'channel-1',
      message_id: 'search-1',
      user_id: 'user-1',
      emoji: { name: '1️⃣' },
    });

    router.helpPaginations.set('pager-1', {
      channelId: 'channel-1',
      messageId: 'pager-1',
      pages: [{ content: 'a' }, { content: 'b' }],
      index: 0,
      updatedAt: 0,
    });
    cleanupRouter(router);
    router._startBackgroundTasks();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    cleanupRouter(router);
  }

  assert.deepEqual(cleared, ['search-1', 'pager-1']);
  assert.equal(router.helpPaginations.has('pager-1'), false);
});

test('an expired search pick swaps its hint line for the expired note', async () => {
  const edited: Array<{ messageId: string; payload: unknown }> = [];
  const router = createRouter({
    async removeAllReactions() {
      return null;
    },
    async editMessage(_channelId: string, messageId: string, payload: unknown) {
      edited.push({ messageId, payload });
      return null;
    },
  });
  const expiredPayload = { embeds: [{ color: 1, description: '**1.** Track 1\n\n-# Expired' }] };

  try {
    await router._registerSearchReactionSelection({
      guildId: 'guild-1',
      channelId: 'channel-1',
      messageId: 'search-2',
      userId: 'user-1',
      tracks: [{ title: 'Track 1' }],
      timeoutMs: 5_000,
      expiredPayload,
    });
    const searchState = router.searchReactionSelections.get('search-2');
    assert.ok(searchState);
    searchState.expiresAt = Date.now() - 1;

    await router.handleReactionAdd({
      guild_id: 'guild-1',
      channel_id: 'channel-1',
      message_id: 'search-2',
      user_id: 'user-1',
      emoji: { name: '1️⃣' },
    });
  } finally {
    cleanupRouter(router);
  }

  assert.deepEqual(edited, [{ messageId: 'search-2', payload: expiredPayload }]);
});

test('pager and search reactions carry the gateway session id and own echoes stay ignored', async () => {
  const added: Array<{ messageId: string; emoji: string; options: unknown }> = [];
  const removed: Array<{ emoji: string; options: unknown }> = [];
  let edits = 0;
  const router = createRouter({
    async addReactionToMessage(_channelId: string, messageId: string, emoji: string, options?: unknown) {
      added.push({ messageId, emoji, options });
      return null;
    },
    async removeUserReactionFromMessage(_channelId: string, _messageId: string, emoji: string, _userId: string, options?: unknown) {
      removed.push({ emoji, options });
      return null;
    },
    async editMessage() {
      edits += 1;
      return null;
    },
  });
  router.gateway.sessionId = 'session-abc';

  try {
    await router._registerHelpPagination('channel-1', 'message-1', [{ content: 'page-1' }, { content: 'page-2' }]);
    await router._registerSearchReactionSelection({
      guildId: 'guild-1',
      channelId: 'channel-1',
      messageId: 'message-2',
      userId: 'user-1',
      tracks: [{ title: 'Track 1' }],
    });

    await router.handleReactionAdd({
      guild_id: 'guild-1',
      channel_id: 'channel-1',
      message_id: 'message-1',
      user_id: 'bot-1',
      emoji: { name: '➡️' },
    });
    assert.equal(removed.length, 0);
    assert.equal(edits, 0);

    await router.handleReactionAdd({
      guild_id: 'guild-1',
      channel_id: 'channel-1',
      message_id: 'message-1',
      user_id: 'user-1',
      emoji: { name: '➡️' },
    });
  } finally {
    cleanupRouter(router);
  }

  assert.deepEqual(added, [
    { messageId: 'message-1', emoji: '⬅️', options: { sessionId: 'session-abc' } },
    { messageId: 'message-1', emoji: '➡️', options: { sessionId: 'session-abc' } },
    { messageId: 'message-2', emoji: '1️⃣', options: { sessionId: 'session-abc' } },
  ]);
  assert.deepEqual(removed, [{ emoji: '➡️', options: { sessionId: 'session-abc' } }]);
  assert.equal(edits, 1);
});

test('reactions are added without a session id before the gateway is ready', async () => {
  const added: unknown[] = [];
  const router = createRouter({
    async addReactionToMessage(_channelId: string, _messageId: string, _emoji: string, options?: unknown) {
      added.push(options);
      return null;
    },
  });

  try {
    await router._registerHelpPagination('channel-1', 'message-1', [{ content: 'page-1' }, { content: 'page-2' }]);
  } finally {
    cleanupRouter(router);
  }

  assert.deepEqual(added, [{}, {}]);
});

test('ephemeral cleanup starts even when weekly recap services are unavailable', () => {
  const router = createRouter();

  try {
    assert.ok(router.ephemeralCleanupHandle);
    assert.equal(router.weeklySweepHandle, null);
  } finally {
    cleanupRouter(router);
  }
});

function pagerState() {
  return {
    channelId: 'channel-1',
    messageId: 'pager-1',
    pages: [{ content: 'page-1' }, { content: 'page-2' }, { content: 'page-3' }],
    index: 0,
    updatedAt: Date.now(),
  };
}

test('without manage messages taking a pager reaction back flips the page again', async () => {
  const edited: string[] = [];
  const router = createRouter({
    async removeUserReactionFromMessage() {
      throw Object.assign(new Error('missing permissions'), { status: 403 });
    },
    async editMessage(_channelId: string, _messageId: string, payload: { content?: string }) {
      edited.push(String(payload.content));
      return null;
    },
  });
  const reaction = { guild_id: 'guild-1', channel_id: 'channel-1', message_id: 'pager-1', user_id: 'user-1', emoji: { name: '➡️' } };

  try {
    router.helpPaginations.set('pager-1', pagerState());
    await router.handleReactionAdd(reaction);
    await router.handleReactionRemove(reaction);
    await router.handleReactionRemove({ ...reaction, user_id: 'bot-1' });
  } finally {
    cleanupRouter(router);
  }

  assert.deepEqual(edited, ['page-2', 'page-3']);
});

test('a reaction the bot removed itself does not flip the page twice', async () => {
  const edited: string[] = [];
  const router = createRouter({
    async removeUserReactionFromMessage() {
      return null;
    },
    async editMessage(_channelId: string, _messageId: string, payload: { content?: string }) {
      edited.push(String(payload.content));
      return null;
    },
  });
  const reaction = { guild_id: 'guild-1', channel_id: 'channel-1', message_id: 'pager-1', user_id: 'user-1', emoji: { name: '➡️' } };

  try {
    router.helpPaginations.set('pager-1', pagerState());
    await router.handleReactionAdd(reaction);
    await router.handleReactionRemove(reaction);
    await router.handleReactionRemove({ ...reaction, message_id: 'unknown' });
  } finally {
    cleanupRouter(router);
  }

  assert.deepEqual(edited, ['page-2']);
});
