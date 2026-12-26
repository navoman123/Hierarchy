/**
 * Coverage for the final pre-UI backend gaps: MCP real execution default,
 * swarm stop/kill wiring, prompt auto-decomposition, and settings/models API.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MODELS } from '../server/contracts.js';
import { handleToolCall } from '../server/mcp/hierarchy_mcp.js';
import { createServerApp } from '../server/index.js';
import { cleanupTempDir, makeTempDir, runNode, withTempHome } from './fixtures/helpers.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check, { timeout = 4000, interval = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

function createFakeHost({ delayMs = 800 } = {}) {
  let counter = 0;
  const host = {
    calls: [],
    aborted: 0,
  };
  host.getHealth = () => ({ ok: true, mode: 'injected', initialized: true, host: 'fake', disposed: false });
  host.createSession = async () => {
    counter += 1;
    return { id: `ses_test_${counter}` };
  };
  host.runPrompt = (opts = {}) => {
    const call = {
      sessionId: opts.sessionId ?? null,
      prompt: String(opts.prompt ?? ''),
      model: opts.model ?? null,
      aborted: false,
    };
    host.calls.push(call);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => {
        call.aborted = true;
        host.aborted += 1;
        const error = new Error('aborted');
        error.name = 'AbortError';
        error.code = 'ABORTED';
        finish(reject, error);
      };
      const timer = setTimeout(() => {
        const text = `completed ${call.prompt.slice(0, 40)}`;
        finish(resolve, { sessionId: call.sessionId, text, parts: [{ type: 'text', text }] });
      }, delayMs);
      if (opts.signal) {
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  };
  host.dispose = async () => {};
  return host;
}

async function api(baseUrl, routePath, { method = 'GET', body } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${routePath}`, init);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

async function openSse(baseUrl) {
  const controller = new AbortController();
  const events = [];
  const response = await fetch(`${baseUrl}/api/v1/events`, {
    signal: controller.signal,
    headers: { Accept: 'text/event-stream' },
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLine = raw
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (dataLine) {
            try {
              events.push(JSON.parse(dataLine));
            } catch {
              // ignore malformed frame
            }
          }
        }
      }
    } catch {
      // aborted
    }
  })();
  return {
    events,
    waitFor: (predicate, label = 'event') =>
      waitUntil(() => events.find(predicate), { timeout: 4000, label }),
    close: async () => {
      controller.abort();
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      await pump.catch(() => {});
    },
  };
}

test('MCP tools execute by default and only dry-run when explicitly requested', async () => {
  await withTempHome(async (home) => {
    const executed = [];
    const context = {
      home,
      projectManager: { getActiveProject: async () => ({ id: 'default' }) },
      swarmRunner: {
        runSwarm: async ({ tasks, prompt }) => {
          executed.push({ tasks, prompt });
          return {
            ok: true,
            status: 'done',
            summary: 'executed summary',
            totalWorkers: tasks.length,
            deepseekCount: tasks.filter((task) => task.modelFamily === 'deepseek').length,
            emberCount: tasks.filter((task) => task.modelFamily === 'ember').length,
            workers: tasks,
            durationMs: 1,
          };
        },
      },
    };

    const real = await handleToolCall('hierarchy_route_and_run', { prompt: 'Fix typo in README' }, context);
    assert.equal(real.ok, true, JSON.stringify(real));
    assert.equal(real.mode, 'executed');
    assert.equal(real.executed, true);

    const dry = await handleToolCall('hierarchy_route_and_run', { prompt: 'Fix typo', dryRun: true }, context);
    assert.equal(dry.mode, 'dry-run');
    assert.equal(dry.executed, false);

    const noExecute = await handleToolCall('hierarchy_delegate_ember', { prompt: 'fix typo', execute: false }, context);
    assert.equal(noExecute.mode, 'dry-run');

    const deep = await handleToolCall('hierarchy_delegate_deepseek', { prompt: 'audit concurrency' }, context);
    assert.equal(deep.mode, 'executed');

    const swarm = await handleToolCall(
      'hierarchy_run_swarm',
      { prompt: 'swarm run', tasks: [{ title: 'one', prompt: 'Fix typo' }, { title: 'two', prompt: 'Debug race condition' }], mirror: false },
      context,
    );
    assert.equal(swarm.ok, true, JSON.stringify(swarm));
    assert.equal(swarm.mode, 'executed');
    assert.ok(executed.length >= 2);
  });
});

test('print_antigravity_mcp_config uses the full node binary and HIERARCHY_UI_URL', () => {
  const result = runNode(['scripts/print_antigravity_mcp_config.js'], { cwd: process.cwd() });
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  const server = config.mcpServers.hierarchy;
  assert.equal(server.command, process.execPath);
  assert.equal(server.env.HIERARCHY_UI_URL, 'http://127.0.0.1:4317');
});

test('swarm stop endpoints and emergency kill abort workers with stopped status', async () => {
  const home = makeTempDir('hierarchy-swarm-stop-home-');
  const host = createFakeHost({ delayMs: 1500 });
  let app = null;
  let sse = null;
  try {
    app = await createServerApp({ home, host, autoDream: false, heartbeatMs: 0 });
    const info = await app.start({ port: 0 });
    const baseUrl = info.url;
    sse = await openSse(baseUrl);
    await sse.waitFor((event) => event.type === 'hello', 'hello');

    const started = await api(baseUrl, '/api/v1/swarm/run', {
      method: 'POST',
      body: {
        prompt: 'stop swarm',
        tasks: [
          { title: 'typo', prompt: 'Fix typo in README' },
          { title: 'race', prompt: 'Debug race condition' },
        ],
      },
    });
    assert.equal(started.status, 202, started.text);
    const { swarmId } = started.json;
    await sse.waitFor((event) => event.type === 'swarm.worker.spawned' && event.data?.swarmId === swarmId, 'spawn');

    const stopped = await api(baseUrl, `/api/v1/swarm/${encodeURIComponent(swarmId)}/stop`, {
      method: 'POST',
      body: {},
    });
    assert.equal(stopped.status, 200, stopped.text);
    assert.equal(stopped.json.ok, true);
    assert.equal(stopped.json.stopped, true);

    const workerDone = await sse.waitFor(
      (event) => event.type === 'swarm.worker.done' && event.data?.swarmId === swarmId,
      'worker done stopped',
    );
    assert.equal(workerDone.data.status, 'stopped');
    const swarmDone = await sse.waitFor(
      (event) => event.type === 'swarm.done' && event.data?.swarmId === swarmId,
      'swarm done stopped',
    );
    assert.equal(swarmDone.data.status, 'stopped');

    // Global stop endpoint.
    const second = await api(baseUrl, '/api/v1/swarm/run', {
      method: 'POST',
      body: { prompt: 'global stop', tasks: [{ title: 'typo', prompt: 'Fix typo' }, { title: 'race', prompt: 'Debug race' }] },
    });
    assert.equal(second.status, 202, second.text);
    await sse.waitFor((event) => event.type === 'swarm.worker.spawned' && event.data?.swarmId === second.json.swarmId, 'spawn 2');
    const stopAll = await api(baseUrl, '/api/v1/swarm/stop', { method: 'POST', body: {} });
    assert.equal(stopAll.status, 200, stopAll.text);
    assert.equal(stopAll.json.ok, true);

    // Emergency kill aborts active swarm workers too.
    const third = await api(baseUrl, '/api/v1/swarm/run', {
      method: 'POST',
      body: { prompt: 'emergency swarm', tasks: [{ title: 'typo', prompt: 'Fix typo' }, { title: 'race', prompt: 'Debug race' }] },
    });
    assert.equal(third.status, 202, third.text);
    await sse.waitFor((event) => event.type === 'swarm.worker.spawned' && event.data?.swarmId === third.json.swarmId, 'spawn 3');
    const kill = await api(baseUrl, '/api/v1/kill', { method: 'POST', body: {} });
    assert.equal(kill.status, 200, kill.text);
    assert.equal(kill.json.killed, true);
    const active = await api(baseUrl, '/api/v1/swarm/active');
    assert.equal(active.json.workers.length, 0);
    assert.ok(host.aborted >= 1);
  } finally {
    if (sse) await sse.close();
    if (app) await app.stop();
    cleanupTempDir(home);
  }
});

test('POST /api/v1/swarm/run without tasks auto-decomposes into 2-6 mixed-cloud tasks', async () => {
  const home = makeTempDir('hierarchy-swarm-auto-home-');
  const host = createFakeHost({ delayMs: 30 });
  let app = null;
  try {
    app = await createServerApp({ home, host, autoDream: false, heartbeatMs: 0 });
    const info = await app.start({ port: 0 });
    const response = await api(info.url, '/api/v1/swarm/run', {
      method: 'POST',
      body: { prompt: 'Audit the router, fix README typos, and add integration tests' },
    });
    assert.equal(response.status, 202, response.text);
    const checklist = response.json.checklist;
    assert.ok(Array.isArray(checklist));
    assert.ok(checklist.length >= 2 && checklist.length <= 6, `checklist length ${checklist.length}`);
    assert.ok(checklist.some((item) => item.modelFamily === 'deepseek' && item.color === 'blue'));
    assert.ok(checklist.some((item) => item.modelFamily === 'ember' && item.color === 'red'));
    await waitUntil(
      async () => {
        const active = await api(info.url, '/api/v1/swarm/active');
        return active.json?.workers?.length === 0;
      },
      { label: 'auto swarm completion' },
    );
  } finally {
    if (app) await app.stop();
    cleanupTempDir(home);
  }
});

test('settings/models GET returns provider health, model IDs, concurrency, and masked keys; POST persists and applies', async () => {
  const home = makeTempDir('hierarchy-settings-home-');
  const host = createFakeHost({ delayMs: 20 });
  let app = null;
  const savedEnv = {
    OPENCODE_API_KEY: process.env.OPENCODE_API_KEY,
    OPENCODE_GO_API_KEY: process.env.OPENCODE_GO_API_KEY,
    ANTIGRAVITY_MCP_API_KEY: process.env.ANTIGRAVITY_MCP_API_KEY,
  };
  try {
    delete process.env.OPENCODE_API_KEY;
    delete process.env.OPENCODE_GO_API_KEY;
    delete process.env.ANTIGRAVITY_MCP_API_KEY;
    app = await createServerApp({ home, host, autoDream: false, heartbeatMs: 0 });
    const info = await app.start({ port: 0 });

    const initial = await api(info.url, '/api/v1/settings/models');
    assert.equal(initial.status, 200, initial.text);
    assert.equal(initial.json.ok, true);
    assert.ok(initial.json.providers?.opencodeGo);
    assert.equal(initial.json.providers?.openrouter, undefined);
    assert.ok(initial.json.providers?.antigravityMcp);
    assert.ok(JSON.stringify(initial.json.models).includes(MODELS.DEEPSEEK));
    assert.ok(JSON.stringify(initial.json.models).includes(MODELS.EMBER));
    assert.ok(JSON.stringify(initial.json.models).includes(MODELS.ANTIGRAVITY_GEMINI_NEON));
    assert.ok(JSON.stringify(initial.json.models).includes(MODELS.ANTIGRAVITY_HELIUM_HIGH));
    assert.equal(initial.json.defaultSwarmConcurrency, 6);
    assert.equal(initial.json.keys.opencodeGo.hasKey, false);
    assert.equal(initial.json.keys.opencodeGo.last4, null);

    const opencodeSecret = 'oc-secret-key-5678';
    const saved = await api(info.url, '/api/v1/settings/models', {
      method: 'POST',
      body: {
        keys: { opencodeGo: opencodeSecret },
        preferences: { defaultSwarmConcurrency: 4 },
      },
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.json.ok, true);
    assert.equal(saved.json.keys.opencodeGo.hasKey, true);
    assert.equal(saved.json.keys.opencodeGo.last4, '5678');
    assert.ok(!saved.text.includes(opencodeSecret), 'full key leaked in POST response');
    assert.equal(saved.json.defaultSwarmConcurrency, 4);

    const settingsPath = path.join(home, 'settings.json');
    assert.equal(fs.existsSync(settingsPath), true, 'settings.json must be written under hierarchy home');
    const onDisk = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(onDisk.keys.opencodeGo, opencodeSecret);
    assert.equal(fs.statSync(settingsPath).mode & 0o077, 0, 'settings.json must not be group/world readable');
    assert.equal(process.env.OPENCODE_API_KEY, opencodeSecret);
    assert.equal(app.services.swarmRunner.maxConcurrency, 4);

    const reloaded = await api(info.url, '/api/v1/settings/models');
    assert.equal(reloaded.status, 200, reloaded.text);
    assert.equal(reloaded.json.keys.opencodeGo.hasKey, true);
    assert.equal(reloaded.json.keys.opencodeGo.last4, '5678');
    assert.ok(!reloaded.text.includes(opencodeSecret), 'full key leaked in GET response');
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (app) await app.stop();
    cleanupTempDir(home);
  }
});

test('server/index.js boots CLI server when launched via a symlinked repo path', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmpDir = makeTempDir('hierarchy-symlink-boot-');
  const home = makeTempDir('hierarchy-symlink-home-');
  const linkPath = path.join(tmpDir, 'HierarchyLink');
  fs.symlinkSync(repoRoot, linkPath, 'dir');

  const entryViaSymlink = path.join(linkPath, 'server', 'index.js');
  const child = spawn(process.execPath, [entryViaSymlink], {
    cwd: linkPath,
    env: {
      ...process.env,
      HIERARCHY_HOME: home,
      HIERARCHY_HOST: '127.0.0.1',
      HIERARCHY_PORT: '0',
      HIERARCHY_DISABLE_AUTO_DREAM: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let exitCode = null;
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  child.on('exit', (code) => {
    exitCode = code;
  });

  try {
    const match = await waitUntil(
      () => {
        if (exitCode !== null) {
          throw new Error(`server exited prematurely with code ${exitCode} (stdout=${stdout || '""'}, stderr=${stderr || '""'})`);
        }
        const m = stdout.match(/listening on (http:\/\/[^\s]+)/i);
        return m ? m[1] : null;
      },
      { timeout: 5000, interval: 25, label: 'symlinked server listen URL' },
    );

    const res = await fetch(`${match}/api/v1/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
  } finally {
    if (exitCode === null) {
      child.kill('SIGTERM');
      await waitUntil(() => exitCode !== null, { timeout: 3000, interval: 25, label: 'server shutdown' }).catch(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      });
    }
    cleanupTempDir(tmpDir);
    cleanupTempDir(home);
  }
});
