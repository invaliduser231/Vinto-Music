import test from 'node:test';
import assert from 'node:assert/strict';

import { registerCommands } from '../src/bot/commands/index.ts';
import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { COMMAND_CATEGORIES } from '../src/bot/commands/helpers/formatting.ts';
import { createTranslator } from '../src/i18n/index.ts';

type HelpExecute = NonNullable<NonNullable<ReturnType<CommandRegistry['resolve']>>['execute']>;

type HelpPayload = {
  content?: string;
  embeds?: Array<{
    title: string;
    description?: string;
    fields?: Array<{ name: string; value: string; inline?: boolean }>;
  }>;
};

function setup() {
  const registry = new CommandRegistry();
  registerCommands(registry);
  return { registry, help: registry.resolve('help') };
}

async function runHelp(args: string[], config: Record<string, unknown> = {}) {
  const { registry, help } = setup();
  const execute = help?.execute as HelpExecute | undefined;
  assert.ok(execute);
  const sent: HelpPayload[] = [];
  const warnings: string[] = [];
  let paginated = false;

  await execute({
    t: createTranslator('en'),
    prefix: '!',
    registry,
    channelId: 'channel-1',
    config,
    rest: {
      async sendMessage(_channelId: string, payload: HelpPayload) {
        sent.push(payload);
        return { id: 'message-1' };
      },
    },
    reply: {
      async warning(text: string) {
        warnings.push(text);
      },
    },
    async registerHelpPagination() {
      paginated = true;
    },
    args,
  });

  return { registry, sent, warnings, paginated };
}

test('every visible command has a category', () => {
  const { registry } = setup();
  for (const command of registry.list()) {
    assert.ok(command.category && COMMAND_CATEGORIES.includes(command.category), `${command.name} has no category`);
  }
});

test('help shows every command on one page grouped by category', async () => {
  const { registry, sent, paginated } = await runHelp([]);

  assert.equal(sent.length, 1);
  assert.equal(paginated, false);
  const embed = sent[0]?.embeds?.[0];
  assert.ok(embed);
  assert.equal(embed.title, 'Commands');
  assert.match(String(embed.description), /^-# `!help play` shows details for one command\./);
  assert.deepEqual(embed.fields?.map((field) => field.name), [
    'Playback',
    'Queue',
    'Sound',
    'Library',
    'Last.fm and scrobbling',
    'Stats',
    'Settings',
    'Vinto',
  ]);
  assert.ok(embed.fields?.[0]?.value.includes('`play` `playnext` `search` `pick`'));
  assert.equal(embed.fields?.at(-1)?.value, '`help` `support` `invite` `ping` `donate` `vote`');
  const listed = (embed.fields ?? []).flatMap((field) => field.value.match(/`[^`]+`/g) ?? []);
  assert.equal(listed.length, registry.list().length);
  assert.ok(!listed.includes('`eval`'));
  for (const field of embed.fields ?? []) assert.ok(field.value.length <= 1024);
});

test('a page number answers with the overview', async () => {
  const { sent } = await runHelp(['3']);
  assert.equal(sent[0]?.embeds?.[0]?.title, 'Commands');
});

test('help for one command shows what it does, how to type it and its neighbours', async () => {
  const { sent } = await runHelp(['p']);
  const embed = sent[0]?.embeds?.[0];
  assert.ok(embed);
  assert.equal(embed.title, 'play');
  assert.deepEqual(String(embed.description).split('\n'), [
    'Queue a song, URL or attached audio file.',
    '`!play <query|url|attachment>`',
    '-# Also `!p`. In Playback with `playnext`, `search`, `pick`.',
    '-# Start with yt:, sc:, dz:, sp:, am:, bc:, adm:, au: or mc: to search one source.',
  ]);
  assert.doesNotMatch(String(embed.description), /\b \| \b/);
});

test('an unknown command name gets a warning', async () => {
  const { sent, warnings } = await runHelp(['nope']);
  assert.equal(sent.length, 0);
  assert.deepEqual(warnings, ['Unknown command `nope`.']);
});

test('help stays plain text in minimal mode', async () => {
  const { sent } = await runHelp([], { minimalMode: true });
  assert.equal(sent[0]?.embeds, undefined);
  assert.match(String(sent[0]?.content), /^### Commands\n/);
  assert.match(String(sent[0]?.content), /\n\*\*Playback\*\*: `join` `leave`/);
});
