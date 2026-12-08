import test from 'node:test';
import assert from 'node:assert/strict';

import { RestClient } from '../src/rest.ts';
import { MusicPlayer } from '../src/player/MusicPlayer.ts';
import {
  attachmentUrlExpiresAt,
  attachmentUrlNeedsRefresh,
  refreshExpiringAttachmentUrls,
} from '../src/player/musicPlayer/attachmentUrls.ts';

const HM = 'a'.repeat(64);

function signedUrl(expiresAtMs: number, name = 'song.mp3') {
  const ex = Math.floor(expiresAtMs / 1_000).toString(16).padStart(8, '0');
  return `https://media.example/attachments/1/2/${name}?ex=${ex}&is=69fa5335&hm=${HM}`;
}

test('signed attachment urls report their expiry', () => {
  const now = Date.UTC(2026, 11, 8);
  const url = signedUrl(now + 30 * 60_000);

  assert.equal(attachmentUrlExpiresAt(url), Math.floor((now + 30 * 60_000) / 1_000) * 1_000);
  assert.equal(attachmentUrlNeedsRefresh(url, now), true);
  assert.equal(attachmentUrlNeedsRefresh(signedUrl(now + 5 * 3_600_000), now), false);
  assert.equal(attachmentUrlNeedsRefresh('https://example.com/song.mp3', now), false);
  assert.equal(attachmentUrlNeedsRefresh(`https://media.example/a.mp3?ex=00000000&is=0&hm=${HM}&uc=dp`, now), false);
  assert.equal(attachmentUrlNeedsRefresh('not a url', now), false);
});

test('only urls close to expiry are refreshed, together with their thumbnail', async () => {
  const now = Date.now();
  const stale = signedUrl(now + 10 * 60_000, 'clip.mp4');
  const fresh = signedUrl(now + 10 * 3_600_000);
  const renewed = signedUrl(now + 20 * 3_600_000, 'clip.mp4');
  const thumbnail = `${stale}&format=jpg&width=640&height=360`;
  const tracks: Array<{ url: string; thumbnailUrl: string | null; nodelinkEncodedTrack?: string | null; nodelinkInfo?: Record<string, unknown> | null }> = [
    { url: stale, thumbnailUrl: thumbnail, nodelinkEncodedTrack: 'encoded', nodelinkInfo: {} },
    { url: fresh, thumbnailUrl: null },
  ];
  const calls: string[][] = [];

  const changed = await refreshExpiringAttachmentUrls(tracks, async (urls) => {
    calls.push(urls);
    return new Map([[stale, renewed]]);
  }, now);

  assert.equal(changed, 1);
  assert.deepEqual(calls, [[stale]]);
  assert.equal(tracks[0]!.url, renewed);
  assert.equal(tracks[0]!.nodelinkEncodedTrack, null);
  const refreshedThumbnail = new URL(tracks[0]!.thumbnailUrl!);
  assert.equal(refreshedThumbnail.searchParams.get('ex'), new URL(renewed).searchParams.get('ex'));
  assert.equal(refreshedThumbnail.searchParams.get('format'), 'jpg');
  assert.equal(tracks[1]!.url, fresh);
});

test('the rest client signs urls in batches of fifty', async () => {
  const originalFetch = global.fetch;
  const bodies: Array<{ url: string; body: { attachment_urls: string[] } }> = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { attachment_urls: string[] };
    bodies.push({ url: String(url), body });
    return new Response(JSON.stringify({
      refreshed_urls: body.attachment_urls.map((original) => ({ original, refreshed: `${original}&new=1` })),
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const rest = new RestClient({ token: 'test-token', base: 'https://api.fluxer.app/v1', maxRetries: 1 });
    const urls = Array.from({ length: 60 }, (_, index) => `https://media.example/a/${index}.mp3?ex=1`);
    const refreshed = await rest.refreshAttachmentUrls([...urls, urls[0]!]);

    assert.equal(bodies.length, 2);
    assert.equal(bodies[0]!.url, 'https://api.fluxer.app/v1/attachments/refresh-urls');
    assert.equal(bodies[0]!.body.attachment_urls.length, 50);
    assert.equal(bodies[1]!.body.attachment_urls.length, 10);
    assert.equal(refreshed.get(urls[59]!), `${urls[59]}&new=1`);
  } finally {
    global.fetch = originalFetch;
  }
});

test('the player refreshes an expiring attachment url before it starts the track', async () => {
  const now = Date.now();
  const stale = signedUrl(now + 5 * 60_000);
  const renewed = signedUrl(now + 20 * 3_600_000);
  const player = new MusicPlayer({} as never, {
    logger: null,
    refreshAttachmentUrls: async () => new Map([[stale, renewed]]),
  });
  const track = player.createTrackFromData({ title: 'Song', url: stale, source: 'http-audio', duration: '1:00' });
  let started: string | null = null;
  player._startHttpUrlPipeline = (async (url: string) => {
    started = url;
    throw new Error('stop here');
  }) as never;
  player.on('trackError', () => {});
  player.enqueueResolvedTracks([track]);

  await player.play().catch(() => null);

  assert.equal(started, renewed);
  player.stop?.();
});
