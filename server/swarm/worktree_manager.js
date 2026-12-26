/**
 * Isolated Git Worktree Manager with macOS APFS clonefile(2) acceleration & 3-way patch merge.
 *
 * Gives each parallel swarm worker its own isolated git worktree, clones heavy dependency
 * folders (`node_modules`, `.venv`) via APFS copy-on-write (`cp -c -R` on macOS, symlink fallback),
 * assigns unique per-worker PORT & TMPDIR, merges clean non-overlapping patches back via
 * `git apply --3way`, and cleans up worktrees reliably.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GIT_TIMEOUT_MS = 15000;
const CLONE_TIMEOUT_MS = 15000;
const CLONABLE_DEP_DIRS = ['node_modules', '.venv'];

let portCursor = 45000;

function nextWorkerPort() {
  portCursor += 1;
  if (portCursor > 49999) portCursor = 45001;
  return portCursor;
}

function runGit(cwd, args, extra = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...extra,
  });
}

function isGitRepo(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  try {
    return runGit(dir, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
  } catch {
    return false;
  }
}

function cloneDependencyDir(sourceDir, targetDir) {
  if (!fs.existsSync(sourceDir) || fs.existsSync(targetDir)) return null;
  if (process.platform === 'darwin') {
    try {
      execFileSync('cp', ['-c', '-R', sourceDir, targetDir], {
        timeout: CLONE_TIMEOUT_MS,
        stdio: 'ignore',
      });
      return 'apfs_clonefile';
    } catch {
      // Fall through to symlink on non-APFS volumes
    }
  }
  try {
    fs.symlinkSync(sourceDir, targetDir, 'dir');
    return 'symlink';
  } catch {
    return null;
  }
}

export function createWorkerWorktree({
  projectPath,
  swarmId = 'swarm',
  workerId = 'worker',
  worktreeRoot = null,
} = {}) {
  if (!isGitRepo(projectPath)) {
    return { isolated: false, worktreePath: projectPath, reason: 'not_a_git_repo' };
  }
  const safeSwarm = String(swarmId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'swarm';
  const safeWorker = String(workerId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'worker';
  const baseRoot = worktreeRoot || path.join(os.tmpdir(), 'hierarchy-worktrees', safeSwarm);
  fs.mkdirSync(baseRoot, { recursive: true });
  const worktreePath = path.join(baseRoot, `${safeWorker}-${Date.now().toString(36)}`);

  runGit(projectPath, ['worktree', 'add', '--detach', worktreePath, 'HEAD']);

  const clonedDeps = {};
  for (const depName of CLONABLE_DEP_DIRS) {
    const src = path.join(projectPath, depName);
    const dst = path.join(worktreePath, depName);
    const method = cloneDependencyDir(src, dst);
    if (method) clonedDeps[depName] = method;
  }

  const tmpDir = path.join(worktreePath, '.hierarchy-tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  return {
    isolated: true,
    projectPath,
    worktreePath,
    clonedDeps,
    env: {
      PORT: String(nextWorkerPort()),
      TMPDIR: tmpDir,
    },
  };
}

function listUntrackedFiles(worktreePath) {
  const stdout = runGit(worktreePath, ['ls-files', '--others', '--exclude-standard']);
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('.hierarchy-tmp/') && line !== '.hierarchy-tmp' && !line.startsWith('node_modules/') && !line.startsWith('.venv/'));
}

export function mergeWorktreePatch({ projectPath, worktreePath } = {}) {
  if (!projectPath || !worktreePath || projectPath === worktreePath) {
    return { ok: true, mergedFiles: [], conflict: false };
  }
  if (!isGitRepo(worktreePath) || !isGitRepo(projectPath)) {
    return { ok: false, mergedFiles: [], conflict: false, error: 'Not a git repository' };
  }

  const diffPatch = runGit(worktreePath, ['diff', '--binary', 'HEAD']);
  const untracked = listUntrackedFiles(worktreePath);
  const mergedFiles = [];

  if (diffPatch.trim()) {
    // Dry-run check without --3way first so any conflict is caught cleanly without
    // writing conflict markers or half-applied hunks into the main working tree.
    try {
      execFileSync('git', ['apply', '--check', '-'], {
        cwd: projectPath,
        input: diffPatch,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      const detail = String(error?.stderr || error?.message || 'Patch merge conflict').trim().slice(0, 300);
      return {
        ok: false,
        mergedFiles: [],
        conflict: true,
        conflictDetail: detail,
      };
    }

    execFileSync('git', ['apply', '-'], {
      cwd: projectPath,
      input: diffPatch,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const changedNames = runGit(worktreePath, ['diff', '--name-only', 'HEAD'])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    mergedFiles.push(...changedNames);
  }

  for (const relPath of untracked) {
    const src = path.join(worktreePath, relPath);
    const dst = path.join(projectPath, relPath);
    if (fs.existsSync(dst)) {
      const srcBuf = fs.readFileSync(src);
      const dstBuf = fs.readFileSync(dst);
      if (!srcBuf.equals(dstBuf)) {
        return {
          ok: false,
          mergedFiles,
          conflict: true,
          conflictDetail: `Untracked file collision on ${relPath}`,
        };
      }
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    mergedFiles.push(relPath);
  }

  return {
    ok: true,
    mergedFiles: [...new Set(mergedFiles)].sort(),
    conflict: false,
  };
}

export function cleanupWorktree({ projectPath, worktreePath } = {}) {
  if (!worktreePath || worktreePath === projectPath) return { ok: true };
  try {
    if (isGitRepo(projectPath)) {
      runGit(projectPath, ['worktree', 'remove', '--force', worktreePath]);
    }
  } catch {
    // fall through to manual fs cleanup + prune
  }
  try {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  } catch {
    // ignore
  }
  try {
    if (isGitRepo(projectPath)) {
      runGit(projectPath, ['worktree', 'prune']);
    }
  } catch {
    // ignore
  }
  return { ok: true };
}
