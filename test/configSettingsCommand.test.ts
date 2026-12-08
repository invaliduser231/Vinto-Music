import test from 'node:test';
import assert from 'node:assert/strict';

import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { registerCommands } from '../src/bot/commands/index.ts';
import { createTranslator } from '../src/i18n/index.ts';

type SettingsExecute = NonNullable<NonNullable<ReturnType<CommandRegistry['resolve']>>['execute']>;

test('settings command shows 24/7 status with the active voice channel tag', async () => {
  const registry = new CommandRegistry();
  registerCommands(registry);

  const command = registry.resolve('settings');
  assert.ok(command);
  const execute = command.execute as SettingsExecute;

  let replyTitle = '';
  let replyText = '';
  let replyFields: Array<{ name: string; value: string; inline?: boolean }> = [];

  await execute({
    guildId: '111111',
    args: [],
    config: {
      defaultStayInVoiceEnabled: false,
      prefix: '!',
    },
    sessions: {
      get() {
        return {
          connection: { channelId: '222222' },
          settings: { stayInVoiceEnabled: true },
        };
      },
    },
    t: createTranslator('en'),
    reply: {
      async info(text: string, fields: Array<{ name: string; value: string; inline?: boolean }>, options?: { title?: string | null }) {
        replyTitle = options?.title ?? '';
        replyText = text;
        replyFields = fields;
      },
    },
    library: {
      async getVoiceProfile() {
        return { stayInVoiceEnabled: true };
      },
    },
    voiceStateStore: null,
    message: {
      guild_id: '111111',
      author: { id: '444444' },
      member: { permissions: '32' },
    },
    rest: {},
    prefix: '!',
    channelId: '333333',
    activeVoiceChannelId: '222222',
    guildConfigs: {
      async get() {
        return {
          guildId: '111111',
          prefix: '!',
          settings: {
            stayInVoiceEnabled: false,
            earrapeProtectionEnabled: true,
            minimalMode: false,
            dedupeEnabled: false,
            volumePercent: 100,
            voteSkipRatio: 0.5,
            voteSkipMinVotes: 2,
            djRoleIds: [],
            musicLogChannelId: null,
          },
        };
      },
    },
    authorId: '444444',
    permissionService: null,
  });

  assert.equal(replyTitle, 'Settings');
  assert.equal(replyText, '-# Prefix `!`, language English');
  assert.deepEqual(replyFields.map((field) => field.name), ['Playback', 'Voice', 'Messages', 'Access']);
  assert.ok(replyFields.every((field) => field.inline));
  const voice = replyFields.find((field) => field.name === 'Voice');
  assert.ok(voice);
  assert.deepEqual(voice.value.split('\n').slice(0, 2), [
    '24/7 in <#222222> **on** `247`',
    'Earrape protection **on** `earrape`',
  ]);
  const playback = replyFields.find((field) => field.name === 'Playback');
  assert.match(String(playback?.value), /^Vote skip \*\*50%, min 2\*\* `voteskipcfg`$/m);
  const access = replyFields.find((field) => field.name === 'Access');
  assert.equal(access?.value, 'DJ roles **none** `djrole`\nCommand channels **any** `musicchannel`');
});
