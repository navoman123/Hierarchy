/**
 * Dreaming consolidator: merges notes, archives stale notes, verifies the
 * codebase atlas, flags contradictions and commits every pass with a
 * Hierarchy-Dream trailer.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  MEMORY_FILES,
  MEMORY_LIMITS,
  extractWikiLinks,
  wikiTargetToPath,
} from '../contracts.js';
import {
  atomicWriteFile,
  createMemoryRepo,
  formatNoteContent,
  normalizeLessonText,
  nowToIso,
  parseNoteContent,
  prettifyTitle,
  sanitizeProjectId,
} from './memory_repo.js';
import { scrubSecrets } from './scrubber.js';
import { pruneStaleReferencedNotes } from './staleness_pruner.js';

const EXCLUDED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', 'vendor', '.next', 'tmp']);
const MAX_ADDITIONS = 8;
const KNOWN_ENTRYPOINTS = [
  ['package.json', 'Project metadata', 'name, scripts, dependencies'],
  ['README.md', 'Project overview', 'setup, usage'],
  ['server/index.js', 'Server entry', 'startup, routes'],
  ['web/index.html', 'Frame UI', 'app shell'],
  ['web/app.js', 'Frame client', 'bootstrap, state'],
  ['src/index.js', 'Source entry', 'entrypoint'],
  ['src/index.ts', 'Source entry', 'entrypoint'],
  ['src/main.js', 'Source main', 'entrypoint'],
  ['src/main.ts', 'Source main', 'entrypoint'],
  ['src/app.js', 'Source app', 'entrypoint'],
  ['src/app.ts', 'Source app', 'entrypoint'],
  ['index.js', 'Root entry', 'entrypoint'],
  ['app.js', 'App entry', 'entrypoint'],
  ['server.js', 'Server entry', 'entrypoint'],
  ['main.js', 'Main entry', 'entrypoint'],
];
const RECENT_LOG_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|html|css|py|go|rs|java|rb|php|sh|yml|yaml)$/i;
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|specs?|mocks?)\//i;
const TEST_FILE_RE = /(?:\.(?:test|spec)\.[^.]+$|^test_|_test\.[^.]+$)/i;
const LOCKFILE_RE = /^(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;

const TECH_NAMES = new Set([
  'node.js', 'next.js', 'nuxt.js', 'vue.js', 'react.js', 'express.js', 'three.js', 'd3.js',
  'angular.js', 'ember.js', 'deno.js', 'bun.js', 'meteor.js', 'alpine.js', 'preact.js',
  'backbone.js', 'socket.js', 'chart.js', 'p5.js', 'moment.js', 'lodash.js', 'jquery.js',
]);

const DEP_STOPWORDS = new Set([
  'this', 'that', 'it', 'these', 'those', 'a', 'an', 'the', 'our', 'their', 'my', 'your',
  'we', 'they', 'i', 'you', 'there', 'here', 'all', 'some', 'any', 'no', 'not', 'multiple',
  'several', 'both', 'one', 'two', 'three', 'node', 'nodejs', 'javascript', 'typescript',
  'esm', 'cjs', 'commonjs', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'json', 'css', 'html',
  'markdown', 'git', 'github', 'api', 'rest', 'graphql', 'sql', 'http', 'https', 'tcp', 'udp',
  'webrtc', 'websocket', 'websockets', 'sse', 'cli', 'ui', 'ux', 'dom', 'window', 'document',
  'browser', 'server', 'client', 'file', 'files', 'path', 'fs', 'os', 'url', 'env', 'buffer',
  'stream', 'events', 'crypto', 'util', 'assert', 'zlib', 'net', 'tls', 'dns', 'readline',
  'modern', 'standard', 'native', 'custom', 'simple', 'fast', 'local', 'remote', 'cloud',
  'database', 'db', 'cache', 'memory', 'state', 'same', 'other', 'existing', 'new', 'old',
  'current', 'given', 'each', 'every', 'per', 'via', 'with', 'for', 'from', 'into', 'on', 'in',
  'of', 'to', 'and', 'or', 'is', 'are', 'be', 'been', 'being', 'has', 'have', 'had', 'do',
  'does', 'did', 'will', 'would', 'can', 'could', 'should', 'may', 'might', 'must', 'need',
  'needs', 'needed', 'use', 'uses', 'using', 'used', 'depend', 'depends', 'dependent',
  'dependency', 'dependencies', 'require', 'requires', 'required', 'import', 'imports',
  'imported', 'export', 'exports', 'provide', 'provides', 'implement', 'implements', 'support',
  'supports', 'handle', 'handles', 'parse', 'parses', 'render', 'renders', 'store', 'stores',
  'manage', 'manages', 'run', 'runs', 'build', 'builds', 'test', 'tests', 'lint', 'format',
  'check', 'verify', 'log', 'logs', 'debug', 'error', 'errors', 'config', 'configuration',
  'setup', 'install', 'installed', 'package', 'packages', 'module', 'modules', 'library',
  'libraries', 'framework', 'frameworks', 'tool', 'tools', 'script', 'scripts', 'function',
  'functions', 'class', 'classes', 'method', 'methods', 'component', 'components', 'service',
  'services', 'helper', 'helpers', 'plugin', 'plugins', 'data', 'value', 'values', 'option',
  'options', 'feature', 'features', 'thing', 'things', 'stuff', 'code', 'project', 'app',
  'application', 'system', 'process', 'task', 'logic', 'layer', 'flow', 'version',
]);

const EXPORT_STOPWORDS = new Set([
  'it', 'a', 'an', 'the', 'this', 'that', 'these', 'those', 'them', 'support', 'data',
  'access', 'config', 'options', 'functionality', 'helpers', 'utils', 'values', 'value',
  'everything', 'nothing', 'all', 'some', 'multiple', 'various', 'its', 'their', 'your',
]);

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function parseDateMs(value) {
  if (!value) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

function earliestIso(values) {
  let best = null;
  let bestMs = Infinity;
  for (const value of values) {
    const ms = parseDateMs(value);
    if (Number.isFinite(ms) && ms < bestMs) {
      bestMs = ms;
      best = value;
    }
  }
  return best;
}

function maxIsoDate(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const ma = parseDateMs(a);
  const mb = parseDateMs(b);
  if (!Number.isFinite(ma)) return b;
  if (!Number.isFinite(mb)) return a;
  return mb > ma ? b : a;
}

function uniquePush(target, values) {
  for (const value of values || []) {
    if (value && !target.includes(value)) target.push(value);
  }
}

function clipOneLine(text, maxChars = 320) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function isNearDuplicate(aText, bText, aNorm, bNorm) {
  if (!aNorm || !bNorm) return false;
  if (aNorm === bNorm) return true;

  const negRe = /\b(?:never|avoid|not|no|don't|dont|without)\b/i;
  if (negRe.test(aText) !== negRe.test(bText)) return false;

  const wordsA = aNorm.split(' ').filter(Boolean);
  const wordsB = bNorm.split(' ').filter(Boolean);
  if (!wordsA.length || !wordsB.length) return false;
  const setA = new Set(wordsA);
  const setB = new Set(wordsB);
  let inter = 0;
  for (const word of setA) if (setB.has(word)) inter += 1;
  const union = setA.size + setB.size - inter;
  const jaccard = union ? inter / union : 0;

  const comparatorRe = /\b(?:over|instead|rather|than|vs|versus)\b/i;
  if (jaccard === 1 && aNorm !== bNorm && (comparatorRe.test(aText) || comparatorRe.test(bText))) {
    return false;
  }
  if (jaccard >= 0.8) return true;

  const shorterWords = wordsA.length <= wordsB.length ? wordsA : wordsB;
  if (shorterWords.length < 3) return false;
  if (aNorm.includes(bNorm) || bNorm.includes(aNorm)) {
    // Containment must not cross a "never"/"not" modifier.
    const negPhraseRe = /\b(?:do not|don't|never|avoid)\b/i;
    if (negPhraseRe.test(aText) !== negPhraseRe.test(bText)) return false;
    return true;
  }
  return false;
}

function featureForPath(relPath) {
  const base = path.posix.basename(relPath);
  const ext = path.posix.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  const parent = path.posix.basename(path.posix.dirname(relPath));
  let name;
  if ((stem === 'index' || stem === 'main') && parent && parent !== '.') {
    name = `${parent} ${stem}`;
  } else {
    name = stem;
  }
  return name
    .replace(/[-_.]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function symbolsForPath(relPath) {
  if (relPath === 'package.json') return 'name, scripts, dependencies';
  if (/readme\.md$/i.test(relPath)) return 'overview, setup';
  return 'entrypoint';
}

export class Dreamer {
  constructor({
    memoryRepo = null,
    projectManager = null,
    now = () => new Date(),
    staleDays = MEMORY_LIMITS.STALE_NOTE_DAYS,
    idleMs = 5 * 60_000,
    idleCheckIntervalMs = 60_000,
  } = {}) {
    this.now = now;
    this.memoryRepo = memoryRepo ?? createMemoryRepo({ now });
    this.projectManager = projectManager;
    this.staleDays = staleDays;
    this.idleMs = idleMs;
    this.idleCheckIntervalMs = idleCheckIntervalMs;
    this._dreamingProjects = new Set();
    this._idleTimer = null;
    this._idleGetProjectId = null;
    this._idleOnDream = null;
    this._idleActivity = Date.now();
    this._idleRunning = false;
    this._idleTickPromise = null;
    this._idleLastError = null;
  }

  async _resolveProjectRoot(projectId, explicitRoot) {
    const toLive = (candidate) => {
      if (!candidate) return null;
      const resolved = path.resolve(String(candidate));
      return isDir(resolved) ? resolved : null;
    };
    if (explicitRoot) return toLive(explicitRoot);

    const pm = this.projectManager;
    if (pm) {
      try {
        const lists = [];
        if (Array.isArray(pm.projects)) lists.push(pm.projects);
        let project = null;
        if (typeof pm.getProject === 'function') {
          project = await pm.getProject(projectId);
        } else if (typeof pm.getProjectById === 'function') {
          project = await pm.getProjectById(projectId);
        } else if (typeof pm.listProjects === 'function') {
          const listed = await pm.listProjects();
          if (Array.isArray(listed)) lists.push(listed);
        } else if (typeof pm.list === 'function') {
          const listed = await pm.list();
          if (Array.isArray(listed)) lists.push(listed);
        }
        if (!project) {
          for (const list of lists) {
            const found = list.find((item) => item && (item.id === projectId || item.projectId === projectId));
            if (found) {
              project = found;
              break;
            }
          }
        }
        const live = toLive(project?.path ?? project?.root ?? project?.rootPath);
        if (live) return live;
      } catch {
        // ignore project manager failures and fall through
      }
    }

    try {
      const registered = this.memoryRepo.getProjectRoot(projectId);
      const live = toLive(registered);
      if (live) return live;
    } catch {
      // ignore
    }
    return null;
  }

  _collectProjectFiles(root) {
    const files = [];
    if (!root || !isDir(root)) return files;
    let visited = 0;
    const stack = [''];
    while (stack.length) {
      const relDir = stack.pop();
      const absDir = relDir ? path.join(root, ...relDir.split('/')) : root;
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        visited += 1;
        if (visited > 12000) return files.sort();
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (EXCLUDED_DIRS.has(entry.name)) continue;
          stack.push(rel);
        } else if (entry.isFile()) {
          if (entry.name === '.DS_Store') continue;
          files.push(rel);
        }
      }
    }
    return files.sort();
  }

  _recentGitFiles(root) {
    if (!root || !isDir(root)) return [];
    const res = spawnSync(
      'git',
      ['-C', root, 'log', '-n', '20', '--pretty=format:', '--name-only'],
      { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    );
    if (res.error || res.status !== 0) return [];
    const out = [];
    for (const line of String(res.stdout ?? '').split(/\r?\n/)) {
      const rel = line.trim().replace(/\\/g, '/');
      if (rel && !out.includes(rel)) out.push(rel);
    }
    return out;
  }

  _mergeDuplicateLessons(projectId) {
    const notePaths = this.memoryRepo.listActiveNotePaths(projectId);
    const notes = [];
    for (const rel of notePaths) {
      try {
        notes.push(this.memoryRepo._readNote(projectId, rel));
      } catch {
        // ignore unreadable malformed file
      }
    }
    if (!notes.length) return 0;

    const clusters = [];
    for (let noteIndex = 0; noteIndex < notes.length; noteIndex += 1) {
      const note = notes[noteIndex];
      for (let entryIndex = 0; entryIndex < note.entries.length; entryIndex += 1) {
        const entry = note.entries[entryIndex];
        const norm = normalizeLessonText(entry.text);
        if (!norm) continue;
        let cluster = null;
        for (const candidate of clusters) {
          if (isNearDuplicate(entry.text, candidate.canonicalText, norm, candidate.canonicalNorm)) {
            cluster = candidate;
            break;
          }
        }
        const member = { noteIndex, entryIndex, entry };
        if (cluster) {
          cluster.members.push(member);
        } else {
          clusters.push({
            members: [member],
            canonicalText: entry.text,
            canonicalNorm: norm,
          });
        }
      }
    }

    const duplicateClusters = clusters.filter((cluster) => cluster.members.length > 1);
    if (!duplicateClusters.length) return 0;

    const retain = new Map();
    const drop = new Set();
    let mergedCount = 0;

    for (const cluster of duplicateClusters) {
      const members = cluster.members;
      const sorted = [...members].sort((a, b) => {
        if (Number(b.entry.pinned) !== Number(a.entry.pinned)) {
          return Number(b.entry.pinned) - Number(a.entry.pinned);
        }
        const ca = parseDateMs(a.entry.created);
        const cb = parseDateMs(b.entry.created);
        const va = Number.isFinite(ca) ? ca : Infinity;
        const vb = Number.isFinite(cb) ? cb : Infinity;
        if (va !== vb) return va - vb;
        if (a.noteIndex !== b.noteIndex) return a.noteIndex - b.noteIndex;
        return a.entryIndex - b.entryIndex;
      });
      const chosen = sorted[0];
      const merged = {
        text: chosen.entry.text,
        pinned: members.some((member) => member.entry.pinned),
        used: Math.max(...members.map((member) => Number(member.entry.used) || 0)),
        lastUsed: members.reduce((acc, member) => maxIsoDate(acc, member.entry.lastUsed), null),
        created:
          earliestIso(members.map((member) => member.entry.created)) || chosen.entry.created || nowToIso(this.now),
        sources: [],
        links: [],
        contradictions: [],
        raw: chosen.entry.raw,
      };
      for (const member of members) {
        uniquePush(merged.sources, member.entry.sources);
        uniquePush(merged.links, member.entry.links);
        uniquePush(merged.contradictions, member.entry.contradictions);
      }
      const retainedKey = `${chosen.noteIndex}:${chosen.entryIndex}`;
      retain.set(retainedKey, merged);
      for (const member of members) {
        const key = `${member.noteIndex}:${member.entryIndex}`;
        if (key !== retainedKey) drop.add(key);
      }
      mergedCount += members.length - 1;
    }

    for (let noteIndex = 0; noteIndex < notes.length; noteIndex += 1) {
      const note = notes[noteIndex];
      const nextEntries = [];
      let changed = false;
      for (let entryIndex = 0; entryIndex < note.entries.length; entryIndex += 1) {
        const key = `${noteIndex}:${entryIndex}`;
        if (retain.has(key)) {
          nextEntries.push(retain.get(key));
          changed = true;
        } else if (drop.has(key)) {
          changed = true;
        } else {
          nextEntries.push(note.entries[entryIndex]);
        }
      }
      if (!changed) continue;
      if (nextEntries.length === 0) {
        fs.rmSync(note.absPath, { force: true });
      } else {
        atomicWriteFile(note.absPath, formatNoteContent(note.title, nextEntries, note.preamble));
      }
    }

    return mergedCount;
  }

  _archiveStaleNotes(projectId) {
    const notePaths = this.memoryRepo.listActiveNotePaths(projectId);
    if (!notePaths.length) return 0;
    const nowMs = parseDateMs(nowToIso(this.now));
    const cutoffMs = (Number.isFinite(nowMs) ? nowMs : Date.now()) - this.staleDays * 24 * 60 * 60 * 1000;
    const memoryDir = this.memoryRepo.getProjectDir(projectId);
    const archivedRelPaths = [];
    let archivedCount = 0;

    for (const rel of notePaths) {
      let note;
      try {
        note = this.memoryRepo._readNote(projectId, rel);
      } catch {
        continue;
      }
      if (!note.entries.length) continue;
      const anyPinned = note.entries.some((entry) => entry.pinned);
      if (anyPinned) continue;
      const allUnused = note.entries.every(
        (entry) => (Number(entry.used) || 0) === 0 && (entry.lastUsed === null || entry.lastUsed === undefined),
      );
      if (!allUnused) continue;
      const allOld = note.entries.every((entry) => {
        let ms = parseDateMs(entry.created);
        if (!Number.isFinite(ms)) ms = parseDateMs(note.mtimeIso);
        return Number.isFinite(ms) && ms < cutoffMs;
      });
      if (!allOld) continue;

      const suffix = rel.slice('notes/'.length);
      let targetRel = `archive/${suffix}`;
      let targetAbs = path.join(memoryDir, ...targetRel.split('/'));
      if (fs.existsSync(targetAbs)) {
        // Collision: merge entries into existing archive note.
        let existing = null;
        try {
          existing = this.memoryRepo._readNote(projectId, targetRel);
        } catch {
          existing = null;
        }
        if (existing) {
          const existingKeys = new Set(
            existing.entries.map((entry) => normalizeLessonText(entry.text)).filter(Boolean),
          );
          const combined = [...existing.entries];
          for (const entry of note.entries) {
            const key = normalizeLessonText(entry.text);
            if (key && existingKeys.has(key)) continue;
            if (key) existingKeys.add(key);
            combined.push(entry);
          }
          atomicWriteFile(targetAbs, formatNoteContent(existing.title, combined, existing.preamble));
          fs.rmSync(note.absPath, { force: true });
          archivedRelPaths.push(rel);
          archivedCount += 1;
          continue;
        }
        // If the existing target is unreadable, pick a safe suffix.
        let index = 2;
        while (fs.existsSync(targetAbs)) {
          const dirPart = path.posix.dirname(suffix);
          const basePart = path.posix.basename(suffix);
          const stem = basePart.replace(/\.md$/i, '');
          const candidate = dirPart === '.' ? `${stem}-${index}.md` : `${dirPart}/${stem}-${index}.md`;
          targetRel = `archive/${candidate}`;
          targetAbs = path.join(memoryDir, ...targetRel.split('/'));
          index += 1;
        }
      }

      fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
      try {
        fs.renameSync(note.absPath, targetAbs);
      } catch {
        fs.copyFileSync(note.absPath, targetAbs);
        fs.rmSync(note.absPath, { force: true });
      }
      archivedRelPaths.push(rel);
      archivedCount += 1;
    }

    if (archivedRelPaths.length) {
      const memoryPath = path.join(memoryDir, MEMORY_FILES.MEMORY);
      if (isFile(memoryPath)) {
        let content = '';
        try {
          content = fs.readFileSync(memoryPath, 'utf8');
        } catch {
          content = '';
        }
        const oldSet = new Set();
        for (const rel of archivedRelPaths) {
          oldSet.add(rel);
          oldSet.add(rel.replace(/\.md$/i, ''));
        }
        const lines = content.replace(/\r\n?/g, '\n').split('\n');
        const out = [];
        let changed = false;
        for (const line of lines) {
          const links = extractWikiLinks(line);
          let touchesArchived = false;
          for (const link of links) {
            const targetPath = wikiTargetToPath(link);
            if (oldSet.has(targetPath) || oldSet.has(targetPath.replace(/\.md$/i, ''))) {
              touchesArchived = true;
              break;
            }
          }
          if (!touchesArchived) {
            out.push(line);
            continue;
          }
          changed = true;
          if (/^\s*[-*]\s+/.test(line)) continue;
          let replacedLine = line;
          for (const link of links) {
            const targetPath = wikiTargetToPath(link);
            if (oldSet.has(targetPath) || oldSet.has(targetPath.replace(/\.md$/i, ''))) {
              const archivedPath = `archive/${targetPath.replace(/^notes\//, '')}`;
              replacedLine = replacedLine.split(`[[${link}]]`).join(archivedPath);
            }
          }
          out.push(replacedLine);
        }
        if (changed) {
          const next = out.join('\n').replace(/\n{3,}/g, '\n\n');
          atomicWriteFile(memoryPath, next.endsWith('\n') ? next : `${next}\n`);
        }
      }
    }

    return archivedCount;
  }

  _findMovedPath(originalRel, allFiles) {
    const base = path.posix.basename(originalRel);
    const candidates = allFiles.filter((rel) => path.posix.basename(rel) === base);
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      const origParts = originalRel.split('/');
      const suffix2 = origParts.slice(-2).join('/');
      const matches = candidates.filter((rel) => {
        const parts = rel.split('/');
        return parts.slice(-2).join('/') === suffix2;
      });
      if (matches.length === 1) return matches[0];
    }
    return null;
  }

  _verifyAtlas(projectId, projectRoot, allFiles) {
    const result = { mapUpdated: false, mapPathsChecked: 0, mapPathsFixed: 0 };
    if (!projectRoot) return result;
    const memoryDir = this.memoryRepo.getProjectDir(projectId);
    const mapPath = path.join(memoryDir, MEMORY_FILES.CODEBASE_MAP);
    const original = isFile(mapPath) ? fs.readFileSync(mapPath, 'utf8') : '';
    if (!original) return result;

    const rawLines = original.replace(/\r\n?/g, '\n').split('\n');
    if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
    const outLines = [];
    const presentPaths = new Set();
    const fileSet = new Set(allFiles);
    const rowRe = /^(\s*[-*]\s+.*?->\s*)(`?)([^\s()`]+)\2(\s.*)?$/;
    let checked = 0;
    let fixed = 0;
    let updated = false;

    for (const line of rawLines) {
      const match = line.match(rowRe);
      if (!match) {
        outLines.push(line);
        continue;
      }
      const prefix = match[1];
      const token = match[3];
      const suffix = match[4] || '';
      if (/^https?:\/\//i.test(token) || token.startsWith('#') || token === 'unknown') {
        outLines.push(line);
        continue;
      }
      const norm = token.replace(/\\/g, '/').replace(/^\.\//, '').replace(/[,;:]$/, '');
      checked += 1;
      const segments = norm.split('/');
      const safe = !path.isAbsolute(norm) && !segments.some((seg) => !seg || seg === '..' || seg === '.');
      if (safe && (fileSet.has(norm) || isFile(path.join(projectRoot, ...segments)))) {
        presentPaths.add(norm);
        outLines.push(line);
        continue;
      }
      const moved = safe ? this._findMovedPath(norm, allFiles) : null;
      if (moved) {
        fixed += 1;
        updated = true;
        presentPaths.add(moved);
        outLines.push(`${prefix}${moved}${suffix}`);
      } else {
        fixed += 1;
        updated = true;
        // Drop the dead row cleanly rather than keep a broken path token.
      }
    }

    const additions = [];
    for (const [rel] of KNOWN_ENTRYPOINTS) {
      if (fileSet.has(rel) && !presentPaths.has(rel)) additions.push(rel);
    }
    const srcDir = path.join(projectRoot, 'src');
    if (isDir(srcDir)) {
      let srcEntries = [];
      try {
        srcEntries = fs.readdirSync(srcDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && /^(?:index|main|app|server|client)\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(entry.name))
          .map((entry) => `src/${entry.name}`)
          .sort();
      } catch {
        srcEntries = [];
      }
      for (const rel of srcEntries) {
        if (!presentPaths.has(rel) && !additions.includes(rel)) additions.push(rel);
      }
    }
    for (const rel of this._recentGitFiles(projectRoot)) {
      if (!fileSet.has(rel) || presentPaths.has(rel) || additions.includes(rel)) continue;
      if (EXCLUDED_DIRS.has(path.posix.basename(path.posix.dirname(rel)))) continue;
      if (rel.split('/').some((seg) => EXCLUDED_DIRS.has(seg) || seg.startsWith('.'))) continue;
      if (!RECENT_LOG_EXT_RE.test(rel)) continue;
      if (LOCKFILE_RE.test(path.posix.basename(rel))) continue;
      if (TEST_PATH_RE.test(rel) || TEST_FILE_RE.test(path.posix.basename(rel))) continue;
      if (rel.split('/').length > 5) continue;
      additions.push(rel);
    }

    let addedCount = 0;
    const maxLines = MEMORY_LIMITS.MAX_CODEBASE_MAP_LINES;
    for (const rel of additions) {
      if (addedCount >= MAX_ADDITIONS) break;
      if (outLines.length >= maxLines) break;
      outLines.push(`- ${featureForPath(rel)} -> ${rel} (${symbolsForPath(rel)}) [[notes/gotchas]]`);
      presentPaths.add(rel);
      addedCount += 1;
      updated = true;
    }

    if (outLines.length > maxLines) {
      outLines.length = maxLines;
      updated = true;
    }
    const nextContent = `${outLines.join('\n').replace(/\n+$/g, '')}\n`;
    if (nextContent !== original) updated = true;

    if (updated) {
      atomicWriteFile(mapPath, nextContent);
    }
    result.mapUpdated = updated;
    result.mapPathsChecked = checked;
    result.mapPathsFixed = fixed;
    return result;
  }

  _extractFileCandidates(text) {
    const found = new Set();
    const cleaned = String(text ?? '').replace(/https?:\/\/\S+/gi, ' ');
    const re =
      /\b(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|html|css|py|go|rs|java|rb|php|sh|yml|yaml|sql|txt|toml|xml|vue|svelte)\b/g;
    for (const match of cleaned.matchAll(re)) {
      let token = match[0].replace(/^\.\//, '').replace(/[.,;:)]+$/, '');
      if (!token || token.includes('*') || token.includes('<') || token.includes('>')) continue;
      if (/^https?:/i.test(token) || token.startsWith('~') || token.startsWith('/')) continue;
      if (token.startsWith('notes/') || token.startsWith('archive/') || token.startsWith('swarms/')) continue;
      if (token === MEMORY_FILES.MEMORY || token === MEMORY_FILES.CODEBASE_MAP) continue;
      if (TECH_NAMES.has(token.toLowerCase())) continue;
      if (token.split('/').some((seg) => seg === '..')) continue;
      found.add(token);
    }
    return [...found];
  }

  _checkContradictions(projectId, projectRoot, allFiles) {
    const contradictions = [];
    if (!projectRoot) return contradictions;

    const memoryDir = this.memoryRepo.getProjectDir(projectId);
    const fileSet = new Set(allFiles);
    const basenameCounts = new Map();
    for (const rel of allFiles) {
      const base = path.posix.basename(rel);
      basenameCounts.set(base, (basenameCounts.get(base) ?? 0) + 1);
    }

    let depSet = null;
    const packagePath = path.join(projectRoot, 'package.json');
    if (isFile(packagePath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
        depSet = new Set();
        for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          const group = pkg && typeof pkg[field] === 'object' ? pkg[field] : {};
          for (const name of Object.keys(group)) depSet.add(name.toLowerCase());
        }
      } catch {
        depSet = null;
      }
    }

    const fileExistsInProject = (candidate) => {
      const clean = candidate.replace(/^\.\//, '');
      if (fileSet.has(clean)) return true;
      if (clean.includes('/')) {
        return isFile(path.join(projectRoot, ...clean.split('/')));
      }
      return (basenameCounts.get(clean) ?? 0) > 0;
    };
    const resolveExistingPath = (candidate) => {
      const clean = candidate.replace(/^\.\//, '');
      if (fileSet.has(clean)) return clean;
      if (clean.includes('/') && isFile(path.join(projectRoot, ...clean.split('/')))) return clean;
      if (!clean.includes('/') && (basenameCounts.get(clean) ?? 0) === 1) {
        return allFiles.find((rel) => path.posix.basename(rel) === clean) || null;
      }
      return null;
    };

    const notePaths = this.memoryRepo.listActiveNotePaths(projectId);
    for (const rel of notePaths) {
      let note;
      try {
        note = this.memoryRepo._readNote(projectId, rel);
      } catch {
        continue;
      }
      let modified = false;
      for (let entryIndex = 0; entryIndex < note.entries.length; entryIndex += 1) {
        const entry = note.entries[entryIndex];
        const foundKinds = [];
        const addRecord = (kind, detail, extra = {}) => {
          const record = {
            note: note.path,
            line: entry.raw,
            lineNumber: entryIndex + 1,
            kind,
            detail,
            ...extra,
          };
          contradictions.push(record);
          if (!foundKinds.includes(kind)) foundKinds.push(kind);
        };

        const candidates = this._extractFileCandidates(entry.text);
        for (const candidate of candidates) {
          if (!fileExistsInProject(candidate)) {
            addRecord('missing-path', `Lesson references missing file path: ${candidate}`, { path: candidate });
          }
        }

        if (depSet) {
          const depRe =
            /\b(?:uses|using|depends?\s+on|dependent\s+on|requires|imports|built\s+with|powered\s+by)\s+(?:the\s+)?([@a-zA-Z0-9][\w@/.-]*)/gi;
          for (const match of entry.text.matchAll(depRe)) {
            const rawToken = match[1].replace(/[.,;:)]+$/, '');
            const lower = rawToken.toLowerCase();
            if (!lower || lower.length < 2) continue;
            if (depSet.has(lower)) continue;
            if (DEP_STOPWORDS.has(lower)) continue;
            if (lower.startsWith('.') || lower.startsWith('/') || lower.startsWith('node:')) continue;
            if (lower.includes('/') && !lower.startsWith('@')) continue;
            if (/\.[a-z0-9]{1,6}$/i.test(lower) && !lower.startsWith('@')) continue;
            if (fileExistsInProject(rawToken)) continue;
            if (!/^@?[a-z][a-z0-9._/-]*$/i.test(rawToken)) continue;
            addRecord(
              'missing-dependency',
              `Lesson claims dependency "${rawToken}" but it is not in package.json.`,
              { dependency: rawToken, package: rawToken },
            );
          }
        }

        const existingFiles = [];
        for (const candidate of candidates) {
          if (!fileExistsInProject(candidate)) continue;
          const resolved = resolveExistingPath(candidate);
          if (resolved && !existingFiles.includes(resolved)) existingFiles.push(resolved);
        }
        if (existingFiles.length === 1) {
          const relFile = existingFiles[0];
          const absFile = path.join(projectRoot, ...relFile.split('/'));
          try {
            const stat = fs.statSync(absFile);
            if (stat.size <= 512 * 1024) {
              const fileContent = fs.readFileSync(absFile, 'utf8');
              const exportRe = /\b(?:exports?|provides?)\s+[`'"]?([A-Za-z_$][\w$]*)/gi;
              for (const match of entry.text.matchAll(exportRe)) {
                const symbol = match[1];
                if (!symbol || symbol.length < 2) continue;
                if (EXPORT_STOPWORDS.has(symbol.toLowerCase())) continue;
                if (fileContent.includes(symbol)) continue;
                addRecord(
                  'missing-export',
                  `Lesson claims ${relFile} exports ${symbol} but the symbol was not found.`,
                  { path: relFile, symbol },
                );
              }
            }
          } catch {
            // ignore unreadable files
          }
        }

        if (!entry.pinned && foundKinds.length) {
          for (const kind of foundKinds) {
            if (!entry.contradictions.includes(kind)) {
              entry.contradictions.push(kind);
              modified = true;
            }
          }
        }
      }
      if (modified) {
        atomicWriteFile(note.absPath, formatNoteContent(note.title, note.entries, note.preamble));
      }
    }

    // Deduplicate identical records within a single pass.
    const seen = new Set();
    return contradictions.filter((record) => {
      const key = `${record.note}|${record.lineNumber}|${record.kind}|${record.path || record.dependency || record.symbol || ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  _commitDiff(projectId, sha) {
    const res = this.memoryRepo._git(projectId, ['show', '--format=', '--patch', sha], { allowFailure: true });
    if (!res.ok) return '';
    const text = res.stdout || '';
    return text.trim() ? text : '';
  }

  _commitFiles(projectId, sha) {
    const res = this.memoryRepo._git(projectId, ['show', '--name-only', '--format=', sha], { allowFailure: true });
    if (!res.ok) return [];
    const files = [];
    for (const line of String(res.stdout || '').split(/\r?\n/)) {
      const rel = line.trim();
      if (rel && !files.includes(rel)) files.push(rel);
    }
    return files;
  }

  async dream(projectId, { trigger = 'manual', projectRoot = null } = {}) {
    const pid = sanitizeProjectId(projectId);
    this._dreamingProjects.add(pid);
    try {
      return await this.memoryRepo.withProjectLock(pid, async () => {
        const startedAt = nowToIso(this.now);
        const root = await this._resolveProjectRoot(pid, projectRoot);
        if (!this.memoryRepo.isInitialized(pid)) {
          this.memoryRepo.initProject(pid, { projectRoot: root || undefined });
        } else {
          if (root) this.memoryRepo.setProjectRoot(pid, root);
          this.memoryRepo.initProject(pid, { projectRoot: root || undefined });
        }
        const baseSha = this.memoryRepo.getHead(pid);

        const staleRefs = root
          ? pruneStaleReferencedNotes({ memoryDir: this.memoryRepo.getProjectDir(pid), projectRoot: root })
          : { checked: 0, pruned: 0, staleNotes: [] };
        const merged = this._mergeDuplicateLessons(pid);
        const archivedTimeStale = this._archiveStaleNotes(pid);
        const archived = archivedTimeStale + staleRefs.pruned;

        const allFiles = root ? this._collectProjectFiles(root) : [];
        const atlas = root
          ? this._verifyAtlas(pid, root, allFiles)
          : { mapUpdated: false, mapPathsChecked: 0, mapPathsFixed: 0 };
        const contradictions = root ? this._checkContradictions(pid, root, allFiles) : [];
        const finishedAt = nowToIso(this.now);

        const changes = {
          merged,
          archived,
          prunedStaleRefs: staleRefs.pruned,
          mapUpdated: atlas.mapUpdated,
          mapPathsChecked: atlas.mapPathsChecked,
          mapPathsFixed: atlas.mapPathsFixed,
          contradictions,
        };
        const contradictionCount = contradictions.length;
        const summary = `Dreaming pass: merged ${merged}, archived ${archived}, atlas fixed ${atlas.mapPathsFixed}, ${contradictionCount} contradiction${contradictionCount === 1 ? '' : 's'}`;

        const record = {
          id: crypto.randomUUID(),
          projectId: pid,
          trigger,
          commitSha: null,
          baseSha,
          startedAt,
          finishedAt,
          summary,
          changes,
          diff: '',
          files: [],
        };

        const trailer = Buffer.from(JSON.stringify(record), 'utf8').toString('base64');
        const message = `dream: consolidate memory (${trigger})\n\nHierarchy-Dream: ${trailer}`;
        const commit = this.memoryRepo.commitAll(pid, message, { allowEmpty: true });
        record.commitSha = commit.commitSha;
        record.baseSha = commit.baseSha ?? baseSha;
        record.diff = this._commitDiff(pid, record.commitSha);
        record.files = this._commitFiles(pid, record.commitSha);
        return record;
      });
    } finally {
      this._dreamingProjects.delete(pid);
    }
  }

  async getDreams(projectId, { limit = 20 } = {}) {
    const pid = sanitizeProjectId(projectId);
    const dir = this.memoryRepo.getProjectDir(pid);
    if (!fs.existsSync(path.join(dir, '.git'))) return [];
    const res = this.memoryRepo._git(
      pid,
      ['log', '-n', '500', '--format=%H%x1f%P%x1f%aI%x1f%cI%x1f%s%x1f%b%x1e'],
      { allowFailure: true },
    );
    if (!res.ok || !String(res.stdout || '').trim()) return [];

    const records = [];
    for (const chunk of String(res.stdout).split('\x1e')) {
      const trimmedChunk = chunk.replace(/^\r?\n/, '');
      if (!trimmedChunk.trim()) continue;
      const fields = trimmedChunk.split('\x1f');
      if (fields.length < 6) continue;
      const sha = fields[0].trim();
      const parents = fields[1].trim();
      const authorIso = fields[2].trim();
      const commitIso = fields[3].trim();
      const subject = fields[4].trim();
      const body = fields.slice(5).join('\x1f');
      const isDreamSubject = /^dream:\s*consolidate memory/i.test(subject);
      const trailerMatch = body.match(/^Hierarchy-Dream:\s*([A-Za-z0-9+/=]+)\s*$/m);
      if (!isDreamSubject && !trailerMatch) continue;

      const parentSha = parents.split(/\s+/).filter(Boolean)[0] || null;
      let record = null;
      if (trailerMatch) {
        try {
          const decoded = JSON.parse(Buffer.from(trailerMatch[1], 'base64').toString('utf8'));
          if (decoded && typeof decoded === 'object') record = { ...decoded };
        } catch {
          record = null;
        }
      }
      if (!record) {
        const triggerMatch = subject.match(/\(([^)]+)\)\s*$/);
        record = {
          id: sha,
          projectId: pid,
          trigger: triggerMatch ? triggerMatch[1] : 'unknown',
          commitSha: sha,
          baseSha: parentSha,
          startedAt: authorIso || commitIso || null,
          finishedAt: commitIso || null,
          summary: subject,
          changes: {
            merged: 0,
            archived: 0,
            mapUpdated: false,
            mapPathsChecked: 0,
            mapPathsFixed: 0,
            contradictions: [],
          },
          diff: '',
          files: [],
        };
      }

      const triggerFromSubject = subject.match(/\(([^)]+)\)\s*$/);
      const changes = record.changes && typeof record.changes === 'object' ? record.changes : {};
      record.id = record.id || sha;
      record.projectId = record.projectId || pid;
      record.trigger = record.trigger || (triggerFromSubject ? triggerFromSubject[1] : 'unknown');
      record.commitSha = sha;
      record.baseSha = record.baseSha ?? parentSha;
      record.startedAt = record.startedAt ?? (authorIso || commitIso || null);
      record.finishedAt = record.finishedAt ?? (commitIso || null);
      record.summary = record.summary ?? subject;
      record.changes = {
        merged: Number(changes.merged) || 0,
        archived: Number(changes.archived) || 0,
        mapUpdated: Boolean(changes.mapUpdated),
        mapPathsChecked: Number(changes.mapPathsChecked) || 0,
        mapPathsFixed: Number(changes.mapPathsFixed) || 0,
        contradictions: Array.isArray(changes.contradictions) ? changes.contradictions : [],
      };
      record.diff = this._commitDiff(pid, sha);
      record.files = this._commitFiles(pid, sha);
      records.push(record);
      if (records.length >= limit) break;
    }
    return records;
  }

  listDreams(projectId, options = {}) {
    return this.getDreams(projectId, options);
  }

  startIdleTimer({ getProjectId, intervalMs = this.idleCheckIntervalMs, idleMs = this.idleMs, onDream = null } = {}) {
    if (this._idleTimer) {
      clearInterval(this._idleTimer);
      this._idleTimer = null;
    }
    this._idleGetProjectId = getProjectId;
    this._idleMs = idleMs;
    this._idleOnDream = onDream;
    this._idleActivity = Date.now();
    this._idleRunning = false;
    this._idleTickPromise = null;
    this._idleLastError = null;
    const every = Math.max(10, Number(intervalMs) || this.idleCheckIntervalMs);
    this._idleTimer = setInterval(() => {
      this._idleTick().catch((error) => {
        this._idleLastError = error;
      });
    }, every);
    if (this._idleTimer && typeof this._idleTimer.unref === 'function') this._idleTimer.unref();
    return this._idleTimer;
  }

  touchActivity() {
    this._idleActivity = Date.now();
  }

  async _idleTick() {
    if (this._idleRunning) return;
    if (this._idleGetProjectId === null || this._idleGetProjectId === undefined) return;
    const threshold = Number(this._idleMs) || this.idleMs;
    if (Date.now() - this._idleActivity < threshold) return;
    let projectId = null;
    try {
      projectId = typeof this._idleGetProjectId === 'function'
        ? await this._idleGetProjectId()
        : this._idleGetProjectId;
    } catch (error) {
      this._idleLastError = error;
      return;
    }
    if (!projectId || this._dreamingProjects.has(projectId)) return;
    this._idleRunning = true;
    const run = (async () => {
      try {
        const record = await this.dream(projectId, { trigger: 'idle' });
        this._idleActivity = Date.now();
        if (typeof this._idleOnDream === 'function') {
          try {
            await this._idleOnDream(record);
          } catch (error) {
            this._idleLastError = error;
          }
        }
      } catch (error) {
        this._idleLastError = error;
        this._idleActivity = Date.now();
      } finally {
        this._idleRunning = false;
      }
    })();
    this._idleTickPromise = run;
    try {
      await run;
    } finally {
      if (this._idleTickPromise === run) this._idleTickPromise = null;
    }
  }

  stopIdleTimer() {
    if (this._idleTimer) {
      clearInterval(this._idleTimer);
      this._idleTimer = null;
    }
    this._idleGetProjectId = null;
    this._idleOnDream = null;
    const pending = this._idleTickPromise;
    return pending ? pending.catch(() => {}) : Promise.resolve();
  }
}

export function createDreamer(options = {}) {
  return new Dreamer(options);
}
