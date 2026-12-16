import type { LoggerLike } from '../types/core.ts';
import type { MetricsRegistry } from '../monitoring/metrics.ts';

export type SampleValues = Record<string, number>;

export type SystemSampleDoc = {
  at: Date;
  shard: number;
  version: string | null;
  g: SampleValues;
  d: SampleValues;
};

type UpdateCollection = {
  createIndex?: (index: Record<string, number>, options?: Record<string, unknown>) => Promise<unknown>;
  updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>;
};

export type SampleCollection = {
  createIndex?: (index: Record<string, number>, options?: Record<string, unknown>) => Promise<unknown>;
  insertOne: (doc: SystemSampleDoc) => Promise<unknown>;
};

interface SystemSamplerOptions {
  registry: Pick<MetricsRegistry, 'metrics'>;
  samples: SampleCollection;
  hourly: UpdateCollection;
  daily: UpdateCollection;
  shard: number;
  version: string | null;
  sampleRetentionDays?: number;
  hourlyRetentionDays?: number;
  extraGauges?: () => SampleValues;
  logger?: LoggerLike | null | undefined;
  now?: () => Date;
  intervalMs?: number;
  rollupEveryTicks?: number;
}

const DAY_SECONDS = 24 * 60 * 60;
const HOUR_MS = 60 * 60 * 1000;
const PREFIX = /^fluxer_bot_/;
const PEAK_KEYS: Record<string, string> = {
  sessions_active: 'peakSessions',
  sessions_playing: 'peakPlaying',
  sessions_voice_connected: 'peakVoice',
  listeners: 'peakListeners',
};

function fieldSafe(value: string): string {
  return value.replace(/[.$]/g, '_');
}

export function seriesKey(name: string, labels: Record<string, unknown> = {}): string {
  const short = name.replace(PREFIX, '');
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return fieldSafe(short);
  return fieldSafe(`${short}|${entries.map(([key, value]) => `${key}=${String(value)}`).join(',')}`);
}

export function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function hourStart(date: Date): Date {
  return new Date(Math.floor(date.getTime() / HOUR_MS) * HOUR_MS);
}

export class SystemSampler {
  registry: Pick<MetricsRegistry, 'metrics'>;
  samples: SampleCollection;
  hourly: UpdateCollection;
  daily: UpdateCollection;
  shard: number;
  version: string | null;
  sampleRetentionDays: number;
  hourlyRetentionDays: number;
  extraGauges: (() => SampleValues) | null;
  logger: LoggerLike | null;
  now: () => Date;
  intervalMs: number;
  rollupEveryTicks: number;
  lastCounters: Map<string, number>;
  hourAt: Date | null;
  hourTicks: number;
  hourDeltas: SampleValues;
  hourMax: SampleValues;
  hourSum: SampleValues;
  dayPeaks: Map<string, SampleValues>;
  ticksSinceRollup: number;
  timer: ReturnType<typeof setInterval> | null;

  constructor(options: SystemSamplerOptions) {
    this.registry = options.registry;
    this.samples = options.samples;
    this.hourly = options.hourly;
    this.daily = options.daily;
    this.shard = options.shard;
    this.version = options.version;
    this.sampleRetentionDays = Math.max(1, Math.trunc(options.sampleRetentionDays ?? 14));
    this.hourlyRetentionDays = Math.max(1, Math.trunc(options.hourlyRetentionDays ?? 400));
    this.extraGauges = options.extraGauges ?? null;
    this.logger = options.logger ?? null;
    this.now = options.now ?? (() => new Date());
    this.intervalMs = Math.max(1_000, options.intervalMs ?? 60_000);
    this.rollupEveryTicks = Math.max(1, options.rollupEveryTicks ?? 10);
    this.lastCounters = new Map();
    this.hourAt = null;
    this.hourTicks = 0;
    this.hourDeltas = {};
    this.hourMax = {};
    this.hourSum = {};
    this.dayPeaks = new Map();
    this.ticksSinceRollup = 0;
    this.timer = null;
  }

  async init(): Promise<void> {
    await Promise.all([
      this.samples.createIndex?.({ shard: 1, at: -1 }),
      this.samples.createIndex?.({ at: 1 }, { expireAfterSeconds: this.sampleRetentionDays * DAY_SECONDS }),
      this.hourly.createIndex?.({ hour: -1, shard: 1 }),
      this.hourly.createIndex?.({ hour: 1 }, { expireAfterSeconds: this.hourlyRetentionDays * DAY_SECONDS }),
    ]);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(() => null);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  read(): { gauges: SampleValues; deltas: SampleValues } {
    const gauges: SampleValues = {};
    const deltas: SampleValues = {};
    for (const metric of this.registry.metrics.values()) {
      if (metric.type === 'gauge') {
        for (const sample of metric.samples.values()) {
          if (Number.isFinite(sample.value)) gauges[seriesKey(metric.name, sample.labels)] = sample.value;
        }
        continue;
      }
      if (metric.type === 'counter') {
        for (const sample of metric.samples.values()) {
          this._delta(deltas, seriesKey(metric.name, sample.labels), sample.value);
        }
        continue;
      }
      for (const sample of metric.samples.values()) {
        const key = seriesKey(metric.name, sample.labels);
        this._delta(deltas, `${key}_count`, sample.count);
        this._delta(deltas, `${key}_sum`, sample.sum);
      }
    }
    if (this.extraGauges) {
      for (const [key, value] of Object.entries(this.extraGauges())) {
        if (Number.isFinite(value)) gauges[fieldSafe(key)] = value;
      }
    }
    return { gauges, deltas };
  }

  _delta(target: SampleValues, key: string, value: number): void {
    if (!Number.isFinite(value)) return;
    const previous = this.lastCounters.get(key) ?? 0;
    this.lastCounters.set(key, value);
    const delta = value >= previous ? value - previous : value;
    if (delta > 0) target[key] = Math.round(delta * 1000) / 1000;
  }

  async tick(): Promise<void> {
    const at = this.now();
    const { gauges, deltas } = this.read();
    this._accumulate(at, gauges, deltas);
    await this.samples.insertOne({ at, shard: this.shard, version: this.version, g: gauges, d: deltas }).catch((err: unknown) => {
      this.logger?.debug?.('System sample write failed', { error: err instanceof Error ? err.message : String(err) });
    });
    this.ticksSinceRollup += 1;
    if (this.ticksSinceRollup >= this.rollupEveryTicks) await this.rollup();
  }

  _accumulate(at: Date, gauges: SampleValues, deltas: SampleValues): void {
    const hour = hourStart(at);
    if (this.hourAt && this.hourAt.getTime() !== hour.getTime()) {
      void this.rollup();
    }
    this.hourAt = hour;
    this.hourTicks += 1;
    for (const [key, value] of Object.entries(deltas)) this.hourDeltas[key] = (this.hourDeltas[key] ?? 0) + value;
    for (const [key, value] of Object.entries(gauges)) {
      this.hourMax[key] = Math.max(this.hourMax[key] ?? Number.NEGATIVE_INFINITY, value);
      this.hourSum[key] = (this.hourSum[key] ?? 0) + value;
    }
    const day = dayKey(at);
    const peaks = this.dayPeaks.get(day) ?? {};
    for (const [key, field] of Object.entries(PEAK_KEYS)) {
      const value = gauges[key];
      if (value != null) peaks[field] = Math.max(peaks[field] ?? 0, value);
    }
    this.dayPeaks.set(day, peaks);
  }

  async rollup(): Promise<void> {
    this.ticksSinceRollup = 0;
    const hourAt = this.hourAt;
    const ticks = this.hourTicks;
    const deltas = this.hourDeltas;
    const maxima = this.hourMax;
    const sums = this.hourSum;
    const dayPeaks = this.dayPeaks;
    this.hourTicks = 0;
    this.hourDeltas = {};
    this.hourMax = {};
    this.hourSum = {};
    this.dayPeaks = new Map();

    const writes: Promise<unknown>[] = [];
    if (hourAt && ticks > 0) {
      const inc: Record<string, number> = { samples: ticks };
      const max: Record<string, number> = {};
      for (const [key, value] of Object.entries(deltas)) inc[`d.${key}`] = value;
      for (const [key, value] of Object.entries(sums)) inc[`gSum.${key}`] = value;
      for (const [key, value] of Object.entries(maxima)) max[`gMax.${key}`] = value;
      writes.push(this.hourly.updateOne(
        { _id: `${hourAt.toISOString()}|${this.shard}` },
        {
          $setOnInsert: { hour: hourAt, shard: this.shard },
          $set: { version: this.version },
          $inc: inc,
          ...(Object.keys(max).length ? { $max: max } : {}),
        },
        { upsert: true },
      ));
    }
    for (const [day, peaks] of dayPeaks) {
      const max: Record<string, number> = {};
      for (const [field, value] of Object.entries(peaks)) max[`shards.${this.shard}.${field}`] = value;
      if (!Object.keys(max).length) continue;
      writes.push(this.daily.updateOne({ _id: day }, { $max: max }, { upsert: true }));
    }
    const results = await Promise.allSettled(writes);
    const failed = results.find((result) => result.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failed) {
      this.logger?.debug?.('System rollup write failed', {
        error: failed.reason instanceof Error ? failed.reason.message : String(failed.reason),
      });
    }
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.rollup().catch(() => null);
  }
}
