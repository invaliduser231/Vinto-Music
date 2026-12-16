import type { LoggerLike } from '../types/core.ts';
import type { MetricsRegistry } from '../monitoring/metrics.ts';
import { AnalyticsRecorder } from '../analytics/analyticsRecorder.ts';
import { GuildRegistry } from '../analytics/guildRegistry.ts';
import { SystemSampler } from '../analytics/systemSampler.ts';
import { createUserHasher } from '../analytics/userHash.ts';
import { bindAnalytics, type AnalyticsBindingOptions } from './analyticsBinding.ts';

export const ANALYTICS_COLLECTIONS = {
  events: 'analytics_events',
  registry: 'guild_registry',
  guildEvents: 'guild_events',
  samples: 'system_samples',
  hourly: 'system_hourly',
  daily: 'analytics_daily',
} as const;

export interface AnalyticsSetupOptions {
  collection: (name: string) => unknown;
  registry: Pick<MetricsRegistry, 'metrics'>;
  config: {
    shardId: number;
    shardCount: number;
    analyticsRetentionDays: number;
    analyticsSampleRetentionDays: number;
    analyticsHashSecret: string | null;
  };
  version: string | null;
  gateway: AnalyticsBindingOptions['gateway'];
  sessions: AnalyticsBindingOptions['sessions'];
  guilds: AnalyticsBindingOptions['guilds'];
  usersInChannel: AnalyticsBindingOptions['usersInChannel'];
  botUserId: () => string | null;
  logger: LoggerLike;
}

export type AnalyticsHandle = {
  recorder: AnalyticsRecorder;
  start: () => void;
  stop: () => Promise<void>;
};

export async function setupAnalytics(options: AnalyticsSetupOptions): Promise<AnalyticsHandle> {
  const { config, logger } = options;
  if (!config.analyticsHashSecret) {
    logger.warn?.('ANALYTICS_HASH_SECRET is not set, analytics keep no user hashes');
  }
  const hashUser = createUserHasher(config.analyticsHashSecret);
  const recorder = new AnalyticsRecorder({
    collection: options.collection(ANALYTICS_COLLECTIONS.events) as never,
    shard: config.shardId,
    version: options.version,
    retentionDays: config.analyticsRetentionDays,
    hashUser,
    logger,
  });
  const guildRegistry = new GuildRegistry({
    registry: options.collection(ANALYTICS_COLLECTIONS.registry) as never,
    events: options.collection(ANALYTICS_COLLECTIONS.guildEvents) as never,
    shard: config.shardId,
    shardCount: config.shardCount,
    hashUser,
    logger,
  });
  const daily = options.collection(ANALYTICS_COLLECTIONS.daily) as never;
  const binding = bindAnalytics({
    gateway: options.gateway,
    sessions: options.sessions,
    guilds: options.guilds,
    usersInChannel: options.usersInChannel,
    botUserId: options.botUserId,
    recorder,
    registry: guildRegistry,
    daily,
    shard: config.shardId,
    logger,
  });
  const sampler = new SystemSampler({
    registry: options.registry,
    samples: options.collection(ANALYTICS_COLLECTIONS.samples) as never,
    hourly: options.collection(ANALYTICS_COLLECTIONS.hourly) as never,
    daily,
    shard: config.shardId,
    version: options.version,
    sampleRetentionDays: config.analyticsSampleRetentionDays,
    hourlyRetentionDays: config.analyticsRetentionDays,
    extraGauges: binding.listenerGauges,
    logger,
  });

  const results = await Promise.allSettled([recorder.init(), guildRegistry.init(), sampler.init()]);
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.warn?.('Analytics index setup failed', {
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }

  return {
    recorder,
    start: () => sampler.start(),
    stop: async () => {
      binding.unbind();
      await sampler.stop();
      await guildRegistry.flush().catch(() => null);
      guildRegistry.stop();
      await recorder.drain(2_000);
      recorder.stop();
    },
  };
}
