import test from 'node:test';
import assert from 'node:assert/strict';

import { registerCommands } from '../src/bot/commands/index.ts';
import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { createTranslator } from '../src/i18n/index.ts';
import { splitLyricsPages } from '../src/bot/commands/queueEffectsMiscCommands.ts';

function setupLyricsCommand() {
  const registry = new CommandRegistry();
  registerCommands(registry);
  const command = registry.resolve('lyrics');
  return { registry, command };
}

test('lyrics command uses current track artist and title as fallback query', async () => {
  const { command } = setupLyricsCommand();
  assert.ok(command?.execute);
  let requestedQuery: string | null = null;
  let paginatedPayloads: Array<{ embeds?: Array<{ title?: string }> }> | null = null;

  await command.execute({
    args: [],
    guildId: 'guild-1',
    config: { enableEmbeds: true },
    sessions: {
      get() {
        return {
          player: {
            currentTrack: {
              title: 'Pazifik',
              artist: 'Nina Chuba',
            },
          },
        };
      },
    },
    lyrics: {
      async search(query: string) {
        requestedQuery = query;
        return {
          source: 'lrclib.net',
          lyrics: 'line 1\nline 2',
        };
      },
    },
    t: createTranslator('en'),
    reply: {
      async warning() {},
    },
    async safeTyping() {},
    async sendPaginated(payloads: Array<{ embeds?: Array<{ title?: string }> }>) {
      paginatedPayloads = payloads;
    },
  });

  const payloads = paginatedPayloads ?? [];
  const firstPayload = payloads[0] as { embeds?: Array<{ title?: string }> } | undefined;
  assert.equal(requestedQuery, 'Nina Chuba - Pazifik');
  assert.ok(Array.isArray(paginatedPayloads));
  assert.ok(payloads.length >= 1);
  const embed = firstPayload?.embeds?.[0] as { title?: string; author?: { name?: string }; description?: string; footer?: { text?: string } } | undefined;
  assert.equal(embed?.title, 'Pazifik');
  assert.equal(embed?.author?.name, 'Nina Chuba');
  assert.equal(embed?.description, 'line 1\nline 2');
  assert.equal(embed?.footer?.text, 'Lyrics from LRCLIB');
});

test('free text lyrics take song and artist from the provider and page at stanza breaks', async () => {
  const { command } = setupLyricsCommand();
  assert.ok(command?.execute);
  const stanza = Array.from({ length: 12 }, (_, i) => `line ${i} of a verse that runs long enough`).join('\n');
  const lyrics = Array.from({ length: 6 }, () => stanza).join('\n\n');
  let payloads: Array<{ embeds?: Array<Record<string, unknown>> }> = [];

  await command.execute({
    args: ['nina', 'chuba', 'pazifik'],
    guildId: 'guild-1',
    config: { enableEmbeds: true },
    sessions: { get() { return null; } },
    lyrics: {
      async search() {
        return { source: 'lrclib.net', lyrics, artist: 'Nina Chuba', title: 'Pazifik' };
      },
    },
    t: createTranslator('en'),
    reply: { async warning() {} },
    async safeTyping() {},
    async sendPaginated(next: Array<{ embeds?: Array<Record<string, unknown>> }>) {
      payloads = next;
    },
  });

  assert.ok(payloads.length > 1);
  const first = payloads[0]?.embeds?.[0] as { title?: string; author?: { name?: string }; description?: string; footer?: { text?: string } };
  assert.equal(first.title, 'Pazifik');
  assert.equal(first.author?.name, 'Nina Chuba');
  assert.equal(first.footer?.text, `Page 1 of ${payloads.length}, lyrics from LRCLIB`);
  for (const payload of payloads) {
    const description = String((payload.embeds?.[0] as { description?: string }).description);
    assert.ok(description.length <= 1800);
    assert.ok(description.startsWith('line 0'));
    assert.ok(description.endsWith('enough'));
  }
});

test('lyrics pages break at blank lines and split a single long stanza by line', () => {
  assert.deepEqual(splitLyricsPages('a\nb\n\nc\nd', 5), ['a\nb', 'c\nd']);
  assert.deepEqual(splitLyricsPages('one\ntwo\nthree', 8), ['one\ntwo', 'three']);
});





