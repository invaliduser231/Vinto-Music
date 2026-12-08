import test from 'node:test';
import assert from 'node:assert/strict';

import { instanceDiscoveryUrl, resolveMediaBase } from '../src/integrations/fluxerInstance.ts';

test('instanceDiscoveryUrl drops the api version from the base', () => {
  assert.equal(instanceDiscoveryUrl('https://api.fluxer.app/v1'), 'https://api.fluxer.app/.well-known/fluxer');
  assert.equal(instanceDiscoveryUrl('https://chat.example.com/api/v1/'), 'https://chat.example.com/api/.well-known/fluxer');
});

test('resolveMediaBase keeps the configured override without asking the instance', async () => {
  let calls = 0;
  const media = await resolveMediaBase('https://api.fluxer.app/v1', 'https://cdn.example.com/', {
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  assert.equal(media, 'https://cdn.example.com');
  assert.equal(calls, 0);
});

test('resolveMediaBase reads the media endpoint from discovery', async () => {
  const urls: string[] = [];
  const media = await resolveMediaBase('https://api.fluxer.app/v1', null, {
    fetchImpl: async (url) => {
      urls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({ endpoints: { media: 'https://media.example.com/' } }),
      };
    },
  });

  assert.deepEqual(urls, ['https://api.fluxer.app/.well-known/fluxer']);
  assert.equal(media, 'https://media.example.com');
});

test('resolveMediaBase returns null when discovery fails', async () => {
  const media = await resolveMediaBase('https://api.fluxer.app/v1', null, {
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  });
  assert.equal(media, null);

  const thrown = await resolveMediaBase('https://api.fluxer.app/v1', null, {
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(thrown, null);
});
