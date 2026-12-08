import test from 'node:test';
import assert from 'node:assert/strict';

import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { registerCommands } from '../src/bot/commands/index.ts';
import { createTranslator } from '../src/i18n/index.ts';
import { buildHelpOverview } from '../src/bot/commands/helpers/formatting.ts';

type Execute = NonNullable<NonNullable<ReturnType<CommandRegistry['resolve']>>['execute']>;
type Embed = { title?: string; description?: string; fields?: Array<{ name: string; value: string }>; footer?: { text?: string } };

async function runDonate(name: string, locale: 'en' | 'de' = 'en') {
  const registry = new CommandRegistry();
  registerCommands(registry);
  const execute = registry.resolve(name)?.execute as Execute | undefined;
  assert.ok(execute);

  const sent: Embed[] = [];
  const noop = async () => undefined;
  await execute({
    guildId: 'guild-1',
    channelId: 'text-1',
    authorId: 'user-1',
    args: [],
    prefix: '!',
    config: { prefix: '!', enableEmbeds: true },
    message: { id: 'message-1' },
    t: createTranslator(locale),
    rest: {
      sendMessage: async (_channelId: string, payload: { embeds?: Embed[] }) => {
        sent.push(payload.embeds?.[0] ?? {});
        return { id: 'reply-1' };
      },
    },
    reply: { info: noop, success: noop, warning: noop, error: noop },
  } as never);

  assert.equal(sent.length, 1);
  return sent[0]!;
}

test('donate links ko-fi and the bank transfer page', async () => {
  const embed = await runDonate('donate');
  assert.equal(embed.title, 'Donate');
  assert.match(embed.description ?? '', /no perks/);
  const values = (embed.fields ?? []).map((field) => field.value);
  assert.deepEqual(values, ['https://ko-fi.com/invaliduser231', 'https://vinto.music/donate']);
});

test('kofi and tip are aliases for donate', async () => {
  const withoutTimestamp = async (name: string) => ({ ...(await runDonate(name)), timestamp: null });
  assert.deepEqual(await withoutTimestamp('kofi'), await withoutTimestamp('donate'));
  assert.deepEqual(await withoutTimestamp('tip'), await withoutTimestamp('donate'));
});

test('donate is translated', async () => {
  const embed = await runDonate('donate', 'de');
  assert.equal(embed.title, 'Spenden');
  assert.equal(embed.fields?.[1]?.name, 'Überweisung (SEPA)');
});

test('the help overview links the support community and the donate page', () => {
  const registry = new CommandRegistry();
  registerCommands(registry);
  const overview = buildHelpOverview({ prefix: '!', registry, t: createTranslator('en'), command: { name: 'help' } });
  assert.match(overview.description, /\[donate\]\(<https:\/\/vinto\.music\/donate>\)$/);
  assert.match(overview.description, /\[Support community\]\(<https:\/\/fluxer\.gg\/vinto>\)/);
});
