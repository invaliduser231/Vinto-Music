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
