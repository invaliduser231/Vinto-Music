import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ListenBrainzApiError,
  ListenBrainzClient,
  normalizeListenBrainzToken,
} from '../src/integrations/listenbrainz/ListenBrainzClient.ts';

type FetchCall = { url: string; method: string; headers: Record<string, string>; body: unknown };

function stubFetch(t: { after: (fn: () => void) => void }, responses: Array<{ status?: number; body: unknown }>) {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  let index = 0;

  globalThis.fetch = (async (input: unknown, init?: Record<string, unknown>) => {
    calls.push({
      url: String(input),
      method: String(init?.method ?? 'GET'),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body != null ? JSON.parse(String(init.body)) : null,
    });
    const response = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return {
      ok: (response?.status ?? 200) < 400,
      status: response?.status ?? 200,
      text: async () => JSON.stringify(response?.body ?? {}),
    };
  }) as typeof globalThis.fetch;

  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

const TOKEN = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';

test('validateToken returns the user name for a valid token', async (t) => {
  const calls = stubFetch(t, [{ body: { code: 200, valid: true, user_name: 'brainzuser' } }]);
  const client = new ListenBrainzClient();

  assert.equal(await client.validateToken(TOKEN), 'brainzuser');
  assert.equal(calls[0]?.url, 'https://api.listenbrainz.org/1/validate-token');
  assert.equal(calls[0]?.headers.authorization, `Token ${TOKEN}`);
});

test('validateToken returns null when listenbrainz reports the token as invalid', async (t) => {
  stubFetch(t, [{ body: { code: 200, valid: false, message: 'Token invalid.' } }]);
  assert.equal(await new ListenBrainzClient().validateToken(TOKEN), null);
});

test('a finished track is submitted as a single listen with its timestamp', async (t) => {
  const calls = stubFetch(t, [{ body: { status: 'ok' } }]);
  const client = new ListenBrainzClient({ clientVersion: '1.2.3' });

  await client.submitListen(TOKEN, { artist: 'M83', track: 'Midnight City', album: null, duration: 243, timestamp: 1_700_000_000 });

  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.url, 'https://api.listenbrainz.org/1/submit-listens');
  assert.deepEqual(calls[0]?.body, {
    listen_type: 'single',
    payload: [{
      listened_at: 1_700_000_000,
      track_metadata: {
        artist_name: 'M83',
        track_name: 'Midnight City',
        additional_info: {
          submission_client: 'Vinto',
          media_player: 'Vinto',
          submission_client_version: '1.2.3',
          duration_ms: 243_000,
        },
      },
    }],
  });
});

test('now playing is sent without a timestamp', async (t) => {
  const calls = stubFetch(t, [{ body: { status: 'ok' } }]);
  await new ListenBrainzClient().updateNowPlaying(TOKEN, { artist: 'M83', track: 'Midnight City', album: 'Hurry Up' });

  const body = calls[0]?.body as { listen_type: string; payload: Array<Record<string, unknown>> };
  assert.equal(body.listen_type, 'playing_now');
  assert.equal('listened_at' in body.payload[0]!, false);
  assert.equal((body.payload[0]!.track_metadata as Record<string, unknown>).release_name, 'Hurry Up');
});

test('a rejected token surfaces as invalidToken without retrying', async (t) => {
  const calls = stubFetch(t, [{ status: 401, body: { code: 401, error: 'Invalid authorization token.' } }]);

  await assert.rejects(
    () => new ListenBrainzClient().submitListen(TOKEN, { artist: 'a', track: 'b', timestamp: 1 }),
    (err: unknown) => err instanceof ListenBrainzApiError && err.invalidToken && err.message === 'Invalid authorization token.',
  );
  assert.equal(calls.length, 1);
});

test('normalizeListenBrainzToken accepts uuid tokens and rejects junk', () => {
  assert.equal(normalizeListenBrainzToken(`  ${TOKEN} `), TOKEN);
  assert.equal(normalizeListenBrainzToken('status'), null);
  assert.equal(normalizeListenBrainzToken('<token>'), null);
});
