import test from 'node:test';
import assert from 'node:assert/strict';

import { buildEmbed, COLORS, makeResponder } from '../src/bot/messageFormatter.ts';
import { buildStatusPayload } from '../src/bot/commands/responseUtils.ts';
import { queuedTrackPosition, queuedTrackText, trackHeadline } from '../src/bot/commands/helpers/formatting.ts';
import { createTranslator } from '../src/i18n/index.ts';
import type { EmbedPayload, MessagePayload } from '../src/types/core.ts';

function captureResponder() {
  const sent: MessagePayload[] = [];
  const responder = makeResponder({
    async sendMessage(_channelId: string, payload: MessagePayload) {
      sent.push(payload);
      return { id: 'm1' };
    },
  });
  return { sent, responder };
}

test('status replies carry no generic title, brand footer or timestamp', async () => {
  const { sent, responder } = captureResponder();
  await responder.success('c', 'Done.');
  await responder.info('c', 'Fyi.');
  await responder.warning('c', 'Careful.');
  await responder.error('c', 'Broken.');

  const embeds = sent.map((payload) => payload.embeds?.[0] as EmbedPayload);
  assert.deepEqual(embeds.map((embed) => embed.color), [COLORS.success, COLORS.info, COLORS.warning, COLORS.error]);
  for (const embed of embeds) {
    assert.equal(embed.title, undefined);
    assert.equal(embed.footer, undefined);
    assert.equal(embed.timestamp, undefined);
  }
});

test('a caller title becomes the embed title and the text the description', async () => {
  const { sent, responder } = captureResponder();
  await responder.info('c', '', [{ name: 'Filter', value: 'none' }], null, { title: 'Audio effects' });
  const embed = sent[0]?.embeds?.[0] as EmbedPayload;
  assert.equal(embed.title, 'Audio effects');
  assert.equal(embed.description, undefined);
});

test('minimal mode renders a caller title as a heading', async () => {
  const { sent, responder } = captureResponder();
  await responder.info('c', 'Body', null, null, { title: 'Heading', minimalMode: true });
  assert.equal(sent[0]?.content, '### Heading\nBody');
});

test('footers only appear when passed and keep their text as is', () => {
  assert.equal(buildEmbed({ description: 'x' }).footer, undefined);
  assert.deepEqual(buildEmbed({ description: 'x', footer: 'Page 1 of 2' }).footer, { text: 'Page 1 of 2' });
});

test('the working state has no title', () => {
  const payload = buildStatusPayload({}, 'working', 'Looking up...');
  const embed = payload.embeds?.[0] as EmbedPayload;
  assert.equal(embed.title, undefined);
  assert.equal(embed.color, COLORS.brand);
});

test('queued track text names the track and its position with a live time', () => {
  const t = createTranslator('en');
  const current = { title: 'Weird Fishes', duration: '5:00', artist: 'Radiohead' };
  const ahead = { title: 'Kids', duration: '5:00' };
  const added = { title: 'Massive Attack - Teardrop (Official Video)', duration: '5:29', artist: 'Massive Attack', url: 'https://example.com/t' };
  const player = { currentTrack: current, pendingTracks: [ahead, added], getProgressSeconds: () => 60 };

  const text = queuedTrackText(t, player, added);
  const [line, detail] = text.split('\n');
  assert.equal(line, 'Queued [**Teardrop**](<https://example.com/t>), Massive Attack');
  assert.match(detail ?? '', /^-# Position 2, plays <t:\d+:R>$/);
});

test('queued track position drops the time when a duration is unknown', () => {
  const t = createTranslator('en');
  const added = { title: 'B', duration: '3:00' };
  const player = { currentTrack: { title: 'Live', duration: 'Live', isLive: true }, pendingTracks: [added] };
  assert.equal(queuedTrackPosition(player, added, t), 'Position 1');
  assert.equal(queuedTrackPosition(player, { title: 'other' }, t), '');
});

test('track headline escapes markdown in title and artist', () => {
  assert.equal(trackHeadline({ title: 'a*b', artist: '_x_' }), '**a\\*b**, \\_x\\_');
});
