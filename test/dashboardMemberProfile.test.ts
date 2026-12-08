import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyRequesterProfiles,
  collectRequesterIds,
  parseMemberProfile,
} from '../src/dashboard/memberProfile.ts';

test('parseMemberProfile reads username and avatar from nested user payload', () => {
  const profile = parseMemberProfile({
    user: {
      id: '123',
      username: 'rainer',
      global_name: 'Rainer',
      avatar: 'avatarhash',
    },
  });

  assert.ok(profile);
  assert.equal(profile.id, '123');
  assert.equal(profile.username, 'Rainer');
  assert.equal(profile.avatarUrl, 'https://fluxerusercontent.com/avatars/123/avatarhash.png');
});

test('parseMemberProfile builds avatars from a self-hosted cdn base', () => {
  const profile = parseMemberProfile(
    { user: { id: '123', username: 'rainer', avatar: 'a_hash' } },
    'https://chat.example.com/media/',
  );

  assert.equal(profile?.avatarUrl, 'https://chat.example.com/media/avatars/123/a_hash.gif');
});

test('parseMemberProfile prefers the nickname, then the global name, then the username', () => {
  const withNick = parseMemberProfile({ nick: 'DJ R', user: { id: '1', username: 'rainer', global_name: 'Rainer' } });
  const withGlobal = parseMemberProfile({ nick: null, user: { id: '1', username: 'rainer', global_name: 'Rainer' } });
  const withUsername = parseMemberProfile({ nick: '  ', user: { id: '1', username: 'rainer', global_name: null } });

  assert.equal(withNick?.username, 'DJ R');
  assert.equal(withGlobal?.username, 'Rainer');
  assert.equal(withUsername?.username, 'rainer');
});

test('parseMemberProfile uses the guild avatar path for a member avatar', () => {
  const profile = parseMemberProfile(
    { avatar: 'a_guildhash', user: { id: '7', username: 'x', avatar: 'userhash' } },
    'https://media.example.com',
    '900',
  );

  assert.equal(profile?.avatarUrl, 'https://media.example.com/guilds/900/users/7/avatars/a_guildhash.gif');
});

test('parseMemberProfile falls back to the account avatar without a guild avatar', () => {
  const profile = parseMemberProfile(
    { avatar: null, user: { id: '7', username: 'x', avatar: 'userhash' } },
    'https://media.example.com',
    '900',
  );

  assert.equal(profile?.avatarUrl, 'https://media.example.com/avatars/7/userhash.png');
});

test('parseMemberProfile shows the default avatar when the member unset it', () => {
  const profile = parseMemberProfile(
    { avatar: 'guildhash', profile_flags: 1, user: { id: '7', username: 'x', avatar: 'userhash' } },
    'https://media.example.com',
    '900',
  );

  assert.equal(profile?.avatarUrl, 'https://fluxerstatic.com/avatars/1.png');
});

test('collectRequesterIds gathers ids from now playing and queue', () => {
  const ids = collectRequesterIds({
    nowPlaying: { requestedBy: 'user-1' },
    queue: [{ requestedBy: 'user-2' }, { requestedBy: 'user-1' }],
  });
  assert.deepEqual(ids.sort(), ['user-1', 'user-2']);
});

test('applyRequesterProfiles fills display fields on tracks', () => {
  const payload = {
    nowPlaying: {
      requestedBy: 'user-1',
      requestedByName: null,
      requestedByAvatarUrl: null,
    },
    queue: [{
      requestedBy: 'user-2',
      requestedByName: null,
      requestedByAvatarUrl: null,
    }],
  };
  const profiles = new Map([
    ['user-1', { id: 'user-1', username: 'Rainer', avatarUrl: 'https://example.com/a.png' }],
    ['user-2', { id: 'user-2', username: 'Alex', avatarUrl: 'https://example.com/b.png' }],
  ]);

  applyRequesterProfiles(payload, profiles);
  assert.equal(payload.nowPlaying?.requestedByName, 'Rainer');
  assert.equal(payload.queue[0]!.requestedByName, 'Alex');
});
