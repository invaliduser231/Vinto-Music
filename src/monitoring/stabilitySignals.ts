import { EventEmitter } from 'node:events';

export type VoiceConnectFailureKind = 'refused' | 'timeout' | 'gateway' | 'stage' | 'livekit';
export type VoiceReconnectOutcome = 'restored' | 'failed';
export type VoiceGrantSwapKind = 'move' | 'region';

export type StabilitySignal =
  | { type: 'voice_connect_failed'; kind: VoiceConnectFailureKind; code: string | null }
  | { type: 'voice_reconnect'; outcome: VoiceReconnectOutcome; guildId: string; reason: string | null }
  | { type: 'voice_grant_swap'; kind: VoiceGrantSwapKind; ok: boolean }
  | { type: 'nodelink_load_failed'; source: string; unanswered: boolean }
  | { type: 'nodelink_load_answered' };

const hub = new EventEmitter();
hub.setMaxListeners(0);

export function reportStabilitySignal(signal: StabilitySignal): void {
  try {
    hub.emit('signal', signal);
  } catch {
    return;
  }
}

export function onStabilitySignal(listener: (signal: StabilitySignal) => void): () => void {
  hub.on('signal', listener);
  return () => {
    hub.off('signal', listener);
  };
}

const SEARCH_PREFIX_SOURCES: Record<string, string> = {
  ytsearch: 'youtube',
  ytmsearch: 'youtube',
  scsearch: 'soundcloud',
  dzsearch: 'deezer',
  spsearch: 'spotify',
  amsearch: 'applemusic',
  tdsearch: 'tidal',
  bcsearch: 'bandcamp',
  jssearch: 'jiosaavn',
  ausearch: 'audius',
  search: 'search',
};

const URL_HOST_SOURCES: Array<[RegExp, string]> = [
  [/(^|\.)(youtube\.com|youtu\.be)$/, 'youtube'],
  [/(^|\.)soundcloud\.com$/, 'soundcloud'],
  [/(^|\.)spotify\.com$/, 'spotify'],
  [/(^|\.)(deezer\.com|deezer\.page\.link)$/, 'deezer'],
  [/(^|\.)apple\.com$/, 'applemusic'],
  [/(^|\.)tidal\.com$/, 'tidal'],
  [/(^|\.)bandcamp\.com$/, 'bandcamp'],
  [/(^|\.)audius\.co$/, 'audius'],
];

export function nodeLinkSourceLabel(identifier: unknown): string {
  const raw = String(identifier ?? '').trim();
  if (/^https?:\/\//i.test(raw)) {
    let host = '';
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      return 'http';
    }
    return URL_HOST_SOURCES.find(([pattern]) => pattern.test(host))?.[1] ?? 'http';
  }
  const prefix = raw.includes(':') ? raw.slice(0, raw.indexOf(':')).toLowerCase() : '';
  return SEARCH_PREFIX_SOURCES[prefix] ?? 'other';
}
