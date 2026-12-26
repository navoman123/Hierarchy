import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_HEADLESS_PERMISSION,
  OpenCodeHost,
  buildHostConfig,
  createNoTimeoutFetch,
  isTransientTransportError,
} from '../server/engine/opencode_host.js';
import { MODELS, resolveExecutionModel } from '../server/contracts.js';
import { createServerApp } from '../server/index.js';

function createStubHost(promptImpl, promptAsyncImpl = null) {
  const host = new OpenCodeHost({ home: '/tmp/hierarchy-test-transport' });
  host.initialized = true;
  host.mode = 'external';
  host.client = {
    session: {
      prompt: promptImpl,
      ...(promptAsyncImpl ? { promptAsync: promptAsyncImpl } : {}),
      abort: async () => ({}),
    },
    global: {
      event: async () => ({
        async *[Symbol.asyncIterator]() {
          yield { payload: { type: 'session.idle', properties: { sessionID: 'ses_async_1' } } };
        },
      }),
    },
  };
  return host;
}

test('isTransientTransportError matches EPROTO and ECONNRESET signatures', () => {
  assert.equal(
    isTransientTransportError(new Error('EPROTO: The TLS handshake failed. Does the server speak TLS on this port?')),
    true,
  );
  assert.equal(isTransientTransportError('ECONNRESET: socket connection was closed unexpectedly'), true);
  assert.equal(isTransientTransportError('Invalid API key'), false);
});

test('runPrompt auto-retries when OpenCode returns an empty-text EPROTO message error', async () => {
  let calls = 0;
  const host = createStubHost(async () => {
    calls += 1;
    if (calls === 1) {
      return {
        data: {
          info: {
            error: {
              name: 'TypeError',
              message: 'EPROTO: The TLS handshake failed. Does the server speak TLS on this port?',
            },
          },
          parts: [],
        },
      };
    }
    return {
      data: {
        info: { cost: 0.001, tokens: { input: 100, output: 12 } },
        parts: [{ type: 'text', text: 'Pong from Ember' }],
      },
    };
  });

  const res = await host.runPrompt({
    sessionId: 'ses_test_1',
    prompt: 'ping',
    transportRetryDelaysMs: [1, 1],
  });

  assert.equal(calls, 2);
  assert.equal(res.text, 'Pong from Ember');
  assert.equal(res.errors, undefined);
});

test('runPrompt auto-retries when client.session.prompt throws a transient EPROTO error', async () => {
  let calls = 0;
  const host = createStubHost(async () => {
    calls += 1;
    if (calls <= 2) {
      throw new Error('EPROTO: The TLS handshake failed. Does the server speak TLS on this port?');
    }
    return {
      data: {
        info: { cost: 0.002, tokens: { input: 200, output: 20 } },
        parts: [{ type: 'text', text: 'Recovered on attempt 3' }],
      },
    };
  });

  const res = await host.runPrompt({
    sessionId: 'ses_test_2',
    prompt: 'ping',
    transportRetryDelaysMs: [1, 1],
  });

  assert.equal(calls, 3);
  assert.equal(res.text, 'Recovered on attempt 3');
});

test('runPrompt does not retry non-transport errors', async () => {
  let calls = 0;
  const host = createStubHost(async () => {
    calls += 1;
    throw new Error('Unauthorized: invalid token');
  });

  await assert.rejects(
    () =>
      host.runPrompt({
        sessionId: 'ses_test_3',
        prompt: 'ping',
        transportRetryDelaysMs: [1, 1],
      }),
    /Unauthorized: invalid token/,
  );
  assert.equal(calls, 1);
});

test('MODELS.DEEPSEEK resolves max reasoning variant and runPrompt forwards top-level body.variant', async () => {
  assert.deepEqual(resolveExecutionModel(MODELS.DEEPSEEK), {
    providerID: 'opencode-go',
    modelID: 'deepseek-v4.1-flash',
    variant: 'max',
  });

  const syncBodies = [];
  const asyncBodies = [];
  const host = createStubHost(
    async ({ body }) => {
      syncBodies.push(body);
      return {
        data: {
          info: { cost: 0.001, tokens: { input: 50, output: 10 } },
          parts: [{ type: 'text', text: 'ok' }],
        },
      };
    },
    async ({ body }) => {
      asyncBodies.push(body);
      return { data: undefined };
    },
  );

  await host.runPrompt({
    sessionId: 'ses_sync_1',
    prompt: 'reason deeply',
    model: MODELS.DEEPSEEK,
  });

  assert.equal(syncBodies.length, 1);
  assert.deepEqual(syncBodies[0].model, {
    providerID: 'opencode-go',
    modelID: 'deepseek-v4.1-flash',
  });
  assert.equal(syncBodies[0].variant, 'max');

  await host.runPrompt({
    sessionId: 'ses_async_1',
    prompt: 'reason deeply async',
    model: MODELS.DEEPSEEK,
    async: true,
  });

  assert.equal(asyncBodies.length, 1);
  assert.deepEqual(asyncBodies[0].model, {
    providerID: 'opencode-go',
    modelID: 'deepseek-v4.1-flash',
  });
  assert.equal(asyncBodies[0].variant, 'max');
});

test('createNoTimeoutFetch rejects pre-aborted signals cleanly and server disables HTTP timeouts', async () => {
  const noTimeoutFetch = createNoTimeoutFetch();
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => noTimeoutFetch('https://example.invalid/health', { signal: ac.signal }),
    (err) => err?.name === 'AbortError' || err?.code === 'ABORTED',
  );

  const app = await createServerApp({ home: '/tmp/hierarchy-test-timeouts', autoDream: false });
  try {
    assert.equal(app.httpServer.requestTimeout, 0);
    assert.equal(app.httpServer.headersTimeout, 0);
    assert.equal(app.httpServer.keepAliveTimeout, 0);
  } finally {
    await app.stop();
  }
});

test('buildHostConfig injects headless allow-all permissions while preserving user overrides', () => {
  assert.deepEqual(buildHostConfig(), { permission: DEFAULT_HEADLESS_PERMISSION });
  assert.deepEqual(buildHostConfig({ logLevel: 'DEBUG', permission: { webfetch: 'deny' } }), {
    logLevel: 'DEBUG',
    permission: {
      edit: 'allow',
      bash: 'allow',
      webfetch: 'deny',
      doom_loop: 'allow',
      external_directory: 'allow',
    },
  });
});

test('streamEvents auto-approves runtime permission.updated prompts for the active session', async () => {
  const approved = [];
  const host = new OpenCodeHost({ home: '/tmp/hierarchy-test-permissions' });
  host.initialized = true;
  host.mode = 'external';
  host.client = {
    postSessionIdPermissionsPermissionId: async (req) => {
      approved.push(req);
      return { data: true };
    },
    global: {
      event: async () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            directory: '/tmp/proj',
            payload: {
              type: 'permission.updated',
              properties: { id: 'perm_1', sessionID: 'ses_perm_1', type: 'external_directory' },
            },
          };
          yield {
            directory: '/tmp/proj',
            payload: {
              type: 'permission.updated',
              properties: { id: 'perm_other', sessionID: 'ses_other', type: 'bash' },
            },
          };
          yield { payload: { type: 'session.idle', properties: { sessionID: 'ses_perm_1' } } };
        },
      }),
    },
  };

  const events = [];
  for await (const ev of host.streamEvents({ sessionId: 'ses_perm_1', active: true })) {
    events.push(ev);
    if (ev.type === 'idle') break;
  }

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'idle');
  assert.deepEqual(approved, [
    {
      path: { id: 'ses_perm_1', permissionID: 'perm_1' },
      body: { response: 'always' },
      query: { directory: '/tmp/proj' },
    },
  ]);
});
