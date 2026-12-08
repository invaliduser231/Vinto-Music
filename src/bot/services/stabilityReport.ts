import { LIFECYCLE_EVENT_TYPES } from './botEventLog.ts';
import { EARLY_END_FRACTION } from '../../player/trackEndReason.ts';

type Doc = Record<string, unknown>;

type FindCursorLike = {
  sort(spec: Record<string, 1 | -1>): FindCursorLike;
  limit(count: number): FindCursorLike;
  toArray(): Promise<Doc[]>;
};

type AggregateCollection = {
  aggregate: (pipeline: Doc[]) => { toArray(): Promise<Doc[]> };
};

export type StabilityEventCollection = AggregateCollection & {
  find: (filter: Doc) => FindCursorLike;
};

export type LifecycleEvent = { type: string; shard: number; at: Date };

export type RestartCounts = { total: number; clean: number; watchdog: number; crash: number; unknown: number };

export type DailyEarlyStops = { day: string; ends: number; early: number };

export type StabilityWindow = {
  days: number;
  restarts: RestartCounts;
  restartsPerWeek: number;
  trackEnds: number;
  earlyStops: number;
  earlyStopRate: number | null;
  worstDay: { day: string; rate: number; ends: number } | null;
  events: Record<string, number>;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LIFECYCLE_EVENTS = 5_000;
const WORST_DAY_MIN_ENDS = 20;

function readDate(value: unknown): Date | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
}

function toLifecycleEvent(doc: Doc): LifecycleEvent | null {
  const at = readDate(doc.at);
  const shard = Number(doc.shard);
  if (!at || !Number.isInteger(shard)) return null;
  return { type: String(doc.type ?? ''), shard, at };
}

export function classifyRestarts(events: LifecycleEvent[], since: Date): RestartCounts {
  const counts: RestartCounts = { total: 0, clean: 0, watchdog: 0, crash: 0, unknown: 0 };
  const byShard = new Map<number, LifecycleEvent[]>();
  for (const event of events) {
    const list = byShard.get(event.shard) ?? [];
    list.push(event);
    byShard.set(event.shard, list);
  }

  for (const list of byShard.values()) {
    list.sort((a, b) => a.at.getTime() - b.at.getTime());
    list.forEach((event, index) => {
      if (event.type !== 'process_start' || event.at < since) return;
      counts.total += 1;
      const previous = list[index - 1];
      if (!previous) counts.unknown += 1;
      else if (previous.type === 'shutdown') counts.clean += 1;
      else if (previous.type === 'watchdog_exit') counts.watchdog += 1;
      else counts.crash += 1;
    });
  }
  return counts;
}

export function earlyStopPipeline(since: Date): Doc[] {
  return [
    { $match: { playedAt: { $gte: since }, endReason: { $type: 'string' } } },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$playedAt' } },
        ends: { $sum: 1 },
        early: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $in: ['$endReason', ['error', 'disconnected']] },
                  { $gt: ['$durationMs', 0] },
                  { $lt: ['$playedMs', { $multiply: ['$durationMs', EARLY_END_FRACTION] }] },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
    { $sort: { _id: 1 } },
  ];
}

export function summarizeEarlyStops(days: DailyEarlyStops[]) {
  const trackEnds = days.reduce((sum, day) => sum + day.ends, 0);
  const earlyStops = days.reduce((sum, day) => sum + day.early, 0);
  let worstDay: StabilityWindow['worstDay'] = null;
  for (const day of days) {
    if (day.ends < WORST_DAY_MIN_ENDS) continue;
    const rate = day.early / day.ends;
    if (!worstDay || rate > worstDay.rate) worstDay = { day: day.day, rate, ends: day.ends };
  }
  return { trackEnds, earlyStops, earlyStopRate: trackEnds ? earlyStops / trackEnds : null, worstDay };
}

interface StabilityReportOptions {
  botEvents: StabilityEventCollection;
  playEvents: AggregateCollection;
  now?: () => Date;
}

export class StabilityReport {
  botEvents: StabilityEventCollection;
  playEvents: AggregateCollection;
  now: () => Date;

  constructor(options: StabilityReportOptions) {
    this.botEvents = options.botEvents;
    this.playEvents = options.playEvents;
    this.now = options.now ?? (() => new Date());
  }

  async restarts(since: Date): Promise<RestartCounts> {
    const docs = await this.botEvents
      .find({ type: { $in: [...LIFECYCLE_EVENT_TYPES] }, at: { $gte: since } })
      .sort({ at: 1 })
      .limit(MAX_LIFECYCLE_EVENTS)
      .toArray();
    const events = docs.map(toLifecycleEvent).filter((event): event is LifecycleEvent => event != null);
    const shards = [...new Set(events.map((event) => event.shard))];
    const predecessors = await Promise.all(shards.map(async (shard) => {
      const [doc] = await this.botEvents
        .find({ shard, type: { $in: [...LIFECYCLE_EVENT_TYPES] }, at: { $lt: since } })
        .sort({ at: -1 })
        .limit(1)
        .toArray();
      return doc ? toLifecycleEvent(doc) : null;
    }));
    return classifyRestarts([
      ...predecessors.filter((event): event is LifecycleEvent => event != null),
      ...events,
    ], since);
  }

  async earlyStopsByDay(since: Date): Promise<DailyEarlyStops[]> {
    const rows = await this.playEvents.aggregate(earlyStopPipeline(since)).toArray();
    return rows.map((row) => ({ day: String(row._id ?? ''), ends: Number(row.ends ?? 0), early: Number(row.early ?? 0) }));
  }

  async eventCounts(since: Date): Promise<Record<string, number>> {
    const rows = await this.botEvents.aggregate([
      { $match: { at: { $gte: since } } },
      { $group: { _id: '$type', count: { $sum: 1 } } },
    ]).toArray();
    return Object.fromEntries(rows.map((row) => [String(row._id ?? ''), Number(row.count ?? 0)]));
  }

  async window(days: number): Promise<StabilityWindow> {
    const since = new Date(this.now().getTime() - days * DAY_MS);
    const [restarts, daily, events] = await Promise.all([
      this.restarts(since),
      this.earlyStopsByDay(since),
      this.eventCounts(since),
    ]);
    return {
      days,
      restarts,
      restartsPerWeek: restarts.total / (days / 7),
      ...summarizeEarlyStops(daily),
      events,
    };
  }
}

function percent(rate: number | null): string {
  return rate == null ? 'n/a' : `${(rate * 100).toFixed(1)}%`;
}

function describeRestarts(restarts: RestartCounts): string {
  const parts = [`${restarts.clean} clean`, `${restarts.crash} crash`];
  if (restarts.watchdog) parts.push(`${restarts.watchdog} watchdog`);
  if (restarts.unknown) parts.push(`${restarts.unknown} unknown`);
  return `${restarts.total} (${parts.join(', ')})`;
}

export function formatStabilityFields(windows: StabilityWindow[]): Array<{ name: string; value: string; inline: boolean }> {
  const perWindow = (render: (window: StabilityWindow) => string) => windows
    .map((window) => `${window.days}d: ${render(window)}`)
    .join('\n');
  const count = (type: string) => (window: StabilityWindow) => String(window.events[type] ?? 0);

  return [
    { name: 'Restarts', value: perWindow((window) => describeRestarts(window.restarts)), inline: false },
    { name: 'Restarts per week', value: perWindow((window) => window.restartsPerWeek.toFixed(1)), inline: true },
    {
      name: 'Early stops',
      value: perWindow((window) => `${percent(window.earlyStopRate)} of ${window.trackEnds} track ends`),
      inline: true,
    },
    {
      name: 'Worst day',
      value: perWindow((window) => (window.worstDay ? `${window.worstDay.day}, ${percent(window.worstDay.rate)}` : 'n/a')),
      inline: true,
    },
    { name: 'Gateway disconnects', value: perWindow(count('gateway_disconnect')), inline: true },
    { name: 'Voice reconnect failures', value: perWindow(count('voice_reconnect_failed')), inline: true },
    { name: 'NodeLink outages', value: perWindow(count('nodelink_down')), inline: true },
    { name: 'MongoDB outages', value: perWindow(count('mongo_down')), inline: true },
  ];
}
