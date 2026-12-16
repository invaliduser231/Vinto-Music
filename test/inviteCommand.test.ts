import test from 'node:test';
import assert from 'node:assert/strict';

import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { registerCommands } from '../src/bot/commands/index.ts';
import { createTranslator } from '../src/i18n/index.ts';

type Field = { name: string; value: string };

async function runInvite(config: Record<string, unknown>, alias = 'invite') {
  const registry = new CommandRegistry();
  registerCommands(registry);
  const execute = registry.resolve(alias)?.execute;
  assert.ok(execute);

  const infos: Array<{ fields: Field[] }> = [];
  const warnings: string[] = [];
  const noop = async () => undefined;
  await execute({
    guildId: 'guild-1',
    channelId: 'text-1',
    authorId: 'user-1',
    args: [],
    prefix: '!',
    config: { prefix: '!', ...config },
    message: { id: 'message-1' },
    t: createTranslator('en'),
    reply: {
      info: async (_title: string, fields: Field[] = []) => {
        infos.push({ fields });
      },
      success: noop,
      warning: async (text: string) => {
        warnings.push(text);
      },
      error: noop,
    },
  } as never);

  return { infos, warnings };
}

test('invite shows the configured link', async () => {
  const { infos, warnings } = await runInvite({ inviteUrl: 'https://fluxerlist.com/bots/vinto' });
  assert.equal(warnings.length, 0);
  assert.deepEqual(infos[0]?.fields, [{ name: 'Invite link', value: 'https://fluxerlist.com/bots/vinto' }]);
});

test('invite answers with a notice when no link is configured', async () => {
  const { infos, warnings } = await runInvite({ inviteUrl: null });
  assert.equal(infos.length, 0);
  assert.equal(warnings[0], 'No invite link is set up for this bot.');
});

test('addbot resolves to invite', async () => {
  const { infos } = await runInvite({ inviteUrl: 'https://example.com/add' }, 'addbot');
  assert.equal(infos[0]?.fields[0]?.value, 'https://example.com/add');
});
