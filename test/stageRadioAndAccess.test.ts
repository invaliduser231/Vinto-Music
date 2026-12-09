import test from 'node:test';
import assert from 'node:assert/strict';

import { VoiceStateStore } from '../src/bot/voiceStateStore.ts';
import { blockedStageChannel, isStageControlledCommand } from '../src/bot/stageAccess.ts';
import { StageRadioService, stageTopicFor } from '../src/bot/services/stageRadioService.ts';
import { StageSpeakerService } from '../src/bot/services/stageSpeakerService.ts';

type Listener = (payload: unknown) => void;

function fakeGateway() {
  const listeners = new Map<string, Listener[]>();
  return {
    on(event: string, listener: Listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    emit(event: string, payload: unknown) {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
  };
}

function storeWithStage() {
  const store = new VoiceStateStore();
  const gateway = fakeGateway();
  store.register(gateway as never);
  gateway.emit('GUILD_CREATE', {
    id: 'g1',
    voice_states: [{ user_id: 'speaker', channel_id: 'stage' }],
    channels: [
      { id: 'stage', type: 13, bitrate: 96_000 },
      { id: 'voice', type: 2, bitrate: 64_000 },
      { id: 'text', type: 0 },
    ],
  });
  return { store, gateway };
}

test('the store learns voice and stage channels with their bitrate from the gateway', () => {
  const { store, gateway } = storeWithStage();
  assert.equal(store.isStageChannel('stage'), true);
  assert.equal(store.isStageChannel('voice'), false);
  assert.equal(store.channelBitrate('voice'), 64_000);
  assert.equal(store.guildHasStageChannel('g1'), true);

  gateway.emit('CHANNEL_UPDATE', { id: 'voice', guild_id: 'g1', type: 2, bitrate: 128_000 });
  assert.equal(store.channelBitrate('voice'), 128_000);

  gateway.emit('CHANNEL_DELETE', { id: 'stage', guild_id: 'g1', type: 13 });
  assert.equal(store.guildHasStageChannel('g1'), false);
});

test('audience list updates mark members as stage audience', () => {
  const { store, gateway } = storeWithStage();
  gateway.emit('STAGE_AUDIENCE_LIST_UPDATE', {
    guild_id: 'g1',
    channel_id: 'stage',
    count: 2,
    ops: [{ op: 'SYNC', range: [0, 99], items: [{ user_id: 'a' }, { user_id: 'b' }] }],
  });
  assert.equal(store.isStageAudience('g1', 'a'), true);
  assert.equal(store.stageAudienceChannel('g1', 'b'), 'stage');
  assert.equal(store.isStageAudience('g1', 'speaker'), false);

  gateway.emit('STAGE_AUDIENCE_LIST_UPDATE', {
    guild_id: 'g1',
    channel_id: 'stage',
    count: 1,
    ops: [{ op: 'SYNC', range: [0, 99], items: [{ user_id: 'b' }] }],
  });
  assert.equal(store.isStageAudience('g1', 'a'), false);
  assert.equal(store.isStageAudience('g1', 'b'), true);
});

test('only playback commands are limited on stages', () => {
  assert.equal(isStageControlledCommand('play'), true);
  assert.equal(isStageControlledCommand('skip'), true);
  assert.equal(isStageControlledCommand('queue'), false);
  assert.equal(isStageControlledCommand('lyrics'), false);
  assert.equal(isStageControlledCommand('playlist', ['play', 'mix']), true);
  assert.equal(isStageControlledCommand('playlist', ['show', 'mix']), false);
});

test('audience members cannot control vinto unless they moderate the stage', async () => {
  const { store, gateway } = storeWithStage();
  gateway.emit('STAGE_AUDIENCE_LIST_UPDATE', {
    guild_id: 'g1',
    channel_id: 'stage',
    count: 2,
    ops: [{ op: 'SYNC', range: [0, 99], items: [{ user_id: 'listener' }, { user_id: 'mod' }] }],
  });
  const permissionService = {
    canMemberModerateStage: async (_guildId: string, _channelId: string, userId: string) => userId === 'mod',
  };
  const check = (userId: string) => blockedStageChannel({ guildId: 'g1', userId, voiceStateStore: store, permissionService, rest: null });

  assert.equal(await check('listener'), 'stage');
  assert.equal(await check('mod'), null);
  assert.equal(await check('speaker'), null);
  assert.equal(await check('elsewhere'), null);
});

test('communities without stage channels skip the voice state lookup', async () => {
  const store = new VoiceStateStore();
  let lookups = 0;
  const rest = { getVoiceState: async () => { lookups += 1; return null; } };
  assert.equal(await blockedStageChannel({ guildId: 'g2', userId: 'u', voiceStateStore: store, permissionService: null, rest }), null);
  assert.equal(lookups, 0);
});

function radioRest(existingInstance: boolean) {
  const calls: Array<{ method: string; body?: unknown }> = [];
  return {
    calls,
    async getStageInstance() {
      calls.push({ method: 'get' });
      if (existingInstance) return { topic: 'Someone else' };
      throw Object.assign(new Error('not found'), { status: 404, code: 'UNKNOWN_STAGE_INSTANCE' });
    },
    async createStageInstance(body: unknown) {
      calls.push({ method: 'create', body });
      return {};
    },
    async modifyStageInstance(_channelId: string, body: unknown) {
      calls.push({ method: 'modify', body });
      return {};
    },
  };
}

function radio(rest: ReturnType<typeof radioRest>, overrides: Partial<ConstructorParameters<typeof StageRadioService>[0]> = {}) {
  return new StageRadioService({
    rest,
    isEnabled: async () => true,
    canModerate: async () => true,
    initialTopic: async () => 'First Song',
    topicIntervalMs: 0,
    ...overrides,
  });
}

test('vinto starts a stage that is not live and names it after the track', async () => {
  const rest = radioRest(false);
  const service = radio(rest);
  assert.equal(await service.ensureLive('g1', 'stage'), true);
  assert.deepEqual(rest.calls.at(-1), { method: 'create', body: { channel_id: 'stage', topic: 'First Song' } });

  service.updateTopic('g1', 'stage', 'Second Song');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(rest.calls.at(-1), { method: 'modify', body: { topic: 'Second Song' } });
});

test('vinto leaves stages alone that someone else runs', async () => {
  const rest = radioRest(true);
  const service = radio(rest);
  assert.equal(await service.ensureLive('g1', 'stage'), false);
  service.updateTopic('g1', 'stage', 'Song');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(rest.calls.some((call) => call.method !== 'get'), false);
});

test('no stage is started without moderator rights or with the setting off', async () => {
  const noRights = radioRest(false);
  assert.equal(await radio(noRights, { canModerate: async () => false }).ensureLive('g1', 'stage'), false);
  assert.equal(noRights.calls.length, 0);

  const off = radioRest(false);
  assert.equal(await radio(off, { isEnabled: async () => false }).ensureLive('g1', 'stage'), false);
  assert.equal(off.calls.length, 0);
});

test('a topic set by a moderator stops the automatic topic', async () => {
  const rest = radioRest(false);
  const service = radio(rest);
  await service.ensureLive('g1', 'stage');
  service.handleInstanceUpdate({ guild_id: 'g1', channel_id: 'stage', topic: 'Q&A with the team' });
  service.updateTopic('g1', 'stage', 'Next Song');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(rest.calls.some((call) => call.method === 'modify'), false);
});

function liveStageRest() {
  const calls: Array<{ method: string; body?: unknown }> = [];
  let instance: { topic: string } | null = null;
  return {
    calls,
    async getStageInstance() {
      calls.push({ method: 'get' });
      if (instance) return instance;
      throw Object.assign(new Error('not found'), { status: 404, code: 'UNKNOWN_STAGE_INSTANCE' });
    },
    async createStageInstance(body: { channel_id: string; topic: string }) {
      calls.push({ method: 'create', body });
      instance = { topic: body.topic };
      return instance;
    },
    async modifyStageInstance(_channelId: string, body: { topic: string }) {
      calls.push({ method: 'modify', body });
      instance = { topic: body.topic };
      return instance;
    },
  };
}

test('vinto keeps naming its own stage after the session ends and a new one starts', async () => {
  const rest = liveStageRest();
  let title = 'Basket Case';
  const service = radio(rest, { initialTopic: async () => title });
  assert.equal(await service.ensureLive('g1', 'stage'), true);

  service.forget('g1', 'stage');
  title = 'Panama';
  assert.equal(await service.ensureLive('g1', 'stage'), false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(rest.calls.at(-1), { method: 'modify', body: { topic: 'Panama' } });

  service.updateTopic('g1', 'stage', 'Mogli');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(rest.calls.at(-1), { method: 'modify', body: { topic: 'Mogli' } });
});

test('a stage taken over while vinto was away is left alone', async () => {
  const rest = liveStageRest();
  const service = radio(rest);
  await service.ensureLive('g1', 'stage');
  service.forget('g1', 'stage');
  service.handleInstanceUpdate({ guild_id: 'g1', channel_id: 'stage', topic: 'Q&A with the team' });
  await rest.modifyStageInstance('stage', { topic: 'Q&A with the team' });

  assert.equal(await service.ensureLive('g1', 'stage'), false);
  service.updateTopic('g1', 'stage', 'Next Song');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(rest.calls.filter((call) => call.method === 'modify').length, 1);
  assert.equal(service.startedByVinto('g1', 'stage'), false);
});

test('topics are trimmed to the stage limit', () => {
  assert.equal(stageTopicFor('  a   b '), 'a b');
  assert.equal(stageTopicFor('x'.repeat(200))?.length, 120);
  assert.equal(stageTopicFor(''), null);
});

test('starting the stage counts as becoming a speaker', async () => {
  const patches: unknown[] = [];
  const service = new StageSpeakerService({
    rest: { modifyCurrentVoiceState: async (_guildId, body) => { patches.push(body); } },
    botUserId: 'bot',
    beforePromote: async () => {
      setTimeout(() => {
        service.handleVoiceState({ guild_id: 'g1', user_id: 'bot', channel_id: 'stage', suppress: false }).catch(() => null);
      }, 20);
      return true;
    },
  });
  const waiting = service.waitUntilSpeaker('g1', 'stage', { graceMs: 1_000, timeoutMs: 2_000 });
  await service.handleVoiceState({ guild_id: 'g1', user_id: 'bot', channel_id: 'stage', suppress: true });

  assert.equal(await waiting, 'promoted');
  assert.deepEqual(patches, []);
});
