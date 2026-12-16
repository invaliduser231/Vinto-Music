import test from 'node:test';
import assert from 'node:assert/strict';

import { WelcomeMessenger, buildWelcomeText, welcomeChannelCandidates } from '../src/bot/services/welcomeMessage.ts';

const guild = {
  id: '1474874137937518680',
  system_channel_id: '30',
  channels: [
    { id: '12', type: 0, position: 2 },
    { id: '11', type: 0, position: 1 },
    { id: '13', type: 2, position: 0 },
    { id: '30', type: 0, position: 5 },
  ],
};

test('the system channel comes first, then text channels in their order', () => {
  assert.deepEqual(welcomeChannelCandidates(guild), ['30', '11', '12']);
  assert.deepEqual(welcomeChannelCandidates({ id: '1', channels: null }), []);
});

test('the welcome text uses the prefix, the guild language and the dashboard link', () => {
  const english = buildWelcomeText(guild, { prefix: '?', fallbackLocale: 'en', dashboardUrl: 'https://dash.example' });
  assert.match(english, /`\?play </);
  assert.match(english, /https:\/\/dash\.example/);

  const german = buildWelcomeText({ ...guild, preferred_locale: 'de' }, { prefix: '!', fallbackLocale: 'en', dashboardUrl: null });
  assert.match(german, /Sprachkanal/);
  assert.doesNotMatch(german, /Dashboard/);
});

test('the welcome goes to the first channel the bot may write in, once per guild', async () => {
  const sent: string[] = [];
  const messenger = new WelcomeMessenger({
    canSend: async (_guildId, channelId) => channelId !== '30',
    send: async (channelId) => { sent.push(channelId); },
    prefix: '!',
    fallbackLocale: 'en',
    dashboardUrl: null,
  });

  assert.equal(await messenger.greet(guild), '11');
  assert.equal(await messenger.greet(guild), null);
  assert.deepEqual(sent, ['11']);
});

test('a failed send moves on to the next channel', async () => {
  const sent: string[] = [];
  const messenger = new WelcomeMessenger({
    canSend: async () => null,
    send: async (channelId) => {
      if (channelId === '30') throw new Error('Missing Access');
      sent.push(channelId);
    },
    prefix: '!',
    fallbackLocale: 'en',
    dashboardUrl: null,
  });

  assert.equal(await messenger.greet(guild), '11');
  assert.deepEqual(sent, ['11']);
});
