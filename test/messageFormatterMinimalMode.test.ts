import test from 'node:test';
import assert from 'node:assert/strict';

import { makeResponder, renderMinimalEmbedContent } from '../src/bot/messageFormatter.ts';
import type { MessagePayload } from '../src/types/core.ts';

test('renderMinimalEmbedContent flattens description and fields into compact text', () => {
  const content = renderMinimalEmbedContent('Queue updated.', [
    { name: 'Track', value: 'Song A' },
    { name: 'Requested By', value: '<@123>' },
  ]);

  assert.equal(content, 'Queue updated.\n**Track**: Song A\n**Requested By**: <@123>');
});

test('minimal mode uses the 4000 character bot message limit', () => {
  const content = renderMinimalEmbedContent('x'.repeat(5000), null);
  assert.equal(content.length, 4000);
  assert.equal(renderMinimalEmbedContent('y'.repeat(3000), null).length, 3000);
});

test('minimal mode and plain responder messages carry allowed_mentions', async () => {
  const sent: MessagePayload[] = [];
  const responder = makeResponder({
    async sendMessage(_channelId: string, payload: MessagePayload) {
      sent.push(payload);
      return { id: 'm1' };
    },
  }, { enableEmbeds: false });

  await responder.info('channel-1', 'Now playing @everyone');
  await responder.plain('channel-1', '@here');
  await responder.info('channel-1', 'x', null, null, { minimalMode: true });

  assert.equal(sent.length, 3);
  for (const payload of sent) {
    assert.deepEqual(payload.allowed_mentions?.parse, []);
    assert.equal(payload.allowed_mentions?.replied_user, false);
  }
});
