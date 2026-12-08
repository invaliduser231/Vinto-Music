type TimeoutSource = {
  isBotTimedOutInChannel: (channelId: string) => boolean;
};

const CHANNEL_ACTIONS = [
  'sendMessage',
  'sendFile',
  'editMessage',
  'addReactionToMessage',
  'sendTyping',
  'startThread',
] as const;

export function skipChannelActionsWhileTimedOut<T extends object>(rest: T, source: TimeoutSource): T {
  const target = rest as unknown as Record<string, unknown>;
  for (const name of CHANNEL_ACTIONS) {
    const original = target[name];
    if (typeof original !== 'function') continue;
    target[name] = (channelId: unknown, ...args: unknown[]) => {
      if (source.isBotTimedOutInChannel(String(channelId ?? '').trim())) return Promise.resolve(null);
      return (original as (...params: unknown[]) => Promise<unknown>).call(rest, channelId, ...args);
    };
  }
  return rest;
}
