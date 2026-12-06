import { LastFmApiError } from '../integrations/lastfm/LastFmClient.ts';
import { ListenBrainzApiError, normalizeListenBrainzToken } from '../integrations/listenbrainz/ListenBrainzClient.ts';
import type { LastFmClient } from '../integrations/lastfm/LastFmClient.ts';
import type { ListenBrainzClient } from '../integrations/listenbrainz/ListenBrainzClient.ts';
import type { LastFmAccount, LastFmAccountStore } from '../bot/services/lastFmAccountStore.ts';
import type { DashboardAction } from '../dashboard/actions.ts';

export type DashboardScrobbleServices = {
  lastfm?: { client: LastFmClient; accounts: LastFmAccountStore } | null;
  librefm?: { client: LastFmClient; accounts: LastFmAccountStore } | null;
  listenbrainz?: { client: ListenBrainzClient; accounts: LastFmAccountStore } | null;
};

export type ScrobbleAccountAction =
  | Extract<DashboardAction, { type: 'libreFm' | 'listenBrainz' }>
  | (Extract<DashboardAction, { type: 'lastFm' }> & { operation: 'connect' | 'complete' | 'disconnect' | 'toggle' });

export type ScrobbleAccountResult =
  | { ok: true; authUrl?: string; username?: string }
  | { ok: false; message: string };

type AccountSummary = Pick<LastFmAccount, 'username' | 'scrobblingEnabled' | 'scrobbleCount'>;

const PENDING_TOKEN_TTL_MS = 15 * 60 * 1000;

function summarize(account: LastFmAccount | null): AccountSummary | null {
  if (!account) return null;
  return {
    username: account.username,
    scrobblingEnabled: account.scrobblingEnabled,
    scrobbleCount: account.scrobbleCount,
  };
}

export function isScrobbleAccountAction(action: DashboardAction): action is ScrobbleAccountAction {
  if (action.type === 'libreFm' || action.type === 'listenBrainz') return true;
  return action.type === 'lastFm' && action.operation !== 'love' && action.operation !== 'unlove';
}

export class DashboardScrobbleAccounts {
  services: DashboardScrobbleServices;
  private pendingTokens: Map<string, { token: string; createdAt: number }>;

  constructor(services: DashboardScrobbleServices) {
    this.services = services;
    this.pendingTokens = new Map();
  }

  async hubData(userId: string): Promise<Record<string, unknown>> {
    const { lastfm, librefm, listenbrainz } = this.services;

    let lastfmData: Record<string, unknown> | null = null;
    if (lastfm) {
      const account = await lastfm.accounts.get(userId);
      if (account) {
        const [recent, topTracks] = await Promise.all([
          lastfm.client.userGetRecentTracks(account.username, 8).catch(() => []),
          lastfm.client.userGetTopTracks(account.username, '7day', 8).catch(() => []),
        ]);
        lastfmData = { account, recent, topTracks };
      } else {
        lastfmData = { account: null, recent: [], topTracks: [] };
      }
    }

    return {
      lastfm: lastfmData,
      librefm: librefm ? { account: summarize(await librefm.accounts.get(userId)) } : null,
      listenbrainz: listenbrainz ? { account: summarize(await listenbrainz.accounts.get(userId)) } : null,
    };
  }

  async run(userId: string, action: ScrobbleAccountAction): Promise<ScrobbleAccountResult> {
    if (action.type === 'listenBrainz') return this._runListenBrainz(userId, action);

    const service = action.type === 'lastFm' ? this.services.lastfm : this.services.librefm;
    const name = action.type === 'lastFm' ? 'lastfm' : 'librefm';
    if (!service) return { ok: false, message: `${name} unavailable` };

    const pendingKey = `${name}:${userId}`;

    if (action.operation === 'connect') {
      const token = await service.client.getToken();
      this._prunePending();
      this.pendingTokens.set(pendingKey, { token, createdAt: Date.now() });
      return { ok: true, authUrl: service.client.buildAuthUrl(token) };
    }

    if (action.operation === 'complete') {
      const pending = this.pendingTokens.get(pendingKey);
      if (!pending || Date.now() - pending.createdAt > PENDING_TOKEN_TTL_MS) {
        return { ok: false, message: `${name} connection expired` };
      }
      try {
        const session = await service.client.getSession(pending.token);
        await service.accounts.link(userId, session.name, session.key);
        this.pendingTokens.delete(pendingKey);
        return { ok: true, username: session.name };
      } catch (err: unknown) {
        if (err instanceof LastFmApiError && [4, 14, 15].includes(err.lastfmCode)) {
          return { ok: false, message: `${name} not authorized` };
        }
        throw err;
      }
    }

    if (action.operation === 'disconnect') {
      this.pendingTokens.delete(pendingKey);
      await service.accounts.unlink(userId);
      return { ok: true };
    }

    if (action.operation === 'toggle') {
      await service.accounts.setScrobblingEnabled(userId, Boolean(action.enabled));
      return { ok: true };
    }

    return { ok: false, message: 'invalid action' };
  }

  async _runListenBrainz(
    userId: string,
    action: Extract<ScrobbleAccountAction, { type: 'listenBrainz' }>,
  ): Promise<ScrobbleAccountResult> {
    const service = this.services.listenbrainz;
    if (!service) return { ok: false, message: 'listenbrainz unavailable' };

    if (action.operation === 'connect') {
      const token = normalizeListenBrainzToken(action.token);
      if (!token) return { ok: false, message: 'listenbrainz token invalid' };

      let userName: string | null;
      try {
        userName = await service.client.validateToken(token);
      } catch (err: unknown) {
        if (err instanceof ListenBrainzApiError && err.invalidToken) {
          return { ok: false, message: 'listenbrainz token invalid' };
        }
        throw err;
      }
      if (!userName) return { ok: false, message: 'listenbrainz token invalid' };

      await service.accounts.link(userId, userName, token);
      return { ok: true, username: userName };
    }

    if (action.operation === 'disconnect') {
      await service.accounts.unlink(userId);
      return { ok: true };
    }

    await service.accounts.setScrobblingEnabled(userId, Boolean(action.enabled));
    return { ok: true };
  }

  _prunePending(): void {
    const now = Date.now();
    for (const [key, entry] of this.pendingTokens) {
      if (now - entry.createdAt > PENDING_TOKEN_TTL_MS) this.pendingTokens.delete(key);
    }
  }
}
