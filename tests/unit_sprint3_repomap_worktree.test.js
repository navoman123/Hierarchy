import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { handleToolCall } from '../server/mcp/hierarchy_mcp.js';
import { generateRepoMap, readSymbolSlice } from '../server/memory/repo_map.js';
import { ProjectManager } from '../server/projects/project_manager.js';
import { SwarmRunner } from '../server/swarm/swarm_runner.js';
import {
  cleanupWorktree,
  createWorkerWorktree,
  mergeWorktreePatch,
} from '../server/swarm/worktree_manager.js';

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hierarchy-s3-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@hierarchy.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Hierarchy Test'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'core.js'),
    [
      'export function formatId(raw) {',
      '  return String(raw).trim().toLowerCase();',
      '}',
      '',
      'export class Registry {',
      '  constructor() {',
      '    this.items = new Map();',
      '  }',
      '  add(id, val) {',
      '    this.items.set(formatId(id), val);',
      '  }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'alpha.js'),
    "import { formatId } from './core.js';\nexport function runAlpha(x) {\n  return formatId(x) + ':a';\n}\n",
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'beta.js'),
    "import { formatId, Registry } from './core.js';\nexport function runBeta(x) {\n  const r = new Registry();\n  r.add(x, 1);\n  return formatId(x) + ':b';\n}\n",
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'gamma.js'),
    "import { formatId } from './core.js';\nexport function runGamma(x) {\n  return formatId(x) + ':g';\n}\n",
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'combat.luau'),
    'local Combat = {}\nfunction Combat.calculateDamage(base, mult)\n  return base * mult\nend\nreturn Combat\n',
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('Sprint 3: PageRank RepoMap, Symbol Slice Reader & APFS Worktrees', () => {
  test('generateRepoMap ranks imported hub highest, is deterministic, and hits disk cache', () => {
    const repo = makeTempGitRepo();
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hierarchy-cache-'));
    try {
      const cachePath = path.join(cacheDir, 'repo_map.json');
      const first = generateRepoMap(repo, { cachePath, maxTokens: 1200 });
      assert.equal(first.cached, false);
      assert.ok(first.files.length >= 4);
      // src/core.js is imported by alpha, beta, gamma so it must rank #1.
      assert.equal(first.files[0].path, 'src/core.js');
      assert.ok(first.markdown.includes('src/core.js'));
      assert.ok(first.markdown.includes('export function formatId'));
      assert.ok(first.markdown.includes('Combat.calculateDamage'), 'should extract Luau symbols');

      const second = generateRepoMap(repo, { cachePath, maxTokens: 1200 });
      assert.equal(second.cached, true);
      assert.equal(second.markdown, first.markdown, 'cached RepoMap must be byte-identical');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('readSymbolSlice returns exact symbol body, supports line ranges, and blocks traversal', () => {
    const repo = makeTempGitRepo();
    try {
      const fnSlice = readSymbolSlice({ projectRoot: repo, file: 'src/core.js', symbol: 'formatId' });
      assert.equal(fnSlice.ok, true);
      assert.equal(fnSlice.symbol, 'formatId');
      assert.equal(fnSlice.startLine, 1);
      assert.equal(fnSlice.endLine, 3);
      assert.match(fnSlice.code, /1: export function formatId/);
      assert.ok(!fnSlice.code.includes('class Registry'), 'slice must not dump unrelated classes');

      const luauSlice = readSymbolSlice({ projectRoot: repo, file: 'src/combat.luau', symbol: 'calculateDamage' });
      assert.equal(luauSlice.ok, true);
      assert.match(luauSlice.code, /function Combat\.calculateDamage/);

      const rangeSlice = readSymbolSlice({ projectRoot: repo, file: 'src/core.js', startLine: 5, endLine: 8 });
      assert.equal(rangeSlice.ok, true);
      assert.equal(rangeSlice.startLine, 5);
      assert.equal(rangeSlice.endLine, 8);

      assert.throws(
        () => readSymbolSlice({ projectRoot: repo, file: '../etc/passwd' }),
        /Path traversal/i,
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('hierarchy_symbol_read MCP tool slices symbols for a linked project', async () => {
    const repo = makeTempGitRepo();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hierarchy-sym-home-'));
    try {
      const pm = new ProjectManager({ home });
      const project = await pm.linkProject({ path: repo, name: 'RepoMap Demo' });
      const out = await handleToolCall(
        'hierarchy_symbol_read',
        { projectId: project.id, file: 'src/core.js', symbol: 'Registry' },
        { home },
      );
      assert.equal(out.ok, true);
      assert.equal(out.symbol, 'Registry');
      assert.match(out.code, /export class Registry/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('WorktreeManager clones node_modules via APFS clonefile, merges disjoint patches, and flags conflicts', () => {
    const repo = makeTempGitRepo();
    fs.mkdirSync(path.join(repo, 'node_modules', 'dummy-pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'dummy-pkg', 'index.js'), 'export const v = 1;\n', 'utf8');
    let wt1 = null;
    let wt2 = null;
    try {
      wt1 = createWorkerWorktree({ projectPath: repo, swarmId: 's1', workerId: 'w1' });
      wt2 = createWorkerWorktree({ projectPath: repo, swarmId: 's1', workerId: 'w2' });
      assert.equal(wt1.isolated, true);
      assert.equal(wt2.isolated, true);
      assert.notEqual(wt1.worktreePath, wt2.worktreePath);
      assert.notEqual(wt1.env.PORT, wt2.env.PORT);
      assert.ok(fs.existsSync(path.join(wt1.worktreePath, 'node_modules', 'dummy-pkg', 'index.js')));
      if (process.platform === 'darwin') {
        assert.ok(['apfs_clonefile', 'symlink'].includes(wt1.clonedDeps.node_modules));
      }

      // Disjoint edits in wt1 (src/alpha.js) and wt2 (src/beta.js)
      fs.writeFileSync(
        path.join(wt1.worktreePath, 'src', 'alpha.js'),
        "import { formatId } from './core.js';\nexport function runAlpha(x) {\n  return formatId(x) + ':alpha-v2';\n}\n",
        'utf8',
      );
      fs.writeFileSync(
        path.join(wt2.worktreePath, 'src', 'beta.js'),
        "import { formatId, Registry } from './core.js';\nexport function runBeta(x) {\n  const r = new Registry();\n  r.add(x, 2);\n  return formatId(x) + ':beta-v2';\n}\n",
        'utf8',
      );

      const m1 = mergeWorktreePatch({ projectPath: repo, worktreePath: wt1.worktreePath });
      const m2 = mergeWorktreePatch({ projectPath: repo, worktreePath: wt2.worktreePath });
      assert.equal(m1.ok, true);
      assert.equal(m2.ok, true);
      assert.deepEqual(m1.mergedFiles, ['src/alpha.js']);
      assert.deepEqual(m2.mergedFiles, ['src/beta.js']);
      assert.match(fs.readFileSync(path.join(repo, 'src', 'alpha.js'), 'utf8'), /alpha-v2/);
      assert.match(fs.readFileSync(path.join(repo, 'src', 'beta.js'), 'utf8'), /beta-v2/);

      // Conflicting edit on src/alpha.js from wt2 must be rejected cleanly without corrupting main repo
      fs.writeFileSync(
        path.join(wt2.worktreePath, 'src', 'alpha.js'),
        "import { formatId } from './core.js';\nexport function runAlpha(x) {\n  return formatId(x) + ':CONFLICT';\n}\n",
        'utf8',
      );
      const conflictRes = mergeWorktreePatch({ projectPath: repo, worktreePath: wt2.worktreePath });
      assert.equal(conflictRes.ok, false);
      assert.equal(conflictRes.conflict, true);
      assert.match(fs.readFileSync(path.join(repo, 'src', 'alpha.js'), 'utf8'), /alpha-v2/);
    } finally {
      if (wt1?.isolated) cleanupWorktree({ projectPath: repo, worktreePath: wt1.worktreePath });
      if (wt2?.isolated) cleanupWorktree({ projectPath: repo, worktreePath: wt2.worktreePath });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('SwarmRunner isolatedWorktrees runs 2 parallel workers in separate worktrees with identical RepoMap cold prefix and merges both', async () => {
    const repo = makeTempGitRepo();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hierarchy-s3-home-'));
    try {
      const seenDirs = [];
      const seenSystems = [];
      const host = {
        async createSession({ directory, title }) {
          return { id: `ses_${seenDirs.length + 1}_${title.slice(0, 6)}`, directory };
        },
        async runPrompt(opts) {
          seenDirs.push(opts.directory);
          seenSystems.push(opts.system);
          if (opts.prompt.includes('alpha.js')) {
            fs.writeFileSync(
              path.join(opts.directory, 'src', 'alpha.js'),
              "import { formatId } from './core.js';\nexport function runAlpha(x) {\n  return formatId(x) + ':isolated-a';\n}\n",
              'utf8',
            );
            return { text: 'Updated src/alpha.js.' };
          }
          fs.writeFileSync(
            path.join(opts.directory, 'src', 'gamma.js'),
            "import { formatId } from './core.js';\nexport function runGamma(x) {\n  return formatId(x) + ':isolated-g';\n}\n",
            'utf8',
          );
          return { text: 'Updated src/gamma.js.' };
        },
      };
      const projectManager = {
        home,
        async getProject(id) {
          return { id, name: 's3-demo', path: repo };
        },
      };
      const runner = new SwarmRunner({ host, projectManager, isolatedWorktrees: true, maxConcurrency: 2 });
      const res = await runner.runSwarm({
        projectId: 's3-demo',
        tasks: [
          { title: 'Edit alpha', prompt: 'Update src/alpha.js return suffix.', modelFamily: 'ember' },
          { title: 'Edit gamma', prompt: 'Update src/gamma.js return suffix.', modelFamily: 'deepseek' },
        ],
      });

      assert.equal(res.workers.length, 2);
      assert.equal(seenDirs.length, 2);
      assert.notEqual(seenDirs[0], repo, 'worker 1 must run in isolated worktree');
      assert.notEqual(seenDirs[1], repo, 'worker 2 must run in isolated worktree');
      assert.notEqual(seenDirs[0], seenDirs[1], 'parallel workers must get distinct worktrees');
      assert.equal(seenSystems[0], seenSystems[1], 'cold prefix with RepoMap must be byte-identical across workers');
      assert.ok(seenSystems[0].includes('## RepoMap'), 'RepoMap must be pinned in cold system prefix');

      // Both disjoint patches merged cleanly into the main repo and worktrees cleaned up.
      assert.match(fs.readFileSync(path.join(repo, 'src', 'alpha.js'), 'utf8'), /isolated-a/);
      assert.match(fs.readFileSync(path.join(repo, 'src', 'gamma.js'), 'utf8'), /isolated-g/);
      assert.equal(fs.existsSync(seenDirs[0]), false, 'worktree 1 should be cleaned up');
      assert.equal(fs.existsSync(seenDirs[1]), false, 'worktree 2 should be cleaned up');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
