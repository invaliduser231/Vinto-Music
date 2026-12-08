import test from 'node:test';
import assert from 'node:assert/strict';

import { buildStatusCard, StatusChannelService, type StatusSnapshot } from '../src/monitoring/statusChannel.ts';
import type { MessagePayload } from '../src/types/core.ts';

function snapshot(overrides: Partial<StatusSnapshot['checks']> = {}): StatusSnapshot {
  return {
    checks: { gateway: true, nodelink: true, database: true, ...overrides },
    guilds: 230,
    playing: 41,
    listeners: 97,
    shardsUp: 2,
    shardCount: 2,
    gatewayPingMs: 38,
    loadAverage: 2,
    cpuCount: 4,
  };
}

function fakeRest(existing: unknown[] = []) {
  const sent: MessagePayload[] = [];
  const edited: string[] = [];
  return {
    sent,
    edited,
    async sendMessage(_channelId: string, payload: MessagePayload) {
      sent.push(payload);
      return { id: `m${sent.length}` };
    },
    async editMessage(_channelId: string, messageId: string) {
      edited.push(messageId);
      return { id: messageId };
    },
    async listChannelMessages() {
      return existing;
    },
  };
}

test('the status card shows counts, load and component state', () => {
  const card = buildStatusCard(snapshot({ nodelink: false }), Date.UTC(2026, 11, 8));
  const embed = card.embeds?.[0] as { fields: Array<{ name: string; value: string }>; description: string };
  const field = (name: string) => embed.fields.find((entry) => entry.name === name)?.value;
  assert.equal(field('Communities'), '230');
  assert.equal(field('Server load'), '50%');
  assert.match(field('Components') ?? '', /Audio node: down/);
  assert.equal(embed.description, 'Something is down, see below.');
});

test('one card is edited in place and found again after a restart', async () => {
  const rest = fakeRest([{ id: 'old-card', author: { id: 'bot' }, embeds: [{ title: 'Vinto status' }] }]);
  const service = new StatusChannelService({ rest, channelId: 'c', botUserId: () => 'bot', collect: async () => snapshot() });
  await service.tick();
  await service.tick();
  assert.deepEqual(rest.edited, ['old-card', 'old-card']);
  assert.equal(rest.sent.length, 0);
});

test('an outage is posted after two failed checks and resolved with its duration', async () => {
  const rest = fakeRest();
  let now = 0;
  let current = snapshot();
  const service = new StatusChannelService({
    rest,
    channelId: 'c',
    botUserId: () => 'bot',
    collect: async () => current,
    intervalMs: 60_000,
    now: () => now,
  });

  await service.tick();
  current = snapshot({ database: false });
  now = 60_000;
  await service.tick();
  assert.equal(rest.sent.filter((message) => message.content).length, 0);

  now = 120_000;
  await service.tick();
  const outage = rest.sent.find((message) => message.content?.startsWith('**Outage:**'));
  assert.match(outage?.content ?? '', /Database/);

  current = snapshot();
  now = 420_000;
  await service.tick();
  const resolved = rest.sent.find((message) => message.content?.startsWith('**Resolved:**'));
  assert.match(resolved?.content ?? '', /Database is back after 6 min/);
});
