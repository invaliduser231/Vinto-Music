import test from 'node:test';
import assert from 'node:assert/strict';

import {
  attachmentTrackData,
  buildVideoThumbnailUrl,
  collectPlayableAttachments,
  collectPlayableAttachmentUrls,
  resolvePlayAttachmentQuery,
} from '../src/bot/commands/helpers/attachments.ts';

const SIGNED = 'https://media.example/attachments/1/2/clip.mp4?ex=69fba4b5&is=69fa5335&hm=5586be3ae70411fe6582431649e2f28abc6c201e4f12a4f43a3256b72b90d3de';

test('collects audio and video attachments by content type or file name', () => {
  const urls = collectPlayableAttachmentUrls({
    attachments: [
      { url: 'https://cdn.example/a.bin', filename: 'a.bin', content_type: 'audio/mpeg' },
      { url: 'https://cdn.example/clip.mp4', filename: 'clip.mp4' },
      { url: 'https://cdn.example/image.png', filename: 'image.png', content_type: 'image/png' },
      { url: 'https://cdn.example/old.mp3', filename: 'old.mp3', expired: true },
      { url: 'https://cdn.example/empty.mp3', filename: 'empty.mp3', size: 0 },
      { url: null, filename: 'missing.mp3' },
    ],
  });

  assert.deepEqual(urls, ['https://cdn.example/a.bin', 'https://cdn.example/clip.mp4']);
});

test('returns nothing when the message has no attachments', () => {
  assert.deepEqual(collectPlayableAttachmentUrls({}), []);
  assert.deepEqual(collectPlayableAttachmentUrls(null), []);
});

test('an attachment track uses the attachment metadata instead of the url', () => {
  const [attachment] = collectPlayableAttachments({
    attachments: [{ url: 'https://cdn.example/song.mp3?ex=1', filename: 'song.mp3', title: 'My Song', content_type: 'audio/mpeg', duration: 185, size: 4000 }],
  });
  assert.ok(attachment);
  assert.deepEqual(attachmentTrackData(attachment), {
    title: 'My Song',
    url: 'https://cdn.example/song.mp3?ex=1',
    duration: '3:05',
    source: 'http-audio',
    isLive: false,
    thumbnailUrl: null,
  });

  const [untitled] = collectPlayableAttachments({ attachments: [{ url: 'https://cdn.example/b.ogg', filename: 'b.ogg', content_type: 'audio/ogg' }] });
  assert.equal(attachmentTrackData(untitled!).title, 'b.ogg');
  assert.equal(attachmentTrackData(untitled!).duration, 'Unknown');
});

test('a video attachment gets a still frame from the media proxy and keeps the signature', () => {
  const [video] = collectPlayableAttachments({
    attachments: [{ url: SIGNED, filename: 'clip.mp4', content_type: 'video/mp4', width: 1920, height: 1080 }],
  });
  const thumbnail = new URL(attachmentTrackData(video!).thumbnailUrl!);
  const signed = new URL(SIGNED);

  for (const key of ['ex', 'is', 'hm']) assert.equal(thumbnail.searchParams.get(key), signed.searchParams.get(key));
  assert.equal(thumbnail.searchParams.get('format'), 'jpg');
  assert.equal(thumbnail.searchParams.get('width'), '640');
  assert.equal(thumbnail.searchParams.get('height'), '360');
  assert.equal(thumbnail.pathname, signed.pathname);

  const unsized = new URL(buildVideoThumbnailUrl({ url: SIGNED, width: null, height: null })!);
  assert.equal(unsized.searchParams.get('width'), '640');
  assert.equal(unsized.searchParams.get('height'), '640');
});

test('play without arguments takes the audio from the replied message', () => {
  const resolved = resolvePlayAttachmentQuery({
    content: '!play',
    referenced_message: {
      flags: 1 << 13,
      attachments: [{ url: 'https://cdn.example/voice-message.ogg', filename: 'voice-message.ogg', content_type: 'audio/ogg', duration: 12 }],
    },
  });
  assert.equal(resolved?.tracks[0]?.title, 'voice-message.ogg');
  assert.equal(resolved?.tracks[0]?.duration, '0:12');
  assert.equal(resolved?.url, null);
});

test('play without arguments takes a link from a reply or a forwarded message', () => {
  assert.deepEqual(resolvePlayAttachmentQuery({
    referenced_message: { content: 'listen to https://soundcloud.com/a/b now', attachments: [] },
  }), { tracks: [], url: 'https://soundcloud.com/a/b' });

  const forwarded = resolvePlayAttachmentQuery({
    referenced_message: {
      content: '',
      message_snapshots: [{ attachments: [{ url: 'https://cdn.example/track.flac', filename: 'track.flac', content_type: 'audio/flac' }] }],
    },
  });
  assert.equal(forwarded?.tracks[0]?.url, 'https://cdn.example/track.flac');

  assert.equal(resolvePlayAttachmentQuery({ content: '!play' }), null);
  assert.equal(resolvePlayAttachmentQuery({ referenced_message: null }), null);
});

test('own attachments win over the replied message', () => {
  const resolved = resolvePlayAttachmentQuery({
    attachments: [{ url: 'https://cdn.example/own.mp3', filename: 'own.mp3' }],
    referenced_message: { content: 'https://example.com/other.mp3' },
  });
  assert.equal(resolved?.tracks[0]?.url, 'https://cdn.example/own.mp3');
});
