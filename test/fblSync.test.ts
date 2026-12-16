import test from 'node:test';
import assert from 'node:assert/strict';

import { buildFblCommands, pushFblCommands, pushFblStats } from '../src/bot/services/fblSync.ts';
import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { registerCommands } from '../src/bot/commands/index.ts';

type Captured = { url: string; init: RequestInit | undefined };

function capture(status = 200): { requests: Captured[]; fetchImpl: typeof fetch } {
  const requests: Captured[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return new Response('{"ok":true}', { status, statusText: status === 200 ? 'OK' : 'Unauthorized' });
  }) as typeof fetch;
  return { requests, fetchImpl };
}

const target = { apiBase: 'https://fbl.gg', botId: '123', token: 'fbl_token' };

test('the guild count goes to the v1 stats endpoint as server_count with a raw token', async () => {
  const { requests, fetchImpl } = capture();
  await pushFblStats({ ...target, guildCount: 2830 }, fetchImpl);

  assert.equal(requests[0]?.url, 'https://fbl.gg/api/v1/bots/123/stats');
  assert.equal(requests[0]?.init?.method, 'POST');
  assert.equal(requests[0]?.init?.body, JSON.stringify({ server_count: 2830 }));
  assert.equal((requests[0]?.init?.headers as Record<string, string>).Authorization, 'fbl_token');
});

test('the command list is sent with PUT', async () => {
  const { requests, fetchImpl } = capture();
  await pushFblCommands({ ...target, commands: [{ name: 'play', kind: 'prefix' }] }, fetchImpl);

  assert.equal(requests[0]?.url, 'https://fbl.gg/api/v1/bots/123/commands');
  assert.equal(requests[0]?.init?.method, 'PUT');
  assert.equal(requests[0]?.init?.body, JSON.stringify({ commands: [{ name: 'play', kind: 'prefix' }] }));
});

test('a rejected request surfaces the status', async () => {
  const { fetchImpl } = capture(401);
  await assert.rejects(pushFblStats({ ...target, guildCount: 1 }, fetchImpl), /401 Unauthorized/);
});

test('the command list skips hidden commands and uses english texts', () => {
  const commands = buildFblCommands([
    { name: 'play', category: 'playback', usage: 'play <query|url>', description: 'fallback' },
    { name: 'eval', hidden: true },
    { name: 'play', description: 'duplicate' },
  ]);

  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.name, 'play');
  assert.equal(commands[0]?.category, 'Playback');
  assert.equal(commands[0]?.usage, 'play <query|url>');
  assert.equal(commands[0]?.kind, 'prefix');
  assert.ok(commands[0]?.description && commands[0].description !== 'fallback');
});

test('the real registry fits the FBL limits', () => {
  const registry = new CommandRegistry();
  registerCommands(registry);
  const commands = buildFblCommands(registry.listByRegistration());

  assert.ok(commands.length > 0 && commands.length <= 200);
  assert.ok(commands.some((command) => command.name === 'invite'));
  for (const command of commands) {
    assert.ok(command.name.length >= 1 && command.name.length <= 64);
    assert.ok((command.description?.length ?? 0) <= 300);
    assert.ok((command.usage?.length ?? 0) <= 200);
    assert.ok((command.category?.length ?? 0) <= 40);
  }
});
