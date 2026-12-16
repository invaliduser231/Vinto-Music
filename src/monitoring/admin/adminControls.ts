import type { Document } from 'mongodb';
import type { LoggerLike } from '../../types/core.ts';
import { isSnowflake, type CollectionSource } from './adminShared.ts';

export type MaintenanceState = { enabled: boolean; message: string | null; updatedAt: Date | null };

export type BlockEntry = { type: 'guild' | 'user'; targetId: string; reason: string | null; createdAt: Date; createdBy: string | null; name?: string | null };

interface AdminControlsOptions {
  collection: CollectionSource;
  logger?: LoggerLike | null | undefined;
  refreshMs?: number;
  now?: () => Date;
}

const BLOCKLIST = 'admin_blocklist';
const SETTINGS = 'admin_settings';
const AUDIT = 'admin_audit';
const MAINTENANCE_ID = 'maintenance';

export class AdminControls {
  collection: CollectionSource;
  logger: LoggerLike | null;
  refreshMs: number;
  now: () => Date;
  blockedGuilds: Set<string>;
  blockedUsers: Set<string>;
  maintenance: MaintenanceState;
  timer: ReturnType<typeof setInterval> | null;

  constructor(options: AdminControlsOptions) {
    this.collection = options.collection;
    this.logger = options.logger ?? null;
    this.refreshMs = Math.max(1_000, options.refreshMs ?? 30_000);
    this.now = options.now ?? (() => new Date());
    this.blockedGuilds = new Set();
    this.blockedUsers = new Set();
    this.maintenance = { enabled: false, message: null, updatedAt: null };
    this.timer = null;
  }

  async init(): Promise<void> {
    await Promise.allSettled([
      this.collection(BLOCKLIST).createIndex({ type: 1, targetId: 1 }),
      this.collection(AUDIT).createIndex({ at: -1 }),
    ]);
    await this.refresh();
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.refresh().catch(() => null);
    }, this.refreshMs);
    this.timer.unref?.();
  }

  async refresh(): Promise<void> {
    try {
      const [blocks, maintenance] = await Promise.all([
        this.collection(BLOCKLIST).find({}, { projection: { type: 1, targetId: 1 } }).toArray(),
        this.collection(SETTINGS).findOne({ _id: MAINTENANCE_ID } as Document),
      ]);
      this.blockedGuilds = new Set(blocks.filter((doc) => doc.type === 'guild').map((doc) => String(doc.targetId)));
      this.blockedUsers = new Set(blocks.filter((doc) => doc.type === 'user').map((doc) => String(doc.targetId)));
      this.maintenance = {
        enabled: Boolean(maintenance?.enabled),
        message: typeof maintenance?.message === 'string' ? maintenance.message : null,
        updatedAt: maintenance?.updatedAt instanceof Date ? maintenance.updatedAt : null,
      };
    } catch (err) {
      this.logger?.debug?.('Admin state refresh failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  isGuildBlocked(guildId: unknown): boolean {
    return this.blockedGuilds.has(String(guildId ?? ''));
  }

  isUserBlocked(userId: unknown): boolean {
    return this.blockedUsers.has(String(userId ?? ''));
  }

  async listBlocks(): Promise<BlockEntry[]> {
    const docs = await this.collection(BLOCKLIST).find({}, { sort: { createdAt: -1 } }).toArray();
    return docs.map((doc) => ({
      type: doc.type,
      targetId: String(doc.targetId),
      reason: doc.reason ?? null,
      createdAt: doc.createdAt,
      createdBy: doc.createdBy ?? null,
      name: doc.name ?? null,
    }));
  }

  async setBlocked(type: 'guild' | 'user', targetId: string, blocked: boolean, adminId: string, reason: string | null = null, name: string | null = null): Promise<void> {
    if (!isSnowflake(targetId)) throw new Error('invalid id');
    const id = `${type}:${targetId}`;
    if (blocked) {
      await this.collection(BLOCKLIST).updateOne(
        { _id: id } as Document,
        { $set: { type, targetId, reason, name }, $setOnInsert: { createdAt: this.now(), createdBy: adminId } },
        { upsert: true },
      );
      (type === 'guild' ? this.blockedGuilds : this.blockedUsers).add(targetId);
    } else {
      await this.collection(BLOCKLIST).deleteOne({ _id: id } as Document);
      (type === 'guild' ? this.blockedGuilds : this.blockedUsers).delete(targetId);
    }
  }

  async setMaintenance(enabled: boolean, message: string | null, adminId: string): Promise<MaintenanceState> {
    const state: MaintenanceState = { enabled, message: message?.trim().slice(0, 500) || null, updatedAt: this.now() };
    await this.collection(SETTINGS).updateOne(
      { _id: MAINTENANCE_ID } as Document,
      { $set: { ...state, updatedBy: adminId } },
      { upsert: true },
    );
    this.maintenance = state;
    return state;
  }

  async audit(adminId: string, action: string, target: string | null, details: Record<string, unknown> = {}, ok = true): Promise<void> {
    await this.collection(AUDIT).insertOne({ at: this.now(), adminId, action, target, details, ok }).catch((err: unknown) => {
      this.logger?.warn?.('Admin audit write failed', { action, error: err instanceof Error ? err.message : String(err) });
    });
  }

  async listAudit(limit = 200): Promise<Document[]> {
    return this.collection(AUDIT).find({}, { sort: { at: -1 }, limit: Math.min(Math.max(1, limit), 500) }).toArray();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
