import test from 'node:test';
import assert from 'node:assert/strict';

import { buildProgressBar, formatQueuePage } from '../src/bot/commands/commandHelpers.ts';
import { buildSessionStatusFooter, joinLinesWithinLimit } from '../src/bot/commands/helpers/formatting.ts';
import { CommandRouter } from '../src/bot/commandRouter.ts';
import { createTranslator } from '../src/i18n/index.ts';
import type { MessagePayload } from '../src/types/core.ts';

const de = createTranslator('de');

test('the progress bar labels live and unknown lengths in the reader language', () => {
  assert.equal(buildProgressBar(65, Number.NaN, 12, { isLive: true, t: createTranslator('es') }), '1:05 | En vivo');
  assert.equal(buildProgressBar(65, Number.NaN, 12, { isLive: false, t: de }), '1:05 | Unbekannt');
  assert.equal(buildProgressBar(65, Number.NaN, 12, { isLive: true }), '1:05 | Live');
});

test('the session footer and hidden line count are translated', () => {
  const session = {
    player: { loopMode: 'queue', volumePercent: 80 },
    settings: { dedupeEnabled: true, stayInVoiceEnabled: false },
  };
  assert.equal(buildSessionStatusFooter(session, de), 'Wiederholung queue | Lautstärke 80% | Duplikatschutz an | 24/7 aus');
  assert.equal(buildSessionStatusFooter(session), 'Loop queue | Vol 80% | Dedupe on | 24/7 off');

  const lines = Array.from({ length: 20 }, (_, i) => `${i + 1}. ${'x'.repeat(80)}`);
  assert.match(joinLinesWithinLimit(lines, 400, de), /\.\.\.und \d+ weitere$/);

  const page = formatQueuePage({
    player: {
      currentTrack: { title: 'Song', duration: '3:00' },
      pendingTracks: [],
      getProgressSeconds: () => 0,
      loopMode: 'off',
      volumePercent: 100,
    },
    settings: {},
  }, 1, de);
  assert.equal(page.footer, 'Wiederholung off | Lautstärke 100% | Duplikatschutz aus | 24/7 aus');
});

test('a bare mention is answered in the community language', async () => {
  const sent: MessagePayload[] = [];
  const router = new CommandRouter({
    config: {
      prefix: '!',
      enableEmbeds: false,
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
      async sendMessage(_channelId: string, payload: MessagePayload) {
        sent.push(payload);
        return { id: 'm1' };
      },
      async editMessage() {},
    },
    gateway: { on() {}, off() {} },
    sessions: { on() {} },
    guildConfigs: { async get() { return { prefix: '?', settings: { language: 'de' } }; } },
    voiceStateStore: { countUsersInChannel() { return 1; } },
    lyrics: null,
    library: null,
    permissionService: null,
    botUserId: 'bot-1',
    startedAt: Date.now(),
  } as unknown as ConstructorParameters<typeof CommandRouter>[0]);

  try {
    await router.handleMessage({ id: 'msg-1', channel_id: 'text-1', guild_id: 'guild-1', content: '<@bot-1>', author: { id: 'user-1' } } as never);
  } finally {
    if (router.weeklySweepHandle) clearInterval(router.weeklySweepHandle);
    if (router.ephemeralCleanupHandle) clearInterval(router.ephemeralCleanupHandle);
  }

  assert.equal(sent.length, 1);
  assert.match(String(sent[0]?.content), /Mit `\?help` siehst du alle Befehle\./);
});
