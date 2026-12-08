import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PRESENCE_MAX_PER_WINDOW,
  PRESENCE_SLOT_COUNT,
  PRESENCE_WINDOW_MS,
  PresenceController,
  createPresenceText,
  type GatewayPresence,
} from '../src/app/presence.ts';

function rotationTexts(stats: { guildCount: number | null; sessionCount: number | null }, botName = 'Vinto'): string[] {
  const texts: string[] = [];
  let index = 0;
  for (let step = 0; step < PRESENCE_SLOT_COUNT; step += 1) {
    const next = createPresenceText(stats, index, botName);
    texts.push(next.text);
    index = next.nextIndex;
  }
  return texts;
}

test('the rotation includes the help hint and the active session count', () => {
  const texts = rotationTexts({ guildCount: 120, sessionCount: 7 });
  assert.ok(texts.includes('@Vinto help'));
  assert.ok(texts.includes('7 active sessions'));
  assert.ok(texts.includes('120 guilds tuned in'));
  assert.equal(rotationTexts({ guildCount: 1, sessionCount: 1 }).includes('1 active session'), true);
});

test('slots without data are skipped instead of showing zero', () => {
  const texts = rotationTexts({ guildCount: null, sessionCount: 0 });
  assert.equal(texts.some((text) => /\d/.test(text)), false);
  assert.ok(texts.includes('@Vinto help'));
});

test('the help hint uses the bot name and no presence text has emoji or dashes', () => {
  const texts = rotationTexts({ guildCount: 3, sessionCount: 2 }, 'Tunes');
  assert.ok(texts.includes('@Tunes help'));
  const forbidden = [0x2013, 0x2014, 0xb7, 0x2022].map((code) => String.fromCharCode(code));
  for (const text of texts) {
    assert.equal(forbidden.some((mark) => text.includes(mark)), false);
    assert.doesNotMatch(text, /\p{Extended_Pictographic}/u);
  }
});

function createController(now: { value: number }) {
  const sent: GatewayPresence[] = [];
  const controller = new PresenceController({
    send: (presence) => {
      sent.push(presence);
      return true;
    },
    collect: async () => ({ guildCount: 10, sessionCount: 2 }),
    botName: () => 'Vinto',
    now: () => now.value,
  });
  return { controller, sent };
}

test('the status turns idle after two failed NodeLink probes and back on recovery', async () => {
  const now = { value: 0 };
  const { controller, sent } = createController(now);
  controller.initialPresence({ guildCount: 10, sessionCount: 0 });

  assert.equal(await controller.noteNodeLinkProbe(false), false);
  assert.equal(sent.length, 0);
  assert.equal(await controller.noteNodeLinkProbe(false), true);
  assert.equal(sent.at(-1)?.status, 'idle');
  assert.equal(await controller.noteNodeLinkProbe(false), false);

  now.value += 1_000;
  assert.equal(await controller.noteNodeLinkProbe(true), true);
  assert.equal(sent.at(-1)?.status, 'online');
  assert.equal(sent.length, 2);
});

test('no more than five presence updates go out per 20 seconds', async () => {
  const now = { value: 0 };
  const { controller, sent } = createController(now);
  controller.initialPresence({ guildCount: 10, sessionCount: 0 });

  for (let step = 0; step < 20; step += 1) {
    await controller.rotate('interval');
    now.value += 100;
  }
  assert.equal(sent.length, PRESENCE_MAX_PER_WINDOW);

  now.value += PRESENCE_WINDOW_MS;
  await controller.rotate('interval');
  assert.equal(sent.length, PRESENCE_MAX_PER_WINDOW + 1);
});

test('a status change dropped by the limit is sent with the next probe', async () => {
  const now = { value: 0 };
  const { controller, sent } = createController(now);
  controller.initialPresence({ guildCount: 10, sessionCount: 0 });
  for (let step = 0; step < PRESENCE_MAX_PER_WINDOW; step += 1) await controller.rotate('interval');
  const before = sent.length;

  await controller.noteNodeLinkProbe(false);
  await controller.noteNodeLinkProbe(false);
  assert.equal(sent.length, before);

  now.value += PRESENCE_WINDOW_MS + 1;
  assert.equal(await controller.noteNodeLinkProbe(false), true);
  assert.equal(sent.at(-1)?.status, 'idle');
});
