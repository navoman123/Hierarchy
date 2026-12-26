/**
 * Regression coverage for stale project paths, surfaced swarm worker errors,
 * and attachment forwarding through POST /api/v1/swarm/run.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { createServerApp } from '../server/index.js';
import { OpenCodeHost } from '../server/engine/opencode_host.js';
import { ProjectManager } from '../server/projects/project_manager.js';
import { createSwarmRunner } from '../server/swarm/swarm_runner.js';
import { cleanupTempDir, makeTempDir, withTempHome } from './fixtures/helpers.js';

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

function createTestHost({ failPrompts = [], recordCalls = true } = {}) {
  let counter = 0;
  const host = {
    calls: [],
    disposed: false,
    getHealth: () => ({ ok: true, mode: 'injected', initialized: true, host: 'fake', disposed: false }),
    createSession: async ({ directory = null, title = null } = {}) => {
      counter += 1;
      return { id: `ses_test_${counter}`, directory, title };
    },
    runPrompt: (opts = {}) => {
      if (recordCalls) {
        host.calls.push({
          sessionId: opts.sessionId ?? null,
          prompt: String(opts.prompt ?? ''),
          attachments: Array.isArray(opts.attachments) ? opts.attachments : [],
        });
      }
      const prompt = String(opts.prompt ?? '');
      const shouldFail = failPrompts.some((needle) => prompt.includes(needle));
      if (shouldFail) {
        const error = new Error(`boom worker failure: ${prompt.slice(0, 40)}`);
        return Promise.reject(error);
      }
      return Promise.resolve({
        sessionId: opts.sessionId,
        text: `completed ${prompt.slice(0, 30)}`,
      });
    },
    dispose: async () => {
      host.disposed = true;
    },
  };
  return host;
}

describe('stale project paths', () => {
  test('listProjects exposes missingPath and DELETE /api/v1/projects/:id removes stale entries', async () => {
    const home = makeTempDir('hierarchy-missing-project-home-');
    let app = null;
    try {
      const host = createTestHost();
      app = await createServerApp({ home, host, autoDream: false, heartbeatMs: 0 });
      const info = await app.start({ port: 0 });
      const baseUrl = info.url;

      const created = await api(baseUrl, '/api/v1/projects', {
        method: 'POST',
        body: { mode: 'create', name: 'stale-workspace' },
      });
      assert.equal(created.status, 201, created.text);
      const project = created.json.project;
      assert.equal(fs.existsSync(project.path), true);

      fs.rmSync(project.path, { recursive: true, force: true });

      const listed = await api(baseUrl, '/api/v1/projects');
      assert.equal(listed.status, 200, listed.text);
      const stale = listed.json.projects.find((entry) => entry.id === project.id);
      assert.ok(stale, 'stale project should remain listed until removed');
      assert.equal(stale.missingPath, true);
      const healthy = listed.json.projects.find((entry) => entry.id !== project.id);
      if (healthy) assert.notEqual(healthy.missingPath, true);

      const removed = await api(baseUrl, `/api/v1/projects/${encodeURIComponent(project.id)}`, {
        method: 'DELETE',
      });
      assert.equal(removed.status, 200, removed.text);
      assert.equal(removed.json.ok, true);
      assert.equal(removed.json.removed, true);
      assert.equal(removed.json.projectId, project.id);
      assert.ok(!removed.json.projects.some((entry) => entry.id === project.id));
      assert.notEqual(removed.json.activeProjectId, project.id);

      const after = await api(baseUrl, '/api/v1/projects');
      assert.ok(!after.json.projects.some((entry) => entry.id === project.id));

      const missingDelete = await api(baseUrl, '/api/v1/projects/proj_does_not_exist', {
        method: 'DELETE',
      });
      assert.equal(missingDelete.status, 404, missingDelete.text);
      assert.equal(missingDelete.json.ok, false);
    } finally {
      if (app) await app.stop();
      cleanupTempDir(home);
    }
  });

  test('SwarmRunner fails cleanly before spawning workers when the project directory is gone', async () => {
    await withTempHome(async (home) => {
      const projectDir = makeTempDir('hierarchy-stale-repo-');
      try {
        const projectManager = new ProjectManager({ home });
        const project = await projectManager.linkProject({ path: projectDir, name: 'Stale Repo' });
        fs.rmSync(projectDir, { recursive: true, force: true });

        const host = createTestHost();
        const events = [];
        const runner = createSwarmRunner({
          host,
          projectManager,
          broadcast: (type, data) => events.push({ type, data }),
        });
        const result = await runner.runSwarm({
          prompt: 'check stale project',
          projectId: project.id,
          tasks: [{ title: 'Inspect', prompt: 'Inspect the project' }],
        });

        assert.equal(result.status, 'error');
        assert.equal(result.summary.startsWith('Swarm failed:'), true, result.summary);
        assert.ok(result.summary.includes('Project path not found'), result.summary);
        assert.equal(host.calls.length, 0, 'no workers should be spawned for a missing project path');
        assert.ok(!events.some((event) => event.type === 'swarm.worker.spawned'));
        const done = events.find((event) => event.type === 'swarm.done');
        assert.ok(done);
        assert.equal(done.data.status, 'error');
        assert.ok(done.data.summary.includes('Project path not found'));
      } finally {
        cleanupTempDir(projectDir);
      }
    });
  });
});

describe('swarm worker errors', () => {
  test('all workers failing emits swarm.done status error with concrete worker error details', async () => {
    await withTempHome(async () => {
      const host = createTestHost({ failPrompts: ['AUDIT_FAIL', 'BUILD_FAIL'] });
      const events = [];
      const runner = createSwarmRunner({
        host,
        broadcast: (type, data) => events.push({ type, data }),
      });

      const logs = [];
      const originalError = console.error;
      console.error = (...args) => {
        logs.push(args.map((arg) => String(arg)).join(' '));
      };
      let result;
      try {
        result = await runner.runSwarm({
          prompt: 'all workers fail',
          tasks: [
            { title: 'Audit fail', prompt: 'AUDIT_FAIL task' },
            { title: 'Build fail', prompt: 'BUILD_FAIL task' },
          ],
        });
      } finally {
        console.error = originalError;
      }

      assert.equal(result.status, 'error');
      assert.ok(result.summary.startsWith('Swarm failed:'), result.summary);
      assert.ok(result.summary.includes('boom worker failure'), result.summary);
      assert.ok(Array.isArray(result.workerErrors));
      assert.equal(result.workerErrors.length, 2);
      for (const entry of result.workerErrors) {
        assert.ok(String(entry.error || entry.summary).includes('boom worker failure'));
      }
      assert.ok(logs.some((line) => line.includes('boom worker failure')), 'worker error must be logged');

      const workerDone = events.filter((event) => event.type === 'swarm.worker.done');
      assert.equal(workerDone.length, 2);
      for (const event of workerDone) {
        assert.equal(event.data.status, 'error');
        assert.ok(event.data.summary.includes('boom worker failure'));
      }
      const done = events.find((event) => event.type === 'swarm.done');
      assert.ok(done);
      assert.equal(done.data.status, 'error');
      assert.ok(done.data.summary.includes('boom worker failure'));
      assert.equal(Array.isArray(done.data.workerErrors), true);
      assert.equal(done.data.workerErrors.length, 2);
    });
  });

  test('partial worker errors keep status done and include error text plus workerErrors', async () => {
    await withTempHome(async () => {
      const host = createTestHost({ failPrompts: ['PARTIAL_FAIL'] });
      const events = [];
      const runner = createSwarmRunner({
        host,
        broadcast: (type, data) => events.push({ type, data }),
      });
      const originalError = console.error;
      console.error = () => {};
      let result;
      try {
        result = await runner.runSwarm({
          prompt: 'partial failure',
          tasks: [
            { title: 'Failing task', prompt: 'PARTIAL_FAIL task' },
            { title: 'Passing task', prompt: 'PASS_TASK okay' },
          ],
        });
      } finally {
        console.error = originalError;
      }

      assert.equal(result.status, 'done');
      assert.ok(result.summary.includes('1 worker error'), result.summary);
      assert.ok(result.summary.includes('boom worker failure'), result.summary);
      assert.equal(result.workerErrors.length, 1);
      const done = events.find((event) => event.type === 'swarm.done');
      assert.ok(done);
      assert.equal(done.data.status, 'done');
      assert.ok(done.data.summary.includes('boom worker failure'));
      assert.equal(done.data.workerErrors.length, 1);
      assert.equal(typeof done.data.workerErrors[0].workerId, 'string');
      assert.ok(done.data.workerErrors[0].error.includes('boom worker failure'));
    });
  });
});

describe('OpenCode storage isolation', () => {
  test('OpenCodeHost defaults its database under the Hierarchy home', () => {
    const home = makeTempDir('hierarchy-opencode-db-home-');
    try {
      const host = new OpenCodeHost({ home });
      assert.equal(host.home, home);
      assert.equal(host.dbPath, path.join(home, 'opencode.db'));
      assert.equal(typeof host.dbPath, 'string');
    } finally {
      cleanupTempDir(home);
    }
  });

  test('OpenCodeHost accepts an explicit opencodeDb override', () => {
    const home = makeTempDir('hierarchy-opencode-db-home-');
    const customDb = path.join(home, 'custom.db');
    try {
      const host = new OpenCodeHost({ home, opencodeDb: customDb });
      assert.equal(host.dbPath, customDb);
    } finally {
      cleanupTempDir(home);
    }
  });
});

describe('swarm attachments forwarding', () => {
  test('POST /api/v1/swarm/run forwards path and dataUrl attachments to host.runPrompt', async () => {
    const home = makeTempDir('hierarchy-swarm-attach-home-');
    let app = null;
    try {
      const host = createTestHost();
      app = await createServerApp({ home, host, autoDream: false, heartbeatMs: 0 });
      const info = await app.start({ port: 0 });

      const attachments = [
        { kind: 'file', path: '/tmp/hierarchy-demo.txt', name: 'hierarchy-demo.txt' },
        { kind: 'folder', path: '/tmp/hierarchy-demo-dir/', name: 'hierarchy-demo-dir' },
        {
          name: 'screenshot.png',
          mime: 'image/png',
          dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        },
      ];
      const response = await api(info.url, '/api/v1/swarm/run', {
        method: 'POST',
        body: {
          prompt: 'inspect attachments',
          tasks: [{ title: 'Inspect attachments', prompt: 'Inspect attachments' }],
          attachments,
        },
      });
      assert.equal(response.status, 202, response.text);
      assert.equal(response.json.ok, true);

      await waitUntil(() => host.calls.length === 1, { label: 'swarm worker runPrompt call' });
      assert.deepEqual(host.calls[0].attachments, attachments);

      const bad = await api(info.url, '/api/v1/swarm/run', {
        method: 'POST',
        body: { prompt: 'bad attachments', attachments: 'not-an-array' },
      });
      assert.equal(bad.status, 400, bad.text);
      assert.equal(bad.json.ok, false);
    } finally {
      if (app) await app.stop();
      cleanupTempDir(home);
    }
  });
});

describe('OpenCode Go auth fallback and key reload', () => {
  test('loadSettings falls back to legacy keys.json when settings.json lacks a provider key', async () => {
    const { loadSettings } = await import('../server/routes/settings.js');
    const home = makeTempDir('hierarchy-legacy-keys-home-');
    try {
      fs.writeFileSync(
        path.join(home, 'keys.json'),
        JSON.stringify({ OPENCODE_API_KEY: 'sk-legacy-opencode-1234' }),
        'utf8',
      );
      const settings = loadSettings(home);
      assert.equal(settings.keys.opencodeGo, 'sk-legacy-opencode-1234');
    } finally {
      cleanupTempDir(home);
    }
  });

  test('OpenCodeHost falls back from opencode-go to free opencode models on server/model errors', async () => {
    const home = makeTempDir('hierarchy-fallback-host-home-');
    try {
      const host = new OpenCodeHost({ home });
      const seenModels = [];
      host.initialized = true;
      host.client = {
        session: {
          prompt: async ({ body }) => {
            seenModels.push(body.model);
            if (body.model?.providerID === 'opencode-go') {
              return { error: { message: 'Unexpected server error. Check server logs for details.' } };
            }
            return {
              data: {
                info: { role: 'assistant', cost: 0 },
                parts: [{ type: 'text', text: 'hello from free fallback' }],
              },
            };
          },
        },
      };

      const res = await host.runPrompt({
        sessionId: 'ses_fallback_1',
        prompt: 'say hello',
        model: 'opencode-go/deepseek-v4.1-flash-1214',
      });
      assert.equal(res.text, 'hello from free fallback');
      assert.deepEqual(seenModels, [
        { providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash' },
        { providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' },
      ]);
    } finally {
      cleanupTempDir(home);
    }
  });

  test('OpenCodeHost surfaces clear auth error when both opencode-go and free fallback fail', async () => {
    const home = makeTempDir('hierarchy-fallback-fail-home-');
    try {
      const host = new OpenCodeHost({ home });
      host.initialized = true;
      host.client = {
        session: {
          prompt: async () => ({
            error: { message: 'ProviderModelNotFoundError: Model not found: opencode-go/muse-ember-1.1' },
          }),
        },
      };

      await assert.rejects(
        () =>
          host.runPrompt({
            sessionId: 'ses_fallback_2',
            prompt: 'say hello',
            model: 'opencode-go/muse-ember-1.1',
          }),
        /OpenCode Go is not authenticated/,
      );
    } finally {
      cleanupTempDir(home);
    }
  });
});

describe('MCP delegation rules and per-worker responses', () => {
  test('initialize returns structured Antigravity delegation guardrails in instructions', async () => {
    const { handleJsonRpcMessage } = await import('../server/mcp/hierarchy_mcp.js');
    const resp = await handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    const instructions = resp?.result?.instructions || '';
    assert.ok(instructions.includes('KEEP ON ANTIGRAVITY'), 'missing keep-on-Antigravity rule');
    assert.ok(instructions.includes('DELEGATE TO DEEPSEEK'), 'missing DeepSeek rule');
    assert.ok(instructions.includes('DELEGATE TO EMBER'), 'missing Ember rule');
    assert.ok(instructions.includes('disjoint file ownership'), 'missing disjoint file rule');
    assert.ok(instructions.includes('MANDATORY 6-FIELD HANDOFF PROMPT'), 'missing 6-field handoff rule');
    assert.ok(instructions.includes('MANDATORY REVIEW & ESCALATION GATE'), 'missing review/escalation gate');
  });

  test('hierarchy_run_swarm returns per-worker replies without 240-char truncation', async () => {
    const { handleToolCall, MAX_SWARM_EXEC_TEXT_CHARS } = await import('../server/mcp/hierarchy_mcp.js');
    const longDeepSeekReply =
      'DeepSeek updated server/routes/settings.js and added 3 regression tests. ' + 'x'.repeat(320);
    const longEmberReply =
      'Ember updated docs/README.md and verified formatting across 2 files. ' + 'y'.repeat(300);
    const stubSwarmRunner = {
      runSwarm: async () => ({
        ok: true,
        swarmId: 'swarm_test_replies',
        summary: 'Swarm complete: 2 workers finished.',
        totalWorkers: 2,
        deepseekCount: 1,
        emberCount: 1,
        usdSaved: 1.2,
        offloadedPct: 100,
        durationMs: 420,
        workers: [
          {
            workerId: 'w_1',
            taskId: 't_1',
            taskTitle: 'Fix settings route',
            modelFamily: 'deepseek',
            status: 'done',
            summary: longDeepSeekReply,
          },
          {
            workerId: 'w_2',
            taskId: 't_2',
            taskTitle: 'Update README',
            modelFamily: 'ember',
            status: 'done',
            summary: longEmberReply,
          },
        ],
      }),
    };

    const res = await handleToolCall(
      'hierarchy_run_swarm',
      {
        tasks: [
          { title: 'Fix settings route', prompt: 'Fix settings route', modelFamily: 'deepseek' },
          { title: 'Update README', prompt: 'Update README', modelFamily: 'ember' },
        ],
        execute: true,
        mirror: false,
      },
      { swarmRunner: stubSwarmRunner },
    );

    assert.equal(res.ok, true);
    assert.equal(res.mode, 'executed');
    assert.equal(Array.isArray(res.workers), true);
    assert.equal(res.workers.length, 2);
    assert.ok(res.workers[0].summary.length > 240, 'DeepSeek worker reply should not be truncated at 240 chars');
    assert.ok(res.workers[0].summary.includes('DeepSeek updated server/routes/settings.js'));
    assert.ok(res.workers[1].summary.length > 240, 'Ember worker reply should not be truncated at 240 chars');
    assert.ok(res.workers[1].summary.includes('Ember updated docs/README.md'));
    assert.ok(JSON.stringify(res).length <= MAX_SWARM_EXEC_TEXT_CHARS);
  });

  test('hierarchy_delegate_deepseek surfaces the worker reply instead of generic swarm count', async () => {
    const { handleToolCall, MAX_TOOL_TEXT_CHARS } = await import('../server/mcp/hierarchy_mcp.js');
    const actualReply = 'Fixed null check in server/mcp/hierarchy_mcp.js and verified node --test passed (11/11).';
    const stubSwarmRunner = {
      runSwarm: async () => ({
        ok: true,
        swarmId: 'swarm_single_1',
        summary: 'Swarm complete: 1 worker finished.',
        totalWorkers: 1,
        deepseekCount: 1,
        emberCount: 0,
        usdSaved: 0.8,
        durationMs: 180,
        workers: [
          {
            workerId: 'w_single',
            taskId: 't_single',
            taskTitle: 'Fix null check',
            modelFamily: 'deepseek',
            status: 'done',
            summary: actualReply,
          },
        ],
      }),
    };

    const res = await handleToolCall(
      'hierarchy_delegate_deepseek',
      { prompt: 'Fix null check in server/mcp/hierarchy_mcp.js', execute: true, mirror: false },
      { swarmRunner: stubSwarmRunner },
    );

    assert.equal(res.ok, true);
    assert.equal(res.summary, actualReply);
    assert.ok(JSON.stringify(res).length <= MAX_TOOL_TEXT_CHARS);
  });

  test('SwarmRunner pins byte-identical cold prefix across parallel workers and puts dynamic notes in user tail', async () => {
    const { MemoryRepo } = await import('../server/memory/memory_repo.js');
    await withTempHome(async (home) => {
      const projectDir = makeTempDir('hierarchy-memory-inject-repo-');
      try {
        fs.writeFileSync(path.join(projectDir, 'README.md'), '# Demo Repo\n', 'utf8');
        fs.mkdirSync(path.join(projectDir, 'server'), { recursive: true });
        fs.writeFileSync(path.join(projectDir, 'server', 'index.js'), 'export const ok = true;\n', 'utf8');

        const projectManager = new ProjectManager({ home });
        const project = await projectManager.linkProject({ path: projectDir, name: 'Memory Inject Repo' });
        const memoryRepo = new MemoryRepo({ home, projectManager });
        memoryRepo.initProject(project.id, { projectName: project.name, projectRoot: projectDir });
        await memoryRepo.recordLesson(project.id, {
          note: 'gotchas',
          text: 'Always run node --test before committing changes to server/index.js.',
        });

        const seenCalls = [];
        const host = {
          createSession: async () => ({ id: `ses_mem_${seenCalls.length + 1}` }),
          runPrompt: async (opts) => {
            seenCalls.push({ system: String(opts.system ?? ''), prompt: String(opts.prompt ?? '') });
            return {
              sessionId: opts.sessionId,
              text: 'Checked server/index.js using memory.',
              usage: {
                cost: 0.012,
                tokens: { input: 5000, output: 1000, cache: { read: 45000, write: 0 } },
              },
            };
          },
        };
        const runner = createSwarmRunner({ host, projectManager, memoryRepo });
        const result = await runner.runSwarm({
          projectId: project.id,
          prompt: 'Check server/index.js and README.md',
          tasks: [
            { title: 'Check server entry', prompt: 'Check server/index.js', modelFamily: 'deepseek' },
            { title: 'Check README docs', prompt: 'Check README.md formatting', modelFamily: 'ember' },
          ],
        });

        assert.equal(result.status, 'done');
        assert.equal(seenCalls.length, 2);
        // Byte-identical cold prefix across parallel workers (maximizes KV cache hits)
        assert.equal(seenCalls[0].system, seenCalls[1].system, 'cold system prefix must be byte-identical across workers');
        assert.ok(seenCalls[0].system.includes('CODEBASE_MAP.md'), 'cold prefix must include CODEBASE_MAP.md');
        assert.ok(seenCalls[0].system.includes('MEMORY.md'), 'cold prefix must include MEMORY.md');
        assert.ok(seenCalls[0].system.includes('server/index.js'), 'cold prefix must include mapped file path');
        assert.ok(!seenCalls[0].system.includes('Check server entry'), 'dynamic task title must not bust cold prefix');
        assert.ok(
          !seenCalls[0].system.includes('Always run node --test before committing'),
          'dynamic task notes must live in user tail, not cold prefix',
        );
        // Dynamic task prompt + relevant notes in user tail
        const serverCall = seenCalls.find((c) => c.prompt.includes('Check server/index.js'));
        assert.ok(serverCall, 'expected server task call');
        assert.ok(
          serverCall.prompt.includes('Always run node --test before committing changes to server/index.js.'),
          'dynamic user tail must include relevant project lesson',
        );
        // Real token telemetry & cache hit % instead of flat $0.80/$0.40
        assert.ok(result.usage, 'expected aggregate usage');
        assert.equal(result.usage.inputTokens, 10000);
        assert.equal(result.usage.cachedReadTokens, 90000);
        assert.equal(result.usage.cacheHitPct, 90);
        assert.equal(result.workers[0].prefixHash, result.workers[1].prefixHash);
        const telemetryPath = path.join(home, 'swarm_telemetry.jsonl');
        assert.equal(fs.existsSync(telemetryPath), true, 'expected swarm_telemetry.jsonl log');
        const rows = fs.readFileSync(telemetryPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert.equal(rows.length, 2);
        assert.equal(rows[0].usage.cacheHitPct, 90);
      } finally {
        cleanupTempDir(projectDir);
      }
    });
  });

  test('MCP reuses warm OpenCodeHost per home and OpenCodeHost sends x-opencode-session header', async () => {
    const { getWarmHost, disposeWarmHosts } = await import('../server/mcp/hierarchy_mcp.js');
    await withTempHome(async (home) => {
      try {
        const hostA = await getWarmHost(home);
        const hostB = await getWarmHost(home);
        assert.equal(hostA, hostB, 'getWarmHost should return the same persistent host instance per home');

        const seenHeaders = [];
        const externalHost = new OpenCodeHost({ home, baseUrl: 'http://127.0.0.1:4317' });
        assert.equal(externalHost.mode, 'external');
        externalHost.initialized = true;
        externalHost.client = {
          session: {
            prompt: async ({ headers }) => {
              seenHeaders.push(headers);
              return {
                data: {
                  info: { role: 'assistant', cost: 0.004, tokens: { input: 1000, output: 200, cache: { read: 9000 } } },
                  parts: [{ type: 'text', text: 'ok' }],
                },
              };
            },
          },
        };
        const res = await externalHost.runPrompt({ sessionId: 'ses_warm_42', prompt: 'ping' });
        assert.equal(res.text, 'ok');
        assert.deepEqual(seenHeaders[0], { 'x-opencode-session': 'ses_warm_42' });
      } finally {
        await disposeWarmHosts();
      }
    });
  });
});
