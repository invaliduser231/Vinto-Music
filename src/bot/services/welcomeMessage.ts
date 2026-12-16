import type { LoggerLike } from '../../types/core.ts';
import { createTranslator, resolveLocale } from '../../i18n/index.ts';

const TEXT_CHANNEL = 0;

type RawChannel = { id?: unknown; type?: unknown; position?: unknown };

export type WelcomeGuildPayload = {
  id?: unknown;
  system_channel_id?: unknown;
  preferred_locale?: unknown;
  channels?: unknown;
  properties?: { system_channel_id?: unknown; preferred_locale?: unknown } | null;
};

export interface WelcomeMessageOptions {
  canSend: (guildId: string, channelId: string) => Promise<boolean | null>;
  send: (channelId: string, text: string) => Promise<unknown>;
  prefix: string;
  fallbackLocale: string | null;
  dashboardUrl: string | null;
  logger?: LoggerLike | null | undefined;
}

function readId(value: unknown): string | null {
  const id = String(value ?? '').trim();
  return /^\d+$/.test(id) ? id : null;
}

export function welcomeChannelCandidates(payload: WelcomeGuildPayload): string[] {
  const candidates: string[] = [];
  const system = readId(payload.system_channel_id ?? payload.properties?.system_channel_id);
  if (system) candidates.push(system);
  const channels = Array.isArray(payload.channels) ? payload.channels as RawChannel[] : [];
  const text = channels
    .filter((channel) => Number(channel?.type) === TEXT_CHANNEL && readId(channel?.id))
    .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0) || String(a.id).localeCompare(String(b.id)));
  for (const channel of text) {
    const id = readId(channel.id)!;
    if (!candidates.includes(id)) candidates.push(id);
  }
  return candidates;
}

export function buildWelcomeText(payload: WelcomeGuildPayload, options: Pick<WelcomeMessageOptions, 'prefix' | 'fallbackLocale' | 'dashboardUrl'>): string {
  const locale = resolveLocale({
    guildLocale: String(payload.preferred_locale ?? payload.properties?.preferred_locale ?? '') || null,
    fallbackLocale: options.fallbackLocale,
  });
  const t = createTranslator(locale);
  const lines = [t('welcome.message', { prefix: options.prefix })];
  if (options.dashboardUrl) lines.push(t('welcome.dashboard', { url: options.dashboardUrl }));
  return lines.join('\n');
}

export class WelcomeMessenger {
  options: WelcomeMessageOptions;
  greeted: Set<string>;

  constructor(options: WelcomeMessageOptions) {
    this.options = options;
    this.greeted = new Set();
  }

  async greet(payload: WelcomeGuildPayload): Promise<string | null> {
    const guildId = readId(payload.id);
    if (!guildId || this.greeted.has(guildId)) return null;
    this.greeted.add(guildId);
    const text = buildWelcomeText(payload, this.options);
    for (const channelId of welcomeChannelCandidates(payload).slice(0, 10)) {
      const allowed = await this.options.canSend(guildId, channelId).catch(() => null);
      if (allowed === false) continue;
      try {
        await this.options.send(channelId, text);
        this.options.logger?.info?.('Sent welcome message', { guildId, channelId });
        return channelId;
      } catch (err) {
        this.options.logger?.debug?.('Welcome message failed in channel', {
          guildId,
          channelId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.options.logger?.info?.('No channel for the welcome message', { guildId });
    return null;
  }
}
