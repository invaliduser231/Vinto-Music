import { ValidationError } from '../../core/errors.ts';
import { createCommand } from './commandHelpers.ts';
import { buildInfoPayload, buildStatusPayload } from './responseUtils.ts';
import { relativeTimestamp } from '../fluxerMarkdown.ts';
import { LastFmApiError } from '../../integrations/lastfm/LastFmClient.ts';
import {
  ListenBrainzApiError,
  LISTENBRAINZ_TOKEN_URL,
  normalizeListenBrainzToken,
} from '../../integrations/listenbrainz/ListenBrainzClient.ts';
import type { LastFmAccountStore } from '../services/lastFmAccountStore.ts';
import type { CommandContextLike } from './helpers/types.ts';
import type { EmbedField } from '../../types/core.ts';

type RegistryLike = {
  register: (definition: Readonly<{ name: string }>) => void;
};

const PENDING_TOKEN_TTL_MS = 15 * 60 * 1000;
const LIBREFM_LABEL = 'Libre.fm';
const LISTENBRAINZ_LABEL = 'ListenBrainz';

const pendingLibreFmTokens = new Map<string, { token: string; createdAt: number }>();

function authorIdOrThrow(ctx: CommandContextLike): string {
  const userId = String(ctx.authorId ?? '').trim();
  if (!userId) throw new ValidationError(ctx.t('errors.userIdUnresolved'));
  return userId;
}

async function replyStatus(
  ctx: CommandContextLike,
  accounts: LastFmAccountStore,
  service: string,
  command: string,
): Promise<void> {
  const account = await accounts.get(ctx.authorId);
  if (!account) {
    await ctx.reply.info(ctx.t('scrobble.notLinked', { service, command: `${ctx.prefix}${command} connect` }));
    return;
  }

  const fields: EmbedField[] = [
    {
      name: ctx.t('lastfm.fieldScrobbling'),
      value: ctx.t(account.scrobblingEnabled ? 'common.on' : 'common.off'),
      inline: true,
    },
    { name: ctx.t('lastfm.fieldViaBot'), value: account.scrobbleCount.toLocaleString(ctx.t.locale), inline: true },
  ];
  if (account.lastScrobbleAt) {
    fields.push({
      name: ctx.t('lastfm.fieldLastScrobble'),
      value: relativeTimestamp(account.lastScrobbleAt) || ctx.t('common.unknown'),
      inline: true,
    });
  }

  await ctx.reply.info(ctx.t('scrobble.statusTitle', { service, user: account.username }), fields);
}

async function handleSharedSubcommand(
  ctx: CommandContextLike,
  sub: string,
  accounts: LastFmAccountStore,
  service: string,
  command: string,
): Promise<boolean> {
  if (sub === 'disconnect' || sub === 'unlink') {
    const removed = await accounts.unlink(ctx.authorId);
    await (removed
      ? ctx.reply.success(ctx.t('scrobble.disconnected', { service }))
      : ctx.reply.warning(ctx.t('scrobble.notLinked', { service, command: `${ctx.prefix}${command} connect` })));
    return true;
  }

  if (sub === 'status' || sub === 'help' || !sub) {
    await replyStatus(ctx, accounts, service, command);
    return true;
  }

  if (sub === 'on' || sub === 'off') {
    const account = await accounts.get(ctx.authorId);
    if (!account) {
      throw new ValidationError(ctx.t('scrobble.notLinked', { service, command: `${ctx.prefix}${command} connect` }));
    }
    await accounts.setScrobblingEnabled(ctx.authorId, sub === 'on');
    await ctx.reply.success(ctx.t(sub === 'on' ? 'scrobble.enabled' : 'scrobble.disabled', { service }));
    return true;
  }

  return false;
}

async function handleLibreFmConnect(ctx: CommandContextLike): Promise<void> {
  const librefm = ctx.scrobbleAccounts?.librefm;
  if (!librefm) throw new ValidationError(ctx.t('scrobble.unavailable', { service: LIBREFM_LABEL }));

  const userId = authorIdOrThrow(ctx);
  const pending = pendingLibreFmTokens.get(userId);
  if (pending && Date.now() - pending.createdAt <= PENDING_TOKEN_TTL_MS) {
    let session;
    try {
      session = await librefm.client.getSession(pending.token);
    } catch (err: unknown) {
      if (err instanceof LastFmApiError && [4, 14, 15].includes(err.lastfmCode)) {
        await ctx.reply.warning(ctx.t('lastfm.connectNotAuthorized'), [
          { name: ctx.t('lastfm.connectStep1'), value: librefm.client.buildAuthUrl(pending.token) },
        ]);
        return;
      }
      throw new ValidationError(ctx.t('scrobble.apiError', { service: LIBREFM_LABEL, error: errorText(err) }));
    }

    pendingLibreFmTokens.delete(userId);
    await librefm.accounts.link(userId, session.name, session.key);
    await ctx.reply.success(ctx.t('scrobble.connected', { service: LIBREFM_LABEL, user: session.name }));
    return;
  }

  let token: string;
  try {
    token = await librefm.client.getToken();
  } catch (err: unknown) {
    throw new ValidationError(ctx.t('scrobble.apiError', { service: LIBREFM_LABEL, error: errorText(err) }));
  }
  const now = Date.now();
  for (const [pendingUserId, entry] of pendingLibreFmTokens) {
    if (now - entry.createdAt > PENDING_TOKEN_TTL_MS) pendingLibreFmTokens.delete(pendingUserId);
  }
  pendingLibreFmTokens.set(userId, { token, createdAt: now });

  await ctx.reply.info(ctx.t('scrobble.connectStart', { service: LIBREFM_LABEL }), [
    { name: ctx.t('lastfm.connectStep1'), value: librefm.client.buildAuthUrl(token) },
    { name: ctx.t('lastfm.connectStep2'), value: `\`${ctx.prefix}librefm connect\`` },
  ], { footer: ctx.t('lastfm.connectFooter') });
}

async function handleListenBrainzConnect(ctx: CommandContextLike, rawToken: string): Promise<void> {
  const listenbrainz = ctx.scrobbleAccounts?.listenbrainz;
  if (!listenbrainz) throw new ValidationError(ctx.t('scrobble.unavailable', { service: LISTENBRAINZ_LABEL }));

  const userId = authorIdOrThrow(ctx);

  if (ctx.guildId) {
    if (rawToken) {
      await warnAboutTokenInChannel(ctx, userId);
      return;
    }

    const outcome = await sendListenBrainzDm(ctx, userId);
    if (outcome === 'sent') {
      await ctx.reply.success(ctx.t('listenbrainz.dmSent'));
      return;
    }
    await ctx.reply.warning(ctx.t(outcome === 'blocked' ? 'listenbrainz.dmBlocked' : 'listenbrainz.dmFailed'));
    return;
  }

  if (!rawToken) {
    await ctx.reply.info(ctx.t('scrobble.connectStart', { service: LISTENBRAINZ_LABEL }), [
      { name: ctx.t('listenbrainz.connectStep1'), value: LISTENBRAINZ_TOKEN_URL },
      { name: ctx.t('listenbrainz.connectStep2Dm'), value: ctx.t('listenbrainz.connectStep2DmValue') },
    ]);
    return;
  }

  const token = normalizeListenBrainzToken(rawToken);
  if (!token) throw new ValidationError(ctx.t('listenbrainz.tokenInvalid'));

  let userName: string | null;
  try {
    userName = await listenbrainz.client.validateToken(token);
  } catch (err: unknown) {
    if (err instanceof ListenBrainzApiError && err.invalidToken) {
      throw new ValidationError(ctx.t('listenbrainz.tokenInvalid'));
    }
    throw new ValidationError(ctx.t('scrobble.apiError', { service: LISTENBRAINZ_LABEL, error: errorText(err) }));
  }
  if (!userName) throw new ValidationError(ctx.t('listenbrainz.tokenInvalid'));

  await listenbrainz.accounts.link(userId, userName, token);
  await ctx.reply.success(ctx.t('scrobble.connected', { service: LISTENBRAINZ_LABEL, user: userName }));
}

async function warnAboutTokenInChannel(ctx: CommandContextLike, userId: string): Promise<void> {
  const text = ctx.t('listenbrainz.tokenInChannel');
  const messageId = String(ctx.message?.id ?? '').trim();
  const deleted = Boolean(messageId && ctx.rest?.deleteMessage)
    && await Promise.resolve(ctx.rest!.deleteMessage!(ctx.channelId, messageId)).then(() => true, () => false);
  if (!deleted || !ctx.rest?.sendMessage) {
    await ctx.reply.warning(text);
    return;
  }

  const payload = buildStatusPayload(ctx, 'warning', text);
  await ctx.rest.sendMessage(ctx.channelId, {
    ...payload,
    content: [`<@${userId}>`, payload.content].filter(Boolean).join('\n'),
    allowed_mentions: { parse: [], users: [userId], roles: [], replied_user: false },
  }).catch(() => null);
}

type DmOutcome = 'sent' | 'blocked' | 'failed';

function isDmBlockedError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  const details = (err as { details?: { code?: unknown } | null } | null)?.details;
  const code = String((err as { code?: unknown } | null)?.code ?? details?.code ?? '').toUpperCase();
  return status === 400 && code === 'CANNOT_SEND_MESSAGES_TO_USER';
}

async function sendListenBrainzDm(ctx: CommandContextLike, userId: string): Promise<DmOutcome> {
  if (!ctx.rest?.createDmChannel || !ctx.rest.sendMessage) return 'failed';

  try {
    const channel = await ctx.rest.createDmChannel(userId) as { id?: unknown } | null;
    const channelId = String(channel?.id ?? '').trim();
    if (!channelId) return 'failed';

    await ctx.rest.sendMessage(channelId, buildInfoPayload(
      ctx,
      ctx.t('scrobble.connectStart', { service: LISTENBRAINZ_LABEL }),
      ctx.t('listenbrainz.dmIntro'),
      [
        { name: ctx.t('listenbrainz.connectStep1'), value: LISTENBRAINZ_TOKEN_URL },
        { name: ctx.t('listenbrainz.connectStep2Dm'), value: ctx.t('listenbrainz.connectStep2DmValue') },
      ],
    ));
    return 'sent';
  } catch (err: unknown) {
    return isDmBlockedError(err) ? 'blocked' : 'failed';
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function registerScrobbleAccountCommands(registry: RegistryLike) {
  registry.register(createCommand({
    name: 'librefm',
    category: 'lastfm',
    aliases: ['libre'],
    description: 'Scrobble what you hear to Libre.fm.',
    usage: 'librefm <connect|disconnect|status|on|off>',
    async execute(ctx: CommandContextLike) {
      const librefm = ctx.scrobbleAccounts?.librefm;
      if (!librefm) throw new ValidationError(ctx.t('scrobble.unavailable', { service: LIBREFM_LABEL }));

      const sub = String(ctx.args[0] ?? '').trim().toLowerCase();
      if (sub === 'connect' || sub === 'link') {
        await handleLibreFmConnect(ctx);
        return;
      }
      if (sub === 'disconnect' || sub === 'unlink') pendingLibreFmTokens.delete(String(ctx.authorId));
      if (await handleSharedSubcommand(ctx, sub, librefm.accounts, LIBREFM_LABEL, 'librefm')) return;

      throw new ValidationError(ctx.t('scrobble.unknownSubcommand', { usage: `${ctx.prefix}librefm <connect|disconnect|status|on|off>` }));
    },
  }));

  registry.register(createCommand({
    name: 'listenbrainz',
    category: 'lastfm',
    aliases: ['lbz'],
    description: 'Submit what you hear to ListenBrainz.',
    usage: 'listenbrainz <connect|disconnect|status|on|off>',
    async execute(ctx: CommandContextLike) {
      const listenbrainz = ctx.scrobbleAccounts?.listenbrainz;
      if (!listenbrainz) throw new ValidationError(ctx.t('scrobble.unavailable', { service: LISTENBRAINZ_LABEL }));

      const first = String(ctx.args[0] ?? '').trim();
      const sub = first.toLowerCase();
      if (sub === 'connect' || sub === 'link') {
        await handleListenBrainzConnect(ctx, String(ctx.args[1] ?? '').trim());
        return;
      }
      if (normalizeListenBrainzToken(first)) {
        await handleListenBrainzConnect(ctx, first);
        return;
      }
      if (await handleSharedSubcommand(ctx, sub, listenbrainz.accounts, LISTENBRAINZ_LABEL, 'listenbrainz')) return;

      throw new ValidationError(ctx.t('scrobble.unknownSubcommand', { usage: `${ctx.prefix}listenbrainz <connect|disconnect|status|on|off>` }));
    },
  }));
}
