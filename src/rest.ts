import { MESSAGE_CONTENT_LIMIT, renderEmbedAsText } from './bot/messageFormatter.ts';
import { sleep } from './utils/retry.ts';
import type { AllowedMentions, Dict, LoggerLike, MessagePayload } from './types/core.ts';

interface RestErrorOptions {
  status?: number | null;
  code?: string | null;
  retryAfterMs?: number | null;
  retryable?: boolean;
  globalRateLimit?: boolean;
  method?: string | null;
  path?: string | null;
  details?: unknown;
}

interface RestRequestOptions {
  query?: Record<string, string | number | boolean | null | undefined>;
  retryUnsafe?: boolean;
  headers?: Record<string, string>;
  body?: unknown;
}

interface RestClientOptions {
  base: string;
  token: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  logger?: LoggerLike | undefined;
  metrics?: RestMetrics | null;
}

interface CounterMetricLike {
  inc?: (value?: number, labels?: Record<string, string>) => void;
}

interface RestMetrics {
  restRateLimitedTotal?: CounterMetricLike;
  restRetriesTotal?: CounterMetricLike;
  restGlobalRateLimitWaitMs?: CounterMetricLike;
}

interface RateLimitRoute {
  routeKey: string;
  majorKey: string;
}

interface RouteBucketState {
  limit: number;
  remaining: number;
  slotMs: number;
  updatedAtMs: number;
}

interface GuildListOptions {
  before?: string;
  after?: string;
  limit?: number;
  withCounts?: boolean;
}

interface ReactionOptions {
  sessionId?: string;
}

class RestError extends Error {
  status: number | null;
  code: string | null;
  retryAfterMs: number | null;
  retryable: boolean;
  globalRateLimit: boolean;
  method: string | null;
  path: string | null;
  details: unknown;

  constructor(message: string, options: RestErrorOptions = {}) {
    super(message);
    this.name = 'RestError';
    this.status = options.status ?? null;
    this.code = options.code ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.retryable = options.retryable ?? false;
    this.globalRateLimit = options.globalRateLimit ?? false;
    this.method = options.method ?? null;
    this.path = options.path ?? null;
    this.details = options.details ?? null;
  }
}

function isRetryFriendlyMethod(method: string): boolean {
  return ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'].includes(method.toUpperCase());
}

function toQueryString(query: Record<string, string | number | boolean | null | undefined> | undefined): string {
  if (!query || typeof query !== 'object') return '';

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value == null) continue;
    params.set(key, String(value));
  }

  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

const MAX_RETRY_AFTER_MS = 60_000;
const MAX_ATTACHMENT_FILE_BYTES = 25 * 1024 * 1024;
const REFRESH_ATTACHMENT_URLS_PER_REQUEST = 50;

function parseRetryAfterMs(value: unknown): number | null {
  if (value == null) return null;

  const asNumber = Number.parseFloat(String(value));
  if (!Number.isFinite(asNumber) || asNumber < 0) return null;

  return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(asNumber * 1000));
}

function parseRateLimitResetMs(value: unknown): number | null {
  if (value == null) return null;

  const asNumber = Number.parseFloat(String(value));
  if (!Number.isFinite(asNumber) || asNumber < 0) return null;

  const resetAtMs = asNumber >= 1e12 ? asNumber : (asNumber * 1000);
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.ceil(resetAtMs - Date.now())));
}

function parseGlobalRateLimitFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes'].includes(normalized)) return true;
    if (['0', 'false', 'no'].includes(normalized)) return false;
  }
  return false;
}

function joinBaseAndPath(base: string, path: string, query?: RestRequestOptions['query']): string {
  const normalizedBase = String(base ?? '').replace(/\/+$/g, '');
  const normalizedPath = String(path ?? '').startsWith('/') ? String(path) : `/${String(path ?? '')}`;
  return `${normalizedBase}${normalizedPath}${toQueryString(query)}`;
}

function resolveRateLimitDelayMs(response: Response, parsedBody: Dict | null): number | null {
  return (
    parseRetryAfterMs(parsedBody?.retry_after)
    ?? parseRetryAfterMs(response.headers.get('retry-after'))
    ?? parseRetryAfterMs(response.headers.get('x-ratelimit-reset-after'))
    ?? parseRateLimitResetMs(response.headers.get('x-ratelimit-reset'))
  );
}

const ROUTE_PARAM_PARENTS = new Set([
  'attachments',
  'bans',
  'channels',
  'emojis',
  'guilds',
  'invites',
  'members',
  'messages',
  'reactions',
  'roles',
  'stickers',
  'users',
  'voice-states',
  'webhooks',
]);
const MAJOR_ROUTE_PARAM_PARENTS = new Set(['channels', 'guilds', 'webhooks']);
const MAX_TRACKED_ROUTE_BUCKETS = 2_000;

function resolveRateLimitRoute(method: string, path: string): RateLimitRoute {
  const segments = String(path ?? '').split('?')[0]!.split('/').filter(Boolean);
  const routeSegments: string[] = [];
  const majorSegments: string[] = [];
  segments.forEach((segment, index) => {
    const parent = segments[index - 1] ?? '';
    const grandparent = segments[index - 2] ?? '';
    const isParam = segment !== '@me' && (ROUTE_PARAM_PARENTS.has(parent) || grandparent === 'reactions');
    if (isParam && MAJOR_ROUTE_PARAM_PARENTS.has(parent)) {
      majorSegments.push(`${parent}/${segment}`);
    }
    routeSegments.push(isParam ? ':param' : segment);
  });
  return {
    routeKey: `${method} /${routeSegments.join('/')}`,
    majorKey: majorSegments.join('/'),
  };
}

function parseHeaderInteger(value: string | null): number | null {
  if (value == null || value.trim() === '') return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function refillRouteBucket(state: RouteBucketState, nowMs: number): void {
  if (state.slotMs <= 0 || state.remaining >= state.limit) return;
  const slots = Math.floor((nowMs - state.updatedAtMs) / state.slotMs);
  if (slots <= 0) return;
  state.remaining = Math.min(state.limit, state.remaining + slots);
  state.updatedAtMs = state.remaining >= state.limit ? nowMs : state.updatedAtMs + (slots * state.slotMs);
}

function nextDelayMs(attempt: number, baseDelayMs: number): number {
  const exponential = baseDelayMs * 2 ** (attempt - 1);
  const jitter = Math.floor(Math.random() * Math.max(100, baseDelayMs));
  return Math.min(15_000, exponential + jitter);
}

function isRecord(body: unknown): body is Dict {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

function extractErrorMessage(body: unknown, statusText: string): string {
  if (body == null) return statusText || 'Unknown REST error';
  if (typeof body === 'string' && body.trim()) return body;
  if (isRecord(body)) {
    if (typeof body.message === 'string') {
      if (body.code) return `${body.code}: ${body.message}`;
      return body.message;
    }

    try {
      return JSON.stringify(body);
    } catch {
      return statusText || 'Unknown REST error';
    }
  }

  return statusText || 'Unknown REST error';
}

function isKnownNonRetryableServerError(body: Dict | null): boolean {
  const code = String(body?.code ?? '').trim().toUpperCase();
  const message = String(body?.message ?? '').trim();
  if (!code || !message) return false;

  if (code !== 'RESPONSE_VALIDATION_ERROR') return false;

  return (
    message.includes('disabled_operations')
    && message.includes('INVALID_FORMAT')
  );
}

function isEmbedValidationError(error: RestError): boolean {
  if (error.status !== 400 || !isRecord(error.details)) return false;
  if (String(error.details.code ?? '').toUpperCase() !== 'INVALID_FORM_BODY') return false;
  const errors = Array.isArray(error.details.errors) ? error.details.errors : [];
  return errors.some((entry) => isRecord(entry) && typeof entry.path === 'string' && entry.path.startsWith('embeds'));
}

function isEmbedPermissionError(error: RestError): boolean {
  return error.status === 403
    && isRecord(error.details)
    && String(error.details.code ?? '').toUpperCase() === 'MISSING_PERMISSIONS';
}

function withEmbedsAsText(body: MessagePayload): MessagePayload {
  const next: MessagePayload = { ...body };
  delete next.embeds;
  next.content = [body.content, ...(body.embeds ?? []).map(renderEmbedAsText)]
    .filter(Boolean)
    .join('\n')
    .slice(0, MESSAGE_CONTENT_LIMIT) || 'Message';
  return next;
}

function buildMessageNonce() {
  return `${Date.now()}${Math.floor(Math.random() * 100_000)}`;
}

function hasMessageNonce(body: MessagePayload): boolean {
  return body.nonce != null && String(body.nonce) !== '';
}

function isMissingReplyTargetError(error: unknown, body: MessagePayload): boolean {
  if (!(error instanceof RestError) || error.status !== 404 || !body.message_reference) return false;
  const code = isRecord(error.details) ? String(error.details.code ?? '').toUpperCase() : '';
  return code === 'UNKNOWN_MESSAGE' || (!code && error.message.toUpperCase().includes('UNKNOWN_MESSAGE'));
}

function withoutReplyReference(body: MessagePayload): MessagePayload {
  const next: MessagePayload = { ...body, nonce: buildMessageNonce() };
  delete next.message_reference;
  return next;
}

function defaultAllowedMentions(): AllowedMentions {
  return { parse: [], users: [], roles: [], replied_user: false };
}

function normalizeMessagePayload(payload: MessagePayload | string): MessagePayload {
  if (typeof payload === 'string') {
    return { content: payload, nonce: buildMessageNonce(), allowed_mentions: defaultAllowedMentions() };
  }

  const body: MessagePayload = { ...(payload ?? {}) };
  if (!body.content && !Array.isArray(body.embeds)) {
    throw new Error('Message payload must include content or embeds.');
  }

  if (!body.nonce) {
    body.nonce = buildMessageNonce();
  }
  if (body.allowed_mentions === undefined) {
    body.allowed_mentions = defaultAllowedMentions();
  }

  return body;
}

function normalizeMessageEditPayload(payload: MessagePayload | string): MessagePayload {
  if (typeof payload === 'string') {
    return { content: payload };
  }

  const body: MessagePayload = { ...(payload ?? {}) };
  if (!Object.prototype.hasOwnProperty.call(body, 'content') && !Array.isArray(body.embeds)) {
    throw new Error('Message edit payload must include content or embeds.');
  }
  return body;
}

export class RestClient {
  base: string;
  authHeader: string;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  logger: LoggerLike | undefined;
  metrics: RestMetrics | null;
  globalRateLimitUntilMs: number;
  routeBucketHashes: Map<string, string>;
  routeBuckets: Map<string, RouteBucketState>;

  constructor(options: RestClientOptions) {
    this.base = options.base;
    this.authHeader = options.token.startsWith('Bot ') ? options.token : `Bot ${options.token}`;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 4;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 300;
    this.logger = options.logger ?? undefined;
    this.metrics = options.metrics ?? null;
    this.globalRateLimitUntilMs = 0;
    this.routeBucketHashes = new Map();
    this.routeBuckets = new Map();
  }

  async request(method: string, path: string, options: RestRequestOptions = {}) {
    const upperMethod = method.toUpperCase();
    const url = joinBaseAndPath(this.base, path, options.query);
    const retryUnsafe = options.retryUnsafe === true;
    const route = resolveRateLimitRoute(upperMethod, path);

    let lastErr: RestError | undefined;
    for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
      await this._waitForGlobalRateLimit(upperMethod, path);
      await this._waitForRouteBucket(route, upperMethod, path);
      try {
        return await this._requestOnce(upperMethod, path, url, options, route);
      } catch (err) {
        const restErr = err instanceof RestError
          ? err
          : new RestError(err instanceof Error ? err.message : String(err), {
            method: upperMethod,
            path,
            retryable: true,
          });

        lastErr = restErr;
        if (restErr.status === 429) {
          const scope = restErr.globalRateLimit ? 'global' : 'route';
          this.metrics?.restRateLimitedTotal?.inc?.(1, {
            method: upperMethod,
            path,
            scope,
          });
          if (restErr.globalRateLimit) {
            const fallbackDelayMs = Math.max(250, this.retryBaseDelayMs);
            const until = Date.now() + (restErr.retryAfterMs ?? fallbackDelayMs);
            this.globalRateLimitUntilMs = Math.max(this.globalRateLimitUntilMs, until);
          }
        }

        const canRetry = this._shouldRetry(restErr, upperMethod, retryUnsafe) && attempt < this.maxRetries;

        if (!canRetry) {
          throw restErr;
        }

        const delayMs = restErr.retryAfterMs ?? nextDelayMs(attempt, this.retryBaseDelayMs);
        this.logger?.warn?.('REST request retrying', {
          method: upperMethod,
          path,
          attempt,
          delayMs,
          error: restErr.message,
        });
        this.metrics?.restRetriesTotal?.inc?.(1, {
          method: upperMethod,
          path,
        });

        await sleep(delayMs);
      }
    }

    throw lastErr ?? new RestError(`Unhandled REST request error for ${upperMethod} ${path}`);
  }

  async _requestOnce(method: string, path: string, url: string, options: RestRequestOptions, route: RateLimitRoute = resolveRateLimitRoute(method, path)) {
    const hasBody = options.body != null;
    const isFormData = options.body instanceof FormData;
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      ...(options.headers ?? {}),
    };
    if (
      hasBody
      && !isFormData
      && !Object.prototype.hasOwnProperty.call(headers, 'Content-Type')
      && !Object.prototype.hasOwnProperty.call(headers, 'content-type')
    ) {
      headers['Content-Type'] = 'application/json';
    }

    let response;
    try {
      const requestInit: RequestInit = {
        method,
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      };
      if (hasBody) {
        requestInit.body = isFormData ? options.body as FormData : JSON.stringify(options.body);
      }
      response = await fetch(url, requestInit);
    } catch (err) {
      throw new RestError(`Network error: ${err instanceof Error ? err.message : String(err)}`, {
        method,
        path,
        retryable: true,
      });
    }

    this._updateRouteBucket(route, response.headers);

    const parsedBody = await this._parseBody(response);
    const parsedBodyObject = isRecord(parsedBody) ? parsedBody : null;

    if (response.status === 429) {
      const retryAfterMs = resolveRateLimitDelayMs(response, parsedBodyObject);
      const globalRateLimit = parseGlobalRateLimitFlag(parsedBodyObject?.global);

      throw new RestError(`[REST] ${method} ${path} -> 429 (${extractErrorMessage(parsedBody, response.statusText)})`, {
        method,
        path,
        status: response.status,
        retryAfterMs,
        retryable: true,
        globalRateLimit,
        details: parsedBody,
      });
    }

    if (!response.ok) {
      const retryable = response.status >= 500 && !isKnownNonRetryableServerError(parsedBodyObject);
      throw new RestError(
        `[REST] ${method} ${path} -> ${response.status} (${extractErrorMessage(parsedBody, response.statusText)})`,
        {
          method,
          path,
          status: response.status,
          retryable,
          details: parsedBody,
        }
      );
    }

    return parsedBody;
  }

  _shouldRetry(error: RestError, method: string, retryUnsafe: boolean) {
    if (!error?.retryable) return false;

    if (error.status === 429) return true;
    if (isRetryFriendlyMethod(method)) return true;
    if (error.status == null) return retryUnsafe;
    return retryUnsafe;
  }

  async _waitForGlobalRateLimit(method: string, path: string) {
    const waitMs = Math.max(0, Math.ceil(this.globalRateLimitUntilMs - Date.now()));
    if (waitMs <= 0) return;

    this.logger?.warn?.('REST global rate limit active, delaying request', {
      method,
      path,
      waitMs,
    });
    this.metrics?.restGlobalRateLimitWaitMs?.inc?.(waitMs, { method, path });
    await sleep(waitMs);
  }

  _routeBucketKey(route: RateLimitRoute): string | null {
    const bucketHash = this.routeBucketHashes.get(route.routeKey);
    if (!bucketHash) return null;
    return `${bucketHash}:${route.majorKey}`;
  }

  async _waitForRouteBucket(route: RateLimitRoute, method: string, path: string) {
    for (;;) {
      const key = this._routeBucketKey(route);
      const state = key ? this.routeBuckets.get(key) : undefined;
      if (!state) return;

      const nowMs = Date.now();
      refillRouteBucket(state, nowMs);
      if (state.remaining >= 1 || state.slotMs <= 0) {
        state.remaining = Math.max(0, state.remaining - 1);
        return;
      }

      const waitMs = Math.max(1, Math.ceil(state.updatedAtMs + state.slotMs - nowMs));
      this.logger?.debug?.('REST route bucket exhausted, delaying request', {
        method,
        path,
        waitMs,
      });
      await sleep(waitMs);
    }
  }

  _updateRouteBucket(route: RateLimitRoute, headers: Headers) {
    const bucketHash = headers.get('x-ratelimit-bucket');
    const limit = parseHeaderInteger(headers.get('x-ratelimit-limit'));
    const remaining = parseHeaderInteger(headers.get('x-ratelimit-remaining'));
    const resetAfterMs = parseRetryAfterMs(headers.get('x-ratelimit-reset-after'));
    if (!bucketHash || limit == null || limit <= 0 || remaining == null || resetAfterMs == null) return;

    this.routeBucketHashes.set(route.routeKey, bucketHash);
    const key = `${bucketHash}:${route.majorKey}`;
    const nowMs = Date.now();
    const existing = this.routeBuckets.get(key);
    if (existing) refillRouteBucket(existing, nowMs);

    const clampedRemaining = Math.max(0, Math.min(limit, remaining));
    const slotMs = clampedRemaining < limit
      ? resetAfterMs / (limit - clampedRemaining)
      : (existing?.slotMs ?? 0);
    this.routeBuckets.set(key, {
      limit,
      remaining: existing ? Math.min(existing.remaining, clampedRemaining) : clampedRemaining,
      slotMs,
      updatedAtMs: nowMs,
    });

    if (this.routeBuckets.size > MAX_TRACKED_ROUTE_BUCKETS) {
      this._pruneRouteBuckets(nowMs);
    }
  }

  _pruneRouteBuckets(nowMs: number) {
    for (const [key, state] of this.routeBuckets) {
      refillRouteBucket(state, nowMs);
      if (state.remaining >= state.limit || state.slotMs <= 0) {
        this.routeBuckets.delete(key);
      }
    }
  }

  async _parseBody(response: Response): Promise<Dict | string | null> {
    if (response.status === 204) return null;

    const text = await response.text();
    if (!text) return null;

    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async getCurrentUser() {
    return this.request('GET', '/users/@me');
  }

  async getGatewayBot() {
    try {
      return await this.request('GET', '/gateway/bot');
    } catch (err) {
      if (err instanceof RestError && err.status === 404) {
        return this.request('GET', '/gateway');
      }
      throw err;
    }
  }

  async getChannel(channelId: string) {
    return this.request('GET', `/channels/${channelId}`);
  }

  async crosspostMessage(channelId: string, messageId: string) {
    return this.request('POST', `/channels/${channelId}/messages/${messageId}/crosspost`, { retryUnsafe: false });
  }

  async listCurrentUserGuilds(options: GuildListOptions = {}) {
    const query: Record<string, string | number | boolean> = {};
    if (options.before != null) query.before = options.before;
    if (options.after != null) query.after = options.after;
    if (options.limit != null) query.limit = options.limit;
    if (options.withCounts != null) query.with_counts = options.withCounts;
    return this.request('GET', '/users/@me/guilds', { query });
  }

  async getGuild(guildId: string, options: Pick<GuildListOptions, 'withCounts'> = {}) {
    const query: Record<string, boolean> = {};
    if (options.withCounts != null) query.with_counts = options.withCounts;
    return this.request('GET', `/guilds/${guildId}`, { query });
  }

  async getGuildMember(guildId: string, userId: string) {
    return this.request('GET', `/guilds/${guildId}/members/${userId}`);
  }

  async listGuildMembers(guildId: string, options: Pick<GuildListOptions, 'after' | 'limit'> = {}) {
    const query: Record<string, string | number> = {};
    if (options.limit != null) query.limit = options.limit;
    if (options.after != null) query.after = options.after;
    return this.request('GET', `/guilds/${guildId}/members`, { query });
  }

  async disconnectMemberFromVoice(guildId: string, userId: string) {
    return this.request('PATCH', `/guilds/${guildId}/members/${userId}`, {
      body: {
        channel_id: null,
      },
      retryUnsafe: false,
    });
  }

  async listChannelMessages(channelId: string, options: { limit?: number } = {}) {
    return this.request('GET', `/channels/${channelId}/messages`, { query: { limit: options.limit ?? 50 } });
  }

  async getStageInstance(channelId: string) {
    return this.request('GET', `/stage-instances/${channelId}`);
  }

  async createStageInstance(body: { channel_id: string; topic: string }) {
    return this.request('POST', '/stage-instances', { body, retryUnsafe: false });
  }

  async modifyStageInstance(channelId: string, body: { topic: string }) {
    return this.request('PATCH', `/stage-instances/${channelId}`, { body });
  }

  async startThread(channelId: string, body: { name: string; type: number; auto_archive_duration?: number }) {
    return this.request('POST', `/channels/${channelId}/threads`, { body, retryUnsafe: false });
  }

  async modifyThread(threadId: string, body: { archived?: boolean; name?: string }) {
    return this.request('PATCH', `/channels/${threadId}`, { body });
  }

  async getVoiceState(guildId: string, userId: string) {
    return this.request('GET', `/guilds/${guildId}/voice-states/${userId}`);
  }

  async refreshAttachmentUrls(urls: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(urls.map((url) => String(url ?? '').trim()).filter(Boolean))];
    const refreshed = new Map<string, string>();
    for (let index = 0; index < unique.length; index += REFRESH_ATTACHMENT_URLS_PER_REQUEST) {
      const batch = unique.slice(index, index + REFRESH_ATTACHMENT_URLS_PER_REQUEST);
      const response = await this.request('POST', '/attachments/refresh-urls', {
        body: { attachment_urls: batch },
      }) as { refreshed_urls?: Array<{ original?: unknown; refreshed?: unknown }> } | null;
      for (const entry of response?.refreshed_urls ?? []) {
        const original = String(entry?.original ?? '').trim();
        const next = String(entry?.refreshed ?? '').trim();
        if (original && next) refreshed.set(original, next);
      }
    }
    return refreshed;
  }

  async modifyCurrentVoiceState(
    guildId: string,
    body: { channel_id: string; suppress?: boolean; request_to_speak_timestamp?: string | null },
  ) {
    return this.request('PATCH', `/guilds/${guildId}/voice-states/@me`, { body });
  }

  async setGuildMemberDeaf(guildId: string, userId: string, deaf: boolean) {
    return this.request('PATCH', `/guilds/${guildId}/members/${userId}`, {
      body: { deaf },
      retryUnsafe: false,
    });
  }

  async listGuildRoles(guildId: string) {
    return this.request('GET', `/guilds/${guildId}/roles`);
  }

  async listGuildChannels(guildId: string) {
    return this.request('GET', `/guilds/${guildId}/channels`);
  }

  async sendTyping(channelId: string) {
    return this.request('POST', `/channels/${channelId}/typing`, { retryUnsafe: true });
  }

  async createDmChannel(userId: string) {
    return this.request('POST', '/users/@me/channels', {
      body: { recipient_id: userId },
      retryUnsafe: false,
    });
  }

  async sendMessage(channelId: string, payload: MessagePayload | string) {
    const body = normalizeMessagePayload(payload);
    try {
      return await this._postMessage(channelId, body);
    } catch (err) {
      if (!isMissingReplyTargetError(err, body)) throw err;
      this.logger?.debug?.('Reply target no longer exists, sending without a reference', { channelId });
      return this._postMessage(channelId, withoutReplyReference(body));
    }
  }

  async _postMessage(channelId: string, body: MessagePayload) {
    try {
      return await this.request('POST', `/channels/${channelId}/messages`, {
        body,
        retryUnsafe: hasMessageNonce(body),
      });
    } catch (err) {
      if (!(err instanceof RestError) || !body.embeds?.length) throw err;
      if (isEmbedValidationError(err)) {
        this.logger?.warn?.('Embed payload rejected by API, falling back to plain content', {
          channelId,
          error: err.message,
        });
      } else if (!isEmbedPermissionError(err)) {
        throw err;
      }
      return this.request('POST', `/channels/${channelId}/messages`, {
        body: withEmbedsAsText(body),
        retryUnsafe: hasMessageNonce(body),
      });
    }
  }

  async sendFile(channelId: string, file: {
    filename: string;
    contentType: string;
    data: Uint8Array;
    description?: string | null;
  }, payload: MessagePayload | string = {}) {
    const path = `/channels/${channelId}/messages`;
    if (file.data.byteLength > MAX_ATTACHMENT_FILE_BYTES) {
      throw new RestError(
        `Attachment ${file.filename} is ${file.data.byteLength} bytes, over the ${MAX_ATTACHMENT_FILE_BYTES} byte limit`,
        { method: 'POST', path, retryable: false },
      );
    }

    const rawPayload: MessagePayload = typeof payload === 'string' ? { content: payload } : { ...(payload ?? {}) };
    const body: MessagePayload = (rawPayload.content || Array.isArray(rawPayload.embeds))
      ? normalizeMessagePayload(rawPayload)
      : {
        ...rawPayload,
        nonce: rawPayload.nonce ?? buildMessageNonce(),
        allowed_mentions: rawPayload.allowed_mentions ?? defaultAllowedMentions(),
      };
    const post = (messageBody: MessagePayload) => {
      const form = new FormData();
      form.set('payload_json', JSON.stringify({
        ...messageBody,
        attachments: [{
          id: 0,
          filename: file.filename,
          ...(file.contentType ? { content_type: file.contentType } : {}),
          ...(file.description ? { description: file.description } : {}),
        }],
      }));
      form.set('files[0]', new Blob([new Uint8Array(file.data)], { type: file.contentType }), file.filename);
      return this.request('POST', path, {
        body: form,
        retryUnsafe: hasMessageNonce(messageBody),
      });
    };

    try {
      return await post(body);
    } catch (err) {
      if (!isMissingReplyTargetError(err, body)) throw err;
      this.logger?.debug?.('Reply target no longer exists, sending without a reference', { channelId });
      return post(withoutReplyReference(body));
    }
  }

  async editMessage(channelId: string, messageId: string, payload: MessagePayload | string) {
    const body = normalizeMessageEditPayload(payload);
    const path = `/channels/${channelId}/messages/${messageId}`;
    try {
      return await this.request('PATCH', path, { body, retryUnsafe: true });
    } catch (err) {
      if (!(err instanceof RestError) || !body.embeds?.length || !isEmbedPermissionError(err)) throw err;
      return this.request('PATCH', path, { body: { ...withEmbedsAsText(body), embeds: [] }, retryUnsafe: true });
    }
  }

  async deleteMessage(channelId: string, messageId: string) {
    return this.request('DELETE', `/channels/${channelId}/messages/${messageId}`, {
      retryUnsafe: true,
    });
  }

  async addReactionToMessage(channelId: string, messageId: string, emoji: string, options: ReactionOptions = {}) {
    const encoded = encodeURIComponent(String(emoji ?? '').trim());
    const query: Record<string, string> = {};
    if (options?.sessionId != null) query.session_id = options.sessionId;
    return this.request('PUT', `/channels/${channelId}/messages/${messageId}/reactions/${encoded}/@me`, {
      query,
      retryUnsafe: true,
    });
  }


  async removeOwnReaction(channelId: string, messageId: string, emoji: string, options: ReactionOptions = {}) {
    const encoded = encodeURIComponent(String(emoji ?? '').trim());
    const query: Record<string, string> = {};
    if (options?.sessionId != null) query.session_id = options.sessionId;
    return this.request('DELETE', `/channels/${channelId}/messages/${messageId}/reactions/${encoded}/@me`, {
      query,
      retryUnsafe: true,
    });
  }

  async removeAllReactions(channelId: string, messageId: string) {
    return this.request('DELETE', `/channels/${channelId}/messages/${messageId}/reactions`, {
      retryUnsafe: true,
    });
  }

  async removeUserReactionFromMessage(channelId: string, messageId: string, emoji: string, userId: string, options: ReactionOptions = {}) {
    const encoded = encodeURIComponent(String(emoji ?? '').trim());
    const query: Record<string, string> = {};
    if (options?.sessionId != null) query.session_id = options.sessionId;
    return this.request('DELETE', `/channels/${channelId}/messages/${messageId}/reactions/${encoded}/${userId}`, {
      query,
      retryUnsafe: true,
    });
  }
}

export { RestError };




