import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppMetrics } from '../src/app/metrics.ts';
import { CommandRouter } from '../src/bot/commandRouter.ts';
import { ValidationError } from '../src/core/errors.ts';

function createRouter(
  sessionsOverride: Partial<ConstructorParameters<typeof CommandRouter>[0]['sessions']> | null = null,
) {
  const metrics = createAppMetrics();
  const baseSessions = {
    on() {},
    sessions: new Map(),
    has() { return false; },
    bindTextChannel() { return null; },
    get() { return null; },
    destroy() { return Promise.resolve(null); },
  } as ConstructorParameters<typeof CommandRouter>[0]['sessions'];
  const sessions = sessionsOverride
    ? {
        ...baseSessions,
        ...sessionsOverride,
      }
    : baseSessions;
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
    },
    rest: {
      async sendTyping() {},
      async editMessage() {},
      async sendMessage() { return { id: 'message-1' }; },
    },
    gateway: {
      on() {},
      off() {},
    },
    sessions,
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
    metrics,
  } as ConstructorParameters<typeof CommandRouter>[0]);

  return { metrics, router };
}

function cleanupRouter(router: CommandRouter) {
  if (router.weeklySweepHandle) clearInterval(router.weeklySweepHandle);
  if (router.ephemeralCleanupHandle) clearInterval(router.ephemeralCleanupHandle);
}

test('unknown commands share a single metrics label bucket', async () => {
  const { metrics, router } = createRouter();

  try {
    await router.handleMessage({
      content: '!definitely-not-a-real-command',
      channel_id: 'channel-1',
      guild_id: 'guild-1',
      author: { id: 'user-1', bot: false },
    });
    await router.handleMessage({
      content: '!another-made-up-command',
      channel_id: 'channel-1',
      guild_id: 'guild-1',
      author: { id: 'user-2', bot: false },
    });
  } finally {
    cleanupRouter(router);
  }

  assert.equal(metrics.commandsTotal.samples.size, 1);
  const sample = [...metrics.commandsTotal.samples.values()][0];
  assert.deepEqual(sample?.labels, {
    command: 'unknown',
    outcome: 'unknown',
  });
  assert.equal(sample?.value, 2);
});

test('router does not rebind session text channel for non-play commands', async () => {
  const bindCalls: string[] = [];
  const { router } = createRouter({
    has() { return true; },
    bindTextChannel(_guildId: string, _channelId: string) {
      bindCalls.push('bind');
      return null;
    },
  });

  try {
    await router.handleMessage({
      content: '!ping',
      channel_id: 'channel-1',
      guild_id: 'guild-1',
      author: { id: 'user-1', bot: false },
    });
  } finally {
    cleanupRouter(router);
  }

  assert.deepEqual(bindCalls, []);
});

test('validation hints and unexpected errors render as a sentence with a muted line', async () => {
  const { router } = createRouter();
  const sent: Array<{ embeds?: Array<{ description?: string; title?: string }> }> = [];
  router.rest.sendMessage = async (_channelId: string, payload: unknown) => {
    sent.push(payload as { embeds?: Array<{ description?: string; title?: string }> });
    return { id: 'message-2' };
  };
  router.registry.register({
    name: 'hinted',
    async execute() {
      throw new ValidationError('`!hinted <x>`', { hint: 'Give it an x.' });
    },
  });
  router.registry.register({
    name: 'broken',
    async execute() {
      throw new Error('boom');
    },
  });

  try {
    for (const content of ['!hinted', '!broken']) {
      await router.handleMessage({
        content,
        channel_id: 'channel-1',
        guild_id: 'guild-1',
        author: { id: 'user-1', bot: false },
      });
    }
  } finally {
    cleanupRouter(router);
  }

  assert.equal(sent[0]?.embeds?.[0]?.description, '`!hinted <x>`\n-# Give it an x.');
  assert.equal(sent[1]?.embeds?.[0]?.title, undefined);
  assert.equal(
    sent[1]?.embeds?.[0]?.description,
    '`!broken` failed on our side. It is logged.\n-# If it keeps happening, tell us in the [support community](<https://fluxer.gg/vinto>).',
  );
});
