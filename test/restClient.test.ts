import test from 'node:test';
import assert from 'node:assert/strict';

import { RestClient, RestError } from '../src/rest.ts';

type JsonResponseOptions = {
  status?: number;
  headers?: Record<string, string>;
};

function jsonResponse(body: unknown, options: JsonResponseOptions = {}) {
  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...(options.headers ?? {}),
    },
  });
}

test('getGatewayBot falls back to /gateway when /gateway/bot returns 404', async () => {
  const originalFetch = global.fetch;
  const seenUrls: string[] = [];
  let call = 0;

  global.fetch = async (url) => {
    seenUrls.push(String(url));
    call += 1;
    if (call === 1) {
      return jsonResponse({ code: 'NOT_FOUND', message: 'missing' }, { status: 404 });
    }
    return jsonResponse({ url: 'wss://gateway.fluxer.app' }, { status: 200 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 1,
    });
    const gateway = await rest.getGatewayBot() as { url: string };
    assert.equal(gateway.url, 'wss://gateway.fluxer.app');
    assert.deepEqual(seenUrls, [
      'https://api.fluxer.app/v1/gateway/bot',
      'https://api.fluxer.app/v1/gateway',
    ]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('global 429 sets temporary global throttle for next request', async () => {
  const originalFetch = global.fetch;
  let call = 0;

  global.fetch = async () => {
    call += 1;
    if (call === 1) {
      return jsonResponse({
        code: 'RATE_LIMITED',
        message: 'global limit',
        retry_after: 0.2,
        global: true,
      }, { status: 429 });
    }
    return jsonResponse({ id: '123', username: 'bot' }, { status: 200 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 1,
    });

    await assert.rejects(
      () => rest.getCurrentUser(),
      (error) => error instanceof RestError && error.status === 429 && error.globalRateLimit === true
    );

    const startedAt = Date.now();
    const user = await rest.getCurrentUser() as { username: string };
    const elapsedMs = Date.now() - startedAt;

    assert.equal(user.username, 'bot');
    assert.ok(elapsedMs >= 150, `expected global throttle wait >=150ms, got ${elapsedMs}ms`);
  } finally {
    global.fetch = originalFetch;
  }
});

test('editMessage retries transient PATCH failures', async () => {
  const originalFetch = global.fetch;
  let call = 0;

  global.fetch = async () => {
    call += 1;
    if (call === 1) throw new Error('socket timeout');
    if (call === 2) return jsonResponse({ code: 'INTERNAL', message: 'boom' }, { status: 502 });
    return jsonResponse({ id: 'message-1' }, { status: 200 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 4,
      retryBaseDelayMs: 1,
    });

    const edited = await rest.editMessage('channel-1', 'message-1', { content: 'hello' }) as { id: string };
    assert.equal(edited.id, 'message-1');
    assert.equal(call, 3);
  } finally {
    global.fetch = originalFetch;
  }
});

test('sendMessage retries network errors and 5xx with the same nonce', async () => {
  const originalFetch = global.fetch;
  const nonces: unknown[] = [];

  global.fetch = async (_url, init) => {
    nonces.push(JSON.parse(String(init?.body)).nonce);
    if (nonces.length === 1) throw new Error('fetch failed');
    if (nonces.length === 2) return jsonResponse({ code: 'INTERNAL', message: 'boom' }, { status: 500 });
    return jsonResponse({ id: 'message-1' }, { status: 200 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 4,
      retryBaseDelayMs: 1,
    });

    const sent = await rest.sendMessage('channel-1', 'hello') as { id: string };
    assert.equal(sent.id, 'message-1');
    assert.equal(nonces.length, 3);
    assert.equal(typeof nonces[0], 'string');
    assert.ok(String(nonces[0]).length > 0 && String(nonces[0]).length <= 32);
    assert.equal(new Set(nonces).size, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('sendMessage keeps a caller nonce and does not retry 4xx errors', async () => {
  const originalFetch = global.fetch;
  const nonces: unknown[] = [];

  global.fetch = async (_url, init) => {
    nonces.push(JSON.parse(String(init?.body)).nonce);
    return jsonResponse({ code: 'MISSING_PERMISSIONS', message: 'nope' }, { status: 403 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 4,
      retryBaseDelayMs: 1,
    });

    await assert.rejects(
      () => rest.sendMessage('channel-1', { content: 'hello', nonce: 'fixed-nonce' }),
      (error) => error instanceof RestError && error.status === 403
    );
    assert.deepEqual(nonces, ['fixed-nonce']);
  } finally {
    global.fetch = originalFetch;
  }
});

test('sendMessage falls back to plain content only for embed validation errors', async () => {
  const originalFetch = global.fetch;
  const bodies: Array<Record<string, unknown>> = [];

  global.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length === 1) {
      return jsonResponse({
        code: 'INVALID_FORM_BODY',
        message: 'Invalid form body.',
        errors: [{ path: 'embeds.0.title', code: 'BASE_TYPE_MAX_LENGTH', message: 'too long' }],
      }, { status: 400 });
    }
    return jsonResponse({ id: 'message-1' }, { status: 200 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 1,
    });

    await rest.sendMessage('channel-1', { embeds: [{ color: 1, timestamp: '2026-01-01T00:00:00.000Z', description: 'Now playing' }] });
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1]!.content, 'Now playing');
    assert.equal(bodies[1]!.embeds, undefined);
    assert.equal(bodies[1]!.nonce, bodies[0]!.nonce);
  } finally {
    global.fetch = originalFetch;
  }
});

test('messages and edits fall back to text where the bot may not embed links', async () => {
  const originalFetch = global.fetch;
  const requests: Array<{ method: string; body: Record<string, unknown> }> = [];

  global.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ method: String(init?.method), body });
    return Array.isArray(body.embeds) && body.embeds.length
      ? jsonResponse({ code: 'MISSING_PERMISSIONS', message: 'nope' }, { status: 403 })
      : jsonResponse({ id: 'message-1' });
  };

  try {
    const rest = new RestClient({ token: 'test-token', base: 'https://api.fluxer.app/v1', maxRetries: 4, retryBaseDelayMs: 1 });
    const embeds = [{
      color: 1,
      title: 'Help',
      url: 'https://vinto.music',
      author: { name: 'Vinto' },
      description: 'All commands',
      fields: [{ name: 'Playback', value: 'play, stop' }],
      footer: { text: 'Prefix !' },
    }];
    const text = '### [Help](<https://vinto.music>)\n**Vinto**\nAll commands\n**Playback**: play, stop\n-# Prefix !';

    await rest.sendMessage('channel-1', { embeds, message_reference: { message_id: '5' } });
    await rest.editMessage('channel-1', 'message-1', { embeds });

    assert.deepEqual(requests.map((request) => request.method), ['POST', 'POST', 'PATCH', 'PATCH']);
    assert.equal(requests[1]!.body.content, text);
    assert.equal(requests[1]!.body.embeds, undefined);
    assert.equal(requests[1]!.body.nonce, requests[0]!.body.nonce);
    assert.deepEqual(requests[1]!.body.message_reference, { message_id: '5' });
    assert.equal(requests[3]!.body.content, text);
    assert.deepEqual(requests[3]!.body.embeds, []);
  } finally {
    global.fetch = originalFetch;
  }
});

test('sendMessage does not resend embeds as plain text for other 400 errors', async () => {
  const originalFetch = global.fetch;
  const responses = [
    { code: 'INVALID_FORM_BODY', message: 'Invalid form body.', errors: [{ path: 'message_reference', code: 'UNKNOWN_MESSAGE', message: 'missing' }] },
    { code: 'MAX_EMOJIS', message: 'nope' },
  ];

  for (const responseBody of responses) {
    let call = 0;
    global.fetch = async () => {
      call += 1;
      return jsonResponse(responseBody, { status: 400 });
    };

    try {
      const rest = new RestClient({
        token: 'test-token',
        base: 'https://api.fluxer.app/v1',
        maxRetries: 3,
      });

      await assert.rejects(
        () => rest.sendMessage('channel-1', { embeds: [{ color: 1, timestamp: '2026-01-01T00:00:00.000Z', description: 'Now playing' }] }),
        (error) => error instanceof RestError && error.status === 400
      );
      assert.equal(call, 1);
    } finally {
      global.fetch = originalFetch;
    }
  }
});

test('getGuild does not retry known disabled_operations validation 500 responses', async () => {
  const originalFetch = global.fetch;
  let call = 0;

  global.fetch = async () => {
    call += 1;
    return jsonResponse({
      code: 'RESPONSE_VALIDATION_ERROR',
      message: 'Response validation failed: disabled_operations: INVALID_FORMAT.',
    }, { status: 500 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 4,
    });

    await assert.rejects(
      () => rest.getGuild('guild-1'),
      (error) => error instanceof RestError
        && error.status === 500
        && error.retryable === false
    );
    assert.equal(call, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('disconnectMemberFromVoice patches the member voice channel to null', async () => {
  const originalFetch = global.fetch;
  let method = '';
  let url = '';
  let body: Record<string, unknown> | null = null;

  global.fetch = async (requestUrl, init) => {
    method = String(init?.method ?? '');
    url = String(requestUrl);
    body = init?.body ? JSON.parse(String(init.body)) : null;
    return jsonResponse({ ok: true }, { status: 200 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 1,
    });

    await rest.disconnectMemberFromVoice('guild-7', 'user-9');
    assert.equal(method, 'PATCH');
    assert.equal(url, 'https://api.fluxer.app/v1/guilds/guild-7/members/user-9');
    assert.deepEqual(body, { channel_id: null });
  } finally {
    global.fetch = originalFetch;
  }
});

test('sendFile sends one multipart create message request', async () => {
  const originalFetch = global.fetch;
  const calls: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];

  global.fetch = async (requestUrl, init) => {
    calls.push({
      method: String(init?.method ?? 'GET'),
      url: String(requestUrl),
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: init?.body ?? null,
    });
    if (calls.length === 1) throw new Error('fetch failed');
    return jsonResponse({ id: 'message-1' }, { status: 200 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 2,
      retryBaseDelayMs: 1,
    });

    const sent = await rest.sendFile('channel-3', {
      filename: 'queue.csv',
      contentType: 'text/csv',
      data: new TextEncoder().encode('title,artist'),
      description: 'Queue export',
    }, { content: 'Here you go' }) as { id: string };

    assert.equal(sent.id, 'message-1');
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.method, 'POST');
      assert.equal(call.url, 'https://api.fluxer.app/v1/channels/channel-3/messages');
      assert.equal(call.headers['Content-Type'], undefined);
      assert.ok(call.body instanceof FormData);
    }

    const form = calls[1]!.body as FormData;
    const payload = JSON.parse(String(form.get('payload_json')));
    assert.equal(payload.content, 'Here you go');
    assert.equal(typeof payload.nonce, 'string');
    assert.equal(payload.nonce, JSON.parse(String((calls[0]!.body as FormData).get('payload_json'))).nonce);
    assert.deepEqual(payload.attachments, [{
      id: 0,
      filename: 'queue.csv',
      content_type: 'text/csv',
      description: 'Queue export',
    }]);

    const file = form.get('files[0]');
    assert.ok(file instanceof File);
    assert.equal(file.name, 'queue.csv');
    assert.equal(file.type, 'text/csv');
    assert.equal(await file.text(), 'title,artist');
  } finally {
    global.fetch = originalFetch;
  }
});

test('sendFile rejects files over the bot attachment limit without a request', async () => {
  const originalFetch = global.fetch;
  let call = 0;

  global.fetch = async () => {
    call += 1;
    return jsonResponse({ id: 'message-1' }, { status: 200 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 1,
    });

    await assert.rejects(
      () => rest.sendFile('channel-3', {
        filename: 'big.png',
        contentType: 'image/png',
        data: new Uint8Array((25 * 1024 * 1024) + 1),
      }),
      (error) => error instanceof RestError && error.retryable === false
    );
    assert.equal(call, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test('route 429 waits for the decimal retry_after instead of the rounded Retry-After header', async () => {
  const originalFetch = global.fetch;
  let call = 0;

  global.fetch = async () => {
    call += 1;
    if (call === 1) {
      return jsonResponse({
        code: 'RATE_LIMITED',
        message: 'slow down',
        retry_after: 0.05,
        global: false,
      }, { status: 429, headers: { 'retry-after': '1' } });
    }
    return jsonResponse({ id: '123' }, { status: 200 });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 2,
    });

    const startedAt = Date.now();
    await rest.getCurrentUser();
    const elapsedMs = Date.now() - startedAt;

    assert.equal(call, 2);
    assert.ok(elapsedMs < 800, `expected decimal retry_after wait, got ${elapsedMs}ms`);
  } finally {
    global.fetch = originalFetch;
  }
});

function bucketHeaders(remaining: number, limit: number, resetAfter: string) {
  return {
    'x-ratelimit-bucket': 'abcdef0123456789',
    'x-ratelimit-limit': String(limit),
    'x-ratelimit-remaining': String(remaining),
    'x-ratelimit-reset-after': resetAfter,
  };
}

test('requests on an exhausted route bucket wait for the next slot', async () => {
  const originalFetch = global.fetch;
  const sentAt: number[] = [];

  global.fetch = async () => {
    sentAt.push(Date.now());
    return new Response(null, { status: 204, headers: bucketHeaders(0, 2, '0.4') });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 1,
    });

    await rest.addReactionToMessage('111', '222', 'a');
    await rest.addReactionToMessage('999', '222', 'a');
    await rest.addReactionToMessage('111', '333', 'b');

    assert.equal(sentAt.length, 3);
    assert.ok(sentAt[1]! - sentAt[0]! < 150, 'another channel uses its own bucket');
    assert.ok(sentAt[2]! - sentAt[0]! >= 180, `expected slot wait, got ${sentAt[2]! - sentAt[0]!}ms`);
  } finally {
    global.fetch = originalFetch;
  }
});

test('route bucket counts rejected requests and paces concurrent bursts', async () => {
  const originalFetch = global.fetch;
  const sentAt: number[] = [];
  let remaining = 1;

  global.fetch = async () => {
    sentAt.push(Date.now());
    if (sentAt.length === 1) {
      return jsonResponse({ code: 'UNKNOWN_EMOJI', message: 'bad' }, { status: 400, headers: bucketHeaders(1, 3, '0.6') });
    }
    remaining = Math.max(0, remaining - 1);
    return new Response(null, { status: 204, headers: bucketHeaders(remaining, 3, '0.6') });
  };

  try {
    const rest = new RestClient({
      token: 'test-token',
      base: 'https://api.fluxer.app/v1',
      maxRetries: 1,
    });

    await assert.rejects(() => rest.addReactionToMessage('111', '222', 'x'));
    await Promise.all([
      rest.addReactionToMessage('111', '222', 'a'),
      rest.addReactionToMessage('111', '222', 'b'),
    ]);

    assert.equal(sentAt.length, 3);
    assert.ok(sentAt[1]! - sentAt[0]! < 150, 'first burst request uses the remaining slot');
    assert.ok(sentAt[2]! - sentAt[0]! >= 150, `expected the second burst request to wait, got ${sentAt[2]! - sentAt[0]!}ms`);
  } finally {
    global.fetch = originalFetch;
  }
});

test('sendMessage resends without the reference when the reply target was deleted', async () => {
  const originalFetch = global.fetch;
  const bodies: Array<Record<string, unknown>> = [];

  global.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    if (body.message_reference) {
      return jsonResponse({ code: 'UNKNOWN_MESSAGE', message: 'Unknown message' }, { status: 404 });
    }
    return jsonResponse({ id: 'message-2' }, { status: 200 });
  };

  try {
    const rest = new RestClient({ token: 'test-token', base: 'https://api.fluxer.app/v1', maxRetries: 1 });
    const sent = await rest.sendMessage('channel-1', {
      content: 'Added to queue',
      message_reference: { message_id: 'gone' },
    }) as { id: string };

    assert.equal(sent.id, 'message-2');
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1]?.message_reference, undefined);
    assert.notEqual(bodies[1]?.nonce, bodies[0]?.nonce);
  } finally {
    global.fetch = originalFetch;
  }
});

test('sendMessage does not retry an unknown channel or a send without a reference', async () => {
  const originalFetch = global.fetch;
  let calls = 0;

  global.fetch = async () => {
    calls += 1;
    return jsonResponse({ code: 'UNKNOWN_CHANNEL', message: 'Unknown channel' }, { status: 404 });
  };

  try {
    const rest = new RestClient({ token: 'test-token', base: 'https://api.fluxer.app/v1', maxRetries: 1 });
    await assert.rejects(() => rest.sendMessage('channel-1', { content: 'x', message_reference: { message_id: 'm' } }));
    assert.equal(calls, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('sendMessage blocks every mention unless the caller sets allowed_mentions', async () => {
  const originalFetch = global.fetch;
  const bodies: Array<Record<string, unknown>> = [];

  global.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return jsonResponse({ id: 'message-1' }, { status: 200 });
  };

  try {
    const rest = new RestClient({ token: 'test-token', base: 'https://api.fluxer.app/v1', maxRetries: 1 });

    await rest.sendMessage('channel-1', 'Now playing @everyone anthem');
    await rest.sendMessage('channel-1', { content: '@here remix' });
    await rest.sendMessage('channel-1', {
      content: '<@user-1> picked this',
      allowed_mentions: { parse: [], users: ['user-1'], roles: [], replied_user: false },
    });

    const blocked = { parse: [], users: [], roles: [], replied_user: false };
    assert.deepEqual(bodies[0]?.allowed_mentions, blocked);
    assert.deepEqual(bodies[1]?.allowed_mentions, blocked);
    assert.deepEqual(bodies[2]?.allowed_mentions, { parse: [], users: ['user-1'], roles: [], replied_user: false });
  } finally {
    global.fetch = originalFetch;
  }
});





