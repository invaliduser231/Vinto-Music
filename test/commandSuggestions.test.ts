import test from 'node:test';
import assert from 'node:assert/strict';

import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { CommandRouter } from '../src/bot/commandRouter.ts';
import { registerCommands } from '../src/bot/commands/index.ts';
import { suggestCommand } from '../src/bot/commandSuggestions.ts';

const registry = new CommandRegistry();
registerCommands(registry);

test('typos lead to the command that was meant', () => {
  const typos = {
    paly: 'play', ply: 'play', skpi: 'skip', queu: 'queue', vloume: 'volume', shufle: 'shuffle',
    disconect: 'disconnect', nowplayng: 'nowplaying', bassboost: 'filter bassboost',
  };
  for (const [typed, meant] of Object.entries(typos)) assert.equal(suggestCommand(registry, typed), meant, typed);
});

test('commands of other bots are left alone', () => {
  for (const typed of ['ban', 'rank', 'daily', 'pay', 'shop', 'ship', 'clean', 'level', 'kick', 'mute', 'poll', 'start', 'constructor']) {
    assert.equal(suggestCommand(registry, typed), null, typed);
  }
});

test('names from other music bots work', () => {
  const names = { fs: 'skip', end: 'leave', lp: 'loop', playtop: 'playnext', commands: 'help', speed: 'tempo', v: 'volume', '24/7': '247' };
  for (const [typed, command] of Object.entries(names)) assert.equal(registry.resolve(typed)?.name, command, typed);
});

function createRouter(canSend = true) {
  const sent: string[] = [];
  const recorded: Array<{ command: string; alias?: string | null }> = [];
  const router = new CommandRouter({
    config: {
      prefix: '!', enableEmbeds: false, commandRateLimitEnabled: false, commandUserWindowMs: 1, commandUserMax: 1,
      commandGuildWindowMs: 1, commandGuildMax: 1, commandRateLimitBypass: [], sessionIdleMs: 1,
    },
    rest: {
      async sendTyping() {},
      async editMessage() {},
      async sendMessage(_channelId: string, payload: { content?: string }) { sent.push(String(payload.content)); return { id: '1' }; },
    },
    gateway: { on() {}, off() {} },
    sessions: { on() {}, sessions: new Map(), has: () => false, bindTextChannel: () => null, get: () => null, destroy: async () => null },
    guildConfigs: null,
    voiceStateStore: { resolveMemberVoiceChannel: () => null, countUsersInChannel: () => 1 },
    lyrics: null,
    library: null,
    permissionService: { canBotSendMessages: async () => canSend },
    botUserId: 'bot-1',
    startedAt: Date.now(),
  } as unknown as ConstructorParameters<typeof CommandRouter>[0]);
  router.analytics = { recordCommand: (record) => { recorded.push(record); } };
  const say = (content: string, channel = 'channel-1', guild: string | null = 'guild-1') => router.handleMessage({
    id: '9', content, channel_id: channel, guild_id: guild ?? undefined, author: { id: 'user-1', bot: false },
  } as Parameters<CommandRouter['handleMessage']>[0]);
  const stop = () => {
    if (router.weeklySweepHandle) clearInterval(router.weeklySweepHandle);
    if (router.ephemeralCleanupHandle) clearInterval(router.ephemeralCleanupHandle);
  };
  return { sent, recorded, say, stop };
}

test('the router offers a suggestion once per channel and counts it', async () => {
  const { sent, recorded, say, stop } = createRouter();
  try {
    await say('!paly some song');
    await say('!skpi');
    await say('!skpi', 'channel-2');
    await say('!unrelated');
    assert.equal(sent.length, 2);
    assert.match(sent[0]!, /Did you mean `!play`\?/);
    assert.match(sent[1]!, /`!skip`/);
    assert.deepEqual(recorded.map((record) => record.alias), ['play', 'skip', 'skip', null]);
  } finally {
    stop();
  }
});

test('no suggestion where the bot may not write or in direct messages', async () => {
  for (const [canSend, guild] of [[false, 'guild-1'], [true, null]] as const) {
    const { sent, say, stop } = createRouter(canSend);
    try {
      await say('!paly', 'channel-1', guild);
      assert.deepEqual(sent, []);
    } finally {
      stop();
    }
  }
});
