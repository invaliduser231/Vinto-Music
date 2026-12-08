import test from 'node:test';
import assert from 'node:assert/strict';

import { registerCommands } from '../src/bot/commands/index.ts';
import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { createTranslator } from '../src/i18n/index.ts';
import { _setSafeFetchTransport } from '../src/utils/safeHttp.ts';

_setSafeFetchTransport((url, init) => globalThis.fetch(url, init as RequestInit));

type MessagePayload = {
  embeds?: Array<{
    title?: string;
    url?: string;
    description?: string;
    footer?: { text?: string };
    image?: { url: string };
    thumbnail?: { url: string };
    fields: Array<{ name: string; value: string; inline?: boolean }>;
  }>;
};

function setupNowCommand() {
  const registry = new CommandRegistry();
  registerCommands(registry);
  return registry.resolve('now');
}

test('now command shows simplified radio embed fields', async () => {
  const command = setupNowCommand();
  const execute = command?.execute;
  assert.ok(execute);
  const sentPayloads: MessagePayload[] = [];
  const originalDetect = global.fetch;

  global.fetch = (async () => ({
    ok: true,
    headers: new Headers({
      'icy-metaint': '16000',
    }),
    body: {
      getReader() {
        let done = false;
        return {
          async read() {
            if (done) return { done: true, value: undefined };
            done = true;
            const encoder = new TextEncoder();
            const audio = new Uint8Array(16000);
            const meta = encoder.encode("StreamTitle='Artist Demo - Song Demo';");
            const padded = new Uint8Array(1 + 16 * 3);
            padded[0] = 3;
            padded.set(meta, 1);
            const combined = new Uint8Array(audio.length + padded.length);
            combined.set(audio, 0);
            combined.set(padded, audio.length);
            return { done: false, value: combined };
          },
          async cancel() {},
        };
      },
      async cancel() {},
    },
  }) as unknown as Response) as typeof fetch;

  try {
    await execute({
      guildId: 'guild-1',
      channelId: 'channel-1',
      config: { enableEmbeds: true, auddApiToken: null },
      sessions: {
        get() {
          return {
            player: {
              displayTrack: {
                title: 'Demo Station Live',
                url: 'https://radio.example/stream',
                duration: 'Live',
                thumbnailUrl: 'https://example.com/radio.jpg',
                requestedBy: 'user-1',
                source: 'radio-stream',
              },
              currentTrack: null,
              getProgressSeconds() {
                return 125;
              },
            },
          };
        },
      },
      rest: {
        async sendMessage(_channelId: string, payload: MessagePayload) {
          sentPayloads.push(payload);
          return { id: `msg-${sentPayloads.length}` };
        },
        async editMessage(_channelId: string, _messageId: string, payload: MessagePayload) {
          sentPayloads.push(payload);
          return { id: 'msg-final' };
        },
      },
      t: createTranslator('en'),
      reply: {
        async warning() {
          throw new Error('warning should not be called');
        },
      },
    });
  } finally {
    global.fetch = originalDetect;
  }

  const finalEmbed = sentPayloads.at(-1)?.embeds?.[0];
  assert.ok(finalEmbed);
  const fieldNames = finalEmbed.fields.map((field) => field.name);
  assert.deepEqual(fieldNames, ['Song', 'Artist']);
  assert.equal(finalEmbed.title, 'Demo Station Live');
  assert.equal(finalEmbed.url, 'https://radio.example/stream');
  assert.match(String(finalEmbed.description), /^`\d+:\d{2}`, live\n-# Song recognition costs money to run, \[donations\]\(<https:\/\/vinto\.music\/donate>\) keep it going\.$/);
  assert.equal(finalEmbed.fields.find((field) => field.name === 'Song')?.value, 'Song Demo');
  assert.equal(finalEmbed.fields.find((field) => field.name === 'Artist')?.value, 'Artist Demo');
  assert.equal(finalEmbed.footer, undefined);
});

test('now command omits source for standard tracks too', async () => {
  const command = setupNowCommand();
  const execute = command?.execute;
  assert.ok(execute);
  const sentPayloads: MessagePayload[] = [];

  await execute({
    guildId: 'guild-1',
    channelId: 'channel-1',
    config: { enableEmbeds: true },
    sessions: {
      get() {
        return {
          player: {
            displayTrack: {
              title: 'Wenn du tanzt',
              url: 'https://www.deezer.com/track/128548159',
              duration: '3:50',
              thumbnailUrl: 'https://example.com/cover.jpg',
              requestedBy: 'user-1',
              source: 'amazonmusic-deezer-search-direct',
            },
            currentTrack: null,
            loopMode: 'off',
            volumePercent: 100,
            pendingTracks: [],
            getProgressSeconds() {
              return 8;
            },
          },
        };
      },
    },
    rest: {
      async sendMessage(_channelId: string, payload: MessagePayload) {
        sentPayloads.push(payload);
        return { id: 'msg-1' };
      },
    },
    t: createTranslator('en'),
    reply: {
      async warning() {
        throw new Error('warning should not be called');
      },
    },
  });

  const finalEmbed = sentPayloads.at(-1)?.embeds?.[0];
  assert.ok(finalEmbed);
  const fieldNames = finalEmbed.fields.map((field) => field.name);
  assert.deepEqual(fieldNames, ['Loop', 'Volume', 'Up next']);
  assert.ok(finalEmbed.fields.every((field) => field.inline));
  assert.equal(finalEmbed.fields.find((field) => field.name === 'Up next')?.value, 'none');
  assert.equal(finalEmbed.title, 'Wenn du tanzt');
  assert.equal(finalEmbed.image, undefined);
  assert.equal(finalEmbed.thumbnail?.url, 'https://example.com/cover.jpg');
  assert.equal(finalEmbed.footer, undefined);
  assert.match(String(finalEmbed.description), /^`0:08` ━*●━* `3:50`\n-# Ends <t:\d+:R>, requested by <@user-1>$/);
});





