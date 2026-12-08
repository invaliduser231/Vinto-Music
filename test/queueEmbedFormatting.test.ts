import test from 'node:test';
import assert from 'node:assert/strict';

import { formatHistoryPage, formatQueuePage } from '../src/bot/commands/commandHelpers.ts';
import { formatSearchResult } from '../src/bot/commands/helpers/formatting.ts';

type QueueTrack = {
  title: string;
  duration: string;
  requestedBy: string;
  artist?: string;
};

function makeTrack(index: number, titleLength = 280): QueueTrack {
  const base = `Track ${index} `;
  const filler = 'x'.repeat(Math.max(0, titleLength - base.length));
  return {
    title: `${base}${filler}`,
    duration: '3:45',
    requestedBy: '123456789012345678',
  };
}

function hasBalancedBoldMarkers(text: string) {
  return ((String(text).match(/\*\*/g) ?? []).length % 2) === 0;
}

test('formatQueuePage puts the whole queue into the description and stays within the limit', () => {
  const session = {
    player: {
      pendingTracks: Array.from({ length: 10 }, (_, i) => makeTrack(i + 1, 320)),
      currentTrack: makeTrack(0, 900),
      loopMode: 'off',
      volumePercent: 100,
      getProgressSeconds: () => 6,
    },
    settings: {
      dedupeEnabled: false,
      stayInVoiceEnabled: false,
    },
  };

  const payload = formatQueuePage(session, 1);
  const lines = payload.description.split('\n');

  assert.equal(payload.title, 'Queue');
  assert.equal(payload.footer, null);
  assert.ok(payload.description.length <= 3900);
  assert.ok(hasBalancedBoldMarkers(payload.description));
  assert.match(lines[1] ?? '', /^-# Playing, 0:06 of 3:45, requested by <@123456789012345678>$/);
  assert.equal(lines.at(-1)?.startsWith('-# 10 tracks, 37:30 left, done <t:'), true);
  assert.ok(lines.includes('**Up next**'));

  const queueLines = lines.filter((line) => /^\d+\./.test(line));
  assert.equal(queueLines.length, 10);
  for (const line of queueLines) {
    assert.doesNotMatch(line, /requested by/);
    assert.match(line, /^\d+\. \*\*.+\*\* \([^)]+\)$/);
  }
});

test('queue lines name the artist and the summary lists only changed settings', () => {
  const session = {
    player: {
      currentTrack: { title: 'Radiohead - Weird Fishes', artist: 'Radiohead', duration: '5:18', url: 'https://example.com/w' },
      pendingTracks: Array.from({ length: 12 }, (_, i) => ({ title: `Song ${i + 1}`, artist: 'Massive Attack', duration: '5:00' })),
      loopMode: 'queue',
      volumePercent: 60,
      defaultVolumePercent: 100,
      getProgressSeconds: () => 102,
    },
    settings: { stayInVoiceEnabled: true },
  };

  const first = formatQueuePage(session, 1);
  const second = formatQueuePage(session, 2);
  const firstLines = first.description.split('\n');

  assert.equal(firstLines[0], '[**Weird Fishes**](<https://example.com/w>), Radiohead');
  assert.equal(firstLines[1], '-# Playing, 1:42 of 5:18');
  assert.ok(firstLines.includes('1. **Song 1**, Massive Attack (5:00)'));
  assert.match(firstLines.at(-1) ?? '', /, loop queue, 24\/7 on, volume 60%$/);
  assert.equal(first.footer, 'Page 1 of 2');
  assert.ok(second.description.includes('11. **Song 11**, Massive Attack (5:00)'));
  assert.equal(second.footer, 'Page 2 of 2');
});

test('formatHistoryPage lists tracks in the description with a page footer', () => {
  const session = {
    player: {
      historyTracks: Array.from({ length: 30 }, (_, i) => makeTrack(i + 1, 320)),
    },
  };

  const payload = formatHistoryPage(session, 1);
  assert.equal(payload.title, 'Recently played');
  assert.equal(payload.footer, 'Page 1 of 3');
  assert.ok(hasBalancedBoldMarkers(payload.description));
  assert.match(payload.description, /\n\n-# 30 tracks$/);

  const lines = payload.description.split('\n').filter((line) => /^\d+\./.test(line));
  assert.equal(lines.length, 10);
  for (const line of lines) {
    assert.match(line, /^\d+\. \*\*.+\*\* \([^)]+\), requested by <@\d+>$/);
  }
});

test('queue lines escape markdown and mentions from track titles', () => {
  const session = {
    player: {
      currentTrack: { title: '**Loud** @everyone', duration: '3:00', requestedBy: '123456789' },
      pendingTracks: [{ title: '||spoiler|| <@1> ~~x~~', duration: '2:00', requestedBy: '123456789' }],
      getProgressSeconds: () => 0,
    },
  };

  const text = formatQueuePage(session, 1).description;
  assert.match(text, /\*\*\\\*\\\*Loud\\\*\\\* \\@everyone\*\*/);
  assert.match(text, /\\\|\\\|spoiler\\\|\\\| \\<@1\\> \\~\\~x\\~\\~/);
  assert.doesNotMatch(text, /(^|[^\\])@everyone/);
});

test('search results show the title on one line and artist, length and source below', () => {
  assert.equal(
    formatSearchResult({ title: 'Kavinsky - Nightcall (Official Video)', artist: 'Kavinsky', duration: '4:18', source: 'youtube', url: 'https://example.com/n' }, 1),
    '**1.** [Nightcall](<https://example.com/n>)\n-# Kavinsky, 4:18, YouTube',
  );
  assert.equal(formatSearchResult({ title: 'Plain' }, 2), '**2.** Plain');
});
