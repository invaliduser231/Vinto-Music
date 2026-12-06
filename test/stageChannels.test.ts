import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { StageSpeakerService, stageRoleOf } from '../src/bot/services/stageSpeakerService.ts';
import { VoiceStateStore } from '../src/bot/voiceStateStore.ts';
import { findUserVoiceBinding, getUserVoiceChannelId } from '../src/dashboard/viewerAccess.ts';

const GUILD = '111111111';
const STAGE = '222222222';
const BOT = '999999999';

type Patch = { channel_id: string; suppress?: boolean; request_to_speak_timestamp?: string | null };

function restError(code: string, status: number) {
  return Object.assign(new Error(code), { status, details: { code } });
}

function createService(options: { failSuppress?: Error; ignoreSuppress?: boolean; connectionId?: string } = {}) {
  const patches: Patch[] = [];
  const notices: string[] = [];
  const echo = () => {
    setTimeout(() => {
      void service.handleVoiceState({
        guild_id: GUILD,
        user_id: BOT,
        channel_id: STAGE,
        suppress: false,
        request_to_speak_timestamp: null,
        ...(options.connectionId ? { connection_id: options.connectionId } : {}),
      });
    }, 5);
  };
  const service: StageSpeakerService = new StageSpeakerService({
    rest: {
      async modifyCurrentVoiceState(_guildId, body) {
        patches.push(body);
        if (options.failSuppress && body.suppress === false) throw options.failSuppress;
        const promotes = body.suppress === false && !options.ignoreSuppress;
        const accepts = body.request_to_speak_timestamp === null && body.suppress === undefined;
        if (promotes || accepts) echo();
      },
    },
    botUserId: BOT,
    onNeedsSpeaker: (_guildId, channelId) => {
      notices.push(channelId);
    },
  });
  service.promotionEchoTimeoutMs = 100;
  return { service, patches, notices };
}

function botState(extra: Record<string, unknown>) {
  return { guild_id: GUILD, user_id: BOT, channel_id: STAGE, ...extra };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

test('stage roles follow suppress and the raised hand timestamp', () => {
  assert.equal(stageRoleOf({ channel_id: STAGE, suppress: true, request_to_speak_timestamp: null }), 'audience');
  assert.equal(stageRoleOf({ channel_id: STAGE, suppress: true, request_to_speak_timestamp: '2026-12-06T12:00:00Z' }), 'raised');
  assert.equal(stageRoleOf({ channel_id: STAGE, suppress: false, request_to_speak_timestamp: '2026-12-06T12:00:00Z' }), 'invited');
  assert.equal(stageRoleOf({ channel_id: STAGE, suppress: false, request_to_speak_timestamp: null }), 'speaker');
  assert.equal(stageRoleOf({ channel_id: null }), 'none');
});

test('joining a stage as audience does not ask to speak before the connection is up', async () => {
  const { service, patches } = createService();

  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  assert.deepEqual(patches, []);
});

test('the waiting connection makes the bot a speaker when it may', async () => {
  const { service, patches, notices } = createService();
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  assert.equal(await service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 1_000 }), 'promoted');

  assert.deepEqual(patches, [{ channel_id: STAGE, suppress: false }]);
  assert.deepEqual(notices, []);
});

test('an audience state arriving while the connection waits asks to speak right away', async () => {
  const { service, patches } = createService();
  const wait = service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 1_000, timeoutMs: 1_000 });

  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  assert.equal(await wait, 'promoted');
  assert.deepEqual(patches, [{ channel_id: STAGE, suppress: false }]);
});

test('without permission the bot raises its hand and posts one notice', async () => {
  const { service, patches, notices } = createService({ failSuppress: restError('MISSING_PERMISSIONS', 403) });
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  const wait = service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 50 });
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  assert.equal(await wait, false);
  assert.equal(patches.length, 2);
  assert.equal(patches[1]?.channel_id, STAGE);
  assert.equal(typeof patches[1]?.request_to_speak_timestamp, 'string');
  assert.deepEqual(notices, [STAGE]);
});

test('an invite to speak is accepted right away', async () => {
  const { service, patches } = createService();

  await service.handleVoiceState(botState({ suppress: false, request_to_speak_timestamp: '2026-12-06T12:00:00Z' }));

  assert.deepEqual(patches, [{ channel_id: STAGE, request_to_speak_timestamp: null }]);
});

test('a regular voice channel is left alone', async () => {
  const { service, patches, notices } = createService({ failSuppress: restError('CHANNEL_MUST_BE_STAGE', 400) });
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  void service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 20 });
  await settle();
  await service.handleVoiceState(botState({ suppress: false, request_to_speak_timestamp: null }));

  assert.deepEqual(patches, [{ channel_id: STAGE, suppress: false }]);
  assert.deepEqual(notices, []);
});

test('other members and a moderator moving the bot back are not fought', async () => {
  const { service, patches } = createService();

  await service.handleVoiceState({ guild_id: GUILD, user_id: '123456789', channel_id: STAGE, suppress: true });
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));
  await service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 1_000 });
  await service.handleVoiceState(botState({ suppress: false, request_to_speak_timestamp: null }));
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  assert.equal(patches.length, 1);
});

test('leaving and rejoining the stage tries again', async () => {
  const { service, patches } = createService();

  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));
  await service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 1_000 });
  await service.handleVoiceState(botState({ channel_id: null }));
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));
  await service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 1_000 });

  assert.equal(patches.length, 2);
});

test('the hidden stage audience counts as listeners', () => {
  const store = new VoiceStateStore();
  const gateway = new EventEmitter();
  store.register(gateway as never);

  gateway.emit('VOICE_STATE_UPDATE', { guild_id: GUILD, user_id: BOT, channel_id: STAGE });
  assert.equal(store.countUsersInChannel(GUILD, STAGE, [BOT]), 0);

  gateway.emit('STAGE_COUNTS_UPDATE', { guild_id: GUILD, channel_id: STAGE, listener_count: 7, speaker_count: 1 });
  assert.equal(store.countUsersInChannel(GUILD, STAGE, [BOT]), 7);

  gateway.emit('STAGE_COUNTS_UPDATE', { guild_id: GUILD, channel_id: STAGE, listener_count: 0, speaker_count: 1 });
  assert.equal(store.countUsersInChannel(GUILD, STAGE, [BOT]), 0);
});

test('an audience member is found through the voice state route without being stored', async () => {
  const store = new VoiceStateStore();
  const message = { guild_id: GUILD, author: { id: '123456789' } };
  const rest = {
    async getVoiceState() {
      return { channel_id: STAGE, suppress: true, request_to_speak_timestamp: null };
    },
  };

  assert.equal(await store.resolveMemberVoiceChannelWithFallback(message, rest, 10), STAGE);
  assert.deepEqual(store.getUsersInChannel(GUILD, STAGE), []);
});

test('publishing waits until the bot is a speaker on the stage', async () => {
  const { service } = createService({ failSuppress: restError('MISSING_PERMISSIONS', 403) });
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  let settled: boolean | 'promoted' | null = null;
  const wait = service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 10, timeoutMs: 1_000 }).then((value) => {
    settled = value;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, null);

  await service.handleVoiceState(botState({ suppress: false, request_to_speak_timestamp: null }));
  await wait;
  assert.equal(settled, 'promoted');
});

test('a speaker in a regular channel publishes right away', async () => {
  const { service } = createService();
  await service.handleVoiceState(botState({ suppress: false, request_to_speak_timestamp: null }));

  assert.equal(await service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5_000, timeoutMs: 5_000 }), true);
});

test('without any voice state the channel is treated as a regular one after the grace period', async () => {
  const { service } = createService();
  const started = Date.now();

  assert.equal(await service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 20, timeoutMs: 5_000 }), true);
  assert.ok(Date.now() - started >= 15);
});

test('staying in the audience past the timeout gives up', async () => {
  const { service } = createService({ failSuppress: restError('MISSING_PERMISSIONS', 403) });
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  assert.equal(await service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 30 }), false);
});

test('an accepted invite releases the waiting connection', async () => {
  const { service, patches } = createService({ failSuppress: restError('MISSING_PERMISSIONS', 403) });
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  const wait = service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 1_000 });
  await settle();
  await service.handleVoiceState(botState({ suppress: false, request_to_speak_timestamp: '2026-12-06T12:00:00Z' }));
  await service.handleVoiceState(botState({ suppress: false, request_to_speak_timestamp: null }));

  assert.equal(await wait, 'promoted');
  assert.deepEqual(patches.at(-1), { channel_id: STAGE, request_to_speak_timestamp: null });
});

test('a speaker request the stage silently ignores falls back to raising the hand', async () => {
  const { service, patches, notices } = createService({ ignoreSuppress: true });
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));

  assert.equal(await service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 300 }), false);

  assert.equal(patches.length, 2);
  assert.deepEqual(patches[0], { channel_id: STAGE, suppress: false });
  assert.equal(typeof patches[1]?.request_to_speak_timestamp, 'string');
  assert.deepEqual(notices, [STAGE]);
});

test('an accepted invite counts once the gateway confirms it', async () => {
  const { service } = createService({ ignoreSuppress: true });
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));
  const wait = service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 1_000 });
  await new Promise((resolve) => setTimeout(resolve, 150));

  await service.handleVoiceState(botState({ suppress: false, request_to_speak_timestamp: '2026-12-06T12:00:00Z' }));

  assert.equal(await wait, 'promoted');
});

test('stage grants are logged without the token, other grants not at all', async () => {
  const lines: Array<{ message: string; meta: Record<string, unknown> }> = [];
  const gateway = new EventEmitter();
  const service = new StageSpeakerService({
    rest: { async modifyCurrentVoiceState() {} },
    botUserId: BOT,
    logger: { info: (message: string, meta?: Record<string, unknown>) => lines.push({ message, meta: meta ?? {} }) } as never,
  });
  service.register(gateway as never);

  gateway.emit('VOICE_SERVER_UPDATE', { guild_id: GUILD, channel_id: STAGE, token: 'secret-token', endpoint: 'a.fluxer.media' });
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));
  gateway.emit('VOICE_SERVER_UPDATE', { guild_id: GUILD, channel_id: STAGE, token: 'secret-token', endpoint: 'b.fluxer.media', room: 'r', shard: 1 });
  gateway.emit('VOICE_SERVER_UPDATE', { guild_id: '555555555', channel_id: '666', token: 'secret-token', endpoint: 'c.fluxer.media' });

  const grants = lines.filter((line) => line.message === 'Stage voice grant');
  assert.equal(grants.length, 1);
  assert.equal(grants[0]?.meta.endpoint, 'b.fluxer.media');
  assert.equal(grants[0]?.meta.shard, 1);
  assert.equal(JSON.stringify(lines).includes('secret-token'), false);
  service.stop();
});

test('a stage the bot speaks on never counts as empty', () => {
  const store = new VoiceStateStore();
  store.setStageChannel(GUILD, STAGE, true);
  assert.equal(store.countUsersInChannel(GUILD, STAGE, [BOT]), 1);

  store.setStageAudience(GUILD, STAGE, 4);
  assert.equal(store.countUsersInChannel(GUILD, STAGE, [BOT]), 4);

  store.setStageChannel(GUILD, STAGE, false);
  store.setStageAudience(GUILD, STAGE, 0);
  assert.equal(store.countUsersInChannel(GUILD, STAGE, [BOT]), 0);
});

test('stage counts from guild create seed the audience', () => {
  const store = new VoiceStateStore();
  const gateway = new EventEmitter();
  store.register(gateway as never);

  gateway.emit('GUILD_CREATE', { id: GUILD, voice_states: [], stage_counts: [{ channel_id: STAGE, listener_count: 3 }] });

  assert.equal(store.getStageAudience(GUILD, STAGE), 3);
});

test('commands from the stage audience find the bot through the voice state route', async () => {
  const store = new VoiceStateStore();
  const message = { guild_id: GUILD, author: { id: '123456789' } };
  let lookups = 0;
  const rest = {
    async getVoiceState() {
      lookups += 1;
      return { channel_id: STAGE, suppress: true, request_to_speak_timestamp: null };
    },
  };

  assert.equal(await store.resolveStageAudienceMember(message, rest), null);
  assert.equal(lookups, 0);

  store.setStageChannel(GUILD, STAGE, true);
  assert.equal(await store.resolveStageAudienceMember(message, rest), STAGE);
  assert.equal(store.resolveMemberVoiceChannel(message), STAGE);
  assert.deepEqual(store.getUsersInChannel(GUILD, STAGE), []);

  assert.equal(await store.resolveStageAudienceMember(message, rest), null);
  assert.equal(lookups, 1);
});

test('the stage service reports when the bot enters and leaves a stage', async () => {
  const reported: string[] = [];
  const service = new StageSpeakerService({
    rest: { async modifyCurrentVoiceState() {} },
    botUserId: BOT,
    onStageChannel: (_guildId, channelId, active) => reported.push(`${channelId}:${active}`),
  });

  await service.handleVoiceState(botState({ suppress: false, request_to_speak_timestamp: null }));
  await service.handleVoiceState(botState({ suppress: true, request_to_speak_timestamp: null }));
  await service.handleVoiceState(botState({ channel_id: null }));

  assert.deepEqual(reported, [`${STAGE}:true`, `${STAGE}:false`]);
});

test('leaving a regular channel in the same guild keeps the stage marked', async () => {
  const reported: string[] = [];
  const service: StageSpeakerService = new StageSpeakerService({
    rest: {
      async modifyCurrentVoiceState() {
        setTimeout(() => {
          void service.handleVoiceState(botState({ connection_id: 'conn-stage', suppress: false, request_to_speak_timestamp: null }));
        }, 5);
      },
    },
    botUserId: BOT,
    onStageChannel: (_guildId, channelId, active) => reported.push(`${channelId}:${active}`),
  });

  await service.handleVoiceState(botState({ channel_id: 'voice-1', connection_id: 'conn-voice', suppress: false }));
  await service.handleVoiceState(botState({ connection_id: 'conn-stage', suppress: true, request_to_speak_timestamp: null }));
  await service.handleVoiceState(botState({ channel_id: null, connection_id: 'conn-voice' }));

  assert.deepEqual(reported, [`${STAGE}:true`]);
  assert.equal(service.hasStageInGuild(GUILD), true);
  assert.equal(await service.waitUntilSpeaker(GUILD, STAGE, { graceMs: 5, timeoutMs: 500 }), 'promoted');

  await service.handleVoiceState(botState({ channel_id: null, connection_id: 'conn-stage' }));
  assert.deepEqual(reported, [`${STAGE}:true`, `${STAGE}:false`]);
});

test('the dashboard finds a stage audience member and refreshes at most every half minute', async () => {
  const store = new VoiceStateStore();
  let lookups = 0;
  const rest = {
    async getVoiceState() {
      lookups += 1;
      return { channel_id: STAGE, suppress: true, request_to_speak_timestamp: null };
    },
  };

  assert.equal(await store.lookupStageAudience(GUILD, '123456789', rest), null);
  assert.equal(lookups, 0);

  store.setStageChannel(GUILD, STAGE, true);
  assert.equal(await store.lookupStageAudience(GUILD, '123456789', rest), STAGE);
  assert.equal(await store.lookupStageAudience(GUILD, '123456789', rest), STAGE);
  assert.equal(lookups, 1);
  assert.equal(store.stageAudienceChannel(GUILD, '123456789'), STAGE);
});

test('the dashboard binds a stage audience member to the stage', async () => {
  const store = new VoiceStateStore();
  store.setStageChannel(GUILD, STAGE, true);
  await store.lookupStageAudience(GUILD, '123456789', {
    async getVoiceState() {
      return { channel_id: STAGE, suppress: true, request_to_speak_timestamp: null };
    },
  });

  assert.deepEqual(findUserVoiceBinding(store, '123456789', [GUILD]), { guildId: GUILD, voiceChannelId: STAGE });
  assert.equal(getUserVoiceChannelId(store, GUILD, '123456789'), STAGE);
  assert.equal(findUserVoiceBinding(store, '987654321', [GUILD]), null);
});
