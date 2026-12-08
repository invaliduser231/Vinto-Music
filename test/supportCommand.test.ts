import test from 'node:test';
import assert from 'node:assert/strict';

import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { registerCommands } from '../src/bot/commands/index.ts';
import { createTranslator } from '../src/i18n/index.ts';

type Field = { name: string; value: string };

async function runSupport(config: Record<string, unknown>, locale: 'en' | 'de' = 'en') {
  const registry = new CommandRegistry();
  registerCommands(registry);
  const execute = registry.resolve('support')?.execute;
  assert.ok(execute);

  const replies: Array<{ title: string; fields: Field[] }> = [];
  const noop = async () => undefined;
  await execute({
    guildId: 'guild-1',
    channelId: 'text-1',
    authorId: 'user-1',
    args: [],
    prefix: '!',
    config: { prefix: '!', ...config },
    message: { id: 'message-1' },
    t: createTranslator(locale),
    reply: {
      info: async (title: string, fields: Field[] = []) => {
        replies.push({ title, fields });
      },
      success: noop,
      warning: noop,
      error: noop,
    },
  } as never);

  assert.equal(replies.length, 1);
  return replies[0]!;
}

test('support mentions the followable status channel when one is configured', async () => {
  const reply = await runSupport({ statusChannelId: '1234567890' });
  const status = reply.fields.find((field) => field.name === 'Status updates');
  assert.ok(status);
  assert.match(status.value, /<#1234567890>/);
  assert.match(status.value, /^Follow /);
});

test('support leaves the status channel out when none is configured', async () => {
  const reply = await runSupport({ statusChannelId: null });
  assert.equal(reply.fields.length, 1);
});

test('the status channel hint is translated', async () => {
  const reply = await runSupport({ statusChannelId: '1234567890' }, 'de');
  assert.ok(reply.fields.some((field) => field.name === 'Statusmeldungen'));
});
