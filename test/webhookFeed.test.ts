import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildFluxerWebhookPayload,
  buildJsonWebhookPayload,
  isFluxerWebhookUrl,
} from '../src/bot/webhookFeed.ts';
import { SUPPRESS_NOTIFICATIONS_FLAG } from '../src/bot/messageFormatter.ts';

const API_BASE = 'https://api.fluxer.app/v1';

const event = {
  type: 'track_start',
  guildId: 'guild-1',
  voiceChannelId: 'voice-1',
  text: 'Now playing in <#voice-1>: **Song** @everyone (3:00) by <@user-1>',
  markdown: 'Now playing: **\\*\\*Song\\*\\* \\@everyone** (3:00) | <@user-1>',
  track: {
    title: '**Song** @everyone',
    artist: 'Artist',
    url: 'https://example.com/song',
    duration: '3:00',
    source: 'deezer',
    requestedBy: 'user-1',
  },
};

test('only webhook urls on the fluxer api host count as fluxer webhooks', () => {
  assert.equal(isFluxerWebhookUrl('https://api.fluxer.app/v1/webhooks/123456/abc-DEF_token', API_BASE), true);
  assert.equal(isFluxerWebhookUrl('https://api.fluxer.app/webhooks/123456/token', API_BASE), true);
  assert.equal(isFluxerWebhookUrl('https://hooks.example.com/v1/webhooks/123456/token', API_BASE), false);
  assert.equal(isFluxerWebhookUrl('https://api.fluxer.app/v1/channels/1/messages', API_BASE), false);
  assert.equal(isFluxerWebhookUrl('not a url', API_BASE), false);
  assert.equal(isFluxerWebhookUrl('https://api.fluxer.app/v1/webhooks/1/t', null), false);
  assert.equal(isFluxerWebhookUrl('https://fluxer.com/api/v1/webhooks/123456/token', API_BASE), true);
  assert.equal(isFluxerWebhookUrl('https://api.fluxer.app/v1/webhooks/123456/token', 'https://fluxer.com/api/v1'), true);
  assert.equal(isFluxerWebhookUrl('https://chat.example.com/api/v1/webhooks/123456/token', 'https://fluxer.com/api/v1'), false);
});

test('fluxer webhooks get a silent embed posted as Vinto', () => {
  const payload = buildFluxerWebhookPayload(event, { avatarUrl: 'https://cdn.example/avatar.png' });

  assert.equal(payload.username, 'Vinto');
  assert.equal(payload.avatar_url, 'https://cdn.example/avatar.png');
  assert.equal(payload.flags, SUPPRESS_NOTIFICATIONS_FLAG);
  assert.equal(typeof payload.nonce, 'string');
  assert.ok(String(payload.nonce).length <= 32);
  assert.deepEqual(payload.allowed_mentions?.parse, []);
  assert.equal(payload.embeds?.[0]?.description, event.markdown);
  assert.equal(payload.content, undefined);
});

test('fluxer webhook embeds escape plain text when no markdown is given', () => {
  const payload = buildFluxerWebhookPayload({ ...event, markdown: null, track: null, text: 'Queue **empty** @here' });
  assert.equal(payload.embeds?.[0]?.description, 'Queue \\*\\*empty\\*\\* \\@here');
  assert.equal(payload.avatar_url, undefined);
});

test('other webhooks receive structured json', () => {
  const payload = buildJsonWebhookPayload(event);

  assert.equal(payload.type, 'track_start');
  assert.equal(payload.guildId, 'guild-1');
  assert.equal(payload.voiceChannelId, 'voice-1');
  assert.equal(payload.text, event.text);
  assert.deepEqual(payload.track, {
    title: '**Song** @everyone',
    artist: 'Artist',
    url: 'https://example.com/song',
    duration: '3:00',
    source: 'deezer',
    requestedBy: 'user-1',
  });
  assert.ok(!Number.isNaN(Date.parse(payload.timestamp)));
  assert.equal(buildJsonWebhookPayload({ ...event, track: null }).track, null);
});
