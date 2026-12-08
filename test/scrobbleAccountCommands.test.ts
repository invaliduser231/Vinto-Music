import test from 'node:test';
import assert from 'node:assert/strict';

import { registerCommands } from '../src/bot/commands/index.ts';
import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { createTranslator } from '../src/i18n/index.ts';
import { ValidationError } from '../src/core/errors.ts';
import { LastFmApiError } from '../src/integrations/lastfm/LastFmClient.ts';
import { parseDirectMessageToken } from '../src/bot/commandRouterUtils.ts';
import { RestError } from '../src/rest.ts';

const GUILD_ID = '1474874137937518680';
const AUTHOR_ID = '100000000000000001';
const TOKEN = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';

function buildRegistry() {
  const registry = new CommandRegistry();
  registerCommands(registry);
  return registry;
}

function createAccounts() {
  const linked = new Map<string, { username: string; secret: string }>();
  const enabled = new Map<string, boolean>();
  return {
    linked,
    enabled,
    async get(userId: string) {
      const entry = linked.get(userId);
      if (!entry) return null;
      return {
        userId,
        username: entry.username,
        scrobblingEnabled: enabled.get(userId) !== false,
        scrobbleCount: 4,
        lovedCount: 0,
        streakDays: 0,
        streakLastDay: null,
        lastScrobbleAt: null,
        connectedAt: new Date(),
      };
    },
    async link(userId: string, username: string, secret: string) {
      linked.set(userId, { username, secret });
      return null;
    },
    async unlink(userId: string) {
      return linked.delete(userId);
    },
    async setScrobblingEnabled(userId: string, value: boolean) {
      enabled.set(userId, value);
      return null;
    },
  };
}

function createListenBrainz(validUser: string | null = 'brainzuser') {
  const validated: string[] = [];
  return {
    validated,
    accounts: createAccounts(),
    client: {
      async validateToken(token: string) {
        validated.push(token);
        return validUser;
      },
    },
  };
}

function createLibreFm(options: { approved?: boolean } = {}) {
  const calls: string[] = [];
  return {
    calls,
    accounts: createAccounts(),
    client: {
      async getToken() {
        calls.push('getToken');
        return 'libre-token';
      },
      async getSession(token: string) {
        calls.push(`getSession:${token}`);
        if (!options.approved) throw new LastFmApiError('This token has not yet been authorised', 14, 403);
        return { name: 'librelistener', key: 'libre-session' };
      },
      buildAuthUrl(token: string) {
        return `https://libre.fm/api/auth/?api_key=key&token=${token}`;
      },
    },
  };
}

function createContext(options: {
  guildId?: string | null;
  args: string[];
  listenbrainz?: ReturnType<typeof createListenBrainz> | null;
  librefm?: ReturnType<typeof createLibreFm> | null;
  dmFails?: boolean;
}) {
  const replies: Array<{ kind: string; text: string; fields: unknown }> = [];
  const deleted: string[] = [];
  const directMessages: Array<{ channelId: string; payload: unknown }> = [];
  const guildId = options.guildId === undefined ? GUILD_ID : options.guildId;
  const reply = (kind: string) => async (text: string, fields?: unknown) => {
    replies.push({ kind, text, fields: fields ?? null });
  };

  const context = {
    guildId,
    channelId: 'text-1',
    authorId: AUTHOR_ID,
    args: options.args,
    prefix: '!',
    config: { prefix: '!' },
    message: { id: 'message-1', guild_id: guildId, author: { id: AUTHOR_ID } },
    t: createTranslator('en'),
    rest: {
      async deleteMessage(channelId: string, messageId: string) {
        deleted.push(`${channelId}:${messageId}`);
      },
      async createDmChannel(userId: string) {
        if (options.dmFails) throw new Error('CANNOT_SEND_MESSAGES_TO_USER');
        return { id: `dm-${userId}` };
      },
      async sendMessage(channelId: string, payload: unknown) {
        directMessages.push({ channelId, payload });
      },
    },
    scrobbleAccounts: {
      listenbrainz: options.listenbrainz ?? null,
      librefm: options.librefm ?? null,
    },
    reply: {
      info: reply('info'),
      success: reply('success'),
      warning: reply('warning'),
      error: reply('error'),
    },
  };

  return { context, replies, deleted, directMessages };
}

async function run(name: string, context: unknown) {
  const command = buildRegistry().resolve(name);
  assert.ok(command?.execute, `${name} is registered`);
  await command.execute(context as never);
}

test('a listenbrainz token posted in a channel is deleted and never stored', async () => {
  const listenbrainz = createListenBrainz();
  const { context, replies, deleted, directMessages } = createContext({ args: ['connect', TOKEN], listenbrainz });

  await run('listenbrainz', context);

  assert.deepEqual(deleted, ['text-1:message-1']);
  assert.equal(listenbrainz.validated.length, 0);
  assert.equal(listenbrainz.accounts.linked.size, 0);
  assert.equal(replies.length, 0);
  assert.equal(directMessages.length, 1);
  const warning = directMessages[0]?.payload as { message_reference?: unknown; content?: string; allowed_mentions?: { users?: string[] } };
  assert.equal(directMessages[0]?.channelId, 'text-1');
  assert.equal(warning.message_reference, undefined);
  assert.match(String(warning.content), new RegExp(`<@${AUTHOR_ID}>`));
  assert.deepEqual(warning.allowed_mentions?.users, [AUTHOR_ID]);
});

test('a listenbrainz token that could not be deleted gets a normal reply', async () => {
  const listenbrainz = createListenBrainz();
  const { context, replies, directMessages } = createContext({ args: ['connect', TOKEN], listenbrainz });
  context.rest.deleteMessage = async () => {
    throw new Error('missing permissions');
  };

  await run('listenbrainz', context);

  assert.equal(directMessages.length, 0);
  assert.equal(replies[0]?.kind, 'warning');
});

test('a bare listenbrainz token in a channel is treated the same way', async () => {
  const listenbrainz = createListenBrainz();
  const { context, deleted } = createContext({ args: [TOKEN], listenbrainz });

  await run('lbz', context);

  assert.deepEqual(deleted, ['text-1:message-1']);
  assert.equal(listenbrainz.accounts.linked.size, 0);
});

test('a listenbrainz token sent by direct message links the account', async () => {
  const listenbrainz = createListenBrainz();
  const { context, replies, deleted } = createContext({ guildId: null, args: ['connect', TOKEN], listenbrainz });

  await run('listenbrainz', context);

  assert.deepEqual(deleted, []);
  assert.deepEqual(listenbrainz.validated, [TOKEN]);
  assert.deepEqual(listenbrainz.accounts.linked.get(AUTHOR_ID), { username: 'brainzuser', secret: TOKEN });
  assert.equal(replies[0]?.kind, 'success');
  assert.match(replies[0]?.text ?? '', /brainzuser/);
});

test('a token listenbrainz rejects is not stored', async () => {
  const listenbrainz = createListenBrainz(null);
  const { context } = createContext({ guildId: null, args: ['connect', TOKEN], listenbrainz });

  await assert.rejects(() => run('listenbrainz', context), ValidationError);
  assert.equal(listenbrainz.accounts.linked.size, 0);
});

test('connect in a community sends the instructions by direct message', async () => {
  const listenbrainz = createListenBrainz();
  const { context, replies, deleted, directMessages } = createContext({ args: ['connect'], listenbrainz });

  await run('listenbrainz', context);

  assert.deepEqual(deleted, []);
  assert.equal(directMessages.length, 1);
  assert.equal(directMessages[0]?.channelId, `dm-${AUTHOR_ID}`);
  assert.match(JSON.stringify(directMessages[0]?.payload), /listenbrainz\.org\/settings/);
  assert.equal(replies[0]?.kind, 'success');
  assert.equal(listenbrainz.accounts.linked.size, 0);
});

test('a blocked direct message points to the dashboard instead', async () => {
  const listenbrainz = createListenBrainz();
  const { context, replies, directMessages } = createContext({ args: ['connect'], listenbrainz, dmFails: true });

  await run('listenbrainz', context);

  assert.equal(directMessages.length, 0);
  assert.equal(replies[0]?.kind, 'warning');
  assert.match(replies[0]?.text ?? '', /dashboard/);
});

test('direct messages blocked by privacy settings get a privacy hint', async () => {
  const listenbrainz = createListenBrainz();
  const { context, replies } = createContext({ args: ['connect'], listenbrainz });
  context.rest.sendMessage = async () => {
    throw new RestError('blocked', { status: 400, details: { code: 'CANNOT_SEND_MESSAGES_TO_USER' } });
  };

  await run('listenbrainz', context);

  assert.equal(replies[0]?.kind, 'warning');
  assert.equal(replies[0]?.text, createTranslator('en')('listenbrainz.dmBlocked'));
  assert.match(replies[0]?.text ?? '', /privacy settings/);
});

test('other direct message failures do not blame privacy settings', async () => {
  const listenbrainz = createListenBrainz();
  const { context, replies } = createContext({ args: ['connect'], listenbrainz });
  context.rest.sendMessage = async () => {
    throw new RestError('server error', { status: 500 });
  };

  await run('listenbrainz', context);

  assert.equal(replies[0]?.text, createTranslator('en')('listenbrainz.dmFailed'));
  assert.doesNotMatch(replies[0]?.text ?? '', /privacy/);
});

test('a bare token sent by direct message is read as a connect command', () => {
  assert.deepEqual(parseDirectMessageToken(`  ${TOKEN} `), {
    name: 'listenbrainz',
    args: ['connect', TOKEN],
    rawArgs: `connect ${TOKEN}`,
  });
  assert.equal(parseDirectMessageToken('hello there'), null);
  assert.equal(parseDirectMessageToken(''), null);
});

test('libre.fm connect hands out an auth link and finishes after approval', async () => {
  const librefm = createLibreFm();
  const first = createContext({ args: ['connect'], librefm });
  await run('librefm', first.context);

  assert.deepEqual(librefm.calls, ['getToken']);
  assert.match(JSON.stringify(first.replies[0]?.fields), /libre\.fm\/api\/auth\/\?api_key=key&token=libre-token/);

  const early = createContext({ args: ['connect'], librefm });
  await run('librefm', early.context);
  assert.equal(early.replies[0]?.kind, 'warning');
  assert.equal(librefm.accounts.linked.size, 0);

  const approved = createLibreFm({ approved: true });
  approved.client.getToken = librefm.client.getToken;
  const done = createContext({ args: ['connect'], librefm: approved });
  await run('librefm', done.context);
  assert.deepEqual(approved.accounts.linked.get(AUTHOR_ID), { username: 'librelistener', secret: 'libre-session' });
  assert.equal(done.replies[0]?.kind, 'success');
});

test('status, pause and disconnect work for a linked account', async () => {
  const listenbrainz = createListenBrainz();
  await listenbrainz.accounts.link(AUTHOR_ID, 'brainzuser', TOKEN);

  const status = createContext({ args: ['status'], listenbrainz });
  await run('listenbrainz', status.context);
  assert.match(status.replies[0]?.text ?? '', /ListenBrainz: \*\*brainzuser\*\*/);

  const off = createContext({ args: ['off'], listenbrainz });
  await run('listenbrainz', off.context);
  assert.equal(listenbrainz.accounts.enabled.get(AUTHOR_ID), false);

  const disconnect = createContext({ args: ['disconnect'], listenbrainz });
  await run('listenbrainz', disconnect.context);
  assert.equal(listenbrainz.accounts.linked.size, 0);
});

test('both commands report when the service is not configured', async () => {
  const lb = createContext({ args: ['status'] });
  await assert.rejects(() => run('listenbrainz', lb.context), ValidationError);

  const libre = createContext({ args: ['status'] });
  await assert.rejects(() => run('librefm', libre.context), ValidationError);
});
