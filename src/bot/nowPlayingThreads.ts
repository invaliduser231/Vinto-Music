import type { LoggerLike } from '../types/core.ts';

const PUBLIC_THREAD = 11;
const THREAD_ARCHIVE_MINUTES = 1440;

type ThreadRest = {
  startThread?: (channelId: string, body: { name: string; type: number; auto_archive_duration?: number }) => Promise<unknown>;
  modifyThread?: (threadId: string, body: { archived?: boolean }) => Promise<unknown>;
};

type ThreadPermissions = {
  canBotStartThreads?: (guildId: string, channelId: string) => Promise<boolean | null>;
};

type ThreadEntry = { threadId: string; parentId: string };

export class NowPlayingThreads {
  rest: ThreadRest;
  permissions: ThreadPermissions | null;
  logger: LoggerLike | null | undefined;
  threads: Map<string, ThreadEntry>;
  failed: Set<string>;

  constructor(rest: ThreadRest, permissions: ThreadPermissions | null, logger: LoggerLike | null | undefined) {
    this.rest = rest;
    this.permissions = permissions;
    this.logger = logger;
    this.threads = new Map();
    this.failed = new Set();
  }

  async target(key: string, guildId: string, parentId: string, enabled: boolean, name: string): Promise<string> {
    if (!enabled || !key || !guildId || !parentId || !this.rest.startThread) return parentId;
    const existing = this.threads.get(key);
    if (existing?.parentId === parentId) return existing.threadId;
    if (this.failed.has(key)) return parentId;

    if ((await this.permissions?.canBotStartThreads?.(guildId, parentId).catch(() => null)) === false) {
      this.failed.add(key);
      return parentId;
    }

    try {
      const thread = await this.rest.startThread(parentId, {
        name: name.slice(0, 100),
        type: PUBLIC_THREAD,
        auto_archive_duration: THREAD_ARCHIVE_MINUTES,
      });
      const threadId = String((thread as { id?: unknown } | null)?.id ?? '').trim();
      if (!threadId) throw new Error('thread without id');
      this.threads.set(key, { threadId, parentId });
      return threadId;
    } catch (err: unknown) {
      this.failed.add(key);
      this.logger?.info?.('Could not start now playing thread', {
        guildId,
        channelId: parentId,
        error: err instanceof Error ? err.message : String(err),
      });
      return parentId;
    }
  }

  current(key: string, parentId: string): string {
    const existing = this.threads.get(key);
    return existing?.parentId === parentId ? existing.threadId : parentId;
  }

  async close(key: string): Promise<void> {
    const entry = this.threads.get(key);
    this.threads.delete(key);
    this.failed.delete(key);
    if (!entry) return;
    await this.rest.modifyThread?.(entry.threadId, { archived: true }).catch(() => null);
  }
}
