import test from 'node:test';
import assert from 'node:assert/strict';

import { DashboardScrobbleAccounts, isScrobbleAccountAction } from '../src/monitoring/dashboardScrobbleAccounts.ts';
import { parseDashboardAction } from '../src/dashboard/actionParser.ts';
import { LastFmApiError } from '../src/integrations/lastfm/LastFmClient.ts';

const USER_ID = '100000000000000001';
const TOKEN = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';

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
        scrobbleCount: 7,
        lovedCount: 0,
        streakDays: 0,
        streakLastDay: null,
        lastScrobbleAt: null,
        connectedAt: null,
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

function createServices(options: { librefmApproved?: boolean; listenbrainzUser?: string | null } = {}) {
  const librefmAccounts = createAccounts();
  const listenbrainzAccounts = createAccounts();
  const accounts = new DashboardScrobbleAccounts({
    librefm: {
      client: {
        async getToken() {
          return 'libre-token';
        },
        async getSession() {
          if (!options.librefmApproved) throw new LastFmApiError('not authorised', 14, 403);
          return { name: 'librelistener', key: 'libre-session' };
        },
        buildAuthUrl(token: string) {
          return `https://libre.fm/api/auth/?token=${token}`;
        },
      } as never,
      accounts: librefmAccounts as never,
    },
    listenbrainz: {
      client: {
        async validateToken() {
          return options.listenbrainzUser === undefined ? 'brainzuser' : options.listenbrainzUser;
        },
      } as never,
      accounts: listenbrainzAccounts as never,
    },
  });
  return { accounts, librefmAccounts, listenbrainzAccounts };
}

test('the listenbrainz token from the dashboard is validated and stored', async () => {
  const { accounts, listenbrainzAccounts } = createServices();

  const result = await accounts.run(USER_ID, { type: 'listenBrainz', operation: 'connect', token: TOKEN });

  assert.deepEqual(result, { ok: true, username: 'brainzuser' });
  assert.deepEqual(listenbrainzAccounts.linked.get(USER_ID), { username: 'brainzuser', secret: TOKEN });
});

test('a token listenbrainz rejects is reported and not stored', async () => {
  const { accounts, listenbrainzAccounts } = createServices({ listenbrainzUser: null });

  const result = await accounts.run(USER_ID, { type: 'listenBrainz', operation: 'connect', token: TOKEN });

  assert.deepEqual(result, { ok: false, message: 'listenbrainz token invalid' });
  assert.equal(listenbrainzAccounts.linked.size, 0);
});

test('libre.fm completes only after the user approved access', async () => {
  const pending = createServices();
  const connect = await pending.accounts.run(USER_ID, { type: 'libreFm', operation: 'connect' });
  assert.deepEqual(connect, { ok: true, authUrl: 'https://libre.fm/api/auth/?token=libre-token' });

  const early = await pending.accounts.run(USER_ID, { type: 'libreFm', operation: 'complete' });
  assert.deepEqual(early, { ok: false, message: 'librefm not authorized' });

  const approved = createServices({ librefmApproved: true });
  await approved.accounts.run(USER_ID, { type: 'libreFm', operation: 'connect' });
  const done = await approved.accounts.run(USER_ID, { type: 'libreFm', operation: 'complete' });
  assert.deepEqual(done, { ok: true, username: 'librelistener' });
  assert.equal(approved.librefmAccounts.linked.get(USER_ID)?.secret, 'libre-session');
});

test('completing without a pending connection reports it as expired', async () => {
  const { accounts } = createServices({ librefmApproved: true });
  const result = await accounts.run(USER_ID, { type: 'libreFm', operation: 'complete' });
  assert.deepEqual(result, { ok: false, message: 'librefm connection expired' });
});

test('hub data shows each configured service without exposing secrets', async () => {
  const { accounts, listenbrainzAccounts } = createServices();
  await listenbrainzAccounts.link(USER_ID, 'brainzuser', TOKEN);

  const data = await accounts.hubData(USER_ID);

  assert.equal(data.lastfm, null);
  assert.deepEqual(data.librefm, { account: null });
  assert.deepEqual(data.listenbrainz, {
    account: { username: 'brainzuser', scrobblingEnabled: true, scrobbleCount: 7 },
  });
  assert.equal(JSON.stringify(data).includes(TOKEN), false);
});

test('the dashboard parser accepts the new account actions', () => {
  assert.deepEqual(
    parseDashboardAction({ action: 'listenbrainz', operation: 'connect', token: ` ${TOKEN} ` }, USER_ID),
    { type: 'listenBrainz', operation: 'connect', token: TOKEN },
  );
  assert.equal(parseDashboardAction({ action: 'listenbrainz', operation: 'connect' }, USER_ID), null);
  assert.deepEqual(
    parseDashboardAction({ action: 'librefm', operation: 'toggle', enabled: true }, USER_ID),
    { type: 'libreFm', operation: 'toggle', enabled: true },
  );
});

test('love and unlove still need a session, account actions do not', () => {
  assert.equal(isScrobbleAccountAction({ type: 'lastFm', operation: 'love' }), false);
  assert.equal(isScrobbleAccountAction({ type: 'lastFm', operation: 'connect' }), true);
  assert.equal(isScrobbleAccountAction({ type: 'listenBrainz', operation: 'disconnect' }), true);
  assert.equal(isScrobbleAccountAction({ type: 'pause' }), false);
});
