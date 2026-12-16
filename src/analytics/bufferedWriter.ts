import type { LoggerLike } from '../types/core.ts';
import { retryableDocs } from '../bot/services/botEventLog.ts';

export type InsertCollection<T> = {
  insertMany: (docs: T[], options?: Record<string, unknown>) => Promise<unknown>;
};

export interface BufferedWriterOptions<T> {
  collection: InsertCollection<T>;
  logger?: LoggerLike | null | undefined;
  flushDelayMs?: number;
  retryDelayMs?: number;
  maxQueued?: number;
  maxBatch?: number;
}

export class BufferedWriter<T> {
  collection: InsertCollection<T>;
  logger: LoggerLike | null;
  flushDelayMs: number;
  retryDelayMs: number;
  maxQueued: number;
  maxBatch: number;
  queue: T[];
  dropped: number;
  written: number;
  flushHandle: ReturnType<typeof setTimeout> | null;
  flushing: Promise<void> | null;

  constructor(options: BufferedWriterOptions<T>) {
    this.collection = options.collection;
    this.logger = options.logger ?? null;
    this.flushDelayMs = Math.max(0, options.flushDelayMs ?? 5_000);
    this.retryDelayMs = Math.max(1_000, options.retryDelayMs ?? 30_000);
    this.maxQueued = Math.max(1, options.maxQueued ?? 5_000);
    this.maxBatch = Math.max(1, options.maxBatch ?? 500);
    this.queue = [];
    this.dropped = 0;
    this.written = 0;
    this.flushHandle = null;
    this.flushing = null;
  }

  push(doc: T): void {
    this.queue.push(doc);
    if (this.queue.length > this.maxQueued) {
      this.dropped += this.queue.length - this.maxQueued;
      this.queue.splice(0, this.queue.length - this.maxQueued);
    }
    this.scheduleFlush(this.queue.length >= this.maxBatch ? 0 : this.flushDelayMs);
  }

  scheduleFlush(delayMs: number): void {
    if (this.flushHandle) {
      if (delayMs > 0) return;
      clearTimeout(this.flushHandle);
    }
    this.flushHandle = setTimeout(() => {
      this.flushHandle = null;
      this.flush().catch(() => null);
    }, delayMs);
    this.flushHandle.unref?.();
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.queue.length) return;
    const batch = this.queue.splice(0, this.maxBatch);
    this.flushing = (async () => {
      let failed = false;
      try {
        await this.collection.insertMany(batch, { ordered: false });
        this.written += batch.length;
      } catch (err) {
        failed = true;
        const retry = retryableDocs(err, batch);
        this.written += batch.length - retry.length;
        this.queue.unshift(...retry);
        if (this.queue.length > this.maxQueued) {
          this.dropped += this.queue.length - this.maxQueued;
          this.queue.splice(this.maxQueued);
        }
        this.logger?.debug?.('Analytics write failed, retrying later', {
          queued: this.queue.length,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.flushing = null;
      }
      if (!this.queue.length) return;
      this.scheduleFlush(failed ? this.retryDelayMs : 0);
    })();
    return this.flushing;
  }

  async drain(timeoutMs: number): Promise<void> {
    if (this.flushHandle) {
      clearTimeout(this.flushHandle);
      this.flushHandle = null;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    });
    await Promise.race([
      (async () => {
        if (this.flushing) await this.flushing;
        while (this.queue.length) {
          const before = this.queue.length;
          await this.flush();
          if (this.queue.length >= before) break;
        }
      })().catch(() => null),
      timeout,
    ]);
    if (timer) clearTimeout(timer);
  }

  stop(): void {
    if (!this.flushHandle) return;
    clearTimeout(this.flushHandle);
    this.flushHandle = null;
  }
}
