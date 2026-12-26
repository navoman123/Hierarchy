/**
 * Unit + integration coverage for the Swarm runner + HTTP endpoints, extended
 * router telemetry, Git inspection/rollback, and the stdio MCP server.
 * Deterministic, offline: temp HIERARCHY_HOME, temp git repos and fake hosts.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';

import { MODELS } from '../server/contracts.js';
import { createServerApp } from '../server/index.js';
import { ProjectManager } from '../server/projects/project_manager.js';
import { MemoryRepo } from '../server/memory/memory_repo.js';
import { ScopeRouter, classifyPrompt } from '../server/router/scope_router.js';
import {
  cleanupTempDir,
  initTempGitRepo,
  makeTempDir,
  mutableClock,
  runNode,
  withTempHome,
} from './fixtures/helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_ENTRY = path.join(ROOT, 'server', 'mcp', 'hierarchy_mcp.js');
const MCP_CONFIG_SCRIPT = path.join(ROOT, 'scripts', 'print_antigravity_mcp_config.js');

const SWARM_TASKS = [
  { title: 'Fix typo in README', prompt: 'Fix typo in README' },
  { title: 'Debug race condition in worker queue', prompt: 'Debug race condition in worker queue' },
];

const EXPECTED_WORKER = {
  ember: { targetModel: MODELS.EMBER, color: 'red', usdSaved: 0.4 },
  deepseek: { targetModel: MODELS.DEEPSEEK, color: 'blue', usdSaved: 0.8 },
};

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check, { timeout = 5000, interval = 10, label = 'condition' } = {}) {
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

function withTimeout(promise, ms, label = 'promise') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function createCollector() {
  const events = [];
  function push(type, data) {
    events.push({ type, data, at: Date.now() });
  }
  function waitFor(predicate, { timeout = 4000, label = 'event' } = {}) {
    return waitUntil(() => events.find(predicate), { timeout, label });
  }
  return { events, push, waitFor };
}

function normalizeChecklist(value) {
  if (!value) return null;
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') {
    if (Array.isArray(value.items)) return value.items;
    if (Array.isArray(value.checklist)) return value.checklist;
    if (value.checklist) return normalizeChecklist(value.checklist);
  }
  return null;
}

function checklistFromEventData(data) {
  if (!data) return null;
  if (Array.isArray(data)) return data;
  if (typeof data === 'object') {
    if (Array.isArray(data.items)) return data.items;
    if (Array.isArray(data.checklist)) return data.checklist;
    if (data.checklist && typeof data.checklist === 'object') return normalizeChecklist(data.checklist);
  }
  return null;
}

function abortError(message = 'Fake host run aborted') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'ABORTED';
  return error;
}

/**
 * Small deterministic fake host for both SwarmRunner and the HTTP server.
 * Supports optional per-call queued behaviors for chat run diffs.
 */
function createFakeHost({ delayMs = 12, defaultBehavior = { type: 'success' }, trackParallel = false } = {}) {
  let sessionCounter = 0;
  let callCounter = 0;
  let activeCalls = 0;
  let maxActiveCalls = 0;

  const host = {
    sessions: [],
    calls: [],
    behaviors: [],
    defaultBehavior,
    disposed: false,
    disposeCalls: 0,
  };

  host.queue = (...items) => {
    host.behaviors.push(...items.flat());
    return host;
  };

  Object.defineProperty(host, 'activeCount', {
    get() {
      return activeCalls;
    },
  });
  Object.defineProperty(host, 'maxActiveCalls', {
    get() {
      return maxActiveCalls;
    },
  });

  host.getHealth = () => ({
    ok: true,
    mode: 'injected',
    initialized: true,
    host: 'fake',
    disposed: host.disposed,
  });

  host.createSession = async ({ directory = null, title = null } = {}) => {
    sessionCounter += 1;
    const session = { id: `ses_fake_${sessionCounter}`, directory, title };
    host.sessions.push(session);
    return { ...session };
  };

  host.dispose = async () => {
    host.disposeCalls += 1;
    host.disposed = true;
  };

  host.runPrompt = (opts = {}) => {
    callCounter += 1;
    const call = {
      id: `call_${callCounter}`,
      sessionId: opts.sessionId ?? null,
      prompt: String(opts.prompt ?? ''),
      model: opts.model ?? null,
      runId: opts.runId ?? null,
      aborted: false,
    };
    host.calls.push(call);

    const queued = host.behaviors.length ? host.behaviors.shift() : host.defaultBehavior;
    const spec = typeof queued === 'function' ? queued(opts) || {} : queued || { type: 'success' };
    const signal = opts.signal;

    activeCalls += 1;
    if (activeCalls > maxActiveCalls) maxActiveCalls = activeCalls;

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let onAbort = null;

      const cleanup = () => {
        activeCalls = Math.max(0, activeCalls - 1);
        if (timer) clearTimeout(timer);
        if (signal && onAbort && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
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
      onAbort = () => {
        call.aborted = true;
        const err = spec.abortMessage ? new Error(spec.abortMessage) : abortError();
        err.name = 'AbortError';
        err.code = 'ABORTED';
        finishReject(err);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const waitMs = Number.isFinite(spec.delayMs) ? spec.delayMs : delayMs;
      timer = setTimeout(() => {
        if (spec.type === 'failure' || spec.error) {
          const error = new Error(spec.message || String(spec.error || 'Fake engine failure'));
          error.code = spec.code || 'ENGINE_ERROR';
          finishReject(error);
          return;
        }
        const text = typeof spec.text === 'string' ? spec.text : `completed ${call.id}`;
        finishResolve({
          sessionId: call.sessionId,
          text,
          parts: [{ type: 'text', text }],
          usage: spec.usage ?? { cost: 0, tokens: { input: 10, output: 5 } },
          ...(spec.diff !== undefined && spec.diff !== null ? { diff: spec.diff } : {}),
        });
      }, waitMs);
    });
  };

  return host;
}

async function api(baseUrl, routePath, { method = 'GET', body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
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

  const notify = () => {
    for (const waiter of [...waiters]) waiter.check();
  };

  const onFrame = (raw) => {
    const lines = raw.split('\n');
    const eventLine = lines.find((line) => line.startsWith('event:'))?.slice(6).trim() ?? null;
    const dataText = lines
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!dataText) return;
    let envelope;
    try {
      envelope = JSON.parse(dataText);
    } catch {
      return;
    }
    frames.push({ raw, eventLine, envelope });
    events.push(envelope);
    notify();
  };

  const response = await fetch(url, {
    signal: controller.signal,
    headers: { Accept: 'text/event-stream' },
  });
  assert.equal(response.status, 200, `SSE connect failed: ${response.status}`);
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
                `SSE ended before ${label}. Received: ${events.map((e) => e.type).join(', ') || '(none)'}`,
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
            `Timed out waiting for ${label}. Received: ${events.map((e) => e.type).join(', ') || '(none)'}`,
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
    events,
    frames,
    waitFor,
    close,
    get ended() {
      return ended;
    },
    get streamError() {
      return streamError;
    },
  };
}

async function startTestApp({ home, host = createFakeHost(), ...options } = {}) {
  const app = await createServerApp({ home, host, autoDream: false, heartbeatMs: 0, ...options });
  await app.start({ port: 0 });
  return { app, host, home, baseUrl: app.url };
}

async function waitForRun(baseUrl, runId, predicate, { timeout = 5000, label = `run ${runId}` } = {}) {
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
      { timeout, interval: 15, label },
    );
  } catch (error) {
    throw new Error(
      `${error.message}; last run state=${last?.state} error=${JSON.stringify(last?.error)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// A. SwarmRunner unit tests
// ---------------------------------------------------------------------------

describe('SwarmRunner', () => {
  test('exports and DEFAULT_USD_SAVED contract', async () => {
    const mod = await import('../server/swarm/swarm_runner.js');
    assert.equal(typeof mod.SwarmRunner, 'function');
    assert.equal(typeof mod.createSwarmRunner, 'function');
    assert.deepEqual({ ...mod.DEFAULT_USD_SAVED }, { deepseek: 0.8, ember: 0.4 });
  });

  test('runSwarm runs tasks in parallel, routes canonical models, emits exact lifecycle and totals', async () => {
    await withTempHome(async (home) => {
      const mod = await import('../server/swarm/swarm_runner.js');
      const scopeRouter = new ScopeRouter({ home });
      const host = createFakeHost({ delayMs: 60, trackParallel: true });
      const collector = createCollector();
      const runner = await mod.createSwarmRunner({
        host,
        scopeRouter,
        broadcast: (type, data) => collector.push(type, data),
        maxConcurrency: 2,
      });

      const result = await runner.runSwarm({
        prompt: 'swarm test',
        tasks: SWARM_TASKS,
        maxConcurrency: 2,
      });

      assert.equal(result.ok, true);
      assert.equal(typeof result.swarmId, 'string');
      assert.ok(result.swarmId.length > 0);
      assert.equal(typeof result.runId, 'string');
      assert.ok(result.runId.length > 0);
      assert.equal(typeof result.summary, 'string');
      assert.ok(result.summary.length > 0);
      assert.equal(result.totalWorkers, 2);
      assert.equal(result.deepseekCount, 1);
      assert.equal(result.emberCount, 1);
      assert.equal(result.usdSaved, 1.2);
      assert.equal(result.offloadedPct, 100);
      assert.equal(typeof result.durationMs, 'number');
      assert.ok(result.durationMs >= 0);
      assert.equal(result.workers.length, 2);

      // Parallel execution with maxConcurrency >= 2.
      assert.ok(host.maxActiveCalls >= 2, `max concurrent host calls was ${host.maxActiveCalls}`);

      // Canonical model passed to host for each task.
      assert.equal(host.calls.length, 2);
      for (const call of host.calls) {
        const expectedModel = call.prompt.includes('Debug race condition')
          ? MODELS.DEEPSEEK
          : MODELS.EMBER;
        assert.equal(call.model, expectedModel, `unexpected model for prompt: ${call.prompt}`);
        assert.ok([MODELS.DEEPSEEK, MODELS.EMBER].includes(call.model));
      }

      const events = collector.events;
      assert.ok(events.length > 0);
      assert.equal(events[0].type, 'swarm.started');
      const started = events[0].data;
      assert.equal(started.swarmId, result.swarmId);
      assert.equal(started.runId, result.runId);
      assert.equal(started.prompt, 'swarm test');
      assert.equal(started.totalTasks, 2);

      const spawned = events.filter((event) => event.type === 'swarm.worker.spawned');
      const updated = events.filter((event) => event.type === 'swarm.worker.updated');
      const workerDone = events.filter((event) => event.type === 'swarm.worker.done');
      assert.equal(spawned.length, 2);
      assert.ok(updated.length >= 2);
      assert.equal(workerDone.length, 2);

      for (const spawn of spawned) {
        const data = spawn.data;
        assert.equal(data.status, 'spawning');
        assert.equal(data.swarmId, result.swarmId);
        assert.equal(typeof data.workerId, 'string');
        assert.ok(data.workerId.length > 0);
        assert.equal(typeof data.taskId, 'string');
        assert.ok(data.taskId.length > 0);
        assert.equal(typeof data.taskTitle, 'string');
        assert.ok(data.taskTitle.length > 0);
        assert.ok(['ember', 'deepseek'].includes(data.modelFamily));
        const expected = EXPECTED_WORKER[data.modelFamily];
        assert.equal(data.color, expected.color);
        assert.equal(data.targetModel, expected.targetModel);
        assert.ok([MODELS.DEEPSEEK, MODELS.EMBER].includes(data.targetModel));
        assert.notEqual(data.targetModel, MODELS.ANTIGRAVITY_FORBIDDEN);
        assert.ok(!String(data.targetModel).includes('antigravity'));
      }

      // Per-worker ordering: spawned -> updated working -> done.
      for (const spawn of spawned) {
        const matches = (event) => {
          const data = event.data || {};
          if (data.taskId && data.taskId === spawn.data.taskId) return true;
          if (data.workerId && data.workerId === spawn.data.workerId) return true;
          return false;
        };
        const spawnIndex = events.indexOf(spawn);
        const updatedEvent = events.find(
          (event) =>
            event.type === 'swarm.worker.updated' &&
            event.data?.status === 'working' &&
            matches(event),
        );
        assert.ok(updatedEvent, `missing working update for ${spawn.data.taskTitle}`);
        const doneEvent = events.find(
          (event) => event.type === 'swarm.worker.done' && matches(event),
        );
        assert.ok(doneEvent, `missing done event for ${spawn.data.taskTitle}`);
        const updatedIndex = events.indexOf(updatedEvent);
        const doneIndex = events.indexOf(doneEvent);
        assert.ok(spawnIndex < updatedIndex, 'spawned must precede updated');
        assert.ok(updatedIndex < doneIndex, 'updated must precede done');

        const doneData = doneEvent.data;
        assert.equal(doneData.status, 'done');
        assert.equal(doneData.modelFamily, spawn.data.modelFamily);
        assert.equal(doneData.color, spawn.data.color);
        assert.equal(doneData.taskId, spawn.data.taskId);
        assert.equal(typeof doneData.summary, 'string');
        assert.ok(doneData.summary.length > 0);
        assert.equal(typeof doneData.durationMs, 'number');
        assert.ok(doneData.durationMs >= 0);
        assert.equal(doneData.usdSaved, EXPECTED_WORKER[spawn.data.modelFamily].usdSaved);
      }

      // Checklist updates: pending -> running -> done and item shape.
      const checklistEvents = events.filter((event) => /checklist/.test(event.type));
      assert.ok(checklistEvents.length >= 1, 'expected checklist update events');
      const snapshots = [];
      const startedChecklist = checklistFromEventData(started);
      if (startedChecklist) snapshots.push(startedChecklist);
      for (const event of checklistEvents) {
        const items = checklistFromEventData(event.data);
        assert.ok(Array.isArray(items) && items.length === 2, `bad checklist event: ${JSON.stringify(event)}`);
        snapshots.push(items);
      }
      const statuses = new Set();
      for (const items of snapshots) {
        for (const item of items) {
          assert.equal(typeof item.id, 'string');
          assert.ok(item.id.length > 0);
          assert.equal(typeof item.title, 'string');
          assert.ok(item.title.length > 0);
          assert.ok(['ember', 'deepseek'].includes(item.modelFamily));
          assert.ok(['blue', 'red'].includes(item.color));
          assert.ok(['pending', 'running', 'done'].includes(item.status), `invalid item status ${item.status}`);
          assert.equal(item.color, EXPECTED_WORKER[item.modelFamily].color);
          statuses.add(item.status);
        }
      }
      assert.ok(statuses.has('pending'), `checklist never showed pending; saw ${[...statuses]}`);
      assert.ok(statuses.has('running'), `checklist never showed running; saw ${[...statuses]}`);
      assert.ok(statuses.has('done'), `checklist never showed done; saw ${[...statuses]}`);

      const resultChecklist = normalizeChecklist(result.checklist);
      assert.ok(Array.isArray(resultChecklist));
      assert.equal(resultChecklist.length, 2);
      for (const item of resultChecklist) {
        assert.equal(item.status, 'done');
        assert.equal(typeof item.id, 'string');
        assert.equal(typeof item.title, 'string');
        assert.ok(['ember', 'deepseek'].includes(item.modelFamily));
        assert.ok(['blue', 'red'].includes(item.color));
      }

      // Final swarm.done is last and carries the aggregate totals.
      const last = events[events.length - 1];
      assert.equal(last.type, 'swarm.done');
      const done = last.data;
      for (const field of [
        'swarmId',
        'runId',
        'summary',
        'totalWorkers',
        'deepseekCount',
        'emberCount',
        'usdSaved',
        'offloadedPct',
        'durationMs',
      ]) {
        assert.notEqual(done[field], undefined, `swarm.done missing ${field}`);
      }
      assert.equal(done.swarmId, result.swarmId);
      assert.equal(done.runId, result.runId);
      assert.equal(done.totalWorkers, 2);
      assert.equal(done.deepseekCount, 1);
      assert.equal(done.emberCount, 1);
      assert.equal(done.usdSaved, 1.2);
      assert.equal(done.offloadedPct, 100);
      assert.equal(typeof done.durationMs, 'number');
      assert.ok(done.durationMs >= 0);

      // Never Antigravity / helium-low.
      assert.ok(!JSON.stringify(events).includes('helium-low'));
      for (const event of events) {
        if (event.type === 'swarm.worker.spawned' || event.type === 'swarm.worker.done') {
          const targetModel = event.data.targetModel;
          if (targetModel !== undefined) {
            assert.ok(
              [MODELS.DEEPSEEK, MODELS.EMBER].includes(targetModel),
              'worker event must target only DeepSeek or Ember',
            );
          } else {
            assert.ok(['deepseek', 'ember'].includes(event.data.modelFamily));
          }
        }
      }

      const active = runner.getActive();
      assert.equal(active.deepseekCount, 0);
      assert.equal(active.emberCount, 0);
      assert.equal(active.workers.length, 0);
    });
  });

  test('startSwarm returns immediately; stopSwarm aborts active workers and finalizes cleanly', async () => {
    await withTempHome(async (home) => {
      const mod = await import('../server/swarm/swarm_runner.js');
      const scopeRouter = new ScopeRouter({ home });
      const host = createFakeHost({ defaultBehavior: { type: 'success', delayMs: 1500 } });
      const collector = createCollector();
      const runner = mod.createSwarmRunner({
        host,
        scopeRouter,
        broadcast: (type, data) => collector.push(type, data),
        maxConcurrency: 2,
      });

      const started = runner.startSwarm({ prompt: 'stop test', tasks: SWARM_TASKS, maxConcurrency: 2 });
      assert.equal(started.ok, true);
      assert.equal(typeof started.swarmId, 'string');
      assert.equal(typeof started.runId, 'string');
      assert.ok(started.checklist, 'startSwarm should return checklist');
      assert.ok(started.done && typeof started.done.then === 'function', 'startSwarm must return done promise');

      const spawn = await collector.waitFor((event) => event.type === 'swarm.worker.spawned', {
        timeout: 1500,
        label: 'first worker spawn',
      });
      assert.ok(spawn);

      const stopResult = await runner.stopSwarm(started.swarmId);
      assert.equal(stopResult.ok, true);
      assert.equal(stopResult.swarmId, started.swarmId);
      assert.equal(stopResult.stopped, true);
      assert.ok(Array.isArray(stopResult.stoppedWorkers));
      assert.ok(stopResult.stoppedWorkers.length >= 1);

      const done = await withTimeout(started.done, 2000, 'started.done');
      assert.equal(done.ok, true);
      assert.equal(done.swarmId, started.swarmId);
      assert.equal(done.runId, started.runId);

      await collector.waitFor((event) => event.type === 'swarm.done', {
        timeout: 1500,
        label: 'swarm.done event',
      });
      const doneIndex = collector.events.findIndex((event) => event.type === 'swarm.done');
      assert.ok(doneIndex >= 0);
      assert.equal(doneIndex, collector.events.length - 1, 'swarm.done must be the final event');

      const active = runner.getActive();
      assert.equal(active.deepseekCount, 0);
      assert.equal(active.emberCount, 0);
      assert.equal(active.workers.length, 0);

      const eventCountAfterDone = collector.events.length;
      await sleep(120);
      assert.equal(collector.events.length, eventCountAfterDone, 'no events may be emitted after swarm.done');
      assert.equal(collector.events[collector.events.length - 1].type, 'swarm.done');
      assert.equal(host.activeCount, 0, 'fake host active calls should be aborted/cleared');
    });
  });

  test('simulate emits deterministic blue/red lifecycle via onEvent alias and clears active state', async () => {
    const mod = await import('../server/swarm/swarm_runner.js');
    const collector = createCollector();
    const runner = await mod.createSwarmRunner({
      onEvent: (first, second) => {
        if (typeof first === 'string') collector.push(first, second);
        else if (first && typeof first === 'object' && typeof first.type === 'string') {
          collector.push(first.type, first.data);
        }
      },
      now: () => new Date('2026-06-15T12:00:00.000Z'),
    });

    const startedAt = Date.now();
    const returned = runner.simulate({ workers: 4, durationMs: 120 });
    if (returned && typeof returned.then === 'function') await returned;

    await collector.waitFor((event) => event.type === 'swarm.done', {
      timeout: 2500,
      label: 'simulate swarm.done',
    });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 40, `simulate completed too fast (${elapsed}ms)`);
    assert.ok(elapsed < 2500, `simulate took too long (${elapsed}ms)`);

    const events = collector.events;
    assert.equal(events[0].type, 'swarm.started');
    const spawned = events.filter((event) => event.type === 'swarm.worker.spawned');
    assert.equal(spawned.length, 4);
    const colors = new Set(spawned.map((event) => event.data?.color));
    assert.ok(colors.has('red'), 'simulate should emit ember/red workers');
    assert.ok(colors.has('blue'), 'simulate should emit deepseek/blue workers');
    const families = new Set(spawned.map((event) => event.data?.modelFamily));
    assert.ok(families.has('ember'));
    assert.ok(families.has('deepseek'));
    for (const event of spawned) {
      assert.ok([MODELS.EMBER, MODELS.DEEPSEEK].includes(event.data?.targetModel));
      assert.ok(['red', 'blue'].includes(event.data?.color));
    }
    const spawnSpread = spawned[spawned.length - 1].at - spawned[0].at;
    assert.ok(spawnSpread >= 5, `expected staggered spawns, spread was ${spawnSpread}ms`);

    const checklistEvents = events.filter((event) => /checklist/.test(event.type));
    assert.ok(checklistEvents.length >= 1, 'simulate should emit checklist updates');
    for (const event of checklistEvents) {
      const items = checklistFromEventData(event.data);
      if (items) {
        for (const item of items) {
          assert.equal(typeof item.id, 'string');
          assert.equal(typeof item.title, 'string');
          assert.ok(['red', 'blue'].includes(item.color));
          assert.ok(['pending', 'running', 'done'].includes(item.status));
        }
      }
    }

    const last = events[events.length - 1];
    assert.equal(last.type, 'swarm.done');
    assert.equal(last.data.totalWorkers, 4);
    assert.equal(last.data.deepseekCount + last.data.emberCount, 4);
    assert.equal(typeof last.data.usdSaved, 'number');
    assert.equal(last.data.offloadedPct, 100);

    const active = runner.getActive();
    assert.equal(active.deepseekCount, 0);
    assert.equal(active.emberCount, 0);
    assert.equal(active.workers.length, 0);
  });
});

// ---------------------------------------------------------------------------
// B. Extended ScopeRouter telemetry
// ---------------------------------------------------------------------------

describe('ScopeRouter telemetry extensions', () => {
  test('fresh telemetry fields, worker accounting and releaseWorker decrements', async () => {
    await withTempHome(async (home) => {
      const router = new ScopeRouter({ home, now: () => Date.parse('2026-06-15T12:00:00.000Z') });
      const fresh = router.getTelemetry();
      assert.equal(fresh.totalRuns, 0);
      assert.equal(fresh.zeroAntigravityRuns, 0);
      assert.equal(fresh.antigravityRuns, 0);
      assert.equal(fresh.quotaSavedPct, 100);
      assert.equal(fresh.updatedAt, null);
      assert.deepEqual(fresh.byModel, {});
      assert.deepEqual(fresh.byTier, { tier1a: 0, tier1b: 0, tier2: 0 });

      assert.equal(fresh.estimatedUsdSaved, 0);
      assert.equal(fresh.offloadedPct, fresh.quotaSavedPct);
      assert.equal(fresh.offloadedPct, 100);
      assert.deepEqual(fresh.activeWorkers, { deepseek: 0, ember: 0, total: 0 });
      assert.equal(fresh.baselineModel, 'antigravity/gemini-4-neon');

      let telemetry = router.recordRun(MODELS.DEEPSEEK);
      assert.equal(telemetry.totalRuns, 1);
      assert.equal(telemetry.estimatedUsdSaved, 0.8);
      assert.equal(telemetry.offloadedPct, 100);
      assert.deepEqual(telemetry.activeWorkers, { deepseek: 1, ember: 0, total: 1 });

      telemetry = router.recordRun(MODELS.EMBER);
      assert.equal(telemetry.totalRuns, 2);
      assert.equal(telemetry.estimatedUsdSaved, 1.2);
      assert.equal(telemetry.offloadedPct, 100);
      assert.deepEqual(telemetry.activeWorkers, { deepseek: 1, ember: 1, total: 2 });

      router.releaseWorker(MODELS.DEEPSEEK);
      telemetry = router.getTelemetry();
      assert.deepEqual(telemetry.activeWorkers, { deepseek: 0, ember: 1, total: 1 });

      router.releaseWorker('ember');
      telemetry = router.getTelemetry();
      assert.deepEqual(telemetry.activeWorkers, { deepseek: 0, ember: 0, total: 0 });
      // Totals and savings remain unchanged after workers finish.
      assert.equal(telemetry.totalRuns, 2);
      assert.equal(telemetry.estimatedUsdSaved, 1.2);
    });
  });

  test('token usage pricing math (tokens and inputTokens/outputTokens), rounded to 2 decimals', async () => {
    await withTempHome(async (home) => {
      const now = () => Date.parse('2026-06-15T12:00:00.000Z');
      const router = new ScopeRouter({ home, now });

      let telemetry = router.recordRun(MODELS.DEEPSEEK, {
        usage: { tokens: { input: 1_000_000, output: 1_000_000 } },
      });
      assert.equal(telemetry.estimatedUsdSaved, 18);

      router.resetTelemetry();
      telemetry = router.recordRun(MODELS.DEEPSEEK, {
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      });
      assert.equal(telemetry.estimatedUsdSaved, 18);

      router.resetTelemetry();
      telemetry = router.recordRun(MODELS.DEEPSEEK, {
        usage: { tokens: { input: 333_333, output: 111_111 } },
      });
      assert.equal(telemetry.estimatedUsdSaved, 2.67);
      assert.equal(Number.isInteger(Math.round(telemetry.estimatedUsdSaved * 100)), true);
    });
  });

  test('oracle route adds zero savings and only antigravity counters', async () => {
    await withTempHome(async (home) => {
      const router = new ScopeRouter({ home, now: () => Date.parse('2026-06-15T12:00:00.000Z') });
      const decision = router.classify('@oracle build');
      assert.equal(decision.targetModel, MODELS.ANTIGRAVITY_HELIUM_HIGH);
      const telemetry = router.recordRun(decision);
      assert.equal(telemetry.totalRuns, 1);
      assert.equal(telemetry.antigravityRuns, 1);
      assert.equal(telemetry.zeroAntigravityRuns, 0);
      assert.equal(telemetry.quotaSavedPct, 0);
      assert.equal(telemetry.offloadedPct, 0);
      assert.equal(telemetry.estimatedUsdSaved, 0);
      assert.deepEqual(telemetry.activeWorkers, { deepseek: 0, ember: 0, total: 0 });
      assert.equal(telemetry.byModel[MODELS.ANTIGRAVITY_HELIUM_HIGH].runs, 1);
      assert.equal(telemetry.byModel[MODELS.ANTIGRAVITY_HELIUM_HIGH].zeroAntigravity, 0);
    });
  });

  test('persists extended telemetry, keeps quotaSavedPct math (67%) and reloads fields', async () => {
    await withTempHome(async (home) => {
      const clock = mutableClock('2026-06-15T12:00:00.000Z');
      const now = () => clock.ms();
      const first = new ScopeRouter({ home, now });
      first.recordRun(classifyPrompt('What is a closure?')); // tier1a ember offloaded
      clock.advance(1000);
      first.recordRun(classifyPrompt('Fix a typo in the README')); // ember offloaded
      clock.advance(1000);
      first.recordRun(classifyPrompt('@oracle build this')); // antigravity
      const before = first.getTelemetry();
      assert.equal(before.totalRuns, 3);
      assert.equal(before.zeroAntigravityRuns, 2);
      assert.equal(before.antigravityRuns, 1);
      assert.equal(before.quotaSavedPct, 67);
      assert.equal(before.offloadedPct, 67);
      assert.equal(before.quotaSavedPct, before.offloadedPct);
      assert.ok(before.estimatedUsdSaved >= 0.4, `expected positive offloaded savings, got ${before.estimatedUsdSaved}`);
      assert.equal(before.baselineModel, 'antigravity/gemini-4-neon');

      const second = new ScopeRouter({ home, now });
      const after = second.getTelemetry();
      assert.equal(after.estimatedUsdSaved, before.estimatedUsdSaved);
      assert.equal(after.offloadedPct, after.quotaSavedPct);
      assert.equal(after.offloadedPct, 67);
      assert.equal(after.baselineModel, 'antigravity/gemini-4-neon');
      assert.equal(after.totalRuns, before.totalRuns);
      assert.equal(after.zeroAntigravityRuns, before.zeroAntigravityRuns);
      assert.equal(after.antigravityRuns, before.antigravityRuns);
      assert.equal(after.quotaSavedPct, before.quotaSavedPct);
      assert.equal(after.updatedAt, before.updatedAt);
      assert.deepEqual(after.byTier, before.byTier);
      assert.deepEqual(after.byModel, before.byModel);

      // A fresh home with only offloaded runs persists 100% offloaded.
      await withTempHome(async (otherHome) => {
        const r1 = new ScopeRouter({ home: otherHome, now });
        r1.recordRun(MODELS.DEEPSEEK);
        r1.recordRun(MODELS.EMBER);
        const r2 = new ScopeRouter({ home: otherHome, now });
        const persisted = r2.getTelemetry();
        assert.equal(persisted.estimatedUsdSaved, 1.2);
        assert.equal(persisted.offloadedPct, 100);
        assert.equal(persisted.offloadedPct, persisted.quotaSavedPct);
        assert.equal(persisted.baselineModel, 'antigravity/gemini-4-neon');
        assert.equal(persisted.totalRuns, 2);
        assert.equal(persisted.zeroAntigravityRuns, 2);
        assert.equal(persisted.byTier.tier1a, 1);
        assert.equal(persisted.byTier.tier1b, 1);
        assert.equal(persisted.byModel[MODELS.DEEPSEEK].runs, 1);
        assert.equal(persisted.byModel[MODELS.EMBER].runs, 1);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// C. Git inspection + rollback HTTP
// ---------------------------------------------------------------------------

const SRC_APP_ORIGINAL = 'export function bootstrap() {\n  return "ready";\n}\n';
const SRC_APP_DIFF = [
  'diff --git a/src/app.js b/src/app.js',
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -1,3 +1,3 @@',
  ' export function bootstrap() {',
  '-  return "ready";',
  '+  return "changed";',
  ' }',
  '',
].join('\n');

function rollbackFixtureFiles() {
  return {
    'PROJECT.md': '# Rollback Fixture\n',
    'README.md': '# Fixture App\n\nA tiny sample project.\n',
    'src/app.js': SRC_APP_ORIGINAL,
  };
}

async function linkRepoProject(baseUrl, repo, name = 'Rollback Fixture') {
  const response = await api(baseUrl, '/api/v1/projects', {
    method: 'POST',
    body: { mode: 'link', path: repo.path, name },
  });
  assert.equal(response.status, 201, response.text);
  assert.equal(response.json.ok, true);
  return response.json.project;
}

function seedRunWithDiff(app, projectId, diff) {
  const runId = `run_${crypto.randomUUID()}`;
  app.services.orchestrator.runs.set(runId, {
    runId,
    projectId,
    state: 'done',
    diff: { raw: diff },
  });
  return { runId, run: app.services.orchestrator.runs.get(runId) };
}

describe('Git + rollback HTTP', () => {
  test('bootstrap and GET /projects/git report clean, dirty and non-git repos', async () => {
    const res = { dirs: [], apps: [] };
    try {
      const home = makeTempDir('hierarchy-git-home-');
      res.dirs.push(home);
      const repo = initTempGitRepo({ files: rollbackFixtureFiles() });
      res.dirs.push(repo.path);
      const nonGit = makeTempDir('hierarchy-nongit-');
      res.dirs.push(nonGit);

      const { app, baseUrl } = await startTestApp({ home, host: createFakeHost() });
      res.apps.push(app);
      const project = await linkRepoProject(baseUrl, repo);

      const initialBootstrap = await api(baseUrl, '/api/v1/bootstrap');
      assert.equal(initialBootstrap.status, 200);
      assert.ok(initialBootstrap.json.git, 'bootstrap must include top-level git status');
      assert.equal(initialBootstrap.json.git.branch, 'main');
      assert.equal(initialBootstrap.json.git.dirtyCount, 0);

      const initialGit = await api(baseUrl, `/api/v1/projects/git?projectId=${encodeURIComponent(project.id)}`);
      assert.equal(initialGit.status, 200, initialGit.text);
      assert.equal(initialGit.json.ok, true);
      assert.equal(initialGit.json.isGitRepo, true);
      assert.equal(initialGit.json.branch, 'main');
      assert.equal(initialGit.json.dirtyCount, 0);
      assert.deepEqual(initialGit.json.files, []);

      // Modify tracked file + add untracked file.
      fs.writeFileSync(
        path.join(repo.path, 'src/app.js'),
        'export function bootstrap() {\n  return "modified";\n}\n',
        'utf8',
      );
      fs.writeFileSync(path.join(repo.path, 'notes.txt'), 'untracked notes\n', 'utf8');

      const dirtyGit = await api(baseUrl, `/api/v1/projects/git?projectId=${encodeURIComponent(project.id)}`);
      assert.equal(dirtyGit.status, 200, dirtyGit.text);
      assert.equal(dirtyGit.json.ok, true);
      assert.equal(dirtyGit.json.isGitRepo, true);
      assert.equal(dirtyGit.json.branch, 'main');
      assert.ok(dirtyGit.json.dirtyCount >= 1);
      assert.ok(Array.isArray(dirtyGit.json.files));
      const changed = dirtyGit.json.files.find((file) => file.path === 'src/app.js' || file.path === 'a/src/app.js' || file.path === 'b/src/app.js');
      assert.ok(changed, `git files missing src/app.js: ${JSON.stringify(dirtyGit.json.files)}`);
      assert.equal(typeof changed.status, 'string');
      assert.ok(changed.status.length > 0);
      assert.equal(typeof changed.additions, 'number');
      assert.equal(typeof changed.deletions, 'number');
      assert.ok(changed.additions >= 1, `expected additions >= 1, got ${changed.additions}`);
      assert.ok(changed.deletions >= 1, `expected deletions >= 1, got ${changed.deletions}`);

      const dirtyBootstrap = await api(baseUrl, '/api/v1/bootstrap');
      assert.equal(dirtyBootstrap.status, 200);
      assert.ok(dirtyBootstrap.json.git);
      assert.equal(dirtyBootstrap.json.git.branch, 'main');
      assert.ok(dirtyBootstrap.json.git.dirtyCount >= 1);
      assert.equal(dirtyBootstrap.json.git.dirtyCount, dirtyGit.json.dirtyCount);

      const nonGitProject = await linkRepoProject(baseUrl, { path: nonGit }, 'Non Git');
      const nonGitStatus = await api(baseUrl, `/api/v1/projects/git?projectId=${encodeURIComponent(nonGitProject.id)}`);
      assert.equal(nonGitStatus.status, 200, nonGitStatus.text);
      assert.equal(nonGitStatus.json.ok, true);
      assert.equal(nonGitStatus.json.isGitRepo, false);
      assert.equal(nonGitStatus.json.branch, null);
      assert.equal(nonGitStatus.json.dirtyCount, 0);
      assert.deepEqual(nonGitStatus.json.files, []);
    } finally {
      for (const app of res.apps) {
        try {
          await app.stop();
        } catch {
          // ignore
        }
      }
      for (const dir of res.dirs) cleanupTempDir(dir);
    }
  });

  test('rollback restores modified tracked file, preserves untracked files and rejects missing run', async () => {
    const res = { dirs: [], apps: [] };
    try {
      const home = makeTempDir('hierarchy-rollback-home-');
      res.dirs.push(home);
      const repo = initTempGitRepo({ files: rollbackFixtureFiles() });
      res.dirs.push(repo.path);

      const { app, baseUrl, host } = await startTestApp({ home, host: createFakeHost() });
      res.apps.push(app);
      const project = await linkRepoProject(baseUrl, repo);

      const { runId } = seedRunWithDiff(app, project.id, SRC_APP_DIFF);

      // Simulate the run's edit on disk and an unrelated untracked file.
      fs.writeFileSync(
        path.join(repo.path, 'src/app.js'),
        'export function bootstrap() {\n  return "changed on disk";\n}\n',
        'utf8',
      );
      fs.writeFileSync(path.join(repo.path, 'keep.txt'), 'keep me\n', 'utf8');

      const rollback = await api(baseUrl, `/api/v1/runs/${encodeURIComponent(runId)}/rollback`, {
        method: 'POST',
        body: {},
      });
      assert.equal(rollback.status, 200, rollback.text);
      assert.equal(rollback.json.ok, true);
      assert.ok(Array.isArray(rollback.json.revertedFiles));
      assert.ok(
        rollback.json.revertedFiles.includes('src/app.js'),
        `revertedFiles: ${JSON.stringify(rollback.json.revertedFiles)}`,
      );
      assert.equal(fs.readFileSync(path.join(repo.path, 'src/app.js'), 'utf8'), SRC_APP_ORIGINAL);
      assert.equal(fs.existsSync(path.join(repo.path, 'keep.txt')), true);
      assert.equal(fs.readFileSync(path.join(repo.path, 'keep.txt'), 'utf8'), 'keep me\n');

      const missing = await api(baseUrl, '/api/v1/runs/run_missing_rollback/rollback', {
        method: 'POST',
        body: {},
      });
      assert.equal(missing.status, 404);
      assert.equal(missing.json.ok, false);
    } finally {
      for (const app of res.apps) {
        try {
          await app.stop();
        } catch {
          // ignore
        }
      }
      for (const dir of res.dirs) cleanupTempDir(dir);
    }
  });

  test('rollback rejects path traversal and untracked-file targets without touching disk', async () => {
    const res = { dirs: [], apps: [], extraFiles: [] };
    try {
      const home = makeTempDir('hierarchy-rollback-security-home-');
      res.dirs.push(home);
      const repo = initTempGitRepo({ files: rollbackFixtureFiles() });
      res.dirs.push(repo.path);

      const { app, baseUrl, host } = await startTestApp({ home, host: createFakeHost() });
      res.apps.push(app);
      const project = await linkRepoProject(baseUrl, repo);

      // Path traversal via diff header.
      const outsideName = `hierarchy-outside-${crypto.randomUUID()}.txt`;
      const outsidePath = path.resolve(repo.path, '..', outsideName);
      res.extraFiles.push(outsidePath);
      fs.writeFileSync(outsidePath, 'outside sentinel\n', 'utf8');
      const traversalDiff = [
        `diff --git a/../${outsideName} b/../${outsideName}`,
        `--- a/../${outsideName}`,
        `+++ b/../${outsideName}`,
        '@@ -1 +1 @@',
        '-outside sentinel',
        '+tampered',
        '',
      ].join('\n');
      const traversalRun = seedRunWithDiff(app, project.id, traversalDiff);
      const traversalRollback = await api(
        baseUrl,
        `/api/v1/runs/${encodeURIComponent(traversalRun.runId)}/rollback`,
        { method: 'POST', body: {} },
      );
      assert.equal(traversalRollback.status, 400, traversalRollback.text);
      assert.equal(traversalRollback.json.ok, false);
      assert.equal(fs.readFileSync(outsidePath, 'utf8'), 'outside sentinel\n');

      // Untracked existing file must not be reverted/deleted.
      const victimPath = path.join(repo.path, 'victim.txt');
      fs.writeFileSync(victimPath, 'victim original\n', 'utf8');
      const victimDiff = [
        'diff --git a/victim.txt b/victim.txt',
        '--- a/victim.txt',
        '+++ b/victim.txt',
        '@@ -1 +1 @@',
        '-victim original',
        '+victim changed',
        '',
      ].join('\n');
      const victimRun = seedRunWithDiff(app, project.id, victimDiff);
      const victimRollback = await api(
        baseUrl,
        `/api/v1/runs/${encodeURIComponent(victimRun.runId)}/rollback`,
        { method: 'POST', body: {} },
      );
      assert.equal(victimRollback.status, 400, victimRollback.text);
      assert.equal(victimRollback.json.ok, false);
      assert.equal(fs.existsSync(victimPath), true);
      assert.equal(fs.readFileSync(victimPath, 'utf8'), 'victim original\n');
    } finally {
      for (const app of res.apps) {
        try {
          await app.stop();
        } catch {
          // ignore
        }
      }
      for (const file of res.extraFiles) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          // ignore
        }
      }
      for (const dir of res.dirs) cleanupTempDir(dir);
    }
  });
});

// ---------------------------------------------------------------------------
// D. Swarm HTTP endpoints + SSE ingestion
// ---------------------------------------------------------------------------

describe('Swarm HTTP endpoints', () => {
  test('active state, run SSE lifecycle, simulate and external ingest', { timeout: 15000 }, async () => {
    const home = makeTempDir('hierarchy-swarm-http-home-');
    const repo = initTempGitRepo({ files: rollbackFixtureFiles() });
    let app = null;
    let sse = null;
    try {
      const started = await startTestApp({ home, host: createFakeHost({ delayMs: 15 }) });
      app = started.app;
      const baseUrl = started.baseUrl;
      const project = await linkRepoProject(baseUrl, repo, 'Swarm HTTP Fixture');

      const initialActive = await api(baseUrl, '/api/v1/swarm/active');
      assert.equal(initialActive.status, 200, initialActive.text);
      assert.equal(initialActive.json.ok, true);
      assert.equal(initialActive.json.deepseekCount, 0);
      assert.equal(initialActive.json.emberCount, 0);
      assert.ok(Array.isArray(initialActive.json.workers));
      assert.equal(initialActive.json.workers.length, 0);
      assert.ok(normalizeChecklist(initialActive.json.checklist) !== null || initialActive.json.checklist === null);
      const initialChecklist = normalizeChecklist(initialActive.json.checklist);
      if (initialChecklist) assert.equal(initialChecklist.length, 0);

      // /swarm/run via SSE
      sse = await openSse(baseUrl);
      await sse.waitFor((event) => event.type === 'hello', 2000, 'hello');
      const runResponse = await api(baseUrl, '/api/v1/swarm/run', {
        method: 'POST',
        body: { prompt: 'swarm test', tasks: SWARM_TASKS, projectId: project.id },
      });
      assert.equal(runResponse.status, 202, runResponse.text);
      assert.equal(runResponse.json.ok, true);
      assert.equal(typeof runResponse.json.swarmId, 'string');
      assert.ok(runResponse.json.swarmId.length > 0);
      const runChecklist = normalizeChecklist(runResponse.json.checklist);
      assert.ok(Array.isArray(runChecklist));
      assert.equal(runChecklist.length, 2);

      const doneEvent = await sse.waitFor(
        (event) => event.type === 'swarm.done' && event.data?.swarmId === runResponse.json.swarmId,
        5000,
        'swarm.done SSE',
      );
      assert.equal(doneEvent.data.totalWorkers, 2);
      const swarmEvents = sse.events.filter((event) => event.data?.swarmId === runResponse.json.swarmId);
      const types = swarmEvents.map((event) => event.type);
      assert.ok(types.includes('swarm.started'), `missing swarm.started in ${types}`);
      assert.ok(types.includes('swarm.worker.spawned'), `missing swarm.worker.spawned in ${types}`);
      assert.ok(types.includes('swarm.worker.updated'), `missing swarm.worker.updated in ${types}`);
      assert.ok(types.includes('swarm.worker.done'), `missing swarm.worker.done in ${types}`);
      assert.ok(types.some((type) => /checklist/.test(type)), `missing checklist event in ${types}`);
      assert.equal(types[types.length - 1], 'swarm.done');
      const spawnedColors = new Set(
        swarmEvents
          .filter((event) => event.type === 'swarm.worker.spawned')
          .map((event) => event.data?.color),
      );
      assert.ok(spawnedColors.has('blue'), 'expected blue deepseek worker spawn');
      assert.ok(spawnedColors.has('red'), 'expected red ember worker spawn');
      for (const event of swarmEvents.filter((e) => e.type === 'swarm.worker.spawned')) {
        assert.ok([MODELS.DEEPSEEK, MODELS.EMBER].includes(event.data.targetModel));
        assert.ok(!String(event.data.targetModel).includes('antigravity'));
      }
      await sse.close();
      sse = null;

      // /swarm/simulate via SSE
      sse = await openSse(baseUrl);
      await sse.waitFor((event) => event.type === 'hello', 2000, 'hello simulate');
      const simResponse = await api(baseUrl, '/api/v1/swarm/simulate', {
        method: 'POST',
        body: { workers: 6, durationMs: 150 },
      });
      assert.equal(simResponse.status, 202, simResponse.text);
      assert.equal(simResponse.json.ok, true);
      assert.equal(typeof simResponse.json.swarmId, 'string');
      assert.equal(simResponse.json.workerCount, 6);
      const simChecklist = normalizeChecklist(simResponse.json.checklist);
      assert.ok(Array.isArray(simChecklist));
      assert.equal(simChecklist.length, 6);
      await sse.waitFor(
        (event) => event.type === 'swarm.done' && event.data?.swarmId === simResponse.json.swarmId,
        5000,
        'simulate swarm.done SSE',
      );
      await sse.close();
      sse = null;
      await waitUntil(
        async () => {
          const active = await api(baseUrl, '/api/v1/swarm/active');
          return active.json?.deepseekCount === 0 && active.json?.emberCount === 0 && active.json?.workers?.length === 0;
        },
        { timeout: 1500, label: 'simulate active cleanup' },
      );

      // /swarm/ingest single event + SSE broadcast
      sse = await openSse(baseUrl);
      await sse.waitFor((event) => event.type === 'hello', 2000, 'hello ingest');
      const spawnEvent = {
        type: 'swarm.worker.spawned',
        data: {
          swarmId: 'swarm_ext',
          workerId: 'w1',
          modelFamily: 'ember',
          color: 'red',
          targetModel: MODELS.EMBER,
          taskId: 't1',
          taskTitle: 'external',
          status: 'spawning',
        },
      };
      const ingest = await api(baseUrl, '/api/v1/swarm/ingest', {
        method: 'POST',
        body: spawnEvent,
      });
      assert.equal(ingest.status, 200, ingest.text);
      assert.equal(ingest.json.ok, true);
      assert.equal(ingest.json.ingested, 1);
      const ingestedSse = await sse.waitFor(
        (event) => event.type === 'swarm.worker.spawned' && event.data?.workerId === 'w1',
        2000,
        'ingested swarm.worker.spawned SSE',
      );
      assert.equal(ingestedSse.data.swarmId, 'swarm_ext');
      assert.equal(ingestedSse.data.color, 'red');

      const activeAfterSpawn = await api(baseUrl, '/api/v1/swarm/active');
      assert.equal(activeAfterSpawn.status, 200);
      assert.equal(activeAfterSpawn.json.ok, true);
      assert.ok(activeAfterSpawn.json.emberCount >= 1);
      assert.ok(
        activeAfterSpawn.json.workers.some(
          (worker) => worker.workerId === 'w1' || worker.id === 'w1',
        ),
        `active workers missing w1: ${JSON.stringify(activeAfterSpawn.json.workers)}`,
      );

      const doneIngest = await api(baseUrl, '/api/v1/swarm/ingest', {
        method: 'POST',
        body: {
          type: 'swarm.worker.done',
          data: {
            swarmId: 'swarm_ext',
            workerId: 'w1',
            modelFamily: 'ember',
            color: 'red',
            targetModel: MODELS.EMBER,
            taskId: 't1',
            taskTitle: 'external',
            status: 'done',
            summary: 'external done',
            durationMs: 5,
            usdSaved: 0.4,
          },
        },
      });
      assert.equal(doneIngest.status, 200, doneIngest.text);
      assert.equal(doneIngest.json.ok, true);
      const activeAfterDone = await api(baseUrl, '/api/v1/swarm/active');
      assert.equal(activeAfterDone.json.emberCount, 0);
      assert.equal(activeAfterDone.json.deepseekCount, 0);
      assert.equal(activeAfterDone.json.workers.length, 0);

      // Batch ingest.
      const batch = await api(baseUrl, '/api/v1/swarm/ingest', {
        method: 'POST',
        body: {
          events: [
            {
              type: 'swarm.worker.spawned',
              data: {
                swarmId: 'swarm_ext2',
                workerId: 'w2',
                modelFamily: 'ember',
                color: 'red',
                targetModel: MODELS.EMBER,
                taskId: 't2',
                taskTitle: 'batch ember',
                status: 'spawning',
              },
            },
            {
              type: 'swarm.worker.spawned',
              data: {
                swarmId: 'swarm_ext2',
                workerId: 'w3',
                modelFamily: 'deepseek',
                color: 'blue',
                targetModel: MODELS.DEEPSEEK,
                taskId: 't3',
                taskTitle: 'batch deepseek',
                status: 'spawning',
              },
            },
          ],
        },
      });
      assert.equal(batch.status, 200, batch.text);
      assert.equal(batch.json.ok, true);
      assert.equal(batch.json.ingested, 2);
      const activeAfterBatch = await api(baseUrl, '/api/v1/swarm/active');
      assert.ok(activeAfterBatch.json.emberCount >= 1);
      assert.ok(activeAfterBatch.json.deepseekCount >= 1);
      assert.ok(activeAfterBatch.json.workers.length >= 2);
      await sse.close();
      sse = null;
    } finally {
      if (sse) {
        try {
          await sse.close();
        } catch {
          // ignore
        }
      }
      if (app) {
        try {
          await app.stop();
        } catch {
          // ignore
        }
      }
      cleanupTempDir(repo.path);
      cleanupTempDir(home);
    }
  });
});

// ---------------------------------------------------------------------------
// E. MCP stdio server + config script
// ---------------------------------------------------------------------------

function createMcpClient({ home, env = {}, timeoutMs = 8000 }) {
  const child = spawn(process.execPath, [MCP_ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      HIERARCHY_HOME: home,
      HIERARCHY_DISABLE_AUTO_DREAM: '1',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextId = 1;
  let buffer = '';
  let stderr = '';
  let exited = false;
  let exitInfo = null;
  const pending = new Map();
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      for (const [id, waiter] of pending) {
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(`MCP server exited (code=${code}, signal=${signal}) before response id=${id}; stderr=${stderr.slice(-400)}`),
        );
      }
      pending.clear();
      resolve(exitInfo);
    });
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message && message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error) {
          waiter.reject(new Error(`MCP error id=${message.id}: ${JSON.stringify(message.error)}`));
        } else {
          waiter.resolve(message.result);
        }
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.on('error', (error) => {
    for (const [, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  });

  function sendRaw(message) {
    if (!child.stdin.writable) throw new Error('MCP stdin is not writable');
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function request(method, params = {}) {
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `MCP request timeout after ${timeoutMs}ms: ${method} (id=${id}); stderr=${stderr.slice(-600)}`,
          ),
        );
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  function notify(method, params = {}) {
    sendRaw({ jsonrpc: '2.0', method, params });
  }

  async function initialize() {
    const result = await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'hierarchy-test', version: '1.0.0' },
    });
    notify('notifications/initialized');
    return result;
  }

  async function listTools() {
    return request('tools/list', {});
  }

  async function callTool(name, args = {}) {
    return request('tools/call', { name, arguments: args });
  }

  async function close({ expectCleanExit = true } = {}) {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    const outcome = await Promise.race([
      exitPromise,
      sleep(2500).then(() => ({ timedOut: true })),
    ]);
    if (outcome && outcome.timedOut) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      await exitPromise;
      if (expectCleanExit) {
        throw new Error(`MCP server did not exit after stdin.end(); stderr=${stderr.slice(-600)}`);
      }
      return { code: null, signal: 'SIGKILL', timedOut: true, stderr };
    }
    if (expectCleanExit) {
      assert.equal(outcome.signal, null, `MCP exited with signal ${outcome.signal}; stderr=${stderr.slice(-600)}`);
      assert.equal(outcome.code, 0, `MCP exit code ${outcome.code}; stderr=${stderr.slice(-600)}`);
    }
    return { ...outcome, timedOut: false, stderr };
  }

  return {
    child,
    request,
    notify,
    initialize,
    listTools,
    callTool,
    close,
    get stderr() {
      return stderr;
    },
    get exited() {
      return exited;
    },
    get exitInfo() {
      return exitInfo;
    },
  };
}

function parseToolJson(result, toolName) {
  assert.ok(result && typeof result === 'object', `${toolName}: missing result`);
  assert.notEqual(result.isError, true, `${toolName}: tool returned isError: ${JSON.stringify(result)}`);
  assert.ok(Array.isArray(result.content) && result.content.length > 0, `${toolName}: missing content`);
  const textItem = result.content.find((item) => item && item.type === 'text' && typeof item.text === 'string');
  assert.ok(textItem, `${toolName}: missing text content item`);
  const text = textItem.text;
  assert.ok(text.length <= 1600, `${toolName}: result too large (${text.length} chars)`);
  assert.ok(
    Math.ceil(text.length / 4) <= 400,
    `${toolName}: token estimate ${Math.ceil(text.length / 4)} exceeds 400 (${text.length} chars)`,
  );
  let json;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${toolName}: result is not JSON: ${error.message}; text=${text.slice(0, 300)}`);
  }
  return { text, json };
}

async function setupMcpProject(home) {
  const repo = initTempGitRepo({
    files: {
      'PROJECT.md': '# MCP Project\n',
      'README.md': '# MCP Project\n\nFixture repo for MCP tests.\n',
      'src/app.js': 'export function app() {\n  return true;\n}\n',
    },
  });
  try {
    const projectManager = new ProjectManager({ home });
    const project = await projectManager.linkProject({ path: repo.path, name: 'MCP Project' });
    const memoryRepo = new MemoryRepo({ home, projectManager });
    memoryRepo.initProject(project.id, { projectName: project.name, projectRoot: repo.path });
    await memoryRepo.recordLesson(project.id, {
      text: 'Prefer local routing before Antigravity fallback for trivial tasks',
      note: 'routing',
    });
    await memoryRepo.recordLesson(project.id, {
      text: 'Validate every webhook signature before trusting payload data',
      note: 'security',
    });
    await memoryRepo.recordLesson(project.id, {
      text: 'Write deterministic offline tests using fake hosts',
      note: 'testing',
    });
    return { repo, project, memoryRepo, projectManager };
  } catch (error) {
    repo.cleanup();
    throw error;
  }
}

describe('MCP stdio server', () => {
  test('initialize, tools/list, dry-run tools, memory tools and clean exit', { timeout: 20000 }, async () => {
    const home = makeTempDir('hierarchy-mcp-home-');
    let repo = null;
    let client = null;
    try {
      const setup = await setupMcpProject(home);
      repo = setup.repo;
      const { project } = setup;
      client = createMcpClient({ home });

      const init = await client.initialize();
      assert.equal(typeof init.protocolVersion, 'string');
      assert.ok(init.protocolVersion.length > 0);
      assert.ok(init.capabilities && init.capabilities.tools, 'missing capabilities.tools');
      assert.ok(init.serverInfo && typeof init.serverInfo.name === 'string' && init.serverInfo.name.length > 0);

      const list = await client.listTools();
      assert.ok(list && Array.isArray(list.tools));
      const expectedTools = [
        'hierarchy_route_and_run',
        'hierarchy_delegate_deepseek',
        'hierarchy_delegate_ember',
        'hierarchy_run_swarm',
        'hierarchy_job_status',
        'hierarchy_luau_check',
        'hierarchy_studio_push_luau',
        'hierarchy_studio_capture_clip',
        'hierarchy_memory_lookup',
        'hierarchy_memory_record',
        'hierarchy_memory_dream',
        'hierarchy_flag_spec_conflict',
        'hierarchy_symbol_read',
      ];
      const toolNames = list.tools.map((tool) => tool.name);
      assert.equal(list.tools.length, 13);
      for (const name of expectedTools) {
        assert.ok(toolNames.includes(name), `tools/list missing ${name}; got ${toolNames.join(', ')}`);
      }
      for (const tool of list.tools) {
        assert.equal(typeof tool.description, 'string');
        assert.ok(tool.description.length > 0, `${tool.name} missing description`);
        assert.ok(tool.inputSchema && typeof tool.inputSchema === 'object', `${tool.name} missing inputSchema`);
      }

      // route_and_run (dry run default)
      const routeTool = parseToolJson(
        await client.callTool('hierarchy_route_and_run', { prompt: 'Fix typo in README', dryRun: true }),
        'hierarchy_route_and_run',
      );
      assert.ok(routeTool.text.length <= 1400, `route_and_run result too large (${routeTool.text.length})`);
      const routeTarget = routeTool.json.targetModel ?? routeTool.json.route?.targetModel;
      assert.ok(typeof routeTarget === 'string' && routeTarget.length > 0);
      assert.notEqual(routeTarget, MODELS.ANTIGRAVITY_FORBIDDEN);
      assert.ok(!routeTarget.includes('helium-low'));
      assert.ok(!routeTarget.includes('antigravity'));
      assert.ok([MODELS.EMBER, MODELS.DEEPSEEK].includes(routeTarget), `unexpected route target ${routeTarget}`);
      const routeFamily = routeTool.json.modelFamily ?? routeTool.json.route?.modelFamily;
      assert.ok(['ember', 'deepseek'].includes(routeFamily), `unexpected modelFamily ${routeFamily}`);

      // delegate_deepseek
      const deepTool = parseToolJson(
        await client.callTool('hierarchy_delegate_deepseek', { prompt: 'refactor auth', dryRun: true }),
        'hierarchy_delegate_deepseek',
      );
      const deepTarget = deepTool.json.targetModel ?? deepTool.json.route?.targetModel;
      const deepFamily = deepTool.json.modelFamily ?? deepTool.json.route?.modelFamily;
      const deepColor = deepTool.json.color ?? deepTool.json.route?.color;
      assert.equal(deepTarget, MODELS.DEEPSEEK);
      assert.equal(deepFamily, 'deepseek');
      assert.equal(deepColor, 'blue');

      // delegate_ember
      const emberTool = parseToolJson(
        await client.callTool('hierarchy_delegate_ember', { prompt: 'fix typo', dryRun: true }),
        'hierarchy_delegate_ember',
      );
      const emberTarget = emberTool.json.targetModel ?? emberTool.json.route?.targetModel;
      const emberFamily = emberTool.json.modelFamily ?? emberTool.json.route?.modelFamily;
      const emberColor = emberTool.json.color ?? emberTool.json.route?.color;
      assert.equal(emberTarget, MODELS.EMBER);
      assert.equal(emberFamily, 'ember');
      assert.equal(emberColor, 'red');

      // run_swarm plan (dry-run, mirror off)
      const swarmTool = parseToolJson(
        await client.callTool('hierarchy_run_swarm', {
          prompt: 'swarm plan',
          tasks: [
            { title: 'typo', prompt: 'Fix typo' },
            { title: 'race', prompt: 'Debug race condition' },
          ],
          mirror: false,
          dryRun: true,
        }),
        'hierarchy_run_swarm',
      );
      const workers = swarmTool.json.workers ?? swarmTool.json.plan?.workers;
      assert.ok(Array.isArray(workers), `run_swarm missing workers array: ${swarmTool.text}`);
      assert.ok(workers.length <= 4, `workers plan too long: ${workers.length}`);
      assert.equal(workers.length, 2);
      assert.equal(swarmTool.json.totalWorkers, 2);
      assert.equal(swarmTool.json.deepseekCount, 1);
      assert.equal(swarmTool.json.emberCount, 1);
      for (const worker of workers) {
        const workerFamily = worker.modelFamily;
        const workerTarget = worker.targetModel;
        assert.ok(['ember', 'deepseek'].includes(workerFamily));
        assert.ok([MODELS.EMBER, MODELS.DEEPSEEK].includes(workerTarget));
        assert.ok([MODELS.EMBER, MODELS.DEEPSEEK].includes(worker.targetModel));
        assert.ok(!String(workerTarget).includes('antigravity'));
      }

      // memory_lookup
      const lookup = parseToolJson(
        await client.callTool('hierarchy_memory_lookup', {
          projectId: project.id,
          query: 'routing lesson',
        }),
        'hierarchy_memory_lookup',
      );
      assert.equal(lookup.json.ok, true);
      assert.equal(typeof lookup.json.codebaseMap, 'string');
      assert.ok(Array.isArray(lookup.json.notes));
      assert.ok(
        lookup.json.notes.length >= 2 && lookup.json.notes.length <= 4,
        `notes length ${lookup.json.notes.length} outside 2..4`,
      );
      assert.ok(lookup.text.length <= 1400, `memory_lookup compactness ${lookup.text.length} > 1400`);

      // memory_record durable lesson
      const record = parseToolJson(
        await client.callTool('hierarchy_memory_record', {
          projectId: project.id,
          text: 'Always validate webhook signatures before trusting payload',
          note: 'lessons',
        }),
        'hierarchy_memory_record',
      );
      assert.equal(record.json.ok, true);

      // memory_record scrubs secrets
      const secret = 'sk-abcdef1234567890';
      const secretRecord = parseToolJson(
        await client.callTool('hierarchy_memory_record', {
          projectId: project.id,
          text: `Store provider key ${secret} in the secret manager only`,
          note: 'lessons',
        }),
        'hierarchy_memory_record',
      );
      assert.equal(secretRecord.json.ok, true);
      assert.ok(!secretRecord.text.includes(secret), 'raw secret leaked in memory_record output');
      const recordedLesson =
        typeof secretRecord.json.lesson === 'string'
          ? secretRecord.json.lesson
          : typeof secretRecord.json.text === 'string'
            ? secretRecord.json.text
            : null;
      if (recordedLesson) {
        assert.ok(recordedLesson.includes('[REDACTED]'), `lesson was not redacted: ${recordedLesson}`);
      }

      // memory_lookup sees saved note + redacted lesson
      const lookupAfter = parseToolJson(
        await client.callTool('hierarchy_memory_lookup', {
          projectId: project.id,
          query: 'webhook signatures provider key secret manager',
        }),
        'hierarchy_memory_lookup',
      );
      assert.equal(lookupAfter.json.ok, true);
      assert.ok(Array.isArray(lookupAfter.json.notes));
      const serialized = JSON.stringify(lookupAfter.json).toLowerCase();
      assert.ok(serialized.includes('webhook'), 'memory_lookup did not return saved webhook lesson');
      assert.ok(!JSON.stringify(lookupAfter.json).includes(secret), 'raw secret leaked in lookup output');
      assert.ok(serialized.includes('[redacted]'), 'redacted lesson not visible in lookup');

      // memory_dream
      const dream = parseToolJson(
        await client.callTool('hierarchy_memory_dream', { projectId: project.id }),
        'hierarchy_memory_dream',
      );
      assert.equal(dream.json.ok, true);
      const dreamId = dream.json.dreamId ?? dream.json.id ?? dream.json.dream?.id;
      const commitSha = dream.json.commitSha ?? dream.json.dream?.commitSha;
      const summary = dream.json.summary ?? dream.json.dream?.summary;
      assert.ok(typeof dreamId === 'string' && dreamId.length > 0, `missing dreamId: ${dream.text}`);
      assert.ok(typeof commitSha === 'string' && commitSha.length > 0, `missing commitSha: ${dream.text}`);
      assert.ok(typeof summary === 'string' && summary.length > 0, `missing summary: ${dream.text}`);

      const exit = await client.close({ expectCleanExit: true });
      assert.equal(exit.code, 0);
      client = null;
    } finally {
      if (client) {
        try {
          await client.close({ expectCleanExit: false });
        } catch {
          // ignore
        }
      }
      if (repo) repo.cleanup();
      cleanupTempDir(home);
    }
  });

  test('print_antigravity_mcp_config.js prints valid mcpServers.hierarchy command and args', async () => {
    await withTempHome(async (home) => {
      assert.equal(fs.existsSync(MCP_CONFIG_SCRIPT), true, `missing script: ${MCP_CONFIG_SCRIPT}`);
      const result = runNode(['scripts/print_antigravity_mcp_config.js'], {
        cwd: ROOT,
        env: { HIERARCHY_HOME: home },
      });
      assert.equal(result.status, 0, `script failed: ${result.stderr || result.stdout}`);
      let config;
      assert.doesNotThrow(() => {
        config = JSON.parse(result.stdout);
      }, `script output is not JSON: ${result.stdout}`);
      const server = config?.mcpServers?.hierarchy;
      assert.ok(server && typeof server === 'object', `missing mcpServers.hierarchy: ${result.stdout}`);
      assert.equal(typeof server.command, 'string');
      assert.ok(server.command.length > 0);
      assert.ok(Array.isArray(server.args));
      assert.ok(server.args.length >= 1);
      assert.ok(
        server.args.some((arg) => String(arg).includes('hierarchy_mcp')),
        `args should reference MCP server path: ${JSON.stringify(server.args)}`,
      );
    });
  });

  test('MCP run_swarm mirror broadcasts dry-run swarm events to live server SSE', { timeout: 15000 }, async () => {
    const mcpHome = makeTempDir('hierarchy-mcp-mirror-home-');
    const serverHome = makeTempDir('hierarchy-mcp-mirror-server-');
    let repo = null;
    let app = null;
    let sse = null;
    let client = null;
    try {
      const setup = await setupMcpProject(mcpHome);
      repo = setup.repo;
      const started = await startTestApp({ home: serverHome, host: createFakeHost() });
      app = started.app;
      const baseUrl = started.baseUrl;

      client = createMcpClient({ home: mcpHome, env: { HIERARCHY_URL: baseUrl } });
      const init = await client.initialize();
      assert.ok(init.capabilities?.tools);

      sse = await openSse(baseUrl);
      await sse.waitFor((event) => event.type === 'hello', 2000, 'hello mirror');

      const mirrorResult = parseToolJson(
        await client.callTool('hierarchy_run_swarm', {
          prompt: 'mcp mirror test',
          tasks: [
            { title: 'typo', prompt: 'Fix typo' },
            { title: 'race', prompt: 'Debug race condition' },
          ],
          mirror: true,
          hierarchyUrl: baseUrl,
          dryRun: true,
        }),
        'hierarchy_run_swarm mirror',
      );
      assert.ok(mirrorResult.json.ok === true || mirrorResult.json.totalWorkers === 2);

      const startedEvent = await sse.waitFor(
        (event) => event.type === 'swarm.started',
        2500,
        'mirrored swarm.started SSE',
      );
      assert.ok(startedEvent.data);
      const doneEvent = await sse.waitFor(
        (event) => event.type === 'swarm.done',
        2500,
        'mirrored swarm.done SSE',
      );
      assert.equal(doneEvent.data.totalWorkers, 2);
      const mirroredTypes = sse.events.map((event) => event.type);
      assert.ok(mirroredTypes.includes('swarm.worker.spawned'));
      assert.ok(mirroredTypes.includes('swarm.worker.done'));
      assert.ok(mirroredTypes.some((type) => /checklist/.test(type)));
      const mirroredSpawned = sse.events.filter((event) => event.type === 'swarm.worker.spawned');
      assert.equal(mirroredSpawned.length, 2);
      const mirroredColors = new Set(mirroredSpawned.map((event) => event.data?.color));
      assert.ok(mirroredColors.has('blue'));
      assert.ok(mirroredColors.has('red'));

      const exit = await client.close({ expectCleanExit: true });
      assert.equal(exit.code, 0);
      client = null;
      await sse.close();
      sse = null;
    } finally {
      if (sse) {
        try {
          await sse.close();
        } catch {
          // ignore
        }
      }
      if (client) {
        try {
          await client.close({ expectCleanExit: false });
        } catch {
          // ignore
        }
      }
      if (app) {
        try {
          await app.stop();
        } catch {
          // ignore
        }
      }
      if (repo) repo.cleanup();
      cleanupTempDir(mcpHome);
      cleanupTempDir(serverHome);
    }
  });
});
