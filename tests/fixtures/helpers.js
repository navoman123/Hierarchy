/**
 * Shared test helpers for Hierarchy unit and e2e suites.
 * Node builtins only. Every helper that creates a temp directory registers
 * cleanup responsibility with the caller (see cleanupTempDir / withTempDir).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FIXTURE_NOW_ISO = '2026-06-15T12:00:00.000Z';
export const FIXTURE_NOW_MS = Date.parse(FIXTURE_NOW_ISO);

/** Deterministic clock returning a fresh Date at the given instant. */
export function fixedClock(iso = FIXTURE_NOW_ISO) {
  const ms = typeof iso === 'number' ? iso : Date.parse(iso);
  return () => new Date(ms);
}

/** Mutable clock: advance with clock.set(msOrIso) / clock.advance(ms). */
export function mutableClock(start = FIXTURE_NOW_ISO) {
  let ms = typeof start === 'number' ? start : Date.parse(start);
  const clock = () => new Date(ms);
  clock.set = (value) => { ms = typeof value === 'number' ? value : Date.parse(value); };
  clock.advance = (deltaMs) => { ms += deltaMs; };
  clock.ms = () => ms;
  clock.iso = () => new Date(ms).toISOString();
  return clock;
}

/** Create a unique temp directory. Caller must remove it (cleanupTempDir). */
export function makeTempDir(prefix = 'hierarchy-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanupTempDir(dir) {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Run fn(dir) with a fresh temp dir and always remove it afterwards.
 * fn may be async. Returns fn's result.
 */
export async function withTempDir(fn, prefix) {
  const dir = makeTempDir(prefix);
  try {
    return await fn(dir);
  } finally {
    cleanupTempDir(dir);
  }
}

/** withTempDir specialized for a HIERARCHY_HOME-style directory. */
export async function withTempHome(fn) {
  return withTempDir(fn, 'hierarchy-home-');
}

/** Run git in dir, return trimmed stdout; throw on non-zero exit. */
export function runGit(dir, args) {
  const result = spawnSync('git', [...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${String(result.stderr || '').trim()}`);
  }
  return String(result.stdout || '').trim();
}

/**
 * Create a temp git repo, optionally writing `files` ({relPath: content}),
 * and commit them (when files are given). Returns { dir, path, cleanup }.
 */
export function initTempGitRepo({ files = {}, prefix = 'hierarchy-repo-' } = {}) {
  const dir = makeTempDir(prefix);
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.name', 'Hierarchy Test']);
  runGit(dir, ['config', 'user.email', 'test@hierarchy.local']);
  runGit(dir, ['config', 'commit.gpgsign', 'false']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  if (Object.keys(files).length) {
    runGit(dir, ['add', '-A']);
    runGit(dir, ['commit', '-m', 'test: seed repo']);
  }
  return { dir, path: dir, cleanup: () => cleanupTempDir(dir) };
}

/** Run node (this interpreter) with a script/args; capture output. */
export function runNode(args = [], { cwd, env } = {}) {
  const result = spawnSync(process.execPath, [...args], {
    cwd,
    encoding: 'utf8',
    env: env ? { ...process.env, ...env } : process.env,
  });
  return {
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    error: result.error || null,
  };
}

/** Write {relPath: content} under baseDir, creating parent dirs. */
export function writeFiles(baseDir, files = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/** Small unified diff used by translator / command tests. */
export const SAMPLE_DIFF = [
  'diff --git a/src/widget.js b/src/widget.js',
  '--- a/src/widget.js',
  '+++ b/src/widget.js',
  '@@ -1,3 +1,4 @@',
  ' const name = "old";',
  '-const unused = true;',
  '+const label = "new";',
  '+const enabled = true;',
  ' module.exports = { name };',
  '',
].join('\n');

/** Fixture JSON shared by memory tests (lessons that must save / must not). */
export const SAMPLE_MEMORY_NOTES = Object.freeze({
  goodLessons: [
    'Always validate webhook signatures before trusting payload contents',
    'Use transactions when a migration updates two related tables',
  ],
  doNotSave: [
    'Session summary: we covered routing today',
    'PR #42 merged into main',
    'Serve the app at http://localhost:4317 for now',
  ],
});
