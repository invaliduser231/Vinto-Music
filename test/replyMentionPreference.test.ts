import test from 'node:test';
import assert from 'node:assert/strict';

import { prefersReplyMention } from '../src/bot/replyMentions.ts';
import { applyReplyOptionsToPayload, buildCommandReplyOptions } from '../src/bot/commandRouterUtils.ts';
import { makeResponder } from '../src/bot/messageFormatter.ts';
import { withCommandReplyReference } from '../src/bot/commands/responseUtils.ts';
import type { MessagePayload } from '../src/types/core.ts';

test('the guild member preference wins and falls back to the account preference', () => {
  assert.equal(prefersReplyMention({ author: { mention_flags: 1 } }), true);
  assert.equal(prefersReplyMention({ author: { mention_flags: 2 } }), false);
  assert.equal(prefersReplyMention({ author: { mention_flags: 0 } }), false);
  assert.equal(prefersReplyMention({ author: {} }), false);
  assert.equal(prefersReplyMention({ author: { mention_flags: 1 }, member: { mention_flags: 2 } }), false);
  assert.equal(prefersReplyMention({ author: { mention_flags: 2 }, member: { mention_flags: 1 } }), true);
  assert.equal(prefersReplyMention({ author: { mention_flags: 1 }, member: { mention_flags: 0 } }), true);
  assert.equal(prefersReplyMention(null), false);
});

test('command replies mention the author only when they prefer it', async () => {
  const sent: MessagePayload[] = [];
  const responder = makeResponder({
    async sendMessage(_channelId: string, payload: MessagePayload) {
      sent.push(payload);
      return { id: 'reply' };
    },
  });

  const prefers = buildCommandReplyOptions({ id: 'm1', channel_id: 'c1', author: { mention_flags: 1 } });
  const declines = buildCommandReplyOptions({ id: 'm2', channel_id: 'c1', author: { mention_flags: 2 } });
  const neutral = buildCommandReplyOptions({ id: 'm3', channel_id: 'c1', author: {} });

  await responder.info('c1', 'hello', null, prefers);
  await responder.info('c1', 'hello', null, declines);
  await responder.plain('c1', 'hello', neutral);

  assert.equal(sent[0]?.allowed_mentions?.replied_user, true);
  assert.equal(sent[1]?.allowed_mentions?.replied_user, false);
  assert.equal(sent[2]?.allowed_mentions?.replied_user, false);
  assert.deepEqual(sent[0]?.allowed_mentions?.parse, []);

  assert.equal(applyReplyOptionsToPayload({ content: 'page' }, prefers).allowed_mentions?.replied_user, true);
  assert.equal(applyReplyOptionsToPayload({ content: 'page' }, declines).allowed_mentions?.replied_user, false);
});

test('direct command payloads follow the same preference', () => {
  const ctx = (flags: number) => ({ message: { id: 'm1', author: { mention_flags: flags } }, channelId: 'c1', guildId: 'g1' });
  assert.equal(withCommandReplyReference(ctx(1), { content: 'x' }).allowed_mentions?.replied_user, true);
  assert.equal(withCommandReplyReference(ctx(2), { content: 'x' }).allowed_mentions?.replied_user, false);
});
