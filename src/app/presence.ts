export type PresenceStatus = 'online' | 'idle';

export type GatewayPresence = {
  status: PresenceStatus;
  mobile: boolean;
  afk: boolean;
  custom_status: { text: string };
};

export type PresenceStats = {
  guildCount: number | null;
  sessionCount: number | null;
};

type PresenceLogger = {
  debug?: (message: string, meta?: Record<string, unknown>) => void;
  info?: (message: string, meta?: Record<string, unknown>) => void;
};

type PresenceSlot = (stats: PresenceStats, botName: string) => string | null;

export const PRESENCE_WINDOW_MS = 20_000;
export const PRESENCE_MAX_PER_WINDOW = 5;
const NODELINK_FAILURES_BEFORE_IDLE = 2;

function knownCount(value: number | null | undefined): number | null {
  return Number.isFinite(value) && Number(value) >= 0 ? Math.floor(Number(value)) : null;
}

const PRESENCE_SLOTS: PresenceSlot[] = [
  (stats) => {
    const guilds = knownCount(stats.guildCount);
    return guilds == null ? null : `${guilds} guilds tuned in`;
  },
  (_stats, botName) => `@${botName} help`,
  (stats) => {
    const sessions = knownCount(stats.sessionCount);
    if (!sessions) return null;
    return sessions === 1 ? '1 active session' : `${sessions} active sessions`;
  },
  () => 'always on beat',
  (stats) => {
    const guilds = knownCount(stats.guildCount);
    return guilds == null ? null : `spinning for ${guilds} guilds`;
  },
  (_stats, botName) => `@${botName} help`,
  () => 'music around the clock',
];

export const PRESENCE_SLOT_COUNT = PRESENCE_SLOTS.length;

export function buildGatewayPresence(statusText: string | null | undefined, status: PresenceStatus = 'online'): GatewayPresence {
  return {
    status,
    mobile: false,
    afk: false,
    custom_status: {
      text: String(statusText ?? '').trim() || 'online',
    },
  };
}

export function createPresenceText(
  stats: PresenceStats,
  rotationIndex: number,
  botName = 'Vinto',
): { text: string; nextIndex: number } {
  const safeName = String(botName ?? '').trim() || 'Vinto';
  for (let offset = 0; offset < PRESENCE_SLOTS.length; offset += 1) {
    const index = (rotationIndex + offset) % PRESENCE_SLOTS.length;
    const text = PRESENCE_SLOTS[index]?.(stats, safeName);
    if (text) return { text, nextIndex: (index + 1) % PRESENCE_SLOTS.length };
  }
  return { text: 'always on beat', nextIndex: (rotationIndex + 1) % PRESENCE_SLOTS.length };
}

export type PresenceControllerOptions = {
  send: (presence: GatewayPresence) => boolean;
  collect: () => Promise<PresenceStats>;
  botName?: () => string | null | undefined;
  logger?: PresenceLogger | null;
  now?: () => number;
};

export class PresenceController {
  send: PresenceControllerOptions['send'];
  collect: PresenceControllerOptions['collect'];
  botName: () => string | null | undefined;
  logger: PresenceLogger | null;
  now: () => number;
  rotationIndex: number;
  lastText: string | null;
  lastStatus: PresenceStatus;
  nodeLinkFailures: number;
  sentAt: number[];

  constructor(options: PresenceControllerOptions) {
    this.send = options.send;
    this.collect = options.collect;
    this.botName = options.botName ?? (() => null);
    this.logger = options.logger ?? null;
    this.now = options.now ?? Date.now;
    this.rotationIndex = 0;
    this.lastText = null;
    this.lastStatus = 'online';
    this.nodeLinkFailures = 0;
    this.sentAt = [];
  }

  get status(): PresenceStatus {
    return this.nodeLinkFailures >= NODELINK_FAILURES_BEFORE_IDLE ? 'idle' : 'online';
  }

  initialPresence(stats: PresenceStats): GatewayPresence {
    const { text, nextIndex } = createPresenceText(stats, this.rotationIndex, this.botName() ?? undefined);
    this.rotationIndex = nextIndex;
    this.lastText = text;
    this.lastStatus = this.status;
    return buildGatewayPresence(text, this.lastStatus);
  }

  async noteNodeLinkProbe(reachable: boolean): Promise<boolean> {
    this.nodeLinkFailures = reachable ? 0 : this.nodeLinkFailures + 1;
    if (this.status === this.lastStatus) return false;
    return this.refresh('nodelink');
  }

  async rotate(reason: string, statsOverride: PresenceStats | null = null): Promise<boolean> {
    const stats = statsOverride ?? await this.collect();
    const { text, nextIndex } = createPresenceText(stats, this.rotationIndex, this.botName() ?? undefined);
    this.rotationIndex = nextIndex;
    return this._apply(reason, text);
  }

  async refresh(reason: string): Promise<boolean> {
    if (!this.lastText) return this.rotate(reason);
    return this._apply(reason, this.lastText);
  }

  _takeSlot(): boolean {
    const now = this.now();
    while (this.sentAt.length && (this.sentAt[0] as number) <= now - PRESENCE_WINDOW_MS) {
      this.sentAt.shift();
    }
    if (this.sentAt.length >= PRESENCE_MAX_PER_WINDOW) return false;
    this.sentAt.push(now);
    return true;
  }

  _apply(reason: string, text: string): boolean {
    const status = this.status;
    if (text === this.lastText && status === this.lastStatus) return false;
    if (!this._takeSlot()) {
      this.logger?.debug?.('Gateway presence update skipped by the local rate limit', { reason });
      return false;
    }
    if (!this.send(buildGatewayPresence(text, status))) return false;

    this.lastText = text;
    this.lastStatus = status;
    const log = reason === 'interval' ? this.logger?.debug : this.logger?.info;
    log?.call(this.logger, 'Gateway presence updated', { reason, status, text });
    return true;
  }
}
