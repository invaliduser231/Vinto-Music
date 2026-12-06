import type { DashboardAction } from './actions.ts';

export function parseDashboardAction(body: Record<string, unknown>, userId: string): DashboardAction | null {
  const type = String(body.action ?? body.type ?? '').trim().toLowerCase();
  switch (type) {
    case 'join':
      return { type: 'join' };
    case 'leave':
      return { type: 'leave' };
    case 'voteskip':
    case 'vote_skip':
      return { type: 'voteSkip' };
    case 'search': {
      const query = String(body.query ?? '').trim();
      if (!query || query.length > 500) return null;
      return { type: 'search', query };
    }
    case 'favoritecurrent':
    case 'favorite_current':
      return { type: 'favoriteCurrent' };
    case 'autoplay':
      return { type: 'autoplay', enabled: body.enabled === true };
    case 'savetemplate':
    case 'save_template': {
      const name = String(body.name ?? '').trim();
      if (!name || name.length > 80) return null;
      return { type: 'saveTemplate', name };
    }
    case 'libraryplay':
    case 'library_play': {
      const kind = String(body.kind ?? '').trim().toLowerCase();
      const key = String(body.key ?? '').trim();
      if (!key || !['playlist', 'template', 'favorite', 'station'].includes(kind)) return null;
      return { type: 'libraryPlay', kind: kind as 'playlist' | 'template' | 'favorite' | 'station', key };
    }
    case 'handoff': {
      const rawUserId = String(body.targetUserId ?? '').trim();
      const off = body.off === true || String(body.off ?? '').toLowerCase() === 'true';
      const minutes = Math.max(1, Math.min(240, Number.parseInt(String(body.minutes ?? 15), 10) || 15));
      if (!off && !rawUserId) return null;
      return { type: 'handoff', userId: off ? null : rawUserId, minutes };
    }
    case 'lastfm': {
      const operation = String(body.operation ?? '').trim().toLowerCase();
      if (!['connect', 'complete', 'disconnect', 'toggle', 'love', 'unlove'].includes(operation)) return null;
      return {
        type: 'lastFm',
        operation: operation as 'connect' | 'complete' | 'disconnect' | 'toggle' | 'love' | 'unlove',
        ...(operation === 'toggle' ? { enabled: Boolean(body.enabled) } : {}),
      };
    }
    case 'librefm': {
      const operation = String(body.operation ?? '').trim().toLowerCase();
      if (!['connect', 'complete', 'disconnect', 'toggle'].includes(operation)) return null;
      return {
        type: 'libreFm',
        operation: operation as 'connect' | 'complete' | 'disconnect' | 'toggle',
        ...(operation === 'toggle' ? { enabled: Boolean(body.enabled) } : {}),
      };
    }
    case 'listenbrainz': {
      const operation = String(body.operation ?? '').trim().toLowerCase();
      if (!['connect', 'disconnect', 'toggle'].includes(operation)) return null;
      const token = String(body.token ?? '').trim();
      if (operation === 'connect' && !token) return null;
      return {
        type: 'listenBrainz',
        operation: operation as 'connect' | 'disconnect' | 'toggle',
        ...(operation === 'toggle' ? { enabled: Boolean(body.enabled) } : {}),
        ...(operation === 'connect' ? { token } : {}),
      };
    }
    case 'party': {
      const operation = String(body.operation ?? '').trim().toLowerCase();
      if (!['start', 'join', 'vote', 'end'].includes(operation)) return null;
      const team = String(body.team ?? '').trim().toLowerCase();
      if ((operation === 'join' || operation === 'vote') && team !== 'a' && team !== 'b') return null;
      return {
        type: 'party',
        operation: operation as 'start' | 'join' | 'vote' | 'end',
        ...(team === 'a' || team === 'b' ? { team } : {}),
      };
    }
    case 'favoriterename':
    case 'favorite_rename': {
      const index = Number.parseInt(String(body.index ?? ''), 10);
      const alias = String(body.alias ?? '').trim();
      if (!Number.isFinite(index) || index < 1 || !alias || alias.length > 80) return null;
      return { type: 'favoriteRename', index, alias };
    }
    case 'favoriteremove':
    case 'favorite_remove': {
      const index = Number.parseInt(String(body.index ?? ''), 10);
      if (!Number.isFinite(index) || index < 1) return null;
      return { type: 'favoriteRemove', index };
    }
    case 'playlistcreate':
    case 'playlist_create': {
      const name = String(body.name ?? '').trim();
      if (!name || name.length > 80) return null;
      return { type: 'playlistCreate', name };
    }
    case 'playlistdelete':
    case 'playlist_delete': {
      const name = String(body.name ?? '').trim();
      if (!name || name.length > 80) return null;
      return { type: 'playlistDelete', name };
    }
    case 'playlistaddcurrent':
    case 'playlist_add_current': {
      const name = String(body.name ?? '').trim();
      if (!name || name.length > 80) return null;
      return { type: 'playlistAddCurrent', name };
    }
    case 'stationcreate':
    case 'station_create': {
      const name = String(body.name ?? '').trim();
      const url = String(body.url ?? '').trim();
      if (!name || name.length > 80) return null;
      if (!/^https?:\/\//i.test(url) || url.length > 500) return null;
      return { type: 'stationCreate', name, url };
    }
    case 'stationdelete':
    case 'station_delete': {
      const key = String(body.key ?? '').trim();
      if (!key || key.length > 80) return null;
      return { type: 'stationDelete', key };
    }
    case 'templatedelete':
    case 'template_delete': {
      const key = String(body.key ?? '').trim();
      if (!key || key.length > 80) return null;
      return { type: 'templateDelete', key };
    }
    case 'pause':
      return { type: 'pause' };
    case 'resume':
      return { type: 'resume' };
    case 'skip':
      return { type: 'skip' };
    case 'enqueue':
    case 'play': {
      const query = String(body.query ?? '').trim();
      if (!query || query.length > 500) return null;
      const playNextRaw = body.playNext;
      const playNext = playNextRaw === true
        || String(playNextRaw ?? '').trim().toLowerCase() === 'true'
        || String(playNextRaw ?? '').trim() === '1';
      return {
        type: 'enqueue',
        query,
        playNext,
        requestedBy: String(userId ?? '').trim(),
      };
    }
    case 'volume': {
      const volumePercent = Number.parseInt(String(body.volumePercent ?? ''), 10);
      if (!Number.isFinite(volumePercent)) return null;
      return { type: 'volume', volumePercent };
    }
    case 'seek': {
      const positionSec = Number.parseInt(String(body.positionSec ?? ''), 10);
      if (!Number.isFinite(positionSec) || positionSec < 0) return null;
      return { type: 'seek', positionSec };
    }
    case 'remove': {
      const queueIndex = Number.parseInt(String(body.queueIndex ?? ''), 10);
      if (!Number.isFinite(queueIndex) || queueIndex < 1) return null;
      return { type: 'remove', queueIndex };
    }
    case 'reorder': {
      const fromIndex = Number.parseInt(String(body.fromIndex ?? ''), 10);
      const toIndex = Number.parseInt(String(body.toIndex ?? ''), 10);
      if (!Number.isFinite(fromIndex) || !Number.isFinite(toIndex) || fromIndex < 1 || toIndex < 1) return null;
      return { type: 'reorder', fromIndex, toIndex };
    }
    case 'shuffle':
      return { type: 'shuffle' };
    case 'loop': {
      const mode = String(body.mode ?? body.loopMode ?? '').trim().toLowerCase();
      if (mode !== 'off' && mode !== 'track' && mode !== 'queue') return null;
      return { type: 'loop', mode };
    }
    case 'previous':
      return { type: 'previous' };
    case 'clear':
      return { type: 'clear' };
    case 'replay':
      return { type: 'replay' };
    case 'effects': {
      return {
        type: 'effects',
        filterPreset: String(body.filterPreset ?? 'off').trim().toLowerCase(),
        eqPreset: String(body.eqPreset ?? 'flat').trim().toLowerCase(),
        tempoRatio: Number(body.tempoRatio ?? 1),
        pitchSemitones: Number(body.pitchSemitones ?? 0),
      };
    }
    case 'playhistory':
    case 'play_history': {
      const query = String(body.query ?? '').trim();
      if (!query || query.length > 500) return null;
      return { type: 'playHistory', query, requestedBy: String(userId ?? '').trim() };
    }
    case 'playqueueindex':
    case 'play_queue_index': {
      const queueIndex = Number.parseInt(String(body.queueIndex ?? ''), 10);
      if (!Number.isFinite(queueIndex) || queueIndex < 1) return null;
      return { type: 'playQueueIndex', queueIndex };
    }
    default:
      return null;
  }
}
