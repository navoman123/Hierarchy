/**
 * End-to-end integration and stress suite through the real HTTP API, SSE hub,
 * filesystem, temporary Git repos and an injected deterministic fake host.
 * Zero external network, zero real LLM/OpenCode calls.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, test } from 'node:test';

import { createServerApp } from '../server/index.js';
import {
  CLARIFY_DELEGATION_INSTRUCTION,
  ERROR_CODES,
  MODELS,
  RUN_STATES,
  RUN_STATE_VALUES,
  SLASH_COMMANDS,
  SSE_EVENTS,
  TIERS,
  TIMELINE_ENTRY_KINDS,
  hierarchyPaths,
  validateClarifyCard,
  validateRouteDecision,
} from '../server/contracts.js';
import {
  SAMPLE_DIFF,
  cleanupTempDir,
  initTempGitRepo,
  makeTempDir,
  mutableClock,
  runGit,
  writeFiles,
} from './fixtures/helpers.js';

const TEST_TIMEOUT_MS = 20000;
const DEFAULT_SUCCESS_TEXT = 'I fixed the typo in README.md.';
const DEFAULT_SUCCESS_EVENTS = Object.freeze([
  { type: 'state', state: 'reading_files' },
  { type: 'tool', tool: 'read', args: { filePath: 'README.md' }, status: 'completed', state: 'reading_files' },
  { type: 'delta', delta: 'I fixed ' },
  { type: 'file_edit', tool: 'edit', args: { filePath: 'README.md' }, files: ['README.md'], status: 'completed', state: 'editing_files' },
  { type: 'delta', delta: 'the typo in README.md.' },
  { type: 'usage', usage: { cost: 0.002, tokens: { input: 120, output: 24 } } },
]);

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check, { timeout = 5000, interval = 15, label = 'condition' } = {}) {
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
  throw new Error(
    `Timed out after ${timeout}ms waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`,
  );
}

async function api(baseUrl, routePath, { method = 'GET', body, headers = {}, rawBody } = {}) {
  const init = { method, headers: { ...headers } };
  if (rawBody !== undefined) {
    init.body = rawBody;
  } else if (body !== undefined) {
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
  return { status: response.status, headers: response.headers, text, json };
}

async function openSse(baseUrl, { runId = null } = {}) {
  const url = new URL('/api/v1/events', baseUrl);
  if (runId) url.searchParams.set('runId', runId);
  const controller = new AbortController();
  const events = [];
  const frames = [];
  const waiters = new Set();
  let ended = false;
  let streamError = null;
  let lastSeq = 0;
  let seqMonotonic = true;

  const notify = () => {
    for (const waiter of [...waiters]) waiter.check();
  };

  const onFrame = (raw) => {
    const lines = raw.split('\n');
    const idLine = lines.find((line) => line.startsWith('id:'))?.slice(3).trim() ?? null;
    const eventLine = lines.find((line) => line.startsWith('event:'))?.slice(6).trim() ?? null;
    const dataText = lines
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    assert.ok(dataText, `SSE frame missing data: ${raw}`);
    const envelope = JSON.parse(dataText);
    if (Number.isInteger(envelope.seq)) {
      if (envelope.seq <= lastSeq) seqMonotonic = false;
      lastSeq = envelope.seq;
    }
    const frame = { raw, idLine, eventLine, envelope };
    frames.push(frame);
    events.push(envelope);
    notify();
  };

  const response = await fetch(url, {
    signal: controller.signal,
    headers: { Accept: 'text/event-stream' },
  });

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
          if (raw.trim()) onFrame(raw);
        }
      }
    } catch (error) {
      if (error?.name !== 'AbortError') streamError = error;
    } finally {
      ended = true;
      notify();
    }
  })();

  function waitFor(predicate, timeoutMs = 5000, label = 'SSE event') {
    return new Promise((resolve, reject) => {
      let timer = null;
      const finish = (fn, value) => {
        clearTimeout(timer);
        waiters.delete(waiter);
        fn(value);
      };
      const waiter = {
        check() {
          const found = events.find(predicate);
          if (found) {
            finish(resolve, found);
            return true;
          }
          if (ended) {
            finish(
              reject,
              new Error(
                `SSE stream ended before ${label}. Received: ${events.map((e) => e.type).join(', ') || '(none)'}`,
              ),
            );
            return true;
          }
          return false;
        },
      };
      timer = setTimeout(() => {
        finish(
          reject,
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${label}. Received: ${events.map((e) => e.type).join(', ') || '(none)'}`,
          ),
        );
      }, timeoutMs);
      waiters.add(waiter);
      waiter.check();
    });
  }

  async function close() {
    try {
      controller.abort();
    } catch {
      // ignore
    }
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    try {
      await pump;
    } catch {
      // ignore
    }
  }

  return {
    response,
    status: response.status,
    headers: response.headers,
    events,
    frames,
    waitFor,
    close,
    controller,
    pump,
    get ended() {
      return ended;
    },
    get streamError() {
      return streamError;
    },
    get seqMonotonic() {
      return seqMonotonic;
    },
  };
}

async function waitForRun(baseUrl, runId, predicate, { timeout = 7000, label = `run ${runId}` } = {}) {
  let last = null;
  try {
    return await waitUntil(
      async () => {
        const response = await api(baseUrl, `/api/v1/runs/${encodeURIComponent(runId)}`);
        if (response.status === 200 && response.json?.run) {
          last = response.json.run;
          if (predicate(last)) return last;
        }
        return false;
      },
      { timeout, label },
    );
  } catch (error) {
    throw new Error(
      `${error.message}; last run state=${last?.state} error=${JSON.stringify(last?.error)} escalation=${JSON.stringify(last?.escalation?.status)}`,
    );
  }
}

function newResources() {
  const dirs = [];
  const apps = [];
  const clients = [];
  const hosts = [];
  return {
    dirs,
    apps,
    clients,
    hosts,
    mkHome() {
      const dir = makeTempDir('hierarchy-e2e-home-');
      dirs.push(dir);
      return dir;
    },
    trackDir(dir) {
      if (dir) dirs.push(dir);
      return dir;
    },
    trackClient(client) {
      clients.push(client);
      return client;
    },
    async cleanup() {
      for (const client of clients) {
        try {
          await client.close();
        } catch {
          // ignore
        }
      }
      for (const app of apps) {
        try {
          await app.stop();
        } catch {
          // ignore
        }
      }
      for (const host of hosts) {
        try {
          host.forceCleanup();
        } catch {
          // ignore
        }
      }
      for (const dir of dirs) {
        try {
          cleanupTempDir(dir);
        } catch {
          // ignore
        }
      }
    },
  };
}

async function startTestApp(res, { home = res.mkHome(), host = null, ...options } = {}) {
  const fakeHost = host ?? createFakeHost();
  if (!res.hosts.includes(fakeHost)) res.hosts.push(fakeHost);
  const app = await createServerApp({ home, host: fakeHost, autoDream: false, ...options });
  res.apps.push(app);
  await app.start({ port: 0 });
  return { app, host: fakeHost, home, baseUrl: app.url };
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killProcessGroup(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!processAlive(pid)) return false;
  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch {
    // fall through to direct pid kill
  }
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') return true;
    }
    await sleep(20);
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

// ---------------------------------------------------------------------------
// Deterministic fake host
// ---------------------------------------------------------------------------

function abortError(message = 'Fake host run aborted') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'ABORTED';
  return error;
}

function createFakeHost() {
  let sessionCounter = 0;
  let callCounter = 0;

  const host = {
    sessions: [],
    calls: [],
    active: new Map(),
    behaviors: [],
    defaultBehavior: { type: 'success' },
    children: new Map(),
    spawnedPids: [],
    stopRunCalls: [],
    emergencyKillCalls: 0,
    emergencyKillResult: null,
    disposeCalls: 0,
    disposed: false,
  };

  host.queue = (...items) => {
    host.behaviors.push(...items.flat());
    return host;
  };

  host.setDefault = (behavior) => {
    host.defaultBehavior = behavior;
    return host;
  };

  host.getHealth = () => ({
    ok: true,
    mode: 'injected',
    initialized: true,
    host: 'fake',
    disposed: host.disposed,
  });

  host.createSession = async ({ directory = null, title = null } = {}) => {
    sessionCounter += 1;
    const session = {
      id: `ses_fake_${sessionCounter}`,
      directory: directory ?? null,
      title: title ?? 'New chat',
    };
    host.sessions.push(session);
    return { ...session };
  };

  host.emit = (runId, event) => {
    const active =
      host.active.get(runId) ||
      [...host.active.values()].find((entry) => entry.call.runId === runId);
    if (!active) throw new Error(`No active fake host run for ${runId}`);
    active.call.events.push(event);
    active.onEvent(event);
    return true;
  };

  host.runPrompt = (opts = {}) => {
    callCounter += 1;
    const call = {
      id: `call_${callCounter}`,
      sessionId: opts.sessionId ?? null,
      directory: opts.directory ?? null,
      prompt: String(opts.prompt ?? ''),
      model: opts.model ?? null,
      attachments: Array.isArray(opts.attachments) ? opts.attachments : [],
      system: opts.system ?? null,
      runId: opts.runId ?? null,
      behaviorType: null,
      events: [],
      aborted: false,
      stopped: false,
    };
    host.calls.push(call);

    const queued = host.behaviors.length ? host.behaviors.shift() : host.defaultBehavior;
    const spec = typeof queued === 'string' ? { type: queued } : queued || { type: 'success' };
    call.behaviorType = spec.type;

    const key = call.runId || call.id;
    const active = {
      key,
      runId: call.runId,
      sessionId: call.sessionId,
      call,
      childPid: null,
      onEvent: typeof opts.onEvent === 'function' ? opts.onEvent : () => {},
      abort: null,
    };
    host.active.set(key, active);
    const signal = opts.signal;

    return new Promise((resolve, reject) => {
      let settled = false;
      let abortListener = null;

      const cleanup = () => {
        if (host.active.get(key) === active) host.active.delete(key);
        if (signal && abortListener && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', abortListener);
        }
      };
      const finishResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const markAborted = (reason) => {
        call.aborted = true;
        active.aborted = true;
        finishReject(abortError(reason || 'Run aborted'));
      };
      abortListener = () => markAborted(spec.abortMessage || 'Run aborted');
      active.abort = (reason) => {
        call.stopped = true;
        markAborted(reason || 'Run stopped');
      };

      if (signal) {
        if (signal.aborted) {
          abortListener();
          return;
        }
        signal.addEventListener('abort', abortListener, { once: true });
      }

      const emit = (event) => {
        if (settled) return;
        call.events.push(event);
        try {
          active.onEvent(event);
        } catch {
          // orchestrator event handling is best-effort
        }
      };

      const run = async () => {
        const delayMs = Number.isFinite(spec.delayMs) ? spec.delayMs : 2;
        const wait = async (ms) => {
          if (settled) throw abortError();
          await sleep(ms);
          if (settled || (signal && signal.aborted)) throw abortError();
        };

        if (spec.type === 'failure') {
          for (const event of Array.isArray(spec.events) ? spec.events : []) {
            await wait(delayMs);
            if (settled) return;
            emit(event);
          }
          const error = new Error(spec.message || 'Fake engine failure');
          error.code = spec.code || ERROR_CODES.ENGINE_ERROR;
          if (spec.details !== undefined) error.details = spec.details;
          finishReject(error);
          return;
        }

        if (spec.type === 'errorReturn') {
          for (const event of Array.isArray(spec.events) ? spec.events : []) {
            await wait(delayMs);
            if (settled) return;
            emit(event);
          }
          finishResolve({
            sessionId: call.sessionId,
            text: spec.text || '',
            parts: [],
            errors: spec.errors || [
              { message: spec.message || 'Fake engine error', code: spec.code || ERROR_CODES.ENGINE_ERROR },
            ],
            usage: spec.usage ?? null,
          });
          return;
        }

        if (spec.type === 'hang' || spec.type === 'controlled') {
          if (spec.spawnChild) {
            const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
              detached: true,
              stdio: 'ignore',
            });
            child.unref();
            const pid = child.pid;
            call.childPid = pid;
            active.childPid = pid;
            host.spawnedPids.push(pid);
            host.children.set(pid, child);
            child.on('exit', () => {
              if (host.children.get(pid) === child) host.children.delete(pid);
            });
          }
          if (Array.isArray(spec.initialEvents) && spec.initialEvents.length) {
            await wait(spec.initialDelayMs ?? delayMs);
            if (settled) return;
            for (const event of spec.initialEvents) emit(event);
          }
          if (Array.isArray(spec.laterEvents) && spec.laterEvents.length) {
            for (const step of spec.laterEvents) {
              await wait(step.delayMs ?? 20);
              if (settled) return;
              if (step.event) emit(step.event);
            }
          }
          // Stay pending until the signal aborts or stopRun/emergencyKill cancels.
          return;
        }

        // Default: success behavior.
        const events = Array.isArray(spec.events) ? spec.events : DEFAULT_SUCCESS_EVENTS;
        for (const event of events) {
          await wait(delayMs);
          if (settled) return;
          emit(event);
        }
        if (Number.isFinite(spec.finalDelayMs) && spec.finalDelayMs > 0) {
          await wait(spec.finalDelayMs);
        }
        if (settled) return;
        const text = typeof spec.text === 'string' ? spec.text : DEFAULT_SUCCESS_TEXT;
        const usage =
          spec.usage === undefined ? { cost: 0.002, tokens: { input: 120, output: 24 } } : spec.usage;
        finishResolve({
          sessionId: call.sessionId,
          text,
          message: { id: `msg_fake_${call.id}`, role: 'assistant', sessionId: call.sessionId, text },
          parts: [{ type: 'text', text }],
          usage,
          ...(spec.diff !== undefined && spec.diff !== null ? { diff: spec.diff } : {}),
          ...(spec.rawDiff ? { rawDiff: spec.rawDiff } : {}),
          ...(spec.errors ? { errors: spec.errors } : {}),
        });
      };

      run().catch((error) => {
        if (error?.name === 'AbortError' || call.aborted || settled) return;
        finishReject(error);
      });
    });
  };

  host.stopRun = async ({ sessionId = null, runId = null } = {}) => {
    host.stopRunCalls.push({ sessionId, runId });
    for (const active of host.active.values()) {
      if ((runId && active.runId === runId) || (sessionId && active.sessionId === sessionId)) {
        active.call.stopped = true;
        active.abort('stopped_by_host');
        return { stopped: true, sessionId: active.sessionId ?? sessionId ?? null };
      }
    }
    return { stopped: true, sessionId: sessionId ?? null };
  };

  host.emergencyKill = async () => {
    host.emergencyKillCalls += 1;
    const activeList = [...host.active.values()];
    const runIds = activeList.map((entry) => entry.call.runId).filter(Boolean);
    const sessionIds = [...new Set(activeList.map((entry) => entry.sessionId).filter(Boolean))];
    let orphansCleaned = 0;
    for (const pid of [...host.children.keys()]) {
      if (killProcessGroup(pid)) orphansCleaned += 1;
      host.children.delete(pid);
    }
    const result = { killed: true, runIds, sessionIds, orphansCleaned };
    host.emergencyKillResult = result;
    return result;
  };

  host.dispose = async () => {
    host.disposed = true;
    host.disposeCalls += 1;
    host.forceCleanup();
    return { disposed: true };
  };

  host.forceCleanup = () => {
    for (const active of [...host.active.values()]) {
      try {
        active.call.stopped = true;
        active.abort('test_cleanup');
      } catch {
        // ignore
      }
    }
    for (const pid of [...host.children.keys()]) {
      try {
        killProcessGroup(pid);
      } catch {
        // ignore
      }
      host.children.delete(pid);
    }
  };

  return host;
}

// ---------------------------------------------------------------------------
// Shared Git project fixture
// ---------------------------------------------------------------------------

function createLinkedRepo(res, overrides = {}) {
  const repo = initTempGitRepo({
    files: {
      'package.json': `${JSON.stringify(
        {
          name: 'hierarchy-e2e-fixture',
          version: '1.0.0',
          type: 'module',
          scripts: { test: 'node --test' },
          dependencies: { express: '^4.19.0' },
        },
        null,
        2,
      )}\n`,
      'README.md': '# Fixture App\n\nA tiny sample project used by integration tests.\n',
      'src/app.js': 'export function bootstrap() {\n  return "ready";\n}\n',
      'src/new.js': 'export function newEntry() {\n  return true;\n}\n',
      'server/index.js': 'export function startServer() {\n  return { ok: true };\n}\n',
      'server/api.js': 'export function apiHandler() {\n  return { ok: true };\n}\n',
      ...(overrides.files || {}),
    },
  });
  res.trackDir(repo.path);
  return repo;
}

async function linkProject(baseUrl, repo, name = 'Linked Fixture') {
  const response = await api(baseUrl, '/api/v1/projects', {
    method: 'POST',
    body: { mode: 'link', path: repo.path, name },
  });
  assert.equal(response.status, 201, response.text);
  assert.equal(response.json.ok, true);
  return response.json.project;
}

// ---------------------------------------------------------------------------
// 1) HTTP + static + SSE smoke and filtering
// ---------------------------------------------------------------------------

describe('HTTP, static assets and SSE contract', () => {
  test('health, bootstrap, static frame, structured errors and traversal guards', { timeout: TEST_TIMEOUT_MS }, async () => {
    const res = newResources();
    try {
      const { baseUrl, host } = await startTestApp(res);

      const health = await api(baseUrl, '/api/v1/health');
      assert.equal(health.status, 200);
      assert.equal(health.json.ok, true);
      assert.equal(health.json.status, 'ok');
      assert.match(health.json.version, /^\d+\.\d+\.\d+$/);
      assert.equal(typeof health.json.uptimeSec, 'number');
      assert.ok(Number.isFinite(Date.parse(health.json.timestamp)));
      assert.equal(health.json.engine.ok, true);
      assert.equal(health.json.engine.mode, 'injected');
      assert.equal(health.json.engine.initialized, true);

      const bootstrap = await api(baseUrl, '/api/v1/bootstrap');
      assert.equal(bootstrap.status, 200);
      assert.equal(bootstrap.json.ok, true);
      assert.ok(bootstrap.json.activeProject && bootstrap.json.activeProject.id);
      assert.ok(bootstrap.json.quota);
      assert.equal(bootstrap.json.quota.totalRuns, 0);
      assert.equal(bootstrap.json.quota.quotaSavedPct, 100);
      assert.equal(bootstrap.json.mode, 'monitor');
      assert.equal(bootstrap.json.autoDream?.engine, 'local-git-zero-llm');
      assert.ok(bootstrap.json.memory);
      assert.ok(Array.isArray(bootstrap.json.memory.files));
      assert.ok(bootstrap.json.memory.files.some((file) => file.path === 'MEMORY.md'));
      assert.ok(bootstrap.json.health && bootstrap.json.health.ok === true);

      const index = await api(baseUrl, '/');
      assert.equal(index.status, 200);
      assert.match(index.headers.get('content-type') || '', /text\/html/);
      assert.ok(index.text.includes('data-slot="monitor-stage"'), 'index missing monitor stage');
      assert.ok(index.text.includes('/styles/ui_tokens.css'), 'index missing ui tokens link');
      assert.ok(index.text.includes('/styles/frame.css'), 'index missing frame css link');
      assert.ok(index.text.includes('/app.js'), 'index missing app.js script');

      for (const [assetPath, contentType] of [
        ['/styles/ui_tokens.css', /text\/css/],
        ['/styles/frame.css', /text\/css/],
        ['/app.js', /javascript/],
        ['/components/state.js', /javascript/],
      ]) {
        const asset = await api(baseUrl, assetPath);
        assert.equal(asset.status, 200, `${assetPath}: ${asset.text.slice(0, 120)}`);
        assert.match(asset.headers.get('content-type') || '', contentType, assetPath);
        assert.ok(asset.text.length > 0, `${assetPath} empty`);
      }

      const missingApi = await api(baseUrl, '/api/v1/does-not-exist');
      assert.equal(missingApi.status, 404);
      assert.equal(missingApi.json.ok, false);
      assert.equal(missingApi.json.error.code, ERROR_CODES.NOT_FOUND);
      assert.equal(typeof missingApi.json.error.message, 'string');
      assert.ok(missingApi.json.error.message.length > 0);

      const missingApiUnderApi = await api(baseUrl, '/api/unknown/route');
      assert.equal(missingApiUnderApi.status, 404);
      assert.equal(missingApiUnderApi.json.error.code, ERROR_CODES.NOT_FOUND);

      const badJson = await api(baseUrl, '/api/v1/route/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        rawBody: '{"prompt": "broken"',
      });
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json.ok, false);
      assert.equal(badJson.json.error.code, ERROR_CODES.BAD_REQUEST);
      assert.match(badJson.json.error.message, /Invalid JSON/i);

      const traversal = await api(baseUrl, '/styles/%2e%2e%2fserver%2findex.js');
      assert.ok([400, 404].includes(traversal.status), `expected 400/404, got ${traversal.status}`);
      assert.ok(!traversal.text.includes('createServerApp'), 'traversal leaked server source');

      const blockedStatic = await api(baseUrl, '/server/index.js');
      assert.equal(blockedStatic.status, 404);
      assert.ok(!blockedStatic.text.includes('createServerApp'));

      // Fake host untouched by smoke reads.
      assert.equal(host.calls.length, 0);
    } finally {
      await res.cleanup();
    }
  });
});

describe('Project lifecycle with temporary Git repositories', () => {
  test('link, create, switch, worktree, memory init and validation errors', { timeout: TEST_TIMEOUT_MS }, async () => {
    const res = newResources();
    try {
      const repo = createLinkedRepo(res);
      const { baseUrl, home } = await startTestApp(res);

      const initial = await api(baseUrl, '/api/v1/projects');
      assert.equal(initial.status, 200);
      assert.equal(initial.json.ok, true);
      const defaultProject = initial.json.projects.find((project) => project.id === initial.json.activeProjectId);
      assert.ok(defaultProject, 'boot should ensure a default project');

      const linkResponse = await api(baseUrl, '/api/v1/projects', {
        method: 'POST',
        body: { mode: 'link', path: repo.path, name: 'Linked Fixture' },
      });
      assert.equal(linkResponse.status, 201, linkResponse.text);
      assert.equal(linkResponse.json.ok, true);
      const linked = linkResponse.json.project;
      assert.equal(linked.name, 'Linked Fixture');
      assert.equal(linked.isGit, true);
      assert.equal(linked.path, fs.realpathSync(repo.path));
      assert.equal(linkResponse.json.activeProjectId, linked.id);
      assert.ok(linkResponse.json.projects.some((project) => project.id === linked.id));

      const activeLinked = await api(baseUrl, '/api/v1/projects/active');
      assert.equal(activeLinked.status, 200);
      assert.equal(activeLinked.json.project.id, linked.id);

      const list = await api(baseUrl, '/api/v1/projects');
      assert.equal(list.status, 200);
      assert.equal(list.json.activeProjectId, linked.id);
      assert.ok(list.json.projects.some((project) => project.id === defaultProject.id));
      assert.ok(list.json.projects.some((project) => project.id === linked.id));

      // Duplicate link reuses the same registered project.
      const relink = await api(baseUrl, '/api/v1/projects', {
        method: 'POST',
        body: { mode: 'link', path: repo.path, name: 'Linked Fixture' },
      });
      assert.equal(relink.status, 201, relink.text);
      assert.equal(relink.json.project.id, linked.id);
      assert.equal(relink.json.projects.length, linkResponse.json.projects.length);

      // Memory repo exists as a real Git repository with starter files.
      const memoryDir = hierarchyPaths.memoryDir(linked.id, home);
      assert.equal(fs.existsSync(path.join(memoryDir, '.git')), true);
      assert.equal(fs.existsSync(path.join(memoryDir, 'MEMORY.md')), true);
      assert.equal(fs.existsSync(path.join(memoryDir, 'CODEBASE_MAP.md')), true);
      assert.equal(runGit(memoryDir, ['rev-parse', '--is-inside-work-tree']), 'true');
      assert.ok(runGit(memoryDir, ['log', '--oneline']).length > 0);

      // Create a new workspace project; starts PROJECT.md and activates it.
      const createResponse = await api(baseUrl, '/api/v1/projects', {
        method: 'POST',
        body: { mode: 'create', name: 'created-ws' },
      });
      assert.equal(createResponse.status, 201, createResponse.text);
      const created = createResponse.json.project;
      assert.equal(created.name, 'created-ws');
      assert.equal(fs.existsSync(created.path), true);
      assert.equal(path.basename(created.path), 'created-ws');
      assert.ok(created.path.includes(`${path.sep}workspaces${path.sep}`));
      const projectMd = fs.readFileSync(path.join(created.path, 'PROJECT.md'), 'utf8');
      assert.ok(projectMd.includes('# created-ws'));
      assert.equal(createResponse.json.activeProjectId, created.id);
      const activeAfterCreate = await api(baseUrl, '/api/v1/projects/active');
      assert.equal(activeAfterCreate.json.project.id, created.id);

      // Switch back to linked project.
      const switchResponse = await api(baseUrl, '/api/v1/projects/switch', {
        method: 'POST',
        body: { projectId: linked.id },
      });
      assert.equal(switchResponse.status, 200, switchResponse.text);
      assert.equal(switchResponse.json.ok, true);
      assert.equal(switchResponse.json.project.id, linked.id);
      assert.equal(switchResponse.json.activeProjectId, linked.id);

      // Worktree copies the repo contents into home/worktrees.
      const worktreeResponse = await api(baseUrl, '/api/v1/projects/worktree', {
        method: 'POST',
        body: { name: 'feature-a' },
      });
      assert.equal(worktreeResponse.status, 201, worktreeResponse.text);
      const worktree = worktreeResponse.json.worktree;
      assert.equal(worktree.name, 'feature-a');
      assert.equal(worktree.projectId, linked.id);
      assert.equal(worktree.sourcePath, linked.path);
      assert.equal(fs.existsSync(worktree.path), true);
      assert.notEqual(worktree.path, linked.path);
      assert.ok(worktree.path.includes(`${path.sep}worktrees${path.sep}`));
      assert.equal(
        fs.readFileSync(path.join(worktree.path, 'package.json'), 'utf8'),
        fs.readFileSync(path.join(repo.path, 'package.json'), 'utf8'),
      );
      assert.equal(fs.existsSync(path.join(worktree.path, 'src', 'app.js')), true);
      assert.equal(typeof worktree.copyMethod, 'string');
      assert.ok(Number.isFinite(Date.parse(worktree.createdAt)));

      const duplicateWorktree = await api(baseUrl, '/api/v1/projects/worktree', {
        method: 'POST',
        body: { name: 'feature-a' },
      });
      assert.equal(duplicateWorktree.status, 409);
      assert.equal(duplicateWorktree.json.ok, false);
      assert.equal(duplicateWorktree.json.error.code, ERROR_CODES.CONFLICT);

      // Validation errors.
      const missingPath = await api(baseUrl, '/api/v1/projects', {
        method: 'POST',
        body: { mode: 'link', path: path.join(repo.path, 'no-such-dir') },
      });
      assert.equal(missingPath.status, 404);
      assert.equal(missingPath.json.ok, false);
      assert.equal(missingPath.json.error.code, ERROR_CODES.NOT_FOUND);

      const filePath = path.join(repo.path, 'README.md');
      const notDirectory = await api(baseUrl, '/api/v1/projects', {
        method: 'POST',
        body: { mode: 'link', path: filePath },
      });
      assert.equal(notDirectory.status, 400);
      assert.equal(notDirectory.json.ok, false);
      assert.equal(notDirectory.json.error.code, ERROR_CODES.BAD_REQUEST);

      const unknownSwitch = await api(baseUrl, '/api/v1/projects/switch', {
        method: 'POST',
        body: { projectId: 'proj_missing_123' },
      });
      assert.equal(unknownSwitch.status, 404);
      assert.equal(unknownSwitch.json.error.code, ERROR_CODES.NOT_FOUND);

      const badMode = await api(baseUrl, '/api/v1/projects', {
        method: 'POST',
        body: { mode: 'attach', name: 'bad' },
      });
      assert.equal(badMode.status, 400);
      assert.equal(badMode.json.error.code, ERROR_CODES.BAD_REQUEST);

      const unknownWorktreeProject = await api(baseUrl, '/api/v1/projects/worktree', {
        method: 'POST',
        body: { projectId: 'proj_missing_123', name: 'wt-x' },
      });
      assert.equal(unknownWorktreeProject.status, 404);
      assert.equal(unknownWorktreeProject.json.error.code, ERROR_CODES.NOT_FOUND);
    } finally {
      await res.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 3) Route preview + telemetry non-mutation
// ---------------------------------------------------------------------------

describe('Route preview and telemetry contracts', () => {
  test('table of routing cases validates decisions without recording telemetry', { timeout: TEST_TIMEOUT_MS }, async () => {
    const res = newResources();
    try {
      const { baseUrl } = await startTestApp(res);
      const cases = [
        {
          name: 'ember trivial closure',
          body: { prompt: 'What is a closure?' },
          expect: {
            tier: TIERS.TIER1A,
            category: 'trivial',
            targetModel: MODELS.EMBER,
            requiresApproval: false,
            override: null,
          },
        },
        {
          name: 'ember multimodal attachment',
          body: {
            prompt: 'Fix the broken layout shown here',
            attachments: [{ name: 'screenshot.png', mime: 'image/png', size: 1024 }],
          },
          expect: {
            tier: TIERS.TIER1A,
            category: 'multimodal',
            targetModel: MODELS.EMBER,
            requiresApproval: false,
            override: null,
            attachments: { count: 1, kinds: ['image'], multimodal: true },
          },
        },
        {
          name: 'ember mechanical typo',
          body: { prompt: 'fix typo in README' },
          expect: {
            tier: TIERS.TIER1A,
            category: 'mechanical',
            targetModel: MODELS.EMBER,
            requiresApproval: false,
            override: null,
          },
        },
        {
          name: 'deepseek cross-package rename',
          body: { prompt: 'Rename the symbol across all packages' },
          expect: {
            tier: TIERS.TIER1B,
            category: 'deep_reasoning',
            targetModel: MODELS.DEEPSEEK,
            requiresApproval: false,
            override: null,
          },
        },
        {
          name: 'deepseek race condition',
          body: { prompt: 'Fix the race condition in src/worker.js queue handling' },
          expect: {
            tier: TIERS.TIER1B,
            category: 'deep_reasoning',
            targetModel: MODELS.DEEPSEEK,
            requiresApproval: false,
            override: null,
          },
        },
        {
          name: 'ember brainstorm',
          body: { prompt: 'Brainstorm product names for a note taking app' },
          expect: {
            tier: TIERS.TIER1A,
            category: 'creative_direction',
            targetModel: MODELS.EMBER,
            requiresApproval: false,
            override: null,
          },
        },
        {
          name: 'oracle tier2 escalation',
          body: { prompt: '@oracle polish this interface' },
          expect: {
            tier: TIERS.TIER2,
            category: 'manual_override',
            targetModel: MODELS.ANTIGRAVITY_HELIUM_HIGH,
            requiresApproval: true,
            override: 'oracle',
          },
          extra(route) {
            assert.equal(route.quotaGuard.allowed, true);
            assert.equal(route.execution.providerID, 'antigravity');
            assert.equal(route.execution.modelID, 'helium-high');
          },
        },
        {
          name: 'flagship ui tier2 approval',
          body: { prompt: 'Build a greenfield flagship UI with premium motion polish' },
          expect: {
            tier: TIERS.TIER2,
            category: 'flagship_ui',
            targetModel: MODELS.ANTIGRAVITY_GEMINI_NEON,
            requiresApproval: true,
            override: null,
          },
          extra(route) {
            assert.equal(route.quotaGuard.allowed, true);
            assert.ok(String(route.matchedRule || '').startsWith('flagship_ui.'));
          },
        },
      ];

      for (const row of cases) {
        const response = await api(baseUrl, '/api/v1/route/preview', {
          method: 'POST',
          body: row.body,
        });
        assert.equal(response.status, 200, `${row.name}: ${response.text}`);
        assert.equal(response.json.ok, true, row.name);
        const route = response.json.route;
        assert.equal(route.tier, row.expect.tier, `${row.name} tier`);
        assert.equal(route.category, row.expect.category, `${row.name} category`);
        assert.equal(route.targetModel, row.expect.targetModel, `${row.name} model`);
        assert.equal(route.requiresApproval, row.expect.requiresApproval, `${row.name} approval`);
        assert.equal(route.override, row.expect.override, `${row.name} override`);
        assert.notEqual(route.targetModel, MODELS.ANTIGRAVITY_FORBIDDEN, `${row.name} forbidden model`);
        assert.equal(typeof route.reason, 'string');
        assert.ok(route.reason.length > 0);
        if (row.expect.attachments) {
          assert.deepEqual(route.attachments, row.expect.attachments, `${row.name} attachments`);
        }
        if (row.extra) row.extra(route);
        const validation = validateRouteDecision(route);
        assert.equal(validation.valid, true, `${row.name}: ${validation.errors.join('; ')}`);
      }

      const quota = await api(baseUrl, '/api/v1/quota');
      assert.equal(quota.status, 200);
      assert.equal(quota.json.ok, true);
      assert.equal(quota.json.telemetry.totalRuns, 0);
      assert.equal(quota.json.telemetry.zeroAntigravityRuns, 0);
      assert.equal(quota.json.telemetry.antigravityRuns, 0);
      assert.equal(quota.json.telemetry.quotaSavedPct, 100);
      assert.equal(quota.json.telemetry.updatedAt, null);
      assert.deepEqual(quota.json.telemetry.byModel, {});

      const telemetry = await api(baseUrl, '/api/v1/telemetry');
      assert.equal(telemetry.status, 200);
      assert.deepEqual(telemetry.json.telemetry, quota.json.telemetry);

      for (const [label, body] of [
        ['invalid named override', { prompt: 'anything', override: 'bogus' }],
        ['invalid at override', { prompt: 'anything', override: '@nope' }],
        ['missing prompt', { prompt: '   ' }],
        ['non-array attachments', { prompt: 'fix typo in README', attachments: 'nope' }],
      ]) {
        const response = await api(baseUrl, '/api/v1/route/preview', {
          method: 'POST',
          body,
        });
        assert.equal(response.status, 400, `${label}: ${response.text}`);
        assert.equal(response.json.ok, false, label);
        assert.equal(response.json.error.code, ERROR_CODES.BAD_REQUEST, label);
        assert.ok(response.json.error.message.length > 0, label);
      }
    } finally {
      await res.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 8) Memory API, redaction, rejection, traversal and concurrent merges
// ---------------------------------------------------------------------------

describe('Memory API and concurrent base-SHA merges', () => {
  test('summary, pinned lessons, redaction, rejection, traversal guard and concurrent merge/conflict', { timeout: TEST_TIMEOUT_MS }, async () => {
    const res = newResources();
    try {
      const repo = createLinkedRepo(res);
      const { baseUrl, home } = await startTestApp(res);
      const linked = await linkProject(baseUrl, repo);
      const memoryDir = hierarchyPaths.memoryDir(linked.id, home);

      const summary = await api(baseUrl, `/api/v1/memory?projectId=${encodeURIComponent(linked.id)}`);
      assert.equal(summary.status, 200, summary.text);
      assert.equal(summary.json.ok, true);
      assert.equal(summary.json.projectId, linked.id);
      assert.ok(summary.json.memoryMd.includes('# Project Memory'));
      assert.ok(summary.json.codebaseMap.includes('# Codebase Map'));
      assert.ok(Array.isArray(summary.json.files));
      assert.ok(summary.json.files.some((file) => file.path === 'MEMORY.md' && file.type === 'memory'));
      assert.ok(summary.json.files.some((file) => file.path === 'CODEBASE_MAP.md' && file.type === 'atlas'));
      assert.ok(Array.isArray(summary.json.notes));
      assert.equal(summary.json.stats.notes, 0);
      assert.equal(summary.json.stats.archived, 0);
      assert.equal(summary.json.stats.pinned, 0);
      assert.equal(summary.json.stats.totalUsed, 0);
      assert.match(summary.json.stats.baseSha, /^[0-9a-f]{40}$/);

      // Pinned preference preserves metadata and source links.
      const pinnedText = 'Always validate webhook signatures before trusting payload contents';
      const pinned = await api(baseUrl, '/api/v1/memory/lessons', {
        method: 'POST',
        body: {
          projectId: linked.id,
          note: 'preferences',
          text: pinnedText,
          pinned: true,
          sourceLinks: ['src/app.js'],
        },
      });
      assert.equal(pinned.status, 201, pinned.text);
      assert.equal(pinned.json.ok, true);
      assert.equal(pinned.json.file, 'notes/preferences.md');
      assert.equal(pinned.json.note, 'preferences');
      assert.equal(pinned.json.lesson, pinnedText);
      assert.match(pinned.json.commitSha, /^[0-9a-f]{40}$/);
      assert.equal(fs.existsSync(path.join(memoryDir, 'notes', 'preferences.md')), true);
      const pinnedDisk = fs.readFileSync(path.join(memoryDir, 'notes', 'preferences.md'), 'utf8');
      assert.ok(pinnedDisk.includes(pinnedText));
      assert.ok(pinnedDisk.includes('[pinned: true]'));
      assert.ok(pinnedDisk.includes('[source: src/app.js]'));
      const pinnedFile = await api(
        baseUrl,
        `/api/v1/memory/file?projectId=${encodeURIComponent(linked.id)}&path=notes/preferences.md`,
      );
      assert.equal(pinnedFile.status, 200, pinnedFile.text);
      assert.equal(pinnedFile.json.ok, true);
      assert.equal(pinnedFile.json.path, 'notes/preferences.md');
      assert.ok(pinnedFile.json.content.includes(pinnedText));
      assert.ok(pinnedFile.json.content.includes('[pinned: true]'));

      // Secret-bearing lesson is scrubbed before write.
      const secret = 'sk-projAbC123xYz987secret';
      const secretLesson = await api(baseUrl, '/api/v1/memory/lessons', {
        method: 'POST',
        body: {
          projectId: linked.id,
          note: 'security',
          text: `Never commit API key ${secret} into project configuration files`,
          sourceLinks: ['README.md'],
        },
      });
      assert.equal(secretLesson.status, 201, secretLesson.text);
      assert.equal(secretLesson.json.ok, true);
      const securityDisk = fs.readFileSync(path.join(memoryDir, 'notes', 'security.md'), 'utf8');
      assert.ok(securityDisk.includes('[REDACTED]'), securityDisk);
      assert.ok(!securityDisk.includes(secret), 'raw secret leaked to disk');
      const securityFile = await api(
        baseUrl,
        `/api/v1/memory/file?projectId=${encodeURIComponent(linked.id)}&path=notes/security.md`,
      );
      assert.equal(securityFile.status, 200);
      assert.ok(securityFile.json.content.includes('[REDACTED]'));
      assert.ok(!securityFile.json.content.includes(secret));

      // Do-not-save lessons are rejected before any write/commit.
      const headBeforeReject = runGit(memoryDir, ['rev-parse', 'HEAD']);
      for (const [text, expectedRule] of [
        ['Session summary: we covered routing and memory today', 'session_summary'],
        ['Serve the app at http://localhost:4317 for now', 'ephemeral_localhost'],
        ['The dev instance listens on port 51234 for debugging', 'temp_high_port'],
      ]) {
        const rejected = await api(baseUrl, '/api/v1/memory/lessons', {
          method: 'POST',
          body: { projectId: linked.id, note: 'rejected', text },
        });
        assert.ok([400, 422].includes(rejected.status), `${text}: ${rejected.status} ${rejected.text}`);
        assert.equal(rejected.json.ok, false);
        assert.equal(rejected.json.rejected, true);
        assert.ok(rejected.json.error && rejected.json.error.code === ERROR_CODES.BAD_REQUEST);
        assert.equal(rejected.json.ruleId, expectedRule, text);
      }
      assert.equal(runGit(memoryDir, ['rev-parse', 'HEAD']), headBeforeReject);
      assert.equal(fs.existsSync(path.join(memoryDir, 'notes', 'rejected.md')), false);

      // Path traversal never leaks files outside the memory repo.
      for (const badPath of [
        '../projects.json',
        '/etc/passwd',
        'notes/../../projects.json',
        '..\\projects.json',
        'swarms/x.md',
      ]) {
        const traversal = await api(
          baseUrl,
          `/api/v1/memory/file?projectId=${encodeURIComponent(linked.id)}&path=${encodeURIComponent(badPath)}`,
        );
        assert.ok([400, 404].includes(traversal.status), `${badPath}: ${traversal.status}`);
        assert.equal(traversal.json.ok, false);
        assert.equal(traversal.json.content, undefined);
        assert.ok(!traversal.text.includes('"activeProjectId"'));
        assert.ok(!traversal.text.includes('root:'));
      }

      // Concurrent lessons with the same expectedBaseSha merge without lost updates.
      const currentSummary = await api(baseUrl, `/api/v1/memory?projectId=${encodeURIComponent(linked.id)}`);
      const baseSha = currentSummary.json.stats.baseSha;
      const concurrentTexts = Array.from(
        { length: 5 },
        (_, index) => `Concurrent lesson ${index + 1} covers idempotent retry handling for worker jobs`,
      );
      const concurrentResponses = await Promise.all(
        concurrentTexts.map((text) =>
          api(baseUrl, '/api/v1/memory/lessons', {
            method: 'POST',
            body: {
              projectId: linked.id,
              note: 'concurrent',
              text,
              expectedBaseSha: baseSha,
            },
          }),
        ),
      );
      for (const [index, response] of concurrentResponses.entries()) {
        assert.equal(response.status, 201, `concurrent ${index}: ${response.text}`);
        assert.equal(response.json.ok, true);
        assert.equal(response.json.file, 'notes/concurrent.md');
        assert.match(response.json.commitSha, /^[0-9a-f]{40}$/);
      }
      const mergedSome = concurrentResponses.filter((response) => response.json.merged === true);
      assert.ok(mergedSome.length >= 1, 'expected stale base responses to report merged:true');
      for (const response of mergedSome) {
        assert.equal(response.json.rebasedFrom, baseSha);
      }
      const concurrentDisk = fs.readFileSync(path.join(memoryDir, 'notes', 'concurrent.md'), 'utf8');
      for (const text of concurrentTexts) {
        assert.ok(concurrentDisk.includes(text), `lost update: ${text}`);
      }

      // Stale/invalid expectedBaseSha returns a structured 409 and leaves the file intact.
      const headBeforeConflict = runGit(memoryDir, ['rev-parse', 'HEAD']);
      const invalidBaseSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
      const conflict = await api(baseUrl, '/api/v1/memory/lessons', {
        method: 'POST',
        body: {
          projectId: linked.id,
          note: 'concurrent',
          text: 'Stale base conflict lesson that must not overwrite concurrent lessons',
          expectedBaseSha: invalidBaseSha,
        },
      });
      assert.equal(conflict.status, 409, `${conflict.status} ${conflict.text}`);
      assert.equal(conflict.json.ok, false);
      assert.equal(conflict.json.conflict, true);
      assert.equal(conflict.json.expectedBaseSha, invalidBaseSha);
      assert.equal(conflict.json.actualHeadSha, headBeforeConflict);
      assert.equal(conflict.json.file, 'notes/concurrent.md');
      assert.equal(conflict.json.error.code, ERROR_CODES.CONFLICT);
      assert.ok(conflict.json.reason.length > 0);
      const concurrentAfterConflict = fs.readFileSync(path.join(memoryDir, 'notes', 'concurrent.md'), 'utf8');
      assert.equal(concurrentAfterConflict, concurrentDisk);
      assert.equal(runGit(memoryDir, ['rev-parse', 'HEAD']), headBeforeConflict);

      const finalSummary = await api(baseUrl, `/api/v1/memory?projectId=${encodeURIComponent(linked.id)}`);
      assert.equal(finalSummary.status, 200);
      const noteSummary = finalSummary.json.notes.find((note) => note.path === 'notes/preferences.md');
      assert.ok(noteSummary && noteSummary.pinned === true);
      assert.equal(finalSummary.json.stats.pinned >= 1, true);
      assert.ok(finalSummary.json.stats.notes >= 3);
      assert.ok(finalSummary.json.stats.baseSha !== baseSha);
    } finally {
      await res.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 9) Dreaming verifies CODEBASE_MAP.md, archives stale notes, flags contradictions
// ---------------------------------------------------------------------------

describe('Dreaming through HTTP', () => {
  test('atlas repair, stale archive, contradictions, diffs, second empty pass and clean git tree', { timeout: TEST_TIMEOUT_MS }, async () => {
    const res = newResources();
    try {
      const repo = createLinkedRepo(res);
      const clock = mutableClock('2026-06-15T12:00:00.000Z');
      const home = res.mkHome();
      const { app, baseUrl } = await startTestApp(res, { home, now: clock });
      const linked = await linkProject(baseUrl, repo);
      const memoryDir = hierarchyPaths.memoryDir(linked.id, home);

      const sse = res.trackClient(await openSse(baseUrl));
      await sse.waitFor((envelope) => envelope.type === SSE_EVENTS.HELLO, 3000, 'hello');

      // Lessons: valid dep, missing dep (unpinned), pinned missing dep with wiki-link/source.
      const expressLesson = await api(baseUrl, '/api/v1/memory/lessons', {
        method: 'POST',
        body: {
          projectId: linked.id,
          note: 'stack',
          text: 'Uses express for HTTP routing',
          sourceLinks: ['src/app.js'],
        },
      });
      assert.equal(expressLesson.status, 201, expressLesson.text);
      const lodashLesson = await api(baseUrl, '/api/v1/memory/lessons', {
        method: 'POST',
        body: {
          projectId: linked.id,
          note: 'stack',
          text: 'Uses lodash for fast map operations',
          sourceLinks: ['src/app.js'],
        },
      });
      assert.equal(lodashLesson.status, 201, lodashLesson.text);
      const pinnedLesson = await api(baseUrl, '/api/v1/memory/lessons', {
        method: 'POST',
        body: {
          projectId: linked.id,
          note: 'deps',
          text: 'Uses leftpadzqx to pad display strings [[notes/gotchas]]',
          pinned: true,
          sourceLinks: ['src/app.js'],
        },
      });
      assert.equal(pinnedLesson.status, 201, pinnedLesson.text);

      // Seed a stale map row (src/old.js is gone) and a stale unused note.
      const seededMap = [
        '# Codebase Map',
        '',
        '- App shell -> src/app.js (start) [[notes/gotchas]]',
        '- Old module -> src/old.js (legacy) [[notes/gotchas]]',
        '',
      ].join('\n');
      writeFiles(memoryDir, {
        'CODEBASE_MAP.md': seededMap,
        'notes/legacy.md':
          '# Legacy\n\n- Retired cache key migration pipeline for old clients [used: 0] [last_used: null] [created: 2026-05-01T00:00:00.000Z]\n',
      });
      const seedCommit = app.services.memoryRepo.commitAll(linked.id, 'test: seed atlas and stale note');
      assert.equal(seedCommit.committed, true);

      assert.equal(fs.existsSync(path.join(repo.path, 'src', 'new.js')), true);
      assert.equal(fs.existsSync(path.join(repo.path, 'src', 'old.js')), false);

      const dreamResponse = await api(baseUrl, '/api/v1/memory/dream', {
        method: 'POST',
        body: { projectId: linked.id },
      });
      assert.equal(dreamResponse.status, 200, dreamResponse.text);
      assert.equal(dreamResponse.json.ok, true);
      const dream = dreamResponse.json.dream;
      assert.equal(dream.projectId, linked.id);
      assert.equal(dream.trigger, 'manual');
      assert.match(dream.commitSha, /^[0-9a-f]{40}$/);
      assert.ok(dream.changes.mapUpdated === true);
      assert.ok(dream.changes.mapPathsChecked >= 2, `checked ${dream.changes.mapPathsChecked}`);
      assert.ok(dream.changes.mapPathsFixed >= 1, `fixed ${dream.changes.mapPathsFixed}`);
      assert.ok(dream.changes.archived >= 1, `archived ${dream.changes.archived}`);
      assert.ok(Array.isArray(dream.changes.contradictions));
      assert.ok(
        dream.changes.contradictions.some(
          (record) => record.kind === 'missing-dependency' && record.dependency === 'lodash',
        ),
        JSON.stringify(dream.changes.contradictions),
      );
      assert.ok(
        !dream.changes.contradictions.some(
          (record) => record.kind === 'missing-dependency' && record.dependency === 'express',
        ),
      );
      assert.ok(dream.changes.contradictions.some((record) => record.dependency === 'leftpadzqx'));
      assert.ok(String(dream.summary).startsWith('Dreaming pass:'));
      assert.ok(typeof dream.diff === 'string' && dream.diff.includes('CODEBASE_MAP.md'));
      assert.ok(dream.diff.includes('src/new.js'));
      assert.ok(Array.isArray(dream.files) && dream.files.includes('CODEBASE_MAP.md'));
      assert.ok(dream.files.includes('notes/stack.md'));

      // Map repaired on disk and readable over HTTP.
      const mapDisk = fs.readFileSync(path.join(memoryDir, 'CODEBASE_MAP.md'), 'utf8');
      assert.ok(mapDisk.includes('src/new.js'), mapDisk);
      assert.ok(mapDisk.includes('src/app.js'), mapDisk);
      assert.ok(!mapDisk.includes('src/old.js'), mapDisk);
      assert.ok(mapDisk.replace(/\n$/, '').split('\n').length <= 50);
      const mapHttp = await api(
        baseUrl,
        `/api/v1/memory/file?projectId=${encodeURIComponent(linked.id)}&path=CODEBASE_MAP.md`,
      );
      assert.equal(mapHttp.status, 200);
      assert.equal(mapHttp.json.content, mapDisk);
      assert.ok(!mapHttp.json.content.includes('src/old.js'));
      assert.ok(mapHttp.json.content.includes('src/new.js'));

      // Stale note archived; pinned note preserved with source and wiki-link.
      assert.equal(fs.existsSync(path.join(memoryDir, 'notes', 'legacy.md')), false);
      assert.equal(fs.existsSync(path.join(memoryDir, 'archive', 'legacy.md')), true);
      const archived = fs.readFileSync(path.join(memoryDir, 'archive', 'legacy.md'), 'utf8');
      assert.ok(archived.includes('Retired cache key migration pipeline'));

      const stackNote = fs.readFileSync(path.join(memoryDir, 'notes', 'stack.md'), 'utf8');
      const stackLines = stackNote.split('\n');
      const lodashLine = stackLines.find((line) => line.includes('Uses lodash'));
      assert.ok(lodashLine, stackNote);
      assert.ok(lodashLine.includes('[contradiction: missing-dependency]'), lodashLine);
      assert.ok(lodashLine.includes('[source: src/app.js]'), lodashLine);
      const expressLine = stackLines.find((line) => line.includes('Uses express'));
      assert.ok(expressLine, stackNote);
      assert.ok(!expressLine.includes('[contradiction:'), expressLine);
      assert.ok(expressLine.includes('[source: src/app.js]'));

      const depsNote = fs.readFileSync(path.join(memoryDir, 'notes', 'deps.md'), 'utf8');
      const pinnedLine = depsNote.split('\n').find((line) => line.includes('leftpadzqx'));
      assert.ok(pinnedLine, depsNote);
      assert.ok(pinnedLine.includes('[pinned: true]'), pinnedLine);
      assert.ok(pinnedLine.includes('[source: src/app.js]'), pinnedLine);
      assert.ok(pinnedLine.includes('[[notes/gotchas]]'), pinnedLine);
      assert.ok(!pinnedLine.includes('[contradiction:'), pinnedLine);

      const memorySummary = await api(baseUrl, `/api/v1/memory?projectId=${encodeURIComponent(linked.id)}`);
      assert.equal(memorySummary.status, 200);
      assert.ok(memorySummary.json.stats.archived >= 1);
      assert.ok(memorySummary.json.files.some((file) => file.path === 'archive/legacy.md' && file.type === 'archive'));
      assert.ok(memorySummary.json.stats.pinned >= 1);

      await sse.waitFor(
        (envelope) =>
          envelope.type === SSE_EVENTS.DREAM_DONE &&
          envelope.data?.projectId === linked.id &&
          envelope.data?.dream?.commitSha === dream.commitSha,
        4000,
        'dream.done manual',
      );
      await sse.waitFor(
        (envelope) =>
          envelope.type === SSE_EVENTS.MEMORY_UPDATED &&
          envelope.data?.projectId === linked.id &&
          envelope.data?.reason === 'dream' &&
          envelope.data?.commitSha === dream.commitSha,
        3000,
        'memory.updated manual dream',
      );

      const dreamsAfterFirst = await api(
        baseUrl,
        `/api/v1/memory/dreams?projectId=${encodeURIComponent(linked.id)}&limit=20`,
      );
      assert.equal(dreamsAfterFirst.status, 200);
      assert.equal(dreamsAfterFirst.json.ok, true);
      assert.ok(dreamsAfterFirst.json.dreams.length >= 1);
      assert.equal(dreamsAfterFirst.json.dreams[0].commitSha, dream.commitSha);
      assert.ok(dreamsAfterFirst.json.dreams[0].changes.mapUpdated === true);
      assert.ok(dreamsAfterFirst.json.dreams[0].diff.length > 0);

      // Second pass even with no file changes still commits and grows dream history.
      const secondDreamResponse = await api(baseUrl, '/api/v1/memory/dream', {
        method: 'POST',
        body: { projectId: linked.id, trigger: 'manual' },
      });
      assert.equal(secondDreamResponse.status, 200, secondDreamResponse.text);
      const secondDream = secondDreamResponse.json.dream;
      assert.match(secondDream.commitSha, /^[0-9a-f]{40}$/);
      assert.notEqual(secondDream.commitSha, dream.commitSha);
      assert.equal(secondDream.baseSha, dream.commitSha);
      assert.equal(secondDream.changes.mapUpdated, false);
      assert.equal(secondDream.changes.mapPathsFixed, 0);
      assert.equal(secondDream.changes.merged, 0);
      assert.equal(secondDream.changes.archived, 0);
      assert.ok(secondDream.summary.startsWith('Dreaming pass:'));

      const dreamsAfterSecond = await api(
        baseUrl,
        `/api/v1/memory/dreams?projectId=${encodeURIComponent(linked.id)}&limit=20`,
      );
      assert.equal(dreamsAfterSecond.status, 200);
      assert.ok(dreamsAfterSecond.json.dreams.length >= 2);
      assert.equal(dreamsAfterSecond.json.dreams[0].commitSha, secondDream.commitSha);
      assert.ok(dreamsAfterSecond.json.dreams.some((entry) => entry.commitSha === dream.commitSha));
      await sse.waitFor(
        (envelope) =>
          envelope.type === SSE_EVENTS.DREAM_DONE &&
          envelope.data?.dream?.commitSha === secondDream.commitSha,
        4000,
        'dream.done second',
      );

      // Memory repo git log contains dream commits and the working tree is clean.
      const subjects = runGit(memoryDir, ['log', '--format=%s']);
      const dreamSubjects = subjects
        .split('\n')
        .filter((line) => line.startsWith('dream: consolidate memory'));
      assert.ok(dreamSubjects.length >= 2, subjects);
      // Tracked files must be committed and the working tree completely clean.
      assert.equal(runGit(memoryDir, ['diff', '--name-only']), '');
      assert.equal(runGit(memoryDir, ['diff', '--cached', '--name-only']), '');
      assert.equal(runGit(memoryDir, ['status', '--porcelain']), '');
    } finally {
      await res.cleanup();
    }
  });
});

describe('Swarm emergency kill & SSE monitor contract', () => {
  test('SSE hello envelope, /api/v1/kill and graceful shutdown work cleanly', { timeout: TEST_TIMEOUT_MS }, async () => {
    const res = newResources();
    try {
      const { app, baseUrl } = await startTestApp(res);
      const sse = res.trackClient(await openSse(baseUrl));
      await sse.waitFor((envelope) => envelope.type === SSE_EVENTS.HELLO, 3000, 'hello');

      const prompts = [
        'What is a closure?',
        'fix typo in README',
        'Rename the symbol across all packages',
        'Fix the race condition in src/worker.js queue handling',
      ];
      const previewResults = await Promise.all(
        prompts.map((prompt) => api(baseUrl, '/api/v1/route/preview', { method: 'POST', body: { prompt } })),
      );
      for (const r of previewResults) {
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json.ok, true);
        assert.equal(validateRouteDecision(r.json.route).valid, true);
      }

      const kill = await api(baseUrl, '/api/v1/kill', { method: 'POST', body: {} });
      assert.equal(kill.status, 200, kill.text);
      assert.equal(kill.json.ok, true);
      assert.equal(kill.json.killed, true);
      assert.equal(kill.json.state, RUN_STATES.IDLE);

      await sse.close();
      await app.stop();
      await app.stop();
      assert.equal(app.url, null);
    } finally {
      await res.cleanup();
    }
  });
});
