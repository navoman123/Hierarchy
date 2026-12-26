/**
 * Per-project Git-backed memory repository:
 *   MEMORY.md, CODEBASE_MAP.md, Markdown notes under notes/ and archive/,
 *   and temporary swarm blackboards under swarms/<runId>/.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  MEMORY_FILES,
  MEMORY_LIMITS,
  MEMORY_WIKI_LINK_RE,
  extractWikiLinks,
  hierarchyPaths,
  resolveHierarchyHome,
  wikiTargetToPath,
} from '../contracts.js';
import { prepareLesson, scrubSecrets } from './scrubber.js';

const GIT_IDENTITY = [
  '-c',
  'user.name=Hierarchy Memory',
  '-c',
  'user.email=memory@hierarchy.local',
  '-c',
  'commit.gpgsign=false',
];

const MAX_CONTEXT_CHARS = MEMORY_LIMITS.MAX_CONTEXT_TOKENS * 4;
const MIN_NOTE_CONTENT_CHARS = 120;
const META_TOKEN_RE = /\[\s*(pinned|used|last_used|created|source|contradiction)\s*:\s*([^\]]*?)\s*\]/gi;
const CONFLICT_MARKER_LINE_RE = /^(?:<{7}|={7}|>{7})(?:\s|$)/;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'these', 'those', 'into', 'onto',
  'over', 'under', 'about', 'after', 'before', 'while', 'when', 'where', 'which', 'what',
  'who', 'why', 'how', 'all', 'any', 'some', 'each', 'every', 'not', 'but', 'are', 'was',
  'were', 'been', 'being', 'have', 'has', 'had', 'does', 'did', 'doing', 'will', 'would',
  'could', 'should', 'can', 'may', 'might', 'must', 'use', 'uses', 'used', 'using', 'make',
  'makes', 'made', 'please', 'fix', 'fixes', 'fixed', 'add', 'adds', 'added', 'update',
  'updates', 'updated', 'change', 'changes', 'changed', 'file', 'files', 'code', 'project',
  'issue', 'bug', 'feature', 'work', 'need', 'needs', 'want', 'help', 'check', 'test',
  'tests', 'run', 'runs', 'running', 'our', 'your', 'their', 'them', 'then', 'than', 'there',
  'here', 'also', 'only', 'just', 'like', 'more', 'most', 'very', 'should', 'still', 'such',
]);

let tmpCounter = 0;

export function nowToIso(now = () => new Date()) {
  const value = typeof now === 'function' ? now() : now;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}

export function sanitizeProjectId(projectId) {
  const value = String(projectId ?? '');
  if (
    !value ||
    value === '.' ||
    value.includes('..') ||
    !/^[A-Za-z0-9._-]+$/.test(value)
  ) {
    throw new Error(`Invalid projectId: ${JSON.stringify(projectId)}`);
  }
  return value;
}

function sanitizeSegment(raw, label) {
  const value = String(raw ?? '').trim();
  if (!value || value === '.' || value === '..' || value.includes('..')) {
    throw new Error(`Invalid ${label} segment: ${JSON.stringify(raw)}`);
  }
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
    throw new Error(`Invalid ${label} segment: ${JSON.stringify(raw)}`);
  }
  return cleaned;
}

/** Normalize 'auth', 'auth/gotchas', 'notes/auth.md' -> 'auth' / 'auth/gotchas'. */
export function normalizeNoteSlug(noteOrFile) {
  let raw = String(noteOrFile ?? '').trim().replace(/\\/g, '/');
  if (!raw) throw new Error('Note name is required');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new Error(`Invalid note path: ${JSON.stringify(noteOrFile)}`);
  }
  if (raw.startsWith('notes/')) raw = raw.slice('notes/'.length);
  if (raw.endsWith('.md')) raw = raw.slice(0, -3);
  const rawSegments = raw.split('/').filter((seg) => seg.length > 0);
  if (!rawSegments.length) throw new Error(`Invalid note path: ${JSON.stringify(noteOrFile)}`);
  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..' || seg.includes('..')) {
      throw new Error(`Invalid note path: ${JSON.stringify(noteOrFile)}`);
    }
  }
  const segments = rawSegments.map((seg) => sanitizeSegment(seg, 'note'));
  return segments.join('/');
}

export function notePathForSlug(slug) {
  return `notes/${slug}.md`;
}

export function noteSlugFromPath(relPath) {
  const clean = String(relPath ?? '').replace(/\\/g, '/');
  if (clean.startsWith('notes/') && clean.endsWith('.md')) {
    return clean.slice('notes/'.length, -3);
  }
  return clean.replace(/\.md$/i, '');
}

export function prettifyTitle(slug) {
  const base = String(slug ?? '').split('/').filter(Boolean).pop() || 'Notes';
  const words = base.replace(/\.md$/i, '').replace(/[-_]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 'Notes';
  return words.map((word) => word.slice(0, 1).toUpperCase() + word.slice(1)).join(' ');
}

/** Normalized lesson text used for duplicate/merge detection. */
export function normalizeLessonText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(MEMORY_WIKI_LINK_RE, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseEntryBody(body, { mtimeIso = null, nowIso = null, raw = null } = {}) {
  const rawLine = raw ?? `- ${body}`;
  const links = extractWikiLinks(body);
  const sources = [];
  const contradictions = [];
  let pinned = false;
  let used = 0;
  let lastUsed = null;
  let created = null;

  let text = body.replace(/\[\[[^\]]*\]\]/g, ' ');

  text = text.replace(META_TOKEN_RE, (match, keyRaw, valueRaw) => {
    const key = keyRaw.toLowerCase();
    const value = String(valueRaw ?? '').trim();
    if (key === 'pinned') {
      pinned = /^(?:true|1|yes)$/i.test(value);
    } else if (key === 'used') {
      const parsed = Number.parseInt(value, 10);
      used = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    } else if (key === 'last_used') {
      lastUsed = !value || value.toLowerCase() === 'null' ? null : value;
    } else if (key === 'created') {
      created = !value || value.toLowerCase() === 'null' ? null : value;
    } else if (key === 'source') {
      if (value && !sources.includes(value)) sources.push(value);
    } else if (key === 'contradiction') {
      for (const part of value.split(/[,;]/)) {
        const kind = part.trim();
        if (kind && !contradictions.includes(kind)) contradictions.push(kind);
      }
    }
    return ' ';
  });

  text = text.replace(/\s+/g, ' ').trim();

  return {
    text,
    pinned,
    used,
    lastUsed,
    created: created ?? mtimeIso ?? nowIso ?? null,
    sources,
    links,
    contradictions,
    raw: rawLine.trim(),
  };
}

/**
 * Parse a notes/*.md or archive/*.md file. Returns { title, entries, preamble }.
 */
export function parseNoteContent(content, { filePath = '', mtimeIso = null, nowIso = null } = {}) {
  const lines = String(content ?? '').replace(/\r\n?/g, '\n').split('\n');
  let title = '';
  const preamble = [];
  const entries = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!title) {
      const heading = trimmed.match(/^#\s+(.+?)\s*$/);
      if (heading) {
        title = heading[1];
        continue;
      }
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      // Preserve extra headings as preamble text.
      if (trimmed.length) preamble.push(trimmed);
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    if (bullet) {
      const entry = parseEntryBody(bullet[1], { mtimeIso, nowIso, raw: line });
      if (entry.text || entry.links.length || entry.sources.length) {
        entries.push(entry);
      }
      continue;
    }
    if (trimmed) preamble.push(trimmed);
  }

  if (!title) title = prettifyTitle(noteSlugFromPath(filePath));
  return { title, entries, preamble };
}

export function formatEntry(entry) {
  const text = String(entry?.text ?? '').replace(/\s+/g, ' ').trim();
  const parts = [`- ${text}`];
  if (entry?.pinned) parts.push('[pinned: true]');
  const used = Number.isFinite(Number(entry?.used)) && Number(entry.used) > 0 ? Math.floor(Number(entry.used)) : 0;
  parts.push(`[used: ${used}]`);
  parts.push(`[last_used: ${entry?.lastUsed ? entry.lastUsed : 'null'}]`);
  if (entry?.created) parts.push(`[created: ${entry.created}]`);
  const sources = Array.isArray(entry?.sources) ? entry.sources : [];
  for (const source of sources) {
    if (source) parts.push(`[source: ${String(source).replace(/\s+/g, ' ').trim()}]`);
  }
  const contradictions = Array.isArray(entry?.contradictions) ? entry.contradictions : [];
  for (const kind of contradictions) {
    if (kind) parts.push(`[contradiction: ${kind}]`);
  }
  const links = Array.isArray(entry?.links) ? entry.links : [];
  for (const link of links) {
    if (link) parts.push(`[[${link}]]`);
  }
  return parts.join(' ').trimEnd();
}

export function formatNoteContent(title, entries = [], preamble = []) {
  const lines = [`# ${String(title || 'Notes').trim()}`, ''];
  if (Array.isArray(preamble) && preamble.length) {
    for (const line of preamble) {
      if (String(line).trim()) lines.push(String(line).trim());
    }
    lines.push('');
  }
  for (const entry of entries) lines.push(formatEntry(entry));
  return `${lines.join('\n').trimEnd()}\n`;
}

export function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  tmpCounter += 1;
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${tmpCounter}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function validateMemoryReadPath(relPath) {
  if (typeof relPath !== 'string') throw new Error('Memory path must be a string');
  const raw = relPath.trim();
  if (!raw) throw new Error('Memory path is required');
  if (raw.includes('\\') || raw.includes('\0')) {
    throw new Error(`Invalid memory path (backslash not allowed): ${raw}`);
  }
  if (raw.startsWith('/') || path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
    throw new Error(`Invalid memory path (absolute paths not allowed): ${raw}`);
  }
  const segments = raw.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('..'))) {
    throw new Error(`Invalid memory path (traversal not allowed): ${raw}`);
  }
  const clean = segments.join('/');
  if (clean === MEMORY_FILES.MEMORY || clean === MEMORY_FILES.CODEBASE_MAP) return clean;
  if (
    segments.length >= 2 &&
    (segments[0] === MEMORY_FILES.NOTES_DIR || segments[0] === MEMORY_FILES.ARCHIVE_DIR) &&
    clean.toLowerCase().endsWith('.md')
  ) {
    return clean;
  }
  throw new Error(`Access to memory path is not allowed: ${clean}`);
}

function validateRepoRelPath(relPath) {
  const raw = String(relPath ?? '').trim();
  if (!raw || raw.includes('\\') || raw.startsWith('/') || path.isAbsolute(raw)) {
    throw new Error(`Invalid repository path: ${relPath}`);
  }
  const segments = raw.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('..'))) {
    throw new Error(`Invalid repository path: ${relPath}`);
  }
  return segments.join('/');
}

const STARTER_ATLAS_CANDIDATES = [
  { path: 'package.json', feature: 'Project metadata', symbols: 'name, scripts, dependencies' },
  { path: 'README.md', feature: 'Project overview', symbols: 'setup, usage' },
  { path: 'server/index.js', feature: 'Server entry', symbols: 'startup, routes' },
  { path: 'server/contracts.js', feature: 'Shared contracts', symbols: 'exports, constants' },
  { path: 'web/index.html', feature: 'Frame UI', symbols: 'app shell' },
  { path: 'web/app.js', feature: 'Frame client', symbols: 'bootstrap, state' },
  { path: 'src/index.js', feature: 'Source entry', symbols: 'entrypoint' },
  { path: 'src/index.ts', feature: 'Source entry', symbols: 'entrypoint' },
  { path: 'index.js', feature: 'Root entry', symbols: 'entrypoint' },
  { path: 'app.js', feature: 'App entry', symbols: 'entrypoint' },
];

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function buildStarterMemory(projectName = null) {
  const lines = ['# Project Memory', ''];
  if (projectName) {
    lines.push(`Project: ${projectName}`, '');
  }
  lines.push(
    '## Essentials',
    '- Read CODEBASE_MAP.md before exploring the codebase.',
    '- Record durable one-line lessons in notes/*.md.',
    '- Never store secrets, session summaries, or transient task status.',
    '- Pinned lessons are never auto-archived.',
    '',
    '## Index',
    '- [[CODEBASE_MAP]] - codebase atlas',
    '- [[notes/lessons]] - durable project lessons',
    '- [[notes/gotchas]] - pitfalls and fixes',
    '',
  );
  return lines.join('\n');
}

function buildStarterCodebaseMap(projectRoot = null) {
  const rows = [];
  if (projectRoot && isDirectory(projectRoot)) {
    for (const candidate of STARTER_ATLAS_CANDIDATES) {
      if (rows.length >= 12) break;
      if (isFile(path.join(projectRoot, candidate.path))) {
        rows.push(`- ${candidate.feature} -> ${candidate.path} (${candidate.symbols}) [[notes/gotchas]]`);
      }
    }
    const srcDir = path.join(projectRoot, 'src');
    if (isDirectory(srcDir) && rows.length < 12) {
      let entries = [];
      try {
        entries = fs.readdirSync(srcDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && /\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(entry.name))
          .map((entry) => entry.name)
          .sort()
          .slice(0, 3);
      } catch {
        entries = [];
      }
      for (const name of entries) {
        const rel = `src/${name}`;
        if (candidateAlready(rows, rel)) continue;
        rows.push(`- ${prettifyTitle(name)} -> ${rel} (entrypoint) [[notes/gotchas]]`);
      }
    }
  }
  if (!rows.length) {
    rows.push('- Project overview -> README.md (project entry) [[notes/gotchas]]');
  }
  const lines = [
    '# Codebase Map',
    '',
    '<!-- Rows: - Feature -> path (symbols) [[notes/note]] -->',
    '',
    ...rows,
  ];
  return `${lines.slice(0, MEMORY_LIMITS.MAX_CODEBASE_MAP_LINES).join('\n')}\n`;
}

function candidateAlready(rows, relPath) {
  return rows.some((row) => row.includes(`-> ${relPath} `) || row.includes(`-> ${relPath} (`) || row.endsWith(`-> ${relPath}`));
}

function buildContextText(memoryMd, codebaseMap, notes) {
  const parts = [
    `# Project Memory\n\n## MEMORY.md\n${memoryMd}`,
    `## CODEBASE_MAP.md\n${codebaseMap}`,
  ];
  for (const note of notes) {
    parts.push(`## ${note.path}\n${note.content}`);
  }
  return parts.join('\n\n');
}

function truncateBlock(text, maxChars) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  const marker = '\n...[truncated]';
  if (maxChars <= 0) return '';
  if (maxChars <= marker.length) return value.slice(0, maxChars);
  return `${value.slice(0, maxChars - marker.length).trimEnd()}${marker}`;
}

function tokenizeKeywords(text) {
  const out = new Set();
  const lower = String(text ?? '').toLowerCase();
  for (const token of lower.match(/[a-z0-9][a-z0-9_-]*/g) || []) {
    if (token.length < 3) continue;
    if (STOPWORDS.has(token)) continue;
    out.add(token);
    if (/[_-]/.test(token)) {
      for (const part of token.split(/[_-]+/)) {
        if (part.length >= 3 && !STOPWORDS.has(part)) out.add(part);
      }
    }
  }
  return out;
}

function lastUsedMs(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function maxIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return lastUsedMs(a) >= lastUsedMs(b) ? a : b;
}

function entrySummary(entries) {
  const used = entries.reduce((sum, entry) => sum + (Number(entry.used) || 0), 0);
  let lastUsed = null;
  let pinned = false;
  for (const entry of entries) {
    lastUsed = maxIso(lastUsed, entry.lastUsed);
    if (entry.pinned) pinned = true;
  }
  return { used, lastUsed, pinned };
}

export class MemoryRepo {
  constructor({ home = resolveHierarchyHome(), now = () => new Date(), projectManager = null } = {}) {
    this.home = resolveHierarchyHome(home);
    this.now = now;
    this.projectManager = projectManager;
    this._locks = new Map();
    this._roots = new Map();
    this._projectNames = new Map();
  }

  getProjectDir(projectId) {
    return hierarchyPaths.memoryDir(sanitizeProjectId(projectId), this.home);
  }

  memoryDirFor(projectId) {
    return this.getProjectDir(projectId);
  }

  isInitialized(projectId) {
    return fs.existsSync(path.join(this.getProjectDir(projectId), '.git'));
  }

  setProjectRoot(projectId, projectRoot) {
    const pid = sanitizeProjectId(projectId);
    if (projectRoot) this._roots.set(pid, path.resolve(String(projectRoot)));
  }

  getProjectRoot(projectId) {
    const pid = sanitizeProjectId(projectId);
    return this._roots.get(pid) ?? null;
  }

  _git(projectId, args, { allowFailure = false } = {}) {
    const cwd = this.getProjectDir(projectId);
    const result = spawnSync('git', [...GIT_IDENTITY, ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) {
      if (allowFailure) {
        return { ok: false, status: -1, stdout: '', stderr: result.error.message };
      }
      throw result.error;
    }
    const ok = result.status === 0;
    if (!ok && !allowFailure) {
      const detail = String(result.stderr || result.stdout || '').trim();
      throw new Error(`git ${args.join(' ')} failed: ${detail}`);
    }
    if (allowFailure) {
      return { ok, status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    }
    return result.stdout ?? '';
  }

  async withProjectLock(projectId, fn) {
    const pid = sanitizeProjectId(projectId);
    const prev = this._locks.get(pid) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => {}).then(() => gate);
    this._locks.set(pid, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this._locks.get(pid) === tail) this._locks.delete(pid);
    }
  }

  initProject(projectId, { projectName = null, projectRoot = null } = {}) {
    const pid = sanitizeProjectId(projectId);
    const dir = this.getProjectDir(pid);
    const fresh = !fs.existsSync(path.join(dir, '.git'));

    fs.mkdirSync(dir, { recursive: true });
    for (const sub of [MEMORY_FILES.NOTES_DIR, MEMORY_FILES.ARCHIVE_DIR, MEMORY_FILES.SWARMS_DIR]) {
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
    }

    if (projectRoot) this.setProjectRoot(pid, projectRoot);
    if (projectName) this._projectNames.set(pid, projectName);

    if (fresh) {
      this._git(pid, ['init', '-b', 'main']);
      const gitignorePath = path.join(dir, '.gitignore');
      if (!fs.existsSync(gitignorePath)) {
        atomicWriteFile(gitignorePath, 'swarms/\n*.tmp-*\n');
      }
      for (const sub of [MEMORY_FILES.NOTES_DIR, MEMORY_FILES.ARCHIVE_DIR]) {
        const keepPath = path.join(dir, sub, '.gitkeep');
        if (!fs.existsSync(keepPath)) fs.writeFileSync(keepPath, '', 'utf8');
      }
    }

    const created = [];
    const memoryPath = path.join(dir, MEMORY_FILES.MEMORY);
    if (!fs.existsSync(memoryPath)) {
      atomicWriteFile(memoryPath, buildStarterMemory(projectName ?? this._projectNames.get(pid) ?? null));
      created.push(MEMORY_FILES.MEMORY);
    }
    const mapPath = path.join(dir, MEMORY_FILES.CODEBASE_MAP);
    if (!fs.existsSync(mapPath)) {
      const root = projectRoot ? path.resolve(String(projectRoot)) : this._roots.get(pid) ?? null;
      atomicWriteFile(mapPath, buildStarterCodebaseMap(root && isDirectory(root) ? root : null));
      created.push(MEMORY_FILES.CODEBASE_MAP);
    }

    if (fresh) {
      this.commitAll(pid, 'memory: initialize project memory', { allowEmpty: true });
    } else if (created.length) {
      this.commitAll(pid, 'memory: initialize missing starter files');
    }

    return {
      projectId: pid,
      dir,
      initialized: fresh,
      created,
    };
  }

  getHead(projectId) {
    const pid = sanitizeProjectId(projectId);
    const dir = this.getProjectDir(pid);
    if (!fs.existsSync(path.join(dir, '.git'))) return null;
    const res = this._git(pid, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
    if (!res.ok) return null;
    const sha = res.stdout.trim();
    return sha || null;
  }

  commitExists(projectId, sha) {
    if (typeof sha !== 'string' || !/^[0-9a-fA-F]{4,40}$/.test(sha)) return false;
    const res = this._git(projectId, ['cat-file', '-e', `${sha}^{commit}`], { allowFailure: true });
    return res.ok;
  }

  getFileAtCommit(projectId, sha, relPath) {
    const pid = sanitizeProjectId(projectId);
    if (typeof sha !== 'string' || !/^[0-9a-fA-F]{4,40}$/.test(sha)) return null;
    let clean;
    try {
      clean = validateRepoRelPath(relPath);
    } catch {
      return null;
    }
    if (!fs.existsSync(path.join(this.getProjectDir(pid), '.git'))) return null;
    const res = this._git(pid, ['show', `${sha}:${clean}`], { allowFailure: true });
    return res.ok ? res.stdout : null;
  }

  getLog(projectId, args) {
    const pid = sanitizeProjectId(projectId);
    const dir = this.getProjectDir(pid);
    if (!fs.existsSync(path.join(dir, '.git'))) return '';
    const gitArgs = Array.isArray(args) ? args : args ? [String(args)] : ['--oneline', '-n', '50'];
    const res = this._git(pid, ['log', ...gitArgs], { allowFailure: true });
    return res.ok ? res.stdout : '';
  }

  commitAll(projectId, message, { allowEmpty = false } = {}) {
    const pid = sanitizeProjectId(projectId);
    const dir = this.getProjectDir(pid);
    if (!fs.existsSync(path.join(dir, '.git'))) {
      throw new Error('Memory repository is not initialized');
    }
    const baseSha = this.getHead(pid);
    // swarms/ is fully ignored by .gitignore, so plain add/status skip transient blackboards.
    const status = this._git(pid, ['status', '--porcelain']);
    if (status.trim()) {
      this._git(pid, ['add', '-A', '--', '.']);
      const staged = this._git(pid, ['diff', '--cached', '--quiet'], { allowFailure: true });
      if (staged.ok && !allowEmpty) {
        return { commitSha: baseSha, baseSha, committed: false };
      }
    } else if (!allowEmpty) {
      return { commitSha: baseSha, baseSha, committed: false };
    }
    const commitArgs = ['commit'];
    if (allowEmpty) commitArgs.push('--allow-empty');
    commitArgs.push('-m', String(message ?? 'memory: update'));
    this._git(pid, commitArgs);
    const commitSha = this.getHead(pid);
    return { commitSha, baseSha, committed: true };
  }

  _walkMd(projectId, prefix) {
    const dirAbs = path.join(this.getProjectDir(projectId), prefix);
    const out = [];
    if (!isDirectory(dirAbs)) return out;
    const walk = (abs, relPrefix) => {
      let entries;
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const childAbs = path.join(abs, entry.name);
        const rel = `${relPrefix}${entry.name}`;
        if (entry.isDirectory()) {
          walk(childAbs, `${rel}/`);
        } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          out.push(rel);
        }
      }
    };
    walk(dirAbs, `${prefix}/`);
    return out;
  }

  listActiveNotePaths(projectId) {
    return this._walkMd(sanitizeProjectId(projectId), MEMORY_FILES.NOTES_DIR);
  }

  listArchiveNotePaths(projectId) {
    return this._walkMd(sanitizeProjectId(projectId), MEMORY_FILES.ARCHIVE_DIR);
  }

  _readText(projectId, relPath) {
    const abs = path.join(this.getProjectDir(projectId), ...relPath.split('/'));
    try {
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return '';
    }
  }

  _readNote(projectId, relPath) {
    const pid = sanitizeProjectId(projectId);
    const abs = path.join(this.getProjectDir(pid), ...relPath.split('/'));
    const content = fs.readFileSync(abs, 'utf8');
    const stat = fs.statSync(abs);
    const parsed = parseNoteContent(content, {
      filePath: relPath,
      mtimeIso: stat.mtime.toISOString(),
      nowIso: nowToIso(this.now),
    });
    return {
      ...parsed,
      path: relPath,
      absPath: abs,
      content,
      mtimeIso: stat.mtime.toISOString(),
    };
  }

  readFile(projectId, relPath) {
    const pid = sanitizeProjectId(projectId);
    const clean = validateMemoryReadPath(relPath);
    const dir = this.getProjectDir(pid);
    const abs = path.join(dir, ...clean.split('/'));
    const relative = path.relative(dir, abs);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Invalid memory path: ${clean}`);
    }
    if (!isFile(abs)) {
      throw new Error(`Memory file not found: ${clean}`);
    }
    return fs.readFileSync(abs, 'utf8');
  }

  async recordLesson(projectId, entry, { expectedBaseSha } = {}) {
    const pid = sanitizeProjectId(projectId);
    return this.withProjectLock(pid, () => this._recordLessonUnlocked(pid, entry, { expectedBaseSha }));
  }

  _conflict(pid, file, expectedBaseSha, actualHeadSha, reason, conflictingLines) {
    const out = {
      ok: false,
      conflict: true,
      expectedBaseSha: expectedBaseSha ?? null,
      actualHeadSha: actualHeadSha ?? null,
      file,
      reason,
    };
    if (conflictingLines && conflictingLines.length) out.conflictingLines = conflictingLines;
    return out;
  }

  _recordLessonUnlocked(projectId, entryInput, { expectedBaseSha } = {}) {
    const entry = typeof entryInput === 'string' ? { text: entryInput } : { ...(entryInput || {}) };
    if (expectedBaseSha === undefined && entry.expectedBaseSha !== undefined) {
      expectedBaseSha = entry.expectedBaseSha;
    }
    const prepared = prepareLesson(entry.text ?? entry.lesson ?? '');
    if (!prepared.allowed) {
      return {
        ok: false,
        rejected: true,
        ruleId: prepared.ruleId ?? 'empty',
        reason: prepared.reason ?? 'Lesson rejected.',
      };
    }

    const slug = normalizeNoteSlug(entry.note || entry.file || entry.topic || 'lessons');
    const note = slug;
    const file = notePathForSlug(slug);

    const links = [];
    const addLink = (value) => {
      let target = String(value ?? '').trim();
      if (!target) return;
      const bracketed = target.match(/^\[\[([^\]]+)\]\]$/);
      if (bracketed) target = bracketed[1].trim();
      if (!target) return;
      target = scrubSecrets(target).replace(/\s+/g, ' ').trim();
      if (target && !links.includes(target)) links.push(target);
    };
    for (const link of extractWikiLinks(prepared.text)) addLink(link);
    let text = prepared.text
      .replace(MEMORY_WIKI_LINK_RE, ' ')
      .replace(META_TOKEN_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) {
      return {
        ok: false,
        rejected: true,
        ruleId: 'empty',
        reason: 'Lesson has no meaningful text.',
      };
    }

    if (Array.isArray(entry.links)) {
      for (const link of entry.links) addLink(link);
    }

    const sources = [];
    const sourceInputs = [];
    if (entry.sourceLinks !== undefined) {
      if (Array.isArray(entry.sourceLinks)) sourceInputs.push(...entry.sourceLinks);
      else sourceInputs.push(entry.sourceLinks);
    }
    if (entry.sources !== undefined) {
      if (Array.isArray(entry.sources)) sourceInputs.push(...entry.sources);
      else sourceInputs.push(entry.sources);
    }
    if (entry.source !== undefined) sourceInputs.push(entry.source);
    for (const rawSource of sourceInputs) {
      if (rawSource === null || rawSource === undefined) continue;
      const sourceValue = typeof rawSource === 'object' ? rawSource.path ?? rawSource.link ?? '' : rawSource;
      const str = String(sourceValue ?? '').trim();
      if (!str) continue;
      const embeddedLinks = extractWikiLinks(str);
      const remainder = str.replace(MEMORY_WIKI_LINK_RE, '').trim();
      if (embeddedLinks.length && !remainder) {
        for (const link of embeddedLinks) addLink(link);
        continue;
      }
      for (const link of embeddedLinks) addLink(link);
      const cleanSource = scrubSecrets(str).replace(/\s+/g, ' ').trim();
      if (cleanSource && !sources.includes(cleanSource)) sources.push(cleanSource);
    }

    if (!this.isInitialized(projectId)) this.initProject(projectId);
    else if (
      !fs.existsSync(path.join(this.getProjectDir(projectId), MEMORY_FILES.MEMORY)) ||
      !fs.existsSync(path.join(this.getProjectDir(projectId), MEMORY_FILES.CODEBASE_MAP))
    ) {
      this.initProject(projectId);
    }

    const dir = this.getProjectDir(projectId);
    const absPath = path.join(dir, ...file.split('/'));
    const currentExists = isFile(absPath);
    const currentContent = currentExists ? fs.readFileSync(absPath, 'utf8') : '';
    const actualHead = this.getHead(projectId);

    const markers = currentContent
      .split(/\r?\n/)
      .filter((line) => CONFLICT_MARKER_LINE_RE.test(line.trim()));
    if (markers.length) {
      return this._conflict(
        projectId,
        file,
        expectedBaseSha,
        actualHead,
        'Note file contains git conflict markers.',
        markers.slice(0, 20),
      );
    }

    let rebased = false;
    if (expectedBaseSha !== undefined && expectedBaseSha !== null) {
      if (!this.commitExists(projectId, expectedBaseSha)) {
        return this._conflict(
          projectId,
          file,
          expectedBaseSha,
          actualHead,
          'expectedBaseSha is not a valid commit.',
        );
      }
      if (expectedBaseSha !== actualHead) {
        const baseContent = this.getFileAtCommit(projectId, expectedBaseSha, file);
        if (baseContent !== null) {
          if (!currentExists) {
            return this._conflict(
              projectId,
              file,
              expectedBaseSha,
              actualHead,
              'Note file was deleted since expectedBaseSha.',
              ['(note file deleted)'],
            );
          }
          const baseParsed = parseNoteContent(baseContent, { filePath: file });
          const currentParsed = parseNoteContent(currentContent, { filePath: file });
          const currentKeys = new Set(
            currentParsed.entries.map((item) => normalizeLessonText(item.text)).filter(Boolean),
          );
          const missingBase = baseParsed.entries.filter(
            (item) => item.text && !currentKeys.has(normalizeLessonText(item.text)),
          );
          if (missingBase.length) {
            return this._conflict(
              projectId,
              file,
              expectedBaseSha,
              actualHead,
              'Note file diverged from expectedBaseSha; appending would lose base lessons.',
              missingBase.map((item) => item.raw).slice(0, 20),
            );
          }
        }
        rebased = true;
      }
    }

    const mtimeIso = currentExists ? fs.statSync(absPath).mtime.toISOString() : nowToIso(this.now);
    const parsed = parseNoteContent(currentContent, {
      filePath: file,
      mtimeIso,
      nowIso: nowToIso(this.now),
    });
    const title = parsed.title || prettifyTitle(slug);
    const normNew = normalizeLessonText(text);
    const duplicate = parsed.entries.find((item) => normalizeLessonText(item.text) === normNew);

    if (duplicate) {
      let commitSha = actualHead;
      if (entry.pinned && !duplicate.pinned) {
        duplicate.pinned = true;
        atomicWriteFile(absPath, formatNoteContent(title, parsed.entries, parsed.preamble));
        const commit = this.commitAll(projectId, `memory: record lesson in ${file}`);
        commitSha = commit.commitSha;
      }
      const result = {
        ok: true,
        commitSha,
        baseSha: actualHead,
        file,
        note,
        lesson: duplicate.text,
        duplicate: true,
      };
      if (rebased) {
        result.merged = true;
        result.rebasedFrom = expectedBaseSha;
      }
      return result;
    }

    const nowIso = nowToIso(this.now);
    const newEntry = {
      text,
      pinned: Boolean(entry.pinned),
      used: 0,
      lastUsed: null,
      created: nowIso,
      sources,
      links,
      contradictions: [],
    };
    parsed.entries.push(newEntry);
    atomicWriteFile(absPath, formatNoteContent(title, parsed.entries, parsed.preamble));
    const commit = this.commitAll(projectId, `memory: record lesson in ${file}`);

    const result = {
      ok: true,
      commitSha: commit.commitSha,
      baseSha: actualHead,
      file,
      note,
      lesson: text,
    };
    if (rebased) {
      result.merged = true;
      result.rebasedFrom = expectedBaseSha;
    }
    return result;
  }

  async retrieveForTask(projectId, promptText, touchedFiles = []) {
    const pid = sanitizeProjectId(projectId);
    return this.withProjectLock(pid, () => this._retrieveForTaskUnlocked(pid, promptText, touchedFiles));
  }

  _retrieveForTaskUnlocked(projectId, promptText, touchedFiles = []) {
    this.initProject(projectId);
    const dir = this.getProjectDir(projectId);
    const memoryMd = this._readText(projectId, MEMORY_FILES.MEMORY);
    const codebaseMap = this._readText(projectId, MEMORY_FILES.CODEBASE_MAP);
    const activePaths = this.listActiveNotePaths(projectId);
    const nowIso = nowToIso(this.now);

    const parsedNotes = activePaths.map((rel) => {
      try {
        return this._readNote(projectId, rel);
      } catch {
        return null;
      }
    }).filter(Boolean);

    const promptKeywords = tokenizeKeywords(promptText);
    const touchedInfos = [];
    const touchedSet = new Set();
    for (const rawFile of Array.isArray(touchedFiles) ? touchedFiles : []) {
      const norm = String(rawFile ?? '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase().trim();
      if (!norm) continue;
      if (touchedSet.has(norm)) continue;
      touchedSet.add(norm);
      const base = path.posix.basename(norm);
      const baseNoExt = base.replace(/\.[^.]+$/, '');
      const tokens = new Set(
        norm.split('/').flatMap((part) => part.replace(/\.[^.]+$/, '').split(/[^a-z0-9]+/))
          .filter((part) => part.length >= 3 && !['src', 'server', 'web', 'lib', 'client', 'app', 'index', 'main'].includes(part)),
      );
      touchedInfos.push({ norm, base, baseNoExt, tokens: [...tokens] });
    }

    // Wiki links in MEMORY.md / CODEBASE_MAP.md that match touched files or prompt keywords.
    const linkBoosts = new Map();
    const boostLines = `${memoryMd}\n${codebaseMap}`.split(/\r?\n/);
    for (const line of boostLines) {
      const lineLinks = extractWikiLinks(line);
      if (!lineLinks.length) continue;
      const lineLower = line.toLowerCase();
      const lineTokens = tokenizeKeywords(line);
      let lineMatches = false;
      for (const info of touchedInfos) {
        if (lineLower.includes(info.norm) || (info.base.length >= 3 && lineLower.includes(info.base))) {
          lineMatches = true;
          break;
        }
      }
      if (!lineMatches) {
        for (const kw of promptKeywords) {
          if (lineTokens.has(kw)) {
            lineMatches = true;
            break;
          }
        }
      }
      for (const target of lineLinks) {
        const targetLower = target.toLowerCase();
        const targetPath = wikiTargetToPath(target).toLowerCase();
        if (!targetPath.startsWith('notes/') || !targetPath.endsWith('.md')) continue;
        let direct = false;
        for (const info of touchedInfos) {
          if (
            targetLower.includes(info.norm) ||
            (info.base.length >= 3 && targetLower.includes(info.base)) ||
            (info.baseNoExt.length >= 4 && targetLower.includes(info.baseNoExt))
          ) {
            direct = true;
            break;
          }
        }
        if (!direct) {
          for (const kw of promptKeywords) {
            if (kw.length >= 3 && targetLower.includes(kw)) {
              direct = true;
              break;
            }
          }
        }
        if (lineMatches || direct) {
          const boost = direct ? 45 : 30;
          const prev = linkBoosts.get(targetPath) ?? 0;
          linkBoosts.set(targetPath, Math.max(prev, boost));
        }
      }
    }

    const scored = parsedNotes.map((parsed, index) => {
      const notePathLower = parsed.path.toLowerCase();
      const contentLower = parsed.content.toLowerCase();
      const titleLower = (parsed.title || '').toLowerCase();
      const summary = entrySummary(parsed.entries);
      let score = linkBoosts.get(notePathLower) ?? 0;

      for (const kw of promptKeywords) {
        if (kw.length < 3) continue;
        if (contentLower.includes(kw) || notePathLower.includes(kw)) score += 4;
        if (titleLower.includes(kw)) score += 2;
      }
      for (const info of touchedInfos) {
        if (contentLower.includes(info.norm)) score += 16;
        if (info.base && (contentLower.includes(info.base) || notePathLower.includes(info.base) || titleLower.includes(info.base))) {
          score += 10;
        }
        if (info.baseNoExt.length >= 3 && (contentLower.includes(info.baseNoExt) || notePathLower.includes(info.baseNoExt))) {
          score += 8;
        }
        for (const token of info.tokens) {
          if (notePathLower.includes(token)) score += 6;
          else if (contentLower.includes(token)) score += 2;
        }
      }
      if (summary.pinned) score += 2;
      return {
        parsed,
        score,
        summary,
        index,
        lastUsedMs: lastUsedMs(summary.lastUsed),
      };
    });

    const byRelevance = [...scored].sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (Number(b.summary.pinned) !== Number(a.summary.pinned)) return Number(b.summary.pinned) - Number(a.summary.pinned);
      if (b.lastUsedMs !== a.lastUsedMs) return b.lastUsedMs - a.lastUsedMs;
      if (b.summary.used !== a.summary.used) return b.summary.used - a.summary.used;
      return a.parsed.path.localeCompare(b.parsed.path);
    });

    const selected = [];
    for (const item of byRelevance) {
      if (selected.length >= MEMORY_LIMITS.MAX_RELEVANT_NOTES) break;
      if (item.score > 0) selected.push(item);
    }
    const minRequired = Math.min(MEMORY_LIMITS.MIN_RELEVANT_NOTES, scored.length);
    if (selected.length < minRequired) {
      const selectedPaths = new Set(selected.map((item) => item.parsed.path));
      const remaining = scored
        .filter((item) => !selectedPaths.has(item.parsed.path))
        .sort((a, b) => {
          if (Number(b.summary.pinned) !== Number(a.summary.pinned)) return Number(b.summary.pinned) - Number(a.summary.pinned);
          if (b.lastUsedMs !== a.lastUsedMs) return b.lastUsedMs - a.lastUsedMs;
          if (b.summary.used !== a.summary.used) return b.summary.used - a.summary.used;
          return a.index - b.index;
        });
      for (const item of remaining) {
        if (selected.length >= minRequired || selected.length >= MEMORY_LIMITS.MAX_RELEVANT_NOTES) break;
        selected.push(item);
      }
    }

    // Mutable copies for context building/trimming.
    const contextNotes = selected.map((item) => ({
      ...item,
      path: item.parsed.path,
      title: item.parsed.title,
      content: item.parsed.content,
      links: extractWikiLinks(item.parsed.content),
    }));

    let memoryOut = memoryMd;
    let mapOut = codebaseMap;
    let contextText = buildContextText(memoryOut, mapOut, contextNotes);
    const minKeep = Math.min(MEMORY_LIMITS.MIN_RELEVANT_NOTES, contextNotes.length);

    while (estimateTokens(contextText) > MEMORY_LIMITS.MAX_CONTEXT_TOKENS && contextNotes.length > minKeep) {
      contextNotes.pop();
      contextText = buildContextText(memoryOut, mapOut, contextNotes);
    }

    let guard = 0;
    while (estimateTokens(contextText) > MEMORY_LIMITS.MAX_CONTEXT_TOKENS && guard < 200) {
      guard += 1;
      let trimmed = false;
      for (let i = contextNotes.length - 1; i >= 0; i -= 1) {
        const note = contextNotes[i];
        if (note.content.length > MIN_NOTE_CONTENT_CHARS) {
          const targetLen = Math.max(MIN_NOTE_CONTENT_CHARS, Math.floor(note.content.length * 0.7));
          note.content = truncateBlock(note.content, Math.min(note.content.length - 1, targetLen));
          trimmed = true;
          break;
        }
      }
      if (trimmed) {
        contextText = buildContextText(memoryOut, mapOut, contextNotes);
        continue;
      }

      const overhead = buildContextText('', '', contextNotes).length;
      const remaining = MAX_CONTEXT_CHARS - overhead;
      if (remaining <= 0) {
        if (contextNotes.length > 0) {
          contextNotes.pop();
          contextText = buildContextText(memoryOut, mapOut, contextNotes);
          continue;
        }
        break;
      }
      if (memoryMd.length + codebaseMap.length > remaining) {
        let mapBudget = Math.min(codebaseMap.length, Math.max(0, Math.floor(remaining * 0.5)));
        if (remaining - mapBudget > memoryMd.length) {
          mapBudget = Math.min(codebaseMap.length, remaining - memoryMd.length);
        }
        mapOut = truncateBlock(codebaseMap, Math.max(0, mapBudget));
        const memBudget = Math.max(0, remaining - mapOut.length);
        memoryOut = truncateBlock(memoryMd, memBudget);
      } else {
        memoryOut = memoryMd;
        mapOut = codebaseMap;
      }
      contextText = buildContextText(memoryOut, mapOut, contextNotes);
      if (estimateTokens(contextText) > MEMORY_LIMITS.MAX_CONTEXT_TOKENS) break;
    }

    if (contextText.length > MAX_CONTEXT_CHARS) {
      contextText = contextText.slice(0, MAX_CONTEXT_CHARS);
    }
    let tokenEstimate = estimateTokens(contextText);
    while (tokenEstimate > MEMORY_LIMITS.MAX_CONTEXT_TOKENS) {
      contextText = contextText.slice(0, Math.max(0, contextText.length - 4));
      tokenEstimate = estimateTokens(contextText);
    }

    const touchedPaths = [];
    for (const item of contextNotes) {
      const parsed = item.parsed;
      if (!parsed.entries.length) continue;
      for (const entry of parsed.entries) {
        entry.used = (Number(entry.used) || 0) + 1;
        entry.lastUsed = nowIso;
      }
      atomicWriteFile(parsed.absPath, formatNoteContent(parsed.title, parsed.entries, parsed.preamble));
      const summary = entrySummary(parsed.entries);
      item.summary = summary;
      item.lastUsedMs = lastUsedMs(summary.lastUsed);
      item.parsed.entries = parsed.entries;
      touchedPaths.push(parsed.path);
    }

    if (touchedPaths.length) {
      this.commitAll(projectId, `memory: retrieval usage [${touchedPaths.join(', ')}]`);
    }
    const baseSha = this.getHead(projectId);

    const notes = contextNotes.map((item) => ({
      path: item.parsed.path,
      title: item.parsed.title,
      content: item.content,
      links: item.links,
      used: item.summary.used,
      lastUsed: item.summary.lastUsed,
      pinned: item.summary.pinned,
    }));

    return {
      projectId,
      memoryMd,
      codebaseMap,
      notes,
      retrievedPaths: notes.map((note) => note.path),
      tokenEstimate,
      contextText,
      baseSha,
    };
  }

  getSummary(projectId) {
    const pid = sanitizeProjectId(projectId);
    this.initProject(pid);
    const memoryMd = this._readText(pid, MEMORY_FILES.MEMORY);
    const codebaseMap = this._readText(pid, MEMORY_FILES.CODEBASE_MAP);
    const files = [
      { path: MEMORY_FILES.MEMORY, type: 'memory' },
      { path: MEMORY_FILES.CODEBASE_MAP, type: 'atlas' },
    ];
    const notes = [];
    let pinnedEntries = 0;
    const activePaths = this.listActiveNotePaths(pid);
    for (const rel of activePaths) {
      const parsed = this._readNote(pid, rel);
      const summary = entrySummary(parsed.entries);
      pinnedEntries += parsed.entries.filter((entry) => entry.pinned).length;
      files.push({ path: rel, type: 'note', title: parsed.title });
      notes.push({
        path: rel,
        title: parsed.title,
        entries: parsed.entries.length,
        used: summary.used,
        lastUsed: summary.lastUsed,
        pinned: summary.pinned,
      });
    }
    const archivePaths = this.listArchiveNotePaths(pid);
    for (const rel of archivePaths) {
      let title;
      try {
        const parsed = this._readNote(pid, rel);
        title = parsed.title;
      } catch {
        title = prettifyTitle(noteSlugFromPath(rel));
      }
      files.push({ path: rel, type: 'archive', title });
    }
    const stats = {
      notes: activePaths.length,
      archived: archivePaths.length,
      pinned: pinnedEntries,
      totalUsed: notes.reduce((sum, note) => sum + note.used, 0),
      baseSha: this.getHead(pid),
    };
    return { projectId, memoryMd, codebaseMap, files, notes, stats };
  }

  getSemanticCleanupStatus(
    projectId,
    { maxActiveNotes = 15, minNotesForPeriodicCleanup = 6, maxDaysSinceCleanup = 7, contradictions = 0 } = {},
  ) {
    const pid = sanitizeProjectId(projectId);
    this.initProject(pid);
    const dir = this.memoryDirFor(pid);
    const activePaths = this.listActiveNotePaths(pid);
    const activeNoteCount = activePaths.length;
    const statePath = path.join(dir, '.hierarchy-semantic-cleanup.json');

    let lastSemanticCleanupAt = null;
    let noteCountAtCleanup = null;
    if (fs.existsSync(statePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        if (typeof parsed?.lastSemanticCleanupAt === 'string' && parsed.lastSemanticCleanupAt) {
          lastSemanticCleanupAt = parsed.lastSemanticCleanupAt;
        }
        if (Number.isFinite(Number(parsed?.activeNoteCount))) {
          noteCountAtCleanup = Number(parsed.activeNoteCount);
        }
      } catch {
        // Ignore corrupt marker file; next cleanup will rewrite it cleanly.
      }
    }

    const nowMs = this.now().getTime();
    const lastMs = lastSemanticCleanupAt ? Date.parse(lastSemanticCleanupAt) : NaN;
    const daysSinceCleanup = Number.isFinite(lastMs) ? Math.max(0, (nowMs - lastMs) / 86_400_000) : null;

    const reasons = [];
    if (Number(contradictions) > 0) {
      reasons.push(`contradictions:${Number(contradictions)}`);
    }
    if (activeNoteCount >= minNotesForPeriodicCleanup && daysSinceCleanup === null) {
      reasons.push(`initial_review:${activeNoteCount}_notes`);
    } else if (activeNoteCount >= minNotesForPeriodicCleanup && daysSinceCleanup >= maxDaysSinceCleanup) {
      reasons.push(`age:${Math.floor(daysSinceCleanup)}d`);
    }
    if (
      activeNoteCount >= maxActiveNotes &&
      (noteCountAtCleanup === null || activeNoteCount >= noteCountAtCleanup + 5)
    ) {
      reasons.push(`volume:${activeNoteCount}_notes`);
    }

    return {
      recommended: reasons.length > 0,
      reasons,
      activeNoteCount,
      lastSemanticCleanupAt,
      daysSinceCleanup: daysSinceCleanup === null ? null : Math.round(daysSinceCleanup * 10) / 10,
      memoryDir: dir,
    };
  }

  markSemanticCleanupDone(projectId, { summary = 'Semantic memory consolidation completed' } = {}) {
    const pid = sanitizeProjectId(projectId);
    this.initProject(pid);
    const dir = this.memoryDirFor(pid);
    const activeNoteCount = this.listActiveNotePaths(pid).length;
    const timestamp = nowToIso(this.now);
    const statePath = path.join(dir, '.hierarchy-semantic-cleanup.json');
    const payload = {
      lastSemanticCleanupAt: timestamp,
      activeNoteCount,
      summary: scrubSecrets(String(summary || 'Semantic memory consolidation completed')).slice(0, 240),
    };
    atomicWriteFile(statePath, `${JSON.stringify(payload, null, 2)}\n`);
    const commit = this.commitAll(pid, `memory: semantic cleanup (${activeNoteCount} active notes)`, {
      allowEmpty: true,
    });
    return {
      ...payload,
      commitSha: commit.commitSha,
      memoryDir: dir,
    };
  }
}

export function createMemoryRepo(options = {}) {
  return new MemoryRepo(options);
}
