import { HealthState } from './healthProbe.ts';
import { onStabilitySignal } from '../monitoring/stabilitySignals.ts';
import type { BotEventDetails, BotEventType } from '../bot/services/botEventLog.ts';
import type { BivariantCallback } from '../types/core.ts';

type BotEventRecorder = {
  record: (type: BotEventType, details?: BotEventDetails) => unknown;
};

type GatewayLike = {
  on: (event: string, listener: BivariantCallback<unknown[], void>) => void;
  off: (event: string, listener: BivariantCallback<unknown[], void>) => void;
};

export type BotEventsBinding = {
  noteNodeLink: (up: boolean) => void;
  noteMongo: (up: boolean) => void;
  unbind: () => void;
};

export function bindBotEvents(log: BotEventRecorder, gateway: GatewayLike): BotEventsBinding {
  const nodeLink = new HealthState();
  const mongo = new HealthState();
  let disconnectedAt: number | null = null;

  const onClose = (code?: unknown) => {
    if (disconnectedAt != null) return;
    disconnectedAt = Date.now();
    log.record('gateway_disconnect', { code: Number.isFinite(Number(code)) ? Number(code) : null });
  };
  const onSessionReady = (kind: 'identify' | 'resume') => {
    if (disconnectedAt == null) return;
    const downSeconds = Math.max(0, Math.round((Date.now() - disconnectedAt) / 1000));
    disconnectedAt = null;
    log.record('gateway_reconnect', { kind, downSeconds });
  };
  const onReady = () => onSessionReady('identify');
  const onResumed = () => onSessionReady('resume');
  const onInvalidSession = (payload: { canResume?: boolean } | null | undefined) => {
    log.record('gateway_invalid_session', { canResume: payload?.canResume === true });
  };

  gateway.on('close', onClose);
  gateway.on('READY', onReady);
  gateway.on('RESUMED', onResumed);
  gateway.on('invalid_session', onInvalidSession);

  const offSignals = onStabilitySignal((signal) => {
    if (signal.type !== 'voice_reconnect' || signal.outcome !== 'failed') return;
    log.record('voice_reconnect_failed', { guildId: signal.guildId, reason: signal.reason });
  });

  const noteTransition = (state: HealthState, up: boolean, upType: BotEventType, downType: BotEventType) => {
    const transition = state.note(up);
    if (!transition) return;
    if (transition.previous == null && up) return;
    log.record(up ? upType : downType);
  };

  return {
    noteNodeLink: (up) => noteTransition(nodeLink, up, 'nodelink_up', 'nodelink_down'),
    noteMongo: (up) => noteTransition(mongo, up, 'mongo_up', 'mongo_down'),
    unbind: () => {
      gateway.off('close', onClose);
      gateway.off('READY', onReady);
      gateway.off('RESUMED', onResumed);
      gateway.off('invalid_session', onInvalidSession);
      offSignals();
    },
  };
}
