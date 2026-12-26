import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { TaskDagScheduler, validateTaskDag } from '../server/swarm/task_dag.js';
import { AdaptiveRouter, classifyTaskCategory } from '../server/router/adaptive_router.js';
import {
  distillVerifiedSwarmRun,
  extractNoteReferences,
  pruneStaleReferencedNotes,
} from '../server/memory/staleness_pruner.js';
import { SwarmRunner } from '../server/swarm/swarm_runner.js';
import { MemoryRepo } from '../server/memory/memory_repo.js';
import { Dreamer } from '../server/memory/dreamer.js';
import { handleToolCall } from '../server/mcp/hierarchy_mcp.js';

function makeTmpDir(prefix = 'hierarchy-s4-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@hierarchy.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Hierarchy Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function main() { return 1; }\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('TaskDagScheduler enforces dependsOn ordering and disjoint writeFiles serialization', async () => {
  const tasks = [
    { id: 't1', key: 'a', title: 'Task A', writeFiles: ['src/shared.js'] },
    { id: 't2', key: 'b', title: 'Task B', writeFiles: ['src/shared.js'] },
    { id: 't3', key: 'c', title: 'Task C', writeFiles: ['src/other.js'] },
    { id: 't4', key: 'd', title: 'Task D', dependsOn: ['a', 'c'], writeFiles: ['src/final.js'] },
  ];
  const scheduler = new TaskDagScheduler(tasks);

  // Batch 1: t1 (locks shared.js) and t3 (locks other.js) run concurrently; t2 is blocked by shared.js; t4 by dependsOn
  const batch1 = scheduler.acquireReady(4);
  assert.deepEqual(batch1.map((t) => t.id), ['t1', 't3']);

  // Nothing else ready while t1 and t3 run
  assert.deepEqual(scheduler.acquireReady(4), []);

  // Finish t1 -> t2 unlocks (shared.js free), t4 still waiting on t3
  scheduler.markFinished('t1');
  const batch2 = scheduler.acquireReady(4);
  assert.deepEqual(batch2.map((t) => t.id), ['t2']);

  // Finish t3 -> t4 unlocks
  scheduler.markFinished('t3');
  const batch3 = scheduler.acquireReady(4);
  assert.deepEqual(batch3.map((t) => t.id), ['t4']);

  scheduler.markFinished('t2');
  scheduler.markFinished('t4');
  assert.equal(scheduler.isDone(), true);
});

test('validateTaskDag rejects cyclic dependencies and unknown dependency references with 400', () => {
  assert.throws(
    () =>
      validateTaskDag([
        { id: '1', key: 'a', title: 'A', dependsOn: ['b'] },
        { id: '2', key: 'b', title: 'B', dependsOn: ['a'] },
      ]),
    (err) => err.statusCode === 400 && /cyclic/i.test(err.message),
  );
  assert.throws(
    () => validateTaskDag([{ id: '1', key: 'a', title: 'A', dependsOn: ['missing'] }]),
    (err) => err.statusCode === 400 && /unknown/i.test(err.message),
  );
});

test('SwarmRunner respects dependsOn and writeFiles serialization end-to-end', async () => {
  const order = [];
  let sharedConcurrent = 0;
  let maxSharedConcurrent = 0;
  const host = {
    async createSession() {
      return { id: `sess_${Math.random().toString(36).slice(2)}` };
    },
    async runPrompt({ prompt }) {
      const isShared = prompt.includes('SHARED');
      if (isShared) {
        sharedConcurrent += 1;
        maxSharedConcurrent = Math.max(maxSharedConcurrent, sharedConcurrent);
      }
      order.push(`start:${prompt}`);
      await new Promise((r) => setTimeout(r, 25));
      order.push(`end:${prompt}`);
      if (isShared) sharedConcurrent -= 1;
      return { text: `Done ${prompt}` };
    },
  };

  const runner = new SwarmRunner({
    host,
    enableVerificationGate: false,
    enableRepoMap: false,
    enableAdaptiveRouter: false,
    enableAutoDistill: false,
  });

  const res = await runner.runSwarm({
    maxConcurrency: 4,
    tasks: [
      { id: 'first', title: 'First', prompt: 'SHARED-1', modelFamily: 'ember', writeFiles: ['src/app.js'] },
      { id: 'second', title: 'Second', prompt: 'SHARED-2', modelFamily: 'ember', writeFiles: ['src/app.js'] },
      { id: 'after', title: 'After', prompt: 'AFTER-1', modelFamily: 'deepseek', dependsOn: ['first'] },
    ],
  });

  assert.equal(res.ok, true);
  assert.equal(res.workers.length, 3);
  assert.equal(maxSharedConcurrent, 1, 'overlapping writeFiles must never run concurrently');
  const endFirst = order.findIndex((entry) => entry.startsWith('end:') && entry.includes('SHARED-1'));
  const startAfter = order.findIndex((entry) => entry.startsWith('start:') && entry.includes('AFTER-1'));
  assert.ok(endFirst >= 0 && startAfter >= 0 && endFirst < startAfter, 'dependsOn task must start after dependency ends');
});

test('AdaptiveRouter auto-shifts Ember -> DeepSeek on repeated failures and flags Antigravity escalation when DeepSeek fails', () => {
  const home = makeTmpDir('hierarchy-adaptive-');
  const telemetryPath = path.join(home, 'swarm_telemetry.jsonl');
  const rows = [];
  // 5 Ember bugfix stalls/failures
  for (let i = 0; i < 5; i += 1) {
    rows.push(
      JSON.stringify({
        taskTitle: `Fix crash bug #${i}`,
        modelFamily: 'ember',
        status: 'done',
        stallDetected: true,
        verificationOk: false,
      }),
    );
  }
  // 5 DeepSeek refactor failures
  for (let i = 0; i < 5; i += 1) {
    rows.push(
      JSON.stringify({
        taskTitle: `Refactor module #${i}`,
        modelFamily: 'deepseek',
        status: 'error',
        verificationOk: false,
      }),
    );
  }
  fs.writeFileSync(telemetryPath, `${rows.join('\n')}\n`, 'utf8');

  const router = new AdaptiveRouter({ home, rng: () => 0.5 });
  assert.equal(classifyTaskCategory('Fix null pointer crash'), 'bugfix');

  const bugfixRec = router.recommend({ prompt: 'Fix crash in parser', initialFamily: 'ember' });
  assert.equal(bugfixRec.category, 'bugfix');
  assert.equal(bugfixRec.shifted, true);
  assert.equal(bugfixRec.recommendedFamily, 'deepseek');

  const refactorRec = router.recommend({ prompt: 'Refactor core state machine', initialFamily: 'deepseek' });
  assert.equal(refactorRec.category, 'refactor');
  assert.equal(refactorRec.escalateToAntigravity, true);

  const summary = router.getSummary();
  assert.ok(summary.some((s) => s.category === 'bugfix' && s.modelFamily === 'ember' && s.decayedPassRate < 0.55));
});

test('AdaptiveRouter exponential decay recovers when recent runs succeed', () => {
  const home = makeTmpDir('hierarchy-decay-');
  const telemetryPath = path.join(home, 'swarm_telemetry.jsonl');
  const rows = [];
  // 5 old failures followed by 25 recent successes
  for (let i = 0; i < 5; i += 1) {
    rows.push(JSON.stringify({ taskTitle: 'Fix bug old', modelFamily: 'ember', status: 'error' }));
  }
  for (let i = 0; i < 25; i += 1) {
    rows.push(JSON.stringify({ taskTitle: 'Fix bug new', modelFamily: 'ember', status: 'done', verificationOk: true }));
  }
  fs.writeFileSync(telemetryPath, `${rows.join('\n')}\n`, 'utf8');

  const router = new AdaptiveRouter({ home, decay: 0.9, rng: () => 0.5 });
  const rec = router.recommend({ prompt: 'Fix bug in helper', initialFamily: 'ember' });
  assert.equal(rec.shifted, false);
  assert.equal(rec.recommendedFamily, 'ember');
});

test('distillVerifiedSwarmRun distills only verified workers with changedFiles and skips failed/stalled ones', async () => {
  const home = makeTmpDir('hierarchy-distill-');
  const repoDir = makeTmpDir('hierarchy-repo-');
  initGitRepo(repoDir);
  const memoryRepo = new MemoryRepo({ home });
  memoryRepo.initProject('proj1', { projectRoot: repoDir });

  const out = await distillVerifiedSwarmRun({
    memoryRepo,
    projectId: 'proj1',
    workers: [
      {
        taskId: 't1',
        taskTitle: 'Add helper',
        modelFamily: 'deepseek',
        status: 'done',
        summary: 'Added export helper in index.js',
        verification: { ok: true, changedFiles: ['index.js'], stallDetected: false },
      },
      {
        taskId: 't2',
        taskTitle: 'Stalled worker',
        modelFamily: 'ember',
        status: 'done',
        summary: 'I updated foo.js',
        verification: { ok: false, changedFiles: [], stallDetected: true },
      },
      {
        taskId: 't3',
        taskTitle: 'Errored worker',
        modelFamily: 'deepseek',
        status: 'error',
        summary: 'Boom',
        verification: { ok: false, changedFiles: ['index.js'] },
      },
    ],
  });

  assert.equal(out.distilledCount, 1);
  const noteText = memoryRepo.readFile('proj1', 'notes/swarm-patterns.md');
  assert.match(noteText, /files: \[index\.js\]/);
  assert.doesNotMatch(noteText, /Stalled worker/);
});

test('pruneStaleReferencedNotes & Dreamer archive notes whose referenced files or symbols vanish, keeping pinned notes', async () => {
  const home = makeTmpDir('hierarchy-prune-');
  const repoDir = makeTmpDir('hierarchy-prune-repo-');
  initGitRepo(repoDir);

  const memoryRepo = new MemoryRepo({ home });
  memoryRepo.initProject('proj2', { projectRoot: repoDir });
  const memDir = memoryRepo.getProjectDir('proj2');
  const notesDir = path.join(memDir, 'notes');
  fs.mkdirSync(notesDir, { recursive: true });

  // Stale file reference
  fs.writeFileSync(
    path.join(notesDir, 'deleted-file.md'),
    '# Deleted File Note\n- files: [src/deleted.js]\n- Remember the deleted file.\n',
    'utf8',
  );
  // Stale symbol reference inside existing index.js
  fs.writeFileSync(
    path.join(notesDir, 'renamed-symbol.md'),
    '# Renamed Symbol Note\n- files: [index.js]\n- symbols: [removedFunction]\n- Old symbol note.\n',
    'utf8',
  );
  // Valid reference
  fs.writeFileSync(
    path.join(notesDir, 'valid-note.md'),
    '# Valid Note\n- files: [index.js]\n- symbols: [main]\n- Still valid.\n',
    'utf8',
  );
  // Pinned note with missing file must NOT be pruned
  fs.writeFileSync(
    path.join(notesDir, 'pinned-note.md'),
    '# Pinned Note\npinned: true\n- files: [src/deleted.js]\n- Keep me.\n',
    'utf8',
  );

  const refs = extractNoteReferences('files: [src/a.js, src/b.js]\nsymbols: [foo, bar]');
  assert.deepEqual(refs.files, ['src/a.js', 'src/b.js']);
  assert.deepEqual(refs.symbols, ['foo', 'bar']);

  const dreamer = new Dreamer({ memoryRepo });
  const dream = await dreamer.dream('proj2', { trigger: 'manual', projectRoot: repoDir });
  assert.equal(dream.changes.prunedStaleRefs, 2);

  assert.equal(fs.existsSync(path.join(notesDir, 'deleted-file.md')), false);
  assert.equal(fs.existsSync(path.join(notesDir, 'renamed-symbol.md')), false);
  assert.equal(fs.existsSync(path.join(memDir, 'archive', 'deleted-file.md')), true);
  assert.equal(fs.existsSync(path.join(memDir, 'archive', 'renamed-symbol.md')), true);
  assert.equal(fs.existsSync(path.join(notesDir, 'valid-note.md')), true);
  assert.equal(fs.existsSync(path.join(notesDir, 'pinned-note.md')), true);
});

test('MCP hierarchy_run_swarm forwards dependsOn and writeFiles and rejects cyclic DAGs', async () => {
  const home = makeTmpDir('hierarchy-mcp-dag-');
  const repoDir = makeTmpDir('hierarchy-mcp-repo-');
  initGitRepo(repoDir);

  const host = {
    async createSession() {
      return { id: 'sess_mcp' };
    },
    async runPrompt() {
      return { text: 'ok' };
    },
  };

  const cyclic = await handleToolCall(
    'hierarchy_run_swarm',
    {
      execute: true,
      mirror: false,
      tasks: [
        { id: 'x', title: 'X', prompt: 'Do X', modelFamily: 'ember', dependsOn: ['y'] },
        { id: 'y', title: 'Y', prompt: 'Do Y', modelFamily: 'ember', dependsOn: ['x'] },
      ],
    },
    { home, host },
  );
  assert.equal(cyclic.ok, false);
  assert.match(cyclic.error, /cyclic/i);
});
