export function toVoiceRoomUrl(endpoint: string): string {
  const trimmed = String(endpoint ?? '').trim();
  if (!trimmed) return trimmed;

  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  if (!scheme) return `wss://${trimmed}`;

  const name = String(scheme[1]).toLowerCase();
  if (name === 'ws' || name === 'wss') return trimmed;

  const rest = trimmed.slice(scheme[0].length);
  return name === 'http' ? `ws://${rest}` : `wss://${rest}`;
}

const AUDIO_TRACK_FEATURE_NAMES = [
  'TF_STEREO',
  'TF_NO_DTX',
  'TF_AUTO_GAIN_CONTROL',
  'TF_ECHO_CANCELLATION',
  'TF_NOISE_SUPPRESSION',
  'TF_ENHANCED_NOISE_CANCELLATION',
  'TF_PRECONNECT_BUFFER',
];

export function describeAudioFeatures(features: unknown): string[] {
  if (!Array.isArray(features)) return [];
  return features.map((feature) => AUDIO_TRACK_FEATURE_NAMES[Number(feature)] ?? String(feature));
}

export type FfiClientEmitterLike = {
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

export type DisposableHandleLike = {
  dispose?: () => void;
};

export type InternalPublicationLike = {
  ffiHandle?: DisposableHandleLike;
  track?: { ffi_handle?: DisposableHandleLike } | null;
};

export type InternalParticipantLike = {
  ffi_handle?: DisposableHandleLike;
  trackPublications?: Map<unknown, InternalPublicationLike>;
};

export type InternalRoomLike = {
  onFfiEvent?: ((...args: unknown[]) => void) | null;
  preConnectEvents?: unknown[];
  removeAllListeners?: (event?: string) => unknown;
  ffiHandle?: DisposableHandleLike | undefined;
  localParticipant?: InternalParticipantLike | null;
  remoteParticipants?: Map<unknown, InternalParticipantLike>;
};

export function disposeHandle(handle: DisposableHandleLike | undefined) {
  if (typeof handle?.dispose !== 'function') return;
  try {
    handle.dispose();
  } catch {
    return;
  }
}

export function disposeParticipantHandles(participant: InternalParticipantLike | null | undefined, includeTracks: boolean) {
  if (!participant) return;
  const publications = participant.trackPublications;
  for (const publication of publications?.values() ?? []) {
    if (includeTracks) {
      disposeHandle(publication?.track?.ffi_handle);
    }
    disposeHandle(publication?.ffiHandle);
  }
  publications?.clear();
  disposeHandle(participant.ffi_handle);
}

export function describeConnectFailure(
  err: unknown,
  endpoint: string,
  roomUrl: string,
  log: (meta: Record<string, unknown>) => void,
): Error {
  const message = err instanceof Error ? err.message : String(err);
  let host = roomUrl;
  try {
    host = new URL(roomUrl).host || roomUrl;
  } catch {
    host = roomUrl;
  }

  const unresolved = /failed to lookup address information|name or service not known|getaddrinfo/i
    .test(message);

  log({ endpoint, host, unresolvedHost: unresolved, error: message });

  if (!unresolved) return err instanceof Error ? err : new Error(message);

  const hint = `Voice endpoint "${host}" could not be resolved. `
    + 'The media host is chosen by the Fluxer instance, not by this bot, so it has to be '
    + 'resolvable and reachable from inside this container. On a self-hosted instance this is '
    + 'usually an internal or unroutable hostname; check the voice server configuration there '
    + 'and verify with: docker compose exec app getent hosts '
    + host.replace(/:\d+$/, '');
  const wrapped = new Error(`${hint} (${message})`);
  (wrapped as Error & { cause?: unknown }).cause = err;
  return wrapped;
}
