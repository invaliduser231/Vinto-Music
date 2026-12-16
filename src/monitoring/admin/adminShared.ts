import type { Collection, Document } from 'mongodb';

export type CollectionSource = (name: string) => Collection<Document>;

export const DAY_MS = 24 * 60 * 60 * 1000;

export function clampDays(value: unknown, fallback = 30, max = 400): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

export function sinceDays(days: number, now: Date = new Date()): Date {
  const start = new Date(now.getTime() - (days - 1) * DAY_MS);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

export function dayList(since: Date, now: Date = new Date()): string[] {
  const days: string[] = [];
  const cursor = new Date(since);
  cursor.setUTCHours(0, 0, 0, 0);
  while (cursor.getTime() <= now.getTime()) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setTime(cursor.getTime() + DAY_MS);
  }
  return days;
}

export function dayExpr(field: string): Document {
  return { $dateToString: { format: '%Y-%m-%d', date: `$${field}` } };
}

export function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function round(value: unknown, digits = 1): number {
  const factor = 10 ** digits;
  return Math.round(num(value) * factor) / factor;
}

export function byDay<T extends Document>(rows: T[]): Map<string, T> {
  return new Map(rows.map((row) => [String(row._id), row]));
}

export function isSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^\d{5,25}$/.test(value);
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
