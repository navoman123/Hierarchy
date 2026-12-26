/**
 * ProjectManager — registry and workspace lifecycle for Hierarchy v4 Frame.
 *
 * Registry file: hierarchyPaths.projectsFile(home) (default ~/.hierarchy/projects.json)
 * Shape: { version: 1, activeProjectId: string|null, projects: Project[] }
 * Project: { id, name, path, createdAt, updatedAt, isGit, ...preservedExtras }
 *
 * Exported API:
 *   class ProjectManager
 *   createProjectManager(options = {}) -> ProjectManager
 *   copyTreeCow(source, dest, options = {}) -> Promise<{ path, copyMethod, sourcePath }>
 *   expandHomePath(input) -> string
 *
 * ProjectManager constructor: ({ home = resolveHierarchyHome(), clock = () => new Date() } = {})
 * Methods (all async):
 *   listProjects() -> Promise<Project[]>
 *   getProject(projectId) -> Promise<Project|null>
 *   getActiveProject() -> Promise<Project|null>
 *   createProject({ name, path } = {}) -> Promise<Project>
 *   linkProject({ path, name } = {}) -> Promise<Project>
 *   switchProject(projectId) -> Promise<Project>
 *   ensureDefaultProject() -> Promise<Project>
 *   createWorktree(projectId, { name, runId } = {}) -> Promise<WorktreeMeta>
 *   listWorktrees(projectId) -> Promise<Array<{ name, path, createdAt, projectId }>>
 *   removeWorktree(projectId, name) -> Promise<{ removed: boolean, path: string }>
 *
 * WorktreeMeta: { name, path, sourcePath, projectId, copyMethod, createdAt }
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { PROJECTS_FILE_VERSION, hierarchyPaths, resolveHierarchyHome } from '../contracts.js';

const PROJECT_MD_TEMPLATE = (name) => `# ${name}

## Overview

Describe what this project does and who it is for.

## Structure

- List the important folders and entry points here.

## Notes for Hierarchy

Hierarchy reads this file for project context. Keep it short and update it as the project changes.
`;

function makeError(message, code = 'BAD_REQUEST', extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function expandHomePath(input) {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function sanitizeSlug(value, fallback = 'project', maxLen = 24) {
  const slug = String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  return slug || fallback;
}

function sanitizeWorktreeName(value) {
  let name = String(value ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.-]+/, '')
    .replace(/[-.]+$/, '')
    .slice(0, 80);
  if (!name || name === '.' || name === '..') return '';
  // Guard against any residual separator after normalization.
  if (name.includes('/') || name.includes('\\')) return '';
  return name;
}

function worktreeProjectSegment(projectId) {
  const id = String(projectId ?? '');
  if (/^[A-Za-z0-9_-]+$/.test(id) && id !== '.' && id !== '..') return id;
  const cleaned = id.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'project';
}

function randomIdToken(length = 8) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    return value;
  }
  return new Date().toISOString();
}

async function pathExists(target) {
  try {
    await fsp.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function isDirectoryPath(target) {
  if (typeof target !== 'string' || !target) return false;
  try {
    const stat = await fsp.stat(target);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function exposeMissingPath(project) {
  if (!project || typeof project !== 'object') return project;
  const exists = await isDirectoryPath(project.path);
  return exists ? { ...project } : { ...project, missingPath: true };
}

async function safeRealpath(target) {
  try {
    return await fsp.realpath(target);
  } catch {
    return null;
  }
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function runExecFile(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function removePartialDestination(dest) {
  try {
    await fsp.rm(dest, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
}


function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PAGER: 'cat',
  };
}

function runGit(args, cwd) {
  return runExecFile('git', args, {
    cwd,
    env: gitEnv(),
    maxBuffer: 8 * 1024 * 1024,
  });
}

function emptyGitStatus() {
  return { isGitRepo: false, branch: null, dirtyCount: 0, files: [] };
}

async function isGitWorkTree(projectRoot) {
  try {
    const { stdout } = await runGit(
      ['-C', projectRoot, 'rev-parse', '--is-inside-work-tree'],
      projectRoot,
    );
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

function countTextLines(text) {
  const value = String(text ?? '');
  if (!value.length) return 0;
  const parts = value.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.length;
}

async function countFileLines(target) {
  try {
    const stat = await fsp.stat(target);
    if (!stat.isFile()) return 0;
    return countTextLines(await fsp.readFile(target, 'utf8'));
  } catch {
    return 0;
  }
}

async function countGitHeadLines(root, rel) {
  try {
    const { stdout } = await runGit(['-C', root, 'show', `HEAD:${rel}`], root);
    return countTextLines(stdout);
  } catch {
    return 0;
  }
}

function parseNumstat(stdout) {
  let additions = 0;
  let deletions = 0;
  let found = false;
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const a = parts[0] === '-' ? 0 : Number(parts[0]);
    const d = parts[1] === '-' ? 0 : Number(parts[1]);
    if (!Number.isFinite(a) || !Number.isFinite(d)) continue;
    additions += Math.max(0, Math.trunc(a));
    deletions += Math.max(0, Math.trunc(d));
    found = true;
  }
  return { additions, deletions, found };
}

async function gitNumstat(root, rel) {
  const attempt = async (args) => {
    try {
      const { stdout } = await runGit(['-C', root, ...args], root);
      return parseNumstat(stdout);
    } catch {
      return null;
    }
  };
  const head = await attempt(['diff', 'HEAD', '--numstat', '--', rel]);
  if (head) return head;
  const worktree = await attempt(['diff', '--numstat', '--', rel]);
  const staged = await attempt(['diff', '--cached', '--numstat', '--', rel]);
  if (!worktree && !staged) return null;
  return {
    additions: (worktree?.additions ?? 0) + (staged?.additions ?? 0),
    deletions: (worktree?.deletions ?? 0) + (staged?.deletions ?? 0),
    found: Boolean(worktree?.found || staged?.found),
  };
}

function compactGitStatus(x, y) {
  if (x === '?' && y === '?') return '??';
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return 'U';
  if (x === 'R' || y === 'R') return 'R';
  if (x === 'C' || y === 'C') return 'C';
  if (x === 'A' || y === 'A') return 'A';
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'T' || y === 'T') return 'T';
  if (x === 'M' || y === 'M') return 'M';
  return (x !== ' ' ? x : y) || 'M';
}

function parsePorcelainZ(stdout) {
  const tokens = String(stdout ?? '').split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (token.length < 3) continue;
    const x = token[0];
    const y = token[1];
    const relPath = token.slice(3);
    if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && i + 1 < tokens.length) {
      i += 1; // -z puts the original path in the next NUL-terminated field.
    }
    if (!relPath) continue;
    if (x === '!' && y === '!') continue;
    files.push({ path: relPath, status: compactGitStatus(x, y) });
  }
  return files;
}

/**
 * Read-only Git status for an arbitrary project path. Never throws for
 * non-repositories: returns isGitRepo false with empty branch/files.
 */
export async function getGitStatusForPath(projectPath) {
  if (typeof projectPath !== 'string' || !projectPath.trim()) return emptyGitStatus();
  let root;
  try {
    root = await fsp.realpath(projectPath);
    const stat = await fsp.stat(root);
    if (!stat.isDirectory()) return emptyGitStatus();
  } catch {
    return emptyGitStatus();
  }
  if (!(await isGitWorkTree(root))) return emptyGitStatus();

  let branch = null;
  try {
    const { stdout } = await runGit(['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'], root);
    const value = stdout.trim();
    if (value) branch = value;
  } catch {
    branch = null;
  }

  let stdout = '';
  try {
    ({ stdout } = await runGit(
      ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      root,
    ));
  } catch {
    return { isGitRepo: true, branch, dirtyCount: 0, files: [] };
  }

  const files = [];
  for (const entry of parsePorcelainZ(stdout)) {
    let additions = 0;
    let deletions = 0;
    if (entry.status === '??') {
      additions = await countFileLines(path.join(root, entry.path));
      deletions = 0;
    } else {
      const stats = await gitNumstat(root, entry.path);
      if (stats) {
        additions = stats.additions;
        deletions = stats.deletions;
      } else if (entry.status === 'D') {
        additions = 0;
        deletions = await countGitHeadLines(root, entry.path);
      } else {
        additions = await countFileLines(path.join(root, entry.path));
        deletions = 0;
      }
      if (entry.status === 'D' && stats && stats.deletions === 0 && stats.additions === 0) {
        deletions = await countGitHeadLines(root, entry.path);
      }
    }
    files.push({
      path: entry.path,
      status: entry.status,
      additions: Math.max(0, Math.trunc(Number(additions) || 0)),
      deletions: Math.max(0, Math.trunc(Number(deletions) || 0)),
    });
  }
  return { isGitRepo: true, branch, dirtyCount: files.length, files };
}

function isAddedStatus(status) {
  const value = String(status ?? '').trim().toLowerCase();
  return (
    value === 'added' ||
    value === 'new' ||
    value === 'a' ||
    value === 'am' ||
    value === '??' ||
    value === '?' ||
    value === 'untracked'
  );
}

function validateRollbackRelativePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.length) return null;
  if (rawPath.includes('\0') || rawPath.includes('\\')) return null;
  if (rawPath.startsWith('/') || path.isAbsolute(rawPath)) return null;
  if (/^[A-Za-z]:/.test(rawPath)) return null;
  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (!segment) return null;
    if (segment === '.' || segment === '..' || segment.includes('..')) return null;
    if (segment.toLowerCase() === '.git') return null;
  }
  return rawPath;
}

async function inspectRollbackTarget(realRoot, rel) {
  const target = path.resolve(realRoot, rel);
  if (!isInside(realRoot, target) || target === realRoot) {
    throw makeError(`Rollback path escapes the project directory: ${rel}`, 'BAD_REQUEST');
  }
  const segments = rel.split('/');
  let current = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    let stat;
    try {
      stat = await fsp.lstat(current);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { exists: false, target, stat: null };
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw makeError(`Refusing to roll back through symlink: ${rel}`, 'BAD_REQUEST');
    }
    if (i < segments.length - 1) {
      if (!stat.isDirectory()) {
        throw makeError(`Rollback path component is not a directory: ${rel}`, 'BAD_REQUEST');
      }
      let realComponent;
      try {
        realComponent = await fsp.realpath(current);
      } catch {
        throw makeError(`Could not resolve rollback path: ${rel}`, 'BAD_REQUEST');
      }
      if (!isInside(realRoot, realComponent)) {
        throw makeError(`Rollback path escapes the project directory: ${rel}`, 'BAD_REQUEST');
      }
    } else {
      if (stat.isDirectory()) {
        throw makeError(`Refusing to roll back a directory path: ${rel}`, 'BAD_REQUEST');
      }
      if (!stat.isFile()) {
        throw makeError(`Refusing to roll back non-regular file: ${rel}`, 'BAD_REQUEST');
      }
      let realTarget;
      try {
        realTarget = await fsp.realpath(current);
      } catch {
        throw makeError(`Could not resolve rollback path: ${rel}`, 'BAD_REQUEST');
      }
      if (!isInside(realRoot, realTarget)) {
        throw makeError(`Rollback path escapes the project directory: ${rel}`, 'BAD_REQUEST');
      }
      return { exists: true, target: current, stat };
    }
  }
  return { exists: false, target, stat: null };
}

async function gitHasHeadPath(root, rel) {
  try {
    await runGit(['-C', root, 'cat-file', '-e', `HEAD:${rel}`], root);
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely roll back selected paths in a Git repository. Validates every entry
 * before mutating anything: tracked paths in HEAD are restored with
 * `git checkout HEAD -- <path>`, and untracked paths are removed only when
 * marked added/new (never arbitrary untracked files, symlinks or dirs).
 */
export async function rollbackProjectFiles(projectPath, entries) {
  if (typeof projectPath !== 'string' || !projectPath.trim()) {
    throw makeError('Project path is required', 'BAD_REQUEST');
  }
  let realRoot;
  try {
    realRoot = await fsp.realpath(projectPath);
    const stat = await fsp.stat(realRoot);
    if (!stat.isDirectory()) {
      throw makeError('Project path is not a directory', 'BAD_REQUEST');
    }
  } catch (error) {
    if (error && error.code === 'BAD_REQUEST') throw error;
    throw makeError(`Project path not found: ${projectPath}`, 'NOT_FOUND');
  }
  if (!(await isGitWorkTree(realRoot))) {
    throw makeError('Project is not a Git repository', 'BAD_REQUEST');
  }

  const list = Array.isArray(entries) ? entries : [];
  const plans = [];
  const seen = new Set();
  for (const entry of list) {
    const rawPath = entry && typeof entry === 'object' ? entry.path : entry;
    const status = entry && typeof entry === 'object' ? entry.status : undefined;
    const rel = validateRollbackRelativePath(rawPath);
    if (!rel) {
      throw makeError(`Invalid rollback path: ${JSON.stringify(rawPath)}`, 'BAD_REQUEST');
    }
    if (seen.has(rel)) continue;
    seen.add(rel);
    const info = await inspectRollbackTarget(realRoot, rel);
    if (await gitHasHeadPath(realRoot, rel)) {
      plans.push({ action: 'checkout', rel, target: info.target });
      continue;
    }
    if (!info.exists) continue;
    if (!isAddedStatus(status)) {
      throw makeError(
        `Refusing to delete untracked file not marked as added: ${rel}`,
        'BAD_REQUEST',
      );
    }
    if (!info.stat || !info.stat.isFile()) {
      throw makeError(`Refusing to roll back non-regular file: ${rel}`, 'BAD_REQUEST');
    }
    plans.push({ action: 'remove', rel, target: info.target });
  }

  const revertedFiles = [];
  for (const plan of plans) {
    if (plan.action === 'checkout') {
      try {
        await runGit(['-C', realRoot, 'checkout', 'HEAD', '--', plan.rel], realRoot);
      } catch (error) {
        throw makeError(
          `Failed to restore ${plan.rel}: ${error?.message || error}`,
          'INTERNAL',
          { cause: error },
        );
      }
      revertedFiles.push(plan.rel);
    } else {
      let stat;
      try {
        stat = await fsp.lstat(plan.target);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw makeError(`Refusing to roll back non-regular file: ${plan.rel}`, 'BAD_REQUEST');
      }
      await fsp.rm(plan.target, { force: true });
      try {
        await runGit(
          ['-C', realRoot, 'rm', '--cached', '--ignore-unmatch', '--', plan.rel],
          realRoot,
        );
      } catch {
        // best-effort index cleanup; the worktree file is already removed
      }
      revertedFiles.push(plan.rel);
    }
  }
  return { ok: true, revertedFiles };
}

/**
 * Copy a directory tree, preferring APFS copy-on-write clonefile on macOS
 * (`cp -cR`). Falls back to `cp -R`, then fs.cp recursive. Symlinks are
 * preserved (not followed). Rejects an existing destination and any nested
 * source/destination relationship.
 */
export async function copyTreeCow(source, dest, options = {}) {
  if (typeof source !== 'string' || !source.trim() || typeof dest !== 'string' || !dest.trim()) {
    throw makeError('copyTreeCow requires source and dest paths', 'BAD_REQUEST');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const sourcePath = path.resolve(expandHomePath(source));
  const destPath = path.resolve(expandHomePath(dest));

  if (sourcePath === destPath) {
    throw makeError('Worktree destination must differ from source', 'CONFLICT');
  }
  if (isInside(sourcePath, destPath)) {
    throw makeError('Worktree destination cannot be inside the source directory', 'BAD_REQUEST');
  }
  if (isInside(destPath, sourcePath)) {
    throw makeError('Worktree source cannot be inside the destination directory', 'BAD_REQUEST');
  }

  let sourceStat;
  try {
    sourceStat = await fsp.stat(sourcePath);
  } catch {
    throw makeError(`Worktree source not found: ${sourcePath}`, 'NOT_FOUND');
  }
  if (!sourceStat.isDirectory()) {
    throw makeError(`Worktree source is not a directory: ${sourcePath}`, 'BAD_REQUEST');
  }

  if (await pathExists(destPath)) {
    throw makeError(`Worktree destination already exists: ${destPath}`, 'CONFLICT');
  }

  await fsp.mkdir(path.dirname(destPath), { recursive: true });

  const preferCow = opts.preferCow !== false;
  const hasCp = process.platform !== 'win32';

  if (hasCp && process.platform === 'darwin' && preferCow) {
    try {
      await runExecFile('cp', ['-cR', sourcePath, destPath]);
      const stat = await fsp.stat(destPath).catch(() => null);
      if (stat && stat.isDirectory()) {
        return { path: destPath, sourcePath, copyMethod: 'apfs-cow' };
      }
      await removePartialDestination(destPath);
    } catch {
      await removePartialDestination(destPath);
    }
  }

  if (hasCp) {
    try {
      await runExecFile('cp', ['-R', sourcePath, destPath]);
      const stat = await fsp.stat(destPath).catch(() => null);
      if (stat && stat.isDirectory()) {
        return { path: destPath, sourcePath, copyMethod: 'copy' };
      }
      await removePartialDestination(destPath);
    } catch {
      await removePartialDestination(destPath);
    }
  }

  try {
    await fsp.cp(sourcePath, destPath, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true,
      dereference: false,
      verbatimSymlinks: true,
    });
  } catch (err) {
    await removePartialDestination(destPath);
    throw makeError(`Failed to copy worktree: ${err?.message || err}`, 'INTERNAL', { cause: err });
  }
  const stat = await fsp.stat(destPath).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw makeError(`Worktree copy did not produce a directory: ${destPath}`, 'INTERNAL');
  }
  return { path: destPath, sourcePath, copyMethod: 'copy' };
}

export class ProjectManager {
  constructor({ home = resolveHierarchyHome(), clock = () => new Date() } = {}) {
    this.home = resolveHierarchyHome(home);
    this.projectsFile = hierarchyPaths.projectsFile(this.home);
    this.worktreesRoot = path.join(this.home, 'worktrees');
    this.workspacesDir = hierarchyPaths.workspacesDir(this.home);
    this.clock = typeof clock === 'function' ? clock : () => new Date();
    this._tail = Promise.resolve();
  }

  _now() {
    try {
      return toIso(this.clock());
    } catch {
      return new Date().toISOString();
    }
  }

  _enqueue(fn) {
    const run = this._tail.then(fn, fn);
    this._tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  _emptyRegistry() {
    return { version: PROJECTS_FILE_VERSION, activeProjectId: null, projects: [] };
  }

  _normalizeRegistry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!Array.isArray(raw.projects)) return null;
    const seenIds = new Set();
    const projects = [];
    for (const entry of raw.projects) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (typeof entry.id !== 'string' || !entry.id) continue;
      if (typeof entry.path !== 'string' || !entry.path) continue;
      if (seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      const createdAt = typeof entry.createdAt === 'string' && entry.createdAt ? entry.createdAt : new Date().toISOString();
      const updatedAt = typeof entry.updatedAt === 'string' && entry.updatedAt ? entry.updatedAt : createdAt;
      projects.push({
        ...entry,
        id: entry.id,
        name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : path.basename(entry.path) || entry.id,
        path: entry.path,
        createdAt,
        updatedAt,
        isGit: typeof entry.isGit === 'boolean' ? entry.isGit : false,
      });
    }
    const activeProjectId =
      typeof raw.activeProjectId === 'string' && projects.some((p) => p.id === raw.activeProjectId)
        ? raw.activeProjectId
        : null;
    // Preserve unknown top-level fields.
    return {
      ...raw,
      version: PROJECTS_FILE_VERSION,
      activeProjectId,
      projects,
    };
  }

  async _backupCorruptRegistry() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let backup = `${this.projectsFile}.corrupt-${stamp}.bak`;
    let counter = 1;
    while (await pathExists(backup)) {
      backup = `${this.projectsFile}.corrupt-${stamp}-${counter}.bak`;
      counter += 1;
    }
    try {
      await fsp.mkdir(path.dirname(this.projectsFile), { recursive: true });
      await fsp.rename(this.projectsFile, backup);
    } catch {
      try {
        await fsp.copyFile(this.projectsFile, backup);
      } catch {
        // Recovery copy is best-effort; never delete the original on failure.
      }
    }
    return backup;
  }

  async _readRegistry() {
    let rawText;
    try {
      rawText = await fsp.readFile(this.projectsFile, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return this._emptyRegistry();
      // Unreadable registry: treat as empty without touching the file.
      return this._emptyRegistry();
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      await this._backupCorruptRegistry();
      return this._emptyRegistry();
    }
    const normalized = this._normalizeRegistry(parsed);
    if (!normalized) {
      await this._backupCorruptRegistry();
      return this._emptyRegistry();
    }
    return normalized;
  }

  async _writeRegistry(registry) {
    await fsp.mkdir(path.dirname(this.projectsFile), { recursive: true });
    const payload = `${JSON.stringify(registry, null, 2)}\n`;
    const tmp = `${this.projectsFile}.${process.pid}.${randomIdToken(8)}.tmp`;
    try {
      await fsp.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      await fsp.rename(tmp, this.projectsFile);
    } catch (err) {
      try {
        await fsp.rm(tmp, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw makeError(`Failed to write projects registry: ${err?.message || err}`, 'INTERNAL', { cause: err });
    }
  }

  _sameProjectPath(project, realPath) {
    if (!project || typeof project.path !== 'string') return false;
    if (path.resolve(project.path) === realPath) return true;
    return false;
  }

  async _findByRealPath(registry, realPath) {
    for (const project of registry.projects) {
      if (path.resolve(project.path) === realPath) return project;
      const existingReal = await safeRealpath(project.path);
      if (existingReal && existingReal === realPath) return project;
    }
    return null;
  }

  _uniqueId(registry, name) {
    const slug = sanitizeSlug(name, 'project');
    const existing = new Set(registry.projects.map((p) => p.id));
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const id = `proj_${slug}_${randomIdToken(8)}`;
      if (!existing.has(id)) return id;
    }
    return `proj_${slug}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }

  async _detectGit(projectPath) {
    try {
      await fsp.lstat(path.join(projectPath, '.git'));
      return true;
    } catch {
      return false;
    }
  }

  async _writeStarterProjectMd(projectPath, name) {
    const target = path.join(projectPath, 'PROJECT.md');
    try {
      const handle = await fsp.open(target, 'wx', 0o644);
      try {
        await handle.writeFile(PROJECT_MD_TEMPLATE(name), 'utf8');
      } finally {
        await handle.close();
      }
    } catch (err) {
      if (err && err.code === 'EEXIST') return;
      // Do not fail project registration if PROJECT.md cannot be written.
    }
  }

  async _resolveDirectoryForRegistration(rawPath, { create }) {
    const expanded = expandHomePath(rawPath);
    if (!expanded) throw makeError('Project path is required', 'BAD_REQUEST');
    const absolute = path.resolve(expanded);
    if (create) {
      try {
        const existing = await fsp.stat(absolute).catch(() => null);
        if (existing && !existing.isDirectory()) {
          throw makeError(`Project path exists and is not a directory: ${absolute}`, 'CONFLICT');
        }
        if (!existing) await fsp.mkdir(absolute, { recursive: true });
      } catch (err) {
        if (err && err.code === 'CONFLICT') throw err;
        throw makeError(`Could not create project directory ${absolute}: ${err?.message || err}`, 'INTERNAL', {
          cause: err,
        });
      }
    } else {
      let stat;
      try {
        stat = await fsp.stat(absolute);
      } catch {
        throw makeError(`Project path does not exist: ${absolute}`, 'NOT_FOUND');
      }
      if (!stat.isDirectory()) {
        throw makeError(`Project path is not a directory: ${absolute}`, 'BAD_REQUEST');
      }
    }
    const real = await safeRealpath(absolute);
    if (!real) throw makeError(`Could not resolve project path: ${absolute}`, 'BAD_REQUEST');
    const stat = await fsp.stat(real);
    if (!stat.isDirectory()) {
      throw makeError(`Project path is not a directory: ${real}`, 'BAD_REQUEST');
    }
    return real;
  }

  _validateName(name, fallback) {
    if (name === undefined || name === null) return fallback;
    const clean = String(name).trim();
    if (!clean) return fallback;
    if (clean.length > 120) throw makeError('Project name must be 120 characters or fewer', 'BAD_REQUEST');
    return clean;
  }

  async _registerProject(registry, { name, path: rawPath, create, explicitName }) {
    const realPath = await this._resolveDirectoryForRegistration(rawPath, { create });
    const existing = await this._findByRealPath(registry, realPath);
    const now = this._now();
    if (existing) {
      // Collapse duplicate entries pointing at the same real path (preserve first).
      const dedupedProjects = [];
      let keptExisting = null;
      for (const project of registry.projects) {
        const projectReal = path.resolve(project.path) === realPath ? realPath : await safeRealpath(project.path);
        if (projectReal === realPath) {
          if (!keptExisting) keptExisting = project;
          continue;
        }
        dedupedProjects.push(project);
      }
      if (keptExisting) {
        dedupedProjects.push(keptExisting);
        if (explicitName) keptExisting.name = name;
        keptExisting.path = realPath;
        keptExisting.isGit = await this._detectGit(realPath);
        keptExisting.updatedAt = now;
        await this._writeStarterProjectMd(realPath, keptExisting.name);
        registry.projects = this._mergePreservingOrder(registry.projects, dedupedProjects);
        registry.activeProjectId = keptExisting.id;
        return { project: keptExisting, registry, existing: true };
      }
    }
    const projectName = this._validateName(name, path.basename(realPath) || 'project');
    const project = {
      id: this._uniqueId(registry, projectName),
      name: projectName,
      path: realPath,
      createdAt: now,
      updatedAt: now,
      isGit: await this._detectGit(realPath),
    };
    await this._writeStarterProjectMd(realPath, projectName);
    registry.projects.push(project);
    registry.activeProjectId = project.id;
    return { project, registry, existing: false };
  }

  _mergePreservingOrder(original, deduped) {
    // Preserve the original registry order where possible, dropping removed duplicates.
    const byId = new Map(deduped.map((p) => [p.id, p]));
    const out = [];
    for (const project of original) {
      if (byId.has(project.id)) {
        out.push(byId.get(project.id));
        byId.delete(project.id);
      }
    }
    for (const project of byId.values()) out.push(project);
    return out;
  }

  async listProjects() {
    return this._enqueue(async () => {
      const registry = await this._readRegistry();
      const projects = [];
      for (const project of registry.projects) {
        projects.push(await exposeMissingPath(project));
      }
      return projects;
    });
  }

  async getProject(projectId) {
    return this._enqueue(async () => {
      if (typeof projectId !== 'string' || !projectId) return null;
      const registry = await this._readRegistry();
      const project = registry.projects.find((p) => p.id === projectId);
      return project ? exposeMissingPath(project) : null;
    });
  }

  async getActiveProject() {
    return this._enqueue(async () => {
      const registry = await this._readRegistry();
      if (!registry.activeProjectId) return null;
      const project = registry.projects.find((p) => p.id === registry.activeProjectId);
      return project ? exposeMissingPath(project) : null;
    });
  }

  async createProject({ name, path: rawPath } = {}) {
    return this._enqueue(async () => {
      const registry = await this._readRegistry();
      let targetPath = rawPath;
      let baseName = name;
      if (targetPath === undefined || targetPath === null || String(targetPath).trim() === '') {
        if (baseName === undefined || baseName === null || !String(baseName).trim()) {
          throw makeError('createProject requires a name and/or path', 'BAD_REQUEST');
        }
        const slug = sanitizeSlug(baseName, 'project', 48);
        let candidate = path.join(this.workspacesDir, slug);
        let suffix = 1;
        // Domain note: path checks happen against registered projects by realpath below;
        // for an existing unregistered folder reuse it, otherwise pick a fresh suffix.
        const registered = await this._findByRealPath(registry, (await safeRealpath(candidate)) || candidate);
        if (registered) {
          candidate = path.join(this.workspacesDir, `${slug}-${suffix}`);
          while (await pathExists(candidate)) {
            suffix += 1;
            candidate = path.join(this.workspacesDir, `${slug}-${suffix}`);
          }
        }
        targetPath = candidate;
      } else {
        const expanded = expandHomePath(String(targetPath));
        if (!baseName || !String(baseName).trim()) baseName = path.basename(expanded) || 'project';
      }
      const explicitName = typeof name === 'string' && name.trim() ? name.trim() : null;
      const { project, registry: updated } = await this._registerProject(registry, {
        name: baseName,
        path: targetPath,
        create: true,
        explicitName: explicitName || undefined,
      });
      await this._writeRegistry(updated);
      return { ...project };
    });
  }

  async linkProject({ path: rawPath, name } = {}) {
    return this._enqueue(async () => {
      if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw makeError('linkProject requires a path', 'BAD_REQUEST');
      }
      const registry = await this._readRegistry();
      const expanded = expandHomePath(rawPath);
      const fallbackName = path.basename(path.resolve(expanded)) || 'project';
      const explicitName = typeof name === 'string' && name.trim() ? name.trim() : null;
      const { project, registry: updated } = await this._registerProject(registry, {
        name: explicitName || fallbackName,
        path: expanded,
        create: false,
        explicitName: explicitName || undefined,
      });
      await this._writeRegistry(updated);
      return { ...project };
    });
  }

  async switchProject(projectId) {
    return this._enqueue(async () => {
      if (typeof projectId !== 'string' || !projectId) {
        throw makeError('switchProject requires a projectId', 'BAD_REQUEST');
      }
      const registry = await this._readRegistry();
      const project = registry.projects.find((p) => p.id === projectId);
      if (!project) throw makeError(`Project not found: ${projectId}`, 'NOT_FOUND');
      registry.activeProjectId = project.id;
      await this._writeRegistry(registry);
      return { ...project };
    });
  }

  async removeProject(projectId) {
    return this._enqueue(async () => {
      if (typeof projectId !== 'string' || !projectId.trim()) {
        throw makeError('removeProject requires a projectId', 'BAD_REQUEST');
      }
      const id = projectId.trim();
      const registry = await this._readRegistry();
      const index = registry.projects.findIndex((project) => project.id === id);
      if (index === -1) throw makeError(`Project not found: ${id}`, 'NOT_FOUND');
      const [removed] = registry.projects.splice(index, 1);
      if (registry.activeProjectId === id) {
        registry.activeProjectId = registry.projects[0]?.id ?? null;
      }
      await this._writeRegistry(registry);
      return { removed: true, project: { ...removed } };
    });
  }

  async ensureDefaultProject() {
    return this._enqueue(async () => {
      const registry = await this._readRegistry();
      if (registry.activeProjectId) {
        const active = registry.projects.find((p) => p.id === registry.activeProjectId);
        if (active) return exposeMissingPath(active);
      }
      const defaultPath = path.join(this.workspacesDir, 'default');
      const { project, registry: updated } = await this._registerProject(registry, {
        name: 'default',
        path: defaultPath,
        create: true,
        explicitName: undefined,
      });
      await this._writeRegistry(updated);
      return { ...project };
    });
  }

  async createWorktree(projectId, { name, runId } = {}) {
    return this._enqueue(async () => {
      if (typeof projectId !== 'string' || !projectId) {
        throw makeError('createWorktree requires a projectId', 'BAD_REQUEST');
      }
      const registry = await this._readRegistry();
      const project = registry.projects.find((p) => p.id === projectId);
      if (!project) throw makeError(`Project not found: ${projectId}`, 'NOT_FOUND');

      let requested = typeof name === 'string' && name.trim() ? name.trim() : '';
      if (!requested && typeof runId === 'string' && runId.trim()) {
        requested = `wt-${runId.trim()}`;
      }
      if (!requested) requested = `wt-${Date.now().toString(36)}`;
      const safeName = sanitizeWorktreeName(requested);
      if (!safeName) {
        throw makeError(`Invalid worktree name: ${requested}`, 'BAD_REQUEST');
      }

      const projectDir = path.join(this.worktreesRoot, worktreeProjectSegment(project.id));
      const destPath = path.join(projectDir, safeName);
      // Defense in depth: ensure the destination stays inside the project worktrees dir.
      if (!isInside(projectDir, destPath) || path.dirname(destPath) !== projectDir) {
        throw makeError('Worktree name escapes the worktrees directory', 'BAD_REQUEST');
      }
      if (await pathExists(destPath)) {
        throw makeError(`Worktree already exists: ${safeName}`, 'CONFLICT');
      }
      await fsp.mkdir(projectDir, { recursive: true });

      const copied = await copyTreeCow(project.path, destPath);
      return {
        name: safeName,
        path: copied.path,
        sourcePath: project.path,
        projectId: project.id,
        copyMethod: copied.copyMethod,
        createdAt: this._now(),
      };
    });
  }

  async listWorktrees(projectId) {
    return this._enqueue(async () => {
      if (typeof projectId !== 'string' || !projectId) return [];
      const registry = await this._readRegistry();
      const project = registry.projects.find((p) => p.id === projectId);
      if (!project) throw makeError(`Project not found: ${projectId}`, 'NOT_FOUND');
      const projectDir = path.join(this.worktreesRoot, worktreeProjectSegment(project.id));
      let dirents;
      try {
        dirents = await fsp.readdir(projectDir, { withFileTypes: true });
      } catch (err) {
        if (err && err.code === 'ENOENT') return [];
        throw makeError(`Could not list worktrees: ${err?.message || err}`, 'INTERNAL', { cause: err });
      }
      const out = [];
      for (const dirent of dirents) {
        if (!dirent.isDirectory()) continue;
        const wtPath = path.join(projectDir, dirent.name);
        const stat = await fsp.stat(wtPath).catch(() => null);
        out.push({
          name: dirent.name,
          path: wtPath,
          projectId: project.id,
          createdAt: stat ? stat.birthtime.toISOString() : null,
        });
      }
      out.sort((a, b) => a.name.localeCompare(b.name));
      return out;
    });
  }

  async getGitStatus(projectId) {
    const project = await this.getProject(projectId);
    if (!project) throw makeError(`Project not found: ${projectId}`, 'NOT_FOUND');
    return getGitStatusForPath(project.path);
  }

  async getGitSummary(projectId) {
    const status = await this.getGitStatus(projectId);
    if (!status.isGitRepo) return { branch: null, dirtyCount: 0 };
    return { branch: status.branch ?? null, dirtyCount: status.dirtyCount ?? 0 };
  }

  async removeWorktree(projectId, name) {
    return this._enqueue(async () => {
      if (typeof projectId !== 'string' || !projectId) {
        throw makeError('removeWorktree requires a projectId', 'BAD_REQUEST');
      }
      const safeName = sanitizeWorktreeName(name);
      if (!safeName || safeName !== String(name ?? '')) {
        throw makeError(`Invalid worktree name: ${name}`, 'BAD_REQUEST');
      }
      const registry = await this._readRegistry();
      const project = registry.projects.find((p) => p.id === projectId);
      if (!project) throw makeError(`Project not found: ${projectId}`, 'NOT_FOUND');
      const projectDir = path.join(this.worktreesRoot, worktreeProjectSegment(project.id));
      const target = path.join(projectDir, safeName);
      if (!isInside(projectDir, target) || path.dirname(target) !== projectDir) {
        throw makeError('Worktree path escapes the worktrees directory', 'BAD_REQUEST');
      }
      if (!(await pathExists(target))) return { removed: false, path: target };
      await fsp.rm(target, { recursive: true, force: true });
      return { removed: true, path: target };
    });
  }
}

export function createProjectManager(options = {}) {
  return new ProjectManager(options);
}
