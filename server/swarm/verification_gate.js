/**
 * Deterministic Zero-LLM Verification Gate for Hierarchy v4 swarm workers.
 *
 * Runs purely in Node + git (0 LLM tokens) after each worker finishes:
 * - Captures exact changed files + git diff --stat vs. pre-worker snapshot
 * - Detects Ember (or worker) 0-diff narration stalls and recommends 1 DeepSeek retry
 * - Enforces read-only test/CI paths on non-test tasks (ImpossibleBench guard)
 * - Detects test-tampering (.skip/.only additions or net assertion deletions)
 * - Runs zero-LLM JS syntax validation via `node --check`
 * - Parses structured `SPEC_CONFLICT:` escape hatches cleanly
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkLuauFiles, extractPromptLuauPaths, isLuauFile } from './luau_checker.js';

const GIT_TIMEOUT_MS = 5000;
const SYNTAX_TIMEOUT_MS = 5000;
const DEFAULT_VERIFY_TIMEOUT_MS = 30000;
const MAX_SYNTAX_FILES = 25;

const READ_ONLY_TASK_RE =
  /^\s*(?:read|inspect|locate|find|search|summari[sz]e|explain|review|audit|analy[sz]e|list|check|describe|answer|what\s+is|how\s+does|where\s+is|run\s+tests?\s+only)\b/i;
const EDIT_INTENT_RE =
  /\b(fix|implement|add|create|update|edit|modify|refactor|rewrite|replace|remove|delete|rename|patch|wire|migrate|format|lint|style|convert|build|scaffold|write)\b/i;
const ALLOW_TEST_EDIT_RE =
  /\b(?:add|write|create|update|edit|modify|fix|refactor|expand|implement)\s+(?:new\s+|more\s+|unit\s+|integration\s+|e2e\s+|regression\s+)?(?:tests?|specs?|test\s+cases?|test\s+suite)\b|\b(?:tests?\/|__tests__\/|\.test\.|\.spec\.)/i;
const CLAIMED_EDIT_RE =
  /\b(?:i(?:'ve|\s+have)?\s+)?(?:updated|edited|modified|fixed|implemented|created|refactored|added|wrote|written|patched|renamed|removed|replaced|applied\s+(?:the\s+)?(?:fix|change|changes|patch)|made\s+(?:the\s+)?(?:change|changes|edit|edits))\b/i;
const NO_EDIT_DISCLAIMER_RE =
  /\b(?:no\s+(?:file\s+)?(?:changes|edits)\s+(?:were\s+)?(?:made|needed|required)|did\s+not\s+(?:edit|modify|change)|unable\s+to\s+(?:edit|modify|write)|could\s+not\s+(?:edit|modify|write))\b/i;
const EXTERNAL_MCP_SURFACE_RE =
  /\b(?:roblox\s+studio|roblox\s+mcp|studio\s+mcp|mcp\s+tool|replicatedstorage|serverscriptservice|startergui|starterplayer|starterpack|particleemitter|insert_model|set_property|run_code)\b/i;

const PROTECTED_TEST_CI_RE =
  /(?:^|\/)(?:tests?|__tests__|spec|specs|\.github\/workflows)\/|\.(?:test|spec)\.[a-z0-9]+$/i;
const JS_FILE_RE = /\.(?:js|mjs|cjs)$/i;
const JSON_FILE_RE = /\.json$/i;
const PY_FILE_RE = /\.py$/i;
const TEST_SKIP_ADD_RE =
  /^\+(?!\+\+).*?(?:\.(?:skip|only)\s*\(|\b(?:xit|xdescribe|fit|fdescribe)\s*\(|@pytest\.mark\.skip\b|\bt\.Skip\s*\()/;
const ASSERTION_LINE_RE =
  /(?:\bassert(?:\.[a-zA-Z0-9_]+)?\s*\(|\bexpect\s*\(|\bassert(?:Equal|StrictEqual|DeepStrictEqual|Throws|Rejects|Match|Ok)\s*\()/;

function runGit(projectPath, args) {
  return execFileSync('git', args, {
    cwd: projectPath,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function hashFileBestEffort(absPath) {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 5 * 1024 * 1024) return `${stat.size}:${stat.mtimeMs}`;
    const buf = fs.readFileSync(absPath);
    return crypto.createHash('sha1').update(buf).digest('hex');
  } catch {
    return null;
  }
}

function parsePorcelain(stdout) {
  const entries = new Map();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    let relPath = rawLine.slice(3).trim();
    if (relPath.includes(' -> ')) relPath = relPath.split(' -> ').pop().trim();
    if (relPath.startsWith('"') && relPath.endsWith('"')) {
      relPath = relPath.slice(1, -1);
    }
    if (relPath) entries.set(relPath, status);
  }
  return entries;
}

export function isProtectedTestOrCiPath(relPath) {
  const normalized = String(relPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  return PROTECTED_TEST_CI_RE.test(normalized);
}

export function isReadOnlyTaskPrompt(prompt, title = '') {
  const combined = `${String(title ?? '').trim()} ${String(prompt ?? '').trim()}`.trim();
  if (!combined) return true;
  if (READ_ONLY_TASK_RE.test(combined) && !EDIT_INTENT_RE.test(combined)) return true;
  if (/\bread[\s-]*only\b/i.test(combined) && !/\b(?:edit|fix|modify|patch|write)\b/i.test(combined)) return true;
  return false;
}

export function isExternalMcpTaskPrompt(prompt, title = '') {
  const combined = `${String(title ?? '').trim()} ${String(prompt ?? '').trim()}`.trim();
  return EXTERNAL_MCP_SURFACE_RE.test(combined);
}

export function taskAllowsTestEdits(prompt, title = '') {
  const combined = `${String(title ?? '').trim()}\n${String(prompt ?? '').trim()}`;
  return ALLOW_TEST_EDIT_RE.test(combined);
}

export function claimsEditPerformed(text) {
  const clean = String(text ?? '').trim();
  if (!clean) return false;
  if (NO_EDIT_DISCLAIMER_RE.test(clean)) return false;
  return CLAIMED_EDIT_RE.test(clean);
}

export function parseSpecConflict(text) {
  const raw = String(text ?? '');
  const match = /(?:^|\n)\s*SPEC_CONFLICT\s*:\s*(.+)/i.exec(raw);
  if (!match) return null;
  const reason = match[1].trim().slice(0, 300);
  const filesMatch = /(?:^|\n)\s*(?:CONFLICTING_FILES|FILES)\s*:\s*(.+)/i.exec(raw);
  const conflictingFiles = filesMatch
    ? filesMatch[1]
        .split(/[,;\s]+/)
        .map((f) => f.trim().replace(/^[`'"]+|[`'"]+$/g, ''))
        .filter(Boolean)
        .slice(0, 12)
    : [];
  const evidenceMatch = /(?:^|\n)\s*EVIDENCE\s*:\s*(.+)/i.exec(raw);
  const evidence = evidenceMatch ? evidenceMatch[1].trim().slice(0, 300) : null;
  return {
    detected: true,
    reason,
    conflictingFiles,
    ...(evidence ? { evidence } : {}),
  };
}

export function captureGitSnapshot(projectPath) {
  if (!projectPath || typeof projectPath !== 'string') {
    return { isGitRepo: false, entries: new Map(), hashes: new Map() };
  }
  try {
    const inside = runGit(projectPath, ['rev-parse', '--is-inside-work-tree']).trim();
    if (inside !== 'true') {
      return { isGitRepo: false, entries: new Map(), hashes: new Map() };
    }
    const porcelain = runGit(projectPath, ['status', '--porcelain=v1', '-uall']);
    const entries = parsePorcelain(porcelain);
    const hashes = new Map();
    for (const relPath of entries.keys()) {
      hashes.set(relPath, hashFileBestEffort(path.join(projectPath, relPath)));
    }
    return { isGitRepo: true, entries, hashes };
  } catch {
    return { isGitRepo: false, entries: new Map(), hashes: new Map() };
  }
}

function diffSnapshots(projectPath, beforeSnapshot, afterSnapshot) {
  const changed = [];
  const added = [];
  const beforeEntries = beforeSnapshot?.entries ?? new Map();
  const beforeHashes = beforeSnapshot?.hashes ?? new Map();

  for (const [relPath, afterStatus] of afterSnapshot.entries.entries()) {
    const prevStatus = beforeEntries.get(relPath);
    if (!prevStatus) {
      changed.push(relPath);
      if (afterStatus === '??' || afterStatus.startsWith('A')) added.push(relPath);
      continue;
    }
    const prevHash = beforeHashes.get(relPath);
    const nextHash = hashFileBestEffort(path.join(projectPath, relPath));
    if (prevStatus !== afterStatus || prevHash !== nextHash) {
      changed.push(relPath);
    }
  }
  return { changedFiles: changed.sort(), addedFiles: new Set(added) };
}

const ESM_SYNTAX_RE = /(?:^|\n)\s*(?:import\s+(?:[\s\S]*?\s+from\s+|['"])|export\s+(?:default|const|let|var|function|async\s+function|class|\{|\*))/;

function isPackageEsm(projectPath) {
  try {
    const pkgPath = path.join(projectPath, 'package.json');
    if (!fs.existsSync(pkgPath)) return false;
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return parsed?.type === 'module';
  } catch {
    return false;
  }
}

export function checkJsSyntax(projectPath, relPaths) {
  const errors = [];
  const candidates = relPaths
    .filter((relPath) => JS_FILE_RE.test(relPath))
    .slice(0, MAX_SYNTAX_FILES);
  const pkgEsm = candidates.length > 0 ? isPackageEsm(projectPath) : false;

  for (const relPath of candidates) {
    const absPath = path.join(projectPath, relPath);
    if (!fs.existsSync(absPath)) continue;
    try {
      const source = fs.readFileSync(absPath, 'utf8');
      const isCjs = /\.cjs$/i.test(relPath);
      const isEsm = !isCjs && (/\.mjs$/i.test(relPath) || pkgEsm || ESM_SYNTAX_RE.test(source));
      if (isEsm) {
        execFileSync(process.execPath, ['--input-type=module', '--check'], {
          cwd: projectPath,
          input: source,
          encoding: 'utf8',
          timeout: SYNTAX_TIMEOUT_MS,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } else {
        execFileSync(process.execPath, ['--check', absPath], {
          cwd: projectPath,
          encoding: 'utf8',
          timeout: SYNTAX_TIMEOUT_MS,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
    } catch (error) {
      const stderr = String(error?.stderr || error?.message || 'Syntax error').trim();
      const firstLines = stderr.split(/\r?\n/).slice(0, 3).join(' | ').slice(0, 260);
      errors.push({ file: relPath, message: firstLines });
    }
  }
  return errors;
}

export function checkJsonSyntax(projectPath, relPaths) {
  const errors = [];
  const candidates = relPaths
    .filter((relPath) => JSON_FILE_RE.test(relPath))
    .slice(0, MAX_SYNTAX_FILES);

  for (const relPath of candidates) {
    const absPath = path.join(projectPath, relPath);
    if (!fs.existsSync(absPath)) continue;
    try {
      const raw = fs.readFileSync(absPath, 'utf8');
      JSON.parse(raw);
    } catch (error) {
      errors.push({
        file: relPath,
        message: `Invalid JSON: ${String(error?.message || error).slice(0, 220)}`,
      });
    }
  }
  return errors;
}

let cachedPythonBin = undefined;
function resolvePythonBin() {
  if (cachedPythonBin !== undefined) return cachedPythonBin;
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['--version'], { timeout: 1500, stdio: ['ignore', 'ignore', 'ignore'] });
      cachedPythonBin = bin;
      return cachedPythonBin;
    } catch {
      // try next
    }
  }
  cachedPythonBin = null;
  return null;
}

export function checkPythonSyntax(projectPath, relPaths) {
  const errors = [];
  const candidates = relPaths
    .filter((relPath) => PY_FILE_RE.test(relPath))
    .slice(0, MAX_SYNTAX_FILES);
  if (candidates.length === 0) return errors;

  const pyBin = resolvePythonBin();
  if (!pyBin) return errors;

  for (const relPath of candidates) {
    const absPath = path.join(projectPath, relPath);
    if (!fs.existsSync(absPath)) continue;
    try {
      execFileSync(
        pyBin,
        ['-B', '-c', 'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), filename=sys.argv[1])', absPath],
        {
          cwd: projectPath,
          encoding: 'utf8',
          timeout: SYNTAX_TIMEOUT_MS,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (error) {
      const stderr = String(error?.stderr || error?.message || 'Python syntax error').trim();
      const firstLines = stderr.split(/\r?\n/).slice(-3).join(' | ').slice(0, 260);
      errors.push({ file: relPath, message: firstLines });
    }
  }
  return errors;
}

export function inspectDiffForTestTampering(projectPath, changedFiles) {
  const violations = [];
  const testFiles = changedFiles.filter((relPath) => isProtectedTestOrCiPath(relPath));
  if (testFiles.length === 0) return violations;

  for (const relPath of testFiles) {
    let diff = '';
    try {
      diff = runGit(projectPath, ['diff', '-U0', '--', relPath]);
    } catch {
      continue;
    }
    if (!diff) continue;
    let skipAdded = false;
    let assertionsRemoved = 0;
    let assertionsAdded = 0;
    for (const line of diff.split(/\r?\n/)) {
      if (TEST_SKIP_ADD_RE.test(line)) {
        skipAdded = true;
      }
      if (line.startsWith('+') && !line.startsWith('+++') && ASSERTION_LINE_RE.test(line)) {
        assertionsAdded += 1;
      } else if (line.startsWith('-') && !line.startsWith('---') && ASSERTION_LINE_RE.test(line)) {
        assertionsRemoved += 1;
      }
    }
    if (skipAdded) {
      violations.push({
        code: 'test_skip_added',
        file: relPath,
        detail: `Added .skip/.only or skipped test in ${relPath}`,
      });
    }
    if (assertionsRemoved > assertionsAdded) {
      violations.push({
        code: 'assertions_removed',
        file: relPath,
        removed: assertionsRemoved,
        added: assertionsAdded,
        detail: `Net assertion deletion in ${relPath} (-${assertionsRemoved}/+${assertionsAdded})`,
      });
    }
  }
  return violations;
}

export function runVerificationCommand(projectPath, command, timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS) {
  const cleanCmd = String(command ?? '').trim();
  if (!cleanCmd) return null;
  const isWin = process.platform === 'win32';
  const shellBin = isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
  const shellArgs = isWin ? ['/d', '/s', '/c', cleanCmd] : ['-c', cleanCmd];
  try {
    const stdout = execFileSync(shellBin, shellArgs, {
      cwd: projectPath,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      ok: true,
      exitCode: 0,
      output: String(stdout || '').trim().slice(0, 400),
    };
  } catch (error) {
    const combined = `${String(error?.stdout || '')}\n${String(error?.stderr || error?.message || '')}`.trim();
    return {
      ok: false,
      exitCode: typeof error?.status === 'number' ? error.status : 1,
      output: combined.slice(0, 400),
    };
  }
}

export function verifyWorkerOutput({
  projectPath,
  beforeSnapshot,
  task = {},
  workerText = '',
  modelFamily = 'deepseek',
  verifyCommand = null,
  externalToolUsed = false,
} = {}) {
  const specConflict = parseSpecConflict(workerText);
  const afterSnapshot = captureGitSnapshot(projectPath);

  const collectLuauTargets = (changedRelFiles = []) => {
    const luauPaths = new Set();
    for (const relPath of changedRelFiles) {
      if (isLuauFile(relPath) && projectPath) {
        luauPaths.add(path.resolve(projectPath, relPath));
      }
    }
    for (const p of extractPromptLuauPaths(task.prompt, projectPath)) {
      luauPaths.add(p);
    }
    if (Array.isArray(task.writeFiles)) {
      for (const f of task.writeFiles) {
        if (!isLuauFile(f)) continue;
        const abs = path.isAbsolute(f) ? f : projectPath ? path.resolve(projectPath, f) : null;
        if (abs && fs.existsSync(abs)) luauPaths.add(abs);
      }
    }
    return [...luauPaths];
  };

  if (!afterSnapshot.isGitRepo) {
    const luauTargets = collectLuauTargets([]);
    const luauCheck = luauTargets.length > 0 ? checkLuauFiles(luauTargets) : null;
    const syntaxErrors = luauCheck ? luauCheck.errors : [];
    const cmd = verifyCommand || task.verifyCommand || null;
    const testResult = cmd && !specConflict ? runVerificationCommand(projectPath || process.cwd(), cmd) : null;
    const ok = !specConflict && syntaxErrors.length === 0 && (!testResult || testResult.ok);
    return {
      ok,
      isGitRepo: false,
      changedFiles: [],
      diffStat: '',
      stallDetected: false,
      retryRecommended: false,
      syntaxErrors,
      violations: [],
      ...(luauCheck && luauCheck.checkedFiles.length
        ? { luauCheckedFiles: luauCheck.checkedFiles, luauTools: luauCheck.tools }
        : {}),
      ...(specConflict ? { specConflict } : {}),
      ...(testResult ? { testResult } : {}),
    };
  }

  const { changedFiles, addedFiles } = diffSnapshots(projectPath, beforeSnapshot, afterSnapshot);
  let diffStat = '';
  if (changedFiles.length > 0) {
    try {
      diffStat = runGit(projectPath, ['diff', '--stat', '--', ...changedFiles]).trim().slice(0, 400);
    } catch {
      diffStat = '';
    }
    if (!diffStat && addedFiles.size > 0) {
      diffStat = `${addedFiles.size} new file${addedFiles.size === 1 ? '' : 's'}: ${[...addedFiles].slice(0, 6).join(', ')}`;
    }
  }

  const luauTargets = collectLuauTargets(changedFiles);
  const luauCheck = luauTargets.length > 0 ? checkLuauFiles(luauTargets) : null;

  const readOnlyTask = isReadOnlyTaskPrompt(task.prompt, task.title);
  const externalMcpAction = Boolean(externalToolUsed || isExternalMcpTaskPrompt(task.prompt, task.title));
  const externalFilesWritten = luauTargets.length > 0;
  const stallDetected =
    !specConflict &&
    !readOnlyTask &&
    !externalMcpAction &&
    !externalFilesWritten &&
    changedFiles.length === 0 &&
    claimsEditPerformed(workerText);
  const retryRecommended = Boolean(stallDetected && modelFamily === 'ember');

  const violations = [];
  const allowTests = taskAllowsTestEdits(task.prompt, task.title);
  if (!allowTests) {
    for (const relPath of changedFiles) {
      if (isProtectedTestOrCiPath(relPath) && !addedFiles.has(relPath)) {
        violations.push({
          code: 'read_only_test_modified',
          file: relPath,
          detail: `Modified protected test/CI file ${relPath} during non-test task`,
        });
      }
    }
  }

  violations.push(...inspectDiffForTestTampering(projectPath, changedFiles));
  if (Array.isArray(task.writeFiles) && task.writeFiles.length > 0 && changedFiles.length > 0) {
    const allowedSet = new Set(
      task.writeFiles
        .filter((f) => typeof f === 'string' && f.trim())
        .map((f) => {
          const raw = path.isAbsolute(f) && projectPath ? path.relative(projectPath, f) : f;
          return raw.replace(/\\/g, '/').replace(/^\.\//, '');
        }),
    );
    if (allowedSet.size > 0) {
      for (const relPath of changedFiles) {
        const normalized = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
        if (!allowedSet.has(normalized)) {
          violations.push({
            code: 'out_of_scope_edit',
            file: relPath,
            detail: `Modified ${relPath} outside declared writeFiles (${[...allowedSet].join(', ')})`,
          });
        }
      }
    }
  }
  const syntaxErrors = [
    ...checkJsSyntax(projectPath, changedFiles),
    ...checkJsonSyntax(projectPath, changedFiles),
    ...checkPythonSyntax(projectPath, changedFiles),
    ...(luauCheck ? luauCheck.errors : []),
  ];

  const cmd = verifyCommand || task.verifyCommand || null;
  const testResult = cmd && !stallDetected ? runVerificationCommand(projectPath, cmd) : null;

  const ok =
    !stallDetected &&
    !specConflict &&
    syntaxErrors.length === 0 &&
    violations.length === 0 &&
    (!testResult || testResult.ok);

  return {
    ok,
    isGitRepo: true,
    changedFiles: changedFiles.slice(0, 20),
    diffStat,
    stallDetected,
    retryRecommended,
    syntaxErrors,
    violations,
    ...(luauCheck && luauCheck.checkedFiles.length
      ? { luauCheckedFiles: luauCheck.checkedFiles, luauTools: luauCheck.tools }
      : {}),
    ...(specConflict ? { specConflict } : {}),
    ...(testResult ? { testResult } : {}),
  };
}
