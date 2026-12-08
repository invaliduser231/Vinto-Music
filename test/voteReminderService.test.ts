import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { VoteReminderService } from '../src/bot/services/voteReminderService.ts';
import { createTranslator } from '../src/i18n/index.ts';
import { SUPPORTED_LOCALES } from '../src/i18n/types.ts';

test('every language opens the reminder with exactly one heart', () => {
  for (const locale of SUPPORTED_LOCALES) {
    const text = createTranslator(locale)('vote.reminder', { user: 'u', link: 'l' });
    assert.ok(text.startsWith('💜 '), locale);
    assert.equal(text.split('💜').length, 2, locale);
  }
});

const USER = '100000000000000001';
const OTHER = '100000000000000002';

function createCollection() {
  const reminded = new Set<string>();
  return {
    reminded,
    async updateOne(filter: Record<string, unknown>) {
      const userId = String(filter.userId);
      if (reminded.has(userId)) return { upsertedCount: 0 };
      reminded.add(userId);
      return { upsertedCount: 1 };
    },
  };
}

function createService(options: { voters?: string[]; collection?: ReturnType<typeof createCollection> } = {}) {
  const collection = options.collection ?? createCollection();
  const sent: Array<{ channelId: string; content: string; allowed: unknown }> = [];
  const sessions = new EventEmitter();
  const service = new VoteReminderService({
    collection,
    voteUrl: 'https://fluxerlist.com/bots/vinto',
    afterTracks: 5,
    hasVoted: (userId) => (options.voters ?? []).includes(userId),
    rest: {
      async sendMessage(channelId, payload) {
        sent.push({ channelId, content: String(payload.content ?? ''), allowed: payload.allowed_mentions });
      },
    },
    botUserId: 'bot-1',
  });
  service.bind(sessions as never);
  return { service, sessions, sent, collection };
}

const SESSION = {
  guildId: '111111111',
  textChannelId: '222222222',
  settings: { musicLogChannelId: null, minimalMode: false },
};

function finish(sessions: EventEmitter, requestedBy: string, extra: Record<string, unknown> = {}, session: unknown = SESSION) {
  sessions.emit('trackEnd', { session, track: { requestedBy }, skipped: false, seekRestart: false, ...extra });
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

test('the reminder goes out once after the fifth finished track of a requester', async () => {
  const { sessions, sent } = createService();

  for (let index = 0; index < 4; index += 1) finish(sessions, USER);
  await settle();
  assert.equal(sent.length, 0);

  finish(sessions, USER);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.channelId, '222222222');
  assert.equal(
    sent[0]?.content,
    `💜 Thanks for listening, <@${USER}>. If Vinto is useful to you, a [vote on FluxerList](<https://fluxerlist.com/bots/vinto>) helps other communities find it and unlocks voter perks.\n-# You only get this message once.`,
  );
  assert.deepEqual(sent[0]?.allowed, { parse: [], users: [], roles: [], replied_user: false });

  for (let index = 0; index < 10; index += 1) finish(sessions, USER);
  await settle();
  assert.equal(sent.length, 1);
});

test('skipped tracks and seek restarts do not count', async () => {
  const { sessions, sent } = createService();

  for (let index = 0; index < 4; index += 1) finish(sessions, USER);
  finish(sessions, USER, { skipped: true });
  finish(sessions, USER, { seekRestart: true });
  await settle();
  assert.equal(sent.length, 0);
});

test('every requester is counted separately', async () => {
  const { sessions, sent } = createService();

  for (let index = 0; index < 4; index += 1) {
    finish(sessions, USER);
    finish(sessions, OTHER);
  }
  finish(sessions, OTHER);
  await settle();

  assert.equal(sent.length, 1);
  assert.match(sent[0]?.content ?? '', new RegExp(OTHER));
});

test('voters, the bot itself and minimal mode never get the reminder', async () => {
  const voted = createService({ voters: [USER] });
  for (let index = 0; index < 5; index += 1) finish(voted.sessions, USER);

  const bot = createService();
  for (let index = 0; index < 5; index += 1) finish(bot.sessions, 'bot-1');

  const minimal = createService();
  const quietSession = { ...SESSION, settings: { musicLogChannelId: null, minimalMode: true } };
  for (let index = 0; index < 5; index += 1) finish(minimal.sessions, USER, {}, quietSession);

  await settle();
  assert.equal(voted.sent.length, 0);
  assert.equal(bot.sent.length, 0);
  assert.equal(minimal.sent.length, 0);
});

test('a reminder stored before a restart is not sent again', async () => {
  const collection = createCollection();
  collection.reminded.add(USER);
  const { sessions, sent } = createService({ collection });

  for (let index = 0; index < 5; index += 1) finish(sessions, USER);
  await settle();
  assert.equal(sent.length, 0);
});

test('the music log channel wins over the command channel', async () => {
  const { sessions, sent } = createService();
  const logged = { ...SESSION, settings: { musicLogChannelId: '333333333', minimalMode: false } };

  for (let index = 0; index < 5; index += 1) finish(sessions, USER, {}, logged);
  await settle();
  assert.equal(sent[0]?.channelId, '333333333');
});
