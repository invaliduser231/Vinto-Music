import { AppError } from '../../core/errors.ts';
import { withRetry } from '../../utils/retry.ts';
import type { LoggerLike } from '../../types/core.ts';

export const LISTENBRAINZ_API_BASE = 'https://api.listenbrainz.org/1/';
export const LISTENBRAINZ_TOKEN_URL = 'https://listenbrainz.org/settings/';

const SUBMISSION_CLIENT = 'Vinto';

export interface ListenBrainzListen {
  artist: string;
  track: string;
  album?: string | null;
  duration?: number | null;
}

export class ListenBrainzApiError extends AppError {
  constructor(message: string, status: number | null = null) {
    super(message, { code: 'LISTENBRAINZ_API_ERROR', status });
    this.name = 'ListenBrainzApiError';
  }

  get invalidToken(): boolean {
    return this.status === 401;
  }
}

interface ListenBrainzClientOptions {
  apiBase?: string;
  requestTimeoutMs?: number;
  clientVersion?: string | null;
  logger?: LoggerLike | undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

export function normalizeListenBrainzToken(value: unknown): string | null {
  const token = String(value ?? '').trim();
  return /^[A-Za-z0-9-]{20,64}$/.test(token) ? token : null;
}

export class ListenBrainzClient {
  apiBase: string;
  requestTimeoutMs: number;
  clientVersion: string | null;
  logger: LoggerLike | undefined;

  constructor(options: ListenBrainzClientOptions = {}) {
    this.apiBase = options.apiBase ?? LISTENBRAINZ_API_BASE;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.clientVersion = options.clientVersion ?? null;
    this.logger = options.logger ?? undefined;
  }

  async _request(path: string, token: string, body: unknown = null): Promise<Record<string, unknown>> {
    const url = new URL(path, this.apiBase).toString();

    return withRetry(async () => {
      const response = await fetch(url, {
        method: body == null ? 'GET' : 'POST',
        headers: {
          authorization: `Token ${token}`,
          ...(body == null ? {} : { 'content-type': 'application/json' }),
        },
        ...(body == null ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });

      const text = await response.text();
      let payload: Record<string, unknown> = {};
      if (text) {
        try {
          payload = asRecord(JSON.parse(text));
        } catch {
          payload = {};
        }
      }

      if (!response.ok) {
        const message = String(payload.error ?? '').trim() || `ListenBrainz request failed with HTTP ${response.status}`;
        throw new ListenBrainzApiError(message, response.status);
      }

      return payload;
    }, {
      maxAttempts: 3,
      baseDelayMs: 500,
      maxDelayMs: 4_000,
      shouldRetry: (error) => {
        if (!(error instanceof ListenBrainzApiError)) return true;
        const status = Number(error.status ?? 0);
        return status === 429 || status >= 500;
      },
      onRetry: ({ attempt, delayMs, error }) => {
        this.logger?.debug?.('Retrying ListenBrainz request', {
          path,
          attempt,
          delayMs,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
  }

  async validateToken(token: string): Promise<string | null> {
    const payload = await this._request('validate-token', token);
    if (payload.valid !== true) return null;
    const userName = String(payload.user_name ?? '').trim();
    return userName || null;
  }

  _trackMetadata(listen: ListenBrainzListen): Record<string, unknown> {
    const additionalInfo: Record<string, unknown> = {
      submission_client: SUBMISSION_CLIENT,
      media_player: SUBMISSION_CLIENT,
    };
    if (this.clientVersion) additionalInfo.submission_client_version = this.clientVersion;
    if (listen.duration) additionalInfo.duration_ms = Math.round(listen.duration * 1_000);

    return {
      artist_name: listen.artist,
      track_name: listen.track,
      ...(listen.album ? { release_name: listen.album } : {}),
      additional_info: additionalInfo,
    };
  }

  async updateNowPlaying(token: string, listen: ListenBrainzListen): Promise<void> {
    await this._request('submit-listens', token, {
      listen_type: 'playing_now',
      payload: [{ track_metadata: this._trackMetadata(listen) }],
    });
  }

  async submitListen(token: string, listen: ListenBrainzListen & { timestamp: number }): Promise<void> {
    await this._request('submit-listens', token, {
      listen_type: 'single',
      payload: [{ listened_at: listen.timestamp, track_metadata: this._trackMetadata(listen) }],
    });
  }
}
