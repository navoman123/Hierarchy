import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { MODELS } from '../server/contracts.js';
import { handleToolCall } from '../server/mcp/hierarchy_mcp.js';
import { SwarmRunner } from '../server/swarm/swarm_runner.js';
import {
  captureGitSnapshot,
  verifyWorkerOutput,
} from '../server/swarm/verification_gate.js';

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hierarchy-gate-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@hierarchy.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Hierarchy Test'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'tests', 'app.test.js'),
    "import assert from 'node:assert/strict';\nimport { add } from '../src/app.js';\nassert.equal(add(1, 2), 3);\nassert.equal(add(2, 2), 4);\n",
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('Sprint 2: Deterministic Zero-LLM Verification Gate', () => {
  test('clean JS edit passes verification with exact changedFiles, diffStat, and optional verifyCommand', () => {
    const repo = makeTempGitRepo();
    try {
      const before = captureGitSnapshot(repo);
      fs.writeFileSync(
        path.join(repo, 'src', 'app.js'),
        'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n',
        'utf8',
      );
      const verification = verifyWorkerOutput({
        projectPath: repo,
        beforeSnapshot: before,
        task: { title: 'Fix add()', prompt: 'Fix src/app.js to coerce numeric strings.' },
        workerText: 'Updated src/app.js to coerce inputs to Number.',
        modelFamily: 'deepseek',
        verifyCommand: `"${process.execPath}" tests/app.test.js`,
      });
      assert.equal(verification.ok, true);
      assert.equal(verification.stallDetected, false);
      assert.deepEqual(verification.changedFiles, ['src/app.js']);
      assert.match(verification.diffStat, /src\/app\.js/);
      assert.equal(verification.syntaxErrors.length, 0);
      assert.equal(verification.violations.length, 0);
      assert.equal(verification.testResult?.ok, true);
      assert.equal(verification.testResult?.exitCode, 0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('detects syntax error in modified JS file via zero-LLM node --check', () => {
    const repo = makeTempGitRepo();
    try {
      const before = captureGitSnapshot(repo);
      fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export function add(a, b) {\n  return a + ;\n}\n', 'utf8');
      const verification = verifyWorkerOutput({
        projectPath: repo,
        beforeSnapshot: before,
        task: { title: 'Fix add()', prompt: 'Fix src/app.js.' },
        workerText: 'Updated src/app.js.',
        modelFamily: 'deepseek',
      });
      assert.equal(verification.ok, false);
      assert.equal(verification.syntaxErrors.length, 1);
      assert.equal(verification.syntaxErrors[0].file, 'src/app.js');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('flags read_only_test_modified, test_skip_added, and assertions_removed on bugfix task', () => {
    const repo = makeTempGitRepo();
    try {
      const before = captureGitSnapshot(repo);
      fs.writeFileSync(
        path.join(repo, 'tests', 'app.test.js'),
        "import assert from 'node:assert/strict';\ntest.skip('skipped', () => {});\n",
        'utf8',
      );
      const verification = verifyWorkerOutput({
        projectPath: repo,
        beforeSnapshot: before,
        task: { title: 'Fix add bug', prompt: 'Fix edge case in src/app.js.' },
        workerText: 'Fixed the issue.',
        modelFamily: 'deepseek',
      });
      assert.equal(verification.ok, false);
      const codes = new Set(verification.violations.map((v) => v.code));
      assert.ok(codes.has('read_only_test_modified'), `expected read_only_test_modified, got ${[...codes]}`);
      assert.ok(codes.has('test_skip_added'), `expected test_skip_added, got ${[...codes]}`);
      assert.ok(codes.has('assertions_removed'), `expected assertions_removed, got ${[...codes]}`);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('read-only prompt with 0 diff does not trigger a false narration stall', () => {
    const repo = makeTempGitRepo();
    try {
      const before = captureGitSnapshot(repo);
      const verification = verifyWorkerOutput({
        projectPath: repo,
        beforeSnapshot: before,
        task: { title: 'Inspect app.js', prompt: 'Read and summarize src/app.js exports.' },
        workerText: 'I checked src/app.js; it exports add(a, b) which was added in init.',
        modelFamily: 'ember',
      });
      assert.equal(verification.ok, true);
      assert.equal(verification.stallDetected, false);
      assert.equal(verification.retryRecommended, false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('Roblox Studio / external MCP edit with 0 disk diff does not trigger a false narration stall', () => {
    const repo = makeTempGitRepo();
    try {
      const before = captureGitSnapshot(repo);
      const verification = verifyWorkerOutput({
        projectPath: repo,
        beforeSnapshot: before,
        task: { title: 'Update Studio VFX', prompt: 'Update the ParticleEmitter color in Roblox Studio StarterGui.' },
        workerText: 'I updated the ParticleEmitter properties in Roblox Studio.',
        modelFamily: 'ember',
      });
      assert.equal(verification.ok, true);
      assert.equal(verification.stallDetected, false);
      assert.equal(verification.retryRecommended, false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('SPEC_CONFLICT escape hatch is parsed cleanly without triggering narration-stall retry', () => {
    const repo = makeTempGitRepo();
    try {
      const before = captureGitSnapshot(repo);
      const verification = verifyWorkerOutput({
        projectPath: repo,
        beforeSnapshot: before,
        task: { title: 'Change add()', prompt: 'Make add(1, 2) return 99 in src/app.js.' },
        workerText:
          'SPEC_CONFLICT: Existing test expects add(1, 2) === 3, contradicting requested return value 99.\nFILES: src/app.js, tests/app.test.js\nEVIDENCE: tests/app.test.js line 3 asserts add(1, 2) === 3.',
        modelFamily: 'ember',
      });
      assert.equal(verification.ok, false);
      assert.equal(verification.stallDetected, false);
      assert.equal(verification.retryRecommended, false);
      assert.equal(verification.specConflict?.detected, true);
      assert.deepEqual(verification.specConflict?.conflictingFiles, ['src/app.js', 'tests/app.test.js']);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('SwarmRunner detects Ember 0-diff narration stall and auto-retries once on DeepSeek with same cold prefix', async () => {
    const repo = makeTempGitRepo();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hierarchy-home-'));
    try {
      const calls = [];
      const host = {
        async createSession({ title }) {
          return { id: `ses_${calls.length + 1}_${title.slice(0, 8)}` };
        },
        async runPrompt(opts) {
          calls.push(opts);
          if (calls.length === 1) {
            // Ember claims it edited src/app.js, but touches nothing on disk.
            return {
              text: 'I updated src/app.js to handle nullish inputs.',
              usage: { cost: 0.001, tokens: { input: 200, output: 50, cache: { read: 1800, write: 0 } } },
            };
          }
          // DeepSeek retry actually writes the file on disk.
          fs.writeFileSync(
            path.join(repo, 'src', 'app.js'),
            'export function add(a = 0, b = 0) {\n  return (a ?? 0) + (b ?? 0);\n}\n',
            'utf8',
          );
          return {
            text: 'Updated src/app.js with nullish defaults.',
            usage: { cost: 0.004, tokens: { input: 250, output: 80, cache: { read: 1800, write: 0 } } },
          };
        },
      };
      const projectManager = {
        home,
        async getProject(id) {
          return { id, name: 'gate-demo', path: repo };
        },
      };
      const runner = new SwarmRunner({ host, projectManager });
      const res = await runner.runSwarm({
        projectId: 'gate-demo',
        tasks: [
          {
            title: 'Handle nullish inputs',
            prompt: 'Update src/app.js so add() defaults nullish inputs to 0.',
            modelFamily: 'ember',
          },
        ],
      });

      assert.equal(calls.length, 2, 'expected 1 Ember attempt + 1 DeepSeek auto-retry');
      assert.equal(calls[0].model, MODELS.EMBER);
      assert.equal(calls[1].model, MODELS.DEEPSEEK);
      assert.equal(calls[0].system, calls[1].system, 'cold system prefix must stay byte-identical on retry');

      assert.equal(res.workers.length, 1);
      const worker = res.workers[0];
      assert.equal(worker.modelFamily, 'deepseek');
      assert.equal(worker.retriedFrom, 'ember');
      assert.equal(worker.verification?.ok, true);
      assert.deepEqual(worker.verification?.changedFiles, ['src/app.js']);

      const telemetryPath = path.join(home, 'swarm_telemetry.jsonl');
      assert.ok(fs.existsSync(telemetryPath), 'expected swarm_telemetry.jsonl to be written');
      const rows = fs
        .readFileSync(telemetryPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(rows.at(-1).retriedFrom, 'ember');
      assert.equal(rows.at(-1).verificationOk, true);
      assert.equal(rows.at(-1).changedFilesCount, 1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('hierarchy_flag_spec_conflict MCP tool returns structured escalation and logs to project memory', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hierarchy-conflict-'));
    try {
      const out = await handleToolCall(
        'hierarchy_flag_spec_conflict',
        {
          projectId: 'demo-proj',
          reason: 'Existing test asserts 400 while ticket requests 422',
          conflictingFiles: ['server/api.js', 'tests/api.test.js'],
          evidence: 'tests/api.test.js:42 expects status 400',
        },
        { home },
      );
      assert.equal(out.ok, true);
      assert.equal(out.kind, 'spec_conflict');
      assert.equal(out.projectId, 'demo-proj');
      assert.deepEqual(out.conflictingFiles, ['server/api.js', 'tests/api.test.js']);
      assert.equal(out.logged, true);
      assert.match(out.actionRequired, /Antigravity/i);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
