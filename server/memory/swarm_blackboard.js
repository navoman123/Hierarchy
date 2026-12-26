/**
 * Swarm blackboard: temporary per-run findings/questions under
 * swarms/<runId>/ and a durable one-line distillation into MEMORY.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  MEMORY_FILES,
  MEMORY_LIMITS,
  hierarchyPaths,
  resolveHierarchyHome,
} from '../contracts.js';
import {
  atomicWriteFile,
  createMemoryRepo,
  nowToIso,
  sanitizeProjectId,
} from './memory_repo.js';
import { checkDoNotSave, prepareLesson, scrubSecrets } from './scrubber.js';

const MAX_FINDING_CHARS = 2000;

export function sanitizeRunId(runId) {
  const raw = String(runId ?? '').trim();
  if (!raw || raw === '.' || raw === '..' || raw.includes('..')) {
    throw new Error(`Invalid runId: ${JSON.stringify(runId)}`);
  }
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
    throw new Error(`Invalid runId: ${JSON.stringify(runId)}`);
  }
  return cleaned;
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function parseEntries(text) {
  const entries = [];
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const match = line.match(/^\s*-\s+(.+)$/);
    if (match) entries.push(match[1].trim());
  }
  return entries;
}

export class SwarmBlackboard {
  constructor({ memoryRepo = null, home = resolveHierarchyHome(), now = () => new Date() } = {}) {
    this.home = resolveHierarchyHome(home);
    this.now = now;
    this.memoryRepo = memoryRepo ?? createMemoryRepo({ home: this.home, now });
  }

  _swarmsRoot(projectId) {
    return path.join(this.memoryRepo.getProjectDir(projectId), MEMORY_FILES.SWARMS_DIR);
  }

  _runDir(projectId, runId) {
    const pid = sanitizeProjectId(projectId);
    const rid = sanitizeRunId(runId);
    const root = this._swarmsRoot(pid);
    const dir = path.join(root, rid);
    const relative = path.relative(root, dir);
    if (!relative || relative.startsWith('..') || relative.includes(path.sep) || path.isAbsolute(relative)) {
      throw new Error(`Invalid swarm run directory: ${JSON.stringify(runId)}`);
    }
    return { pid, rid, root, dir };
  }

  _ensureStarted(pid, rid, dir) {
    if (!this.memoryRepo.isInitialized(pid)) this.memoryRepo.initProject(pid);
    fs.mkdirSync(dir, { recursive: true });
    const findingsPath = path.join(dir, MEMORY_FILES.FINDINGS);
    const questionsPath = path.join(dir, MEMORY_FILES.QUESTIONS);
    if (!fs.existsSync(findingsPath)) {
      atomicWriteFile(findingsPath, `# Swarm Findings ${rid}\n\n`);
    }
    if (!fs.existsSync(questionsPath)) {
      atomicWriteFile(questionsPath, `# Swarm Questions ${rid}\n\n`);
    }
    return { findingsPath, questionsPath };
  }

  async start(projectId, runId) {
    const { pid, rid, dir } = this._runDir(projectId, runId);
    const { findingsPath, questionsPath } = this._ensureStarted(pid, rid, dir);
    return {
      projectId: pid,
      runId: rid,
      dir,
      findingsPath,
      questionsPath,
    };
  }

  async _post(projectId, runId, agentId, text, kind) {
    const { pid, rid, dir } = this._runDir(projectId, runId);
    const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
    const verdict = checkDoNotSave(raw);
    if (!verdict.allowed) {
      return {
        ok: false,
        rejected: true,
        ruleId: verdict.ruleId ?? 'empty',
        reason: verdict.reason ?? 'Blackboard entry rejected.',
      };
    }
    let scrubbed = scrubSecrets(raw).replace(/\s+/g, ' ').trim();
    if (scrubbed.length > MAX_FINDING_CHARS) scrubbed = scrubbed.slice(0, MAX_FINDING_CHARS).trim();
    if (!scrubbed) {
      return {
        ok: false,
        rejected: true,
        ruleId: 'empty',
        reason: 'Blackboard entry is empty after scrubbing.',
      };
    }
    const agent = scrubSecrets(String(agentId ?? 'agent'))
      .replace(/[\r\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 64) || 'agent';

    return this.memoryRepo.withProjectLock(pid, () => {
      const { findingsPath, questionsPath } = this._ensureStarted(pid, rid, dir);
      const filePath = kind === 'questions' ? questionsPath : findingsPath;
      const relName = kind === 'questions' ? MEMORY_FILES.QUESTIONS : MEMORY_FILES.FINDINGS;
      const timestamp = nowToIso(this.now);
      const line = `- [${timestamp}] ${agent}: ${scrubbed}`;
      let current = '';
      try {
        current = fs.readFileSync(filePath, 'utf8');
      } catch {
        current = `# Swarm ${kind === 'questions' ? 'Questions' : 'Findings'} ${rid}\n\n`;
      }
      const next = `${current.replace(/\s*$/, '\n')}${line}\n`;
      atomicWriteFile(filePath, next);
      return {
        ok: true,
        kind,
        line,
        agentId: agent,
        timestamp,
        file: `swarms/${rid}/${relName}`,
      };
    });
  }

  postFinding(projectId, runId, agentId, text) {
    return this._post(projectId, runId, agentId, text, 'findings');
  }

  postQuestion(projectId, runId, agentId, text) {
    return this._post(projectId, runId, agentId, text, 'questions');
  }

  async read(projectId, runId) {
    const { pid, rid, dir } = this._runDir(projectId, runId);
    const findingsPath = path.join(dir, MEMORY_FILES.FINDINGS);
    const questionsPath = path.join(dir, MEMORY_FILES.QUESTIONS);
    const findingsText = isFile(findingsPath) ? fs.readFileSync(findingsPath, 'utf8') : '';
    const questionsText = isFile(questionsPath) ? fs.readFileSync(questionsPath, 'utf8') : '';
    return {
      findings: parseEntries(findingsText),
      questions: parseEntries(questionsText),
      findingsText,
      questionsText,
    };
  }

  _summaryFromFindings(findings, questions) {
    const pick = (list) => {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        let value = String(list[i] ?? '').trim();
        value = value.replace(/^-\s+/, '');
        value = value.replace(/^\[[^\]]+\]\s*/, '');
        value = value.replace(/^[A-Za-z0-9._-]{1,64}:\s*/, '');
        value = scrubSecrets(value).replace(/\s+/g, ' ').trim();
        if (value) return value;
      }
      return '';
    };
    const candidate = pick(findings) || pick(questions) || 'completed with no recorded findings';
    const prepared = prepareLesson(candidate);
    if (!prepared.allowed) return 'completed with no recorded findings';
    return prepared.text;
  }

  async distillAndCleanup(projectId, runId, { summary } = {}) {
    const { pid, rid, root, dir } = this._runDir(projectId, runId);
    return this.memoryRepo.withProjectLock(pid, () => {
      if (!this.memoryRepo.isInitialized(pid)) this.memoryRepo.initProject(pid);
      else this.memoryRepo.initProject(pid);
      const findingsPath = path.join(dir, MEMORY_FILES.FINDINGS);
      const questionsPath = path.join(dir, MEMORY_FILES.QUESTIONS);
      const findingsText = isFile(findingsPath) ? fs.readFileSync(findingsPath, 'utf8') : '';
      const questionsText = isFile(questionsPath) ? fs.readFileSync(questionsPath, 'utf8') : '';
      const findings = parseEntries(findingsText);
      const questions = parseEntries(questionsText);

      let chosenSummary = '';
      if (summary !== undefined && summary !== null) {
        const prepared = prepareLesson(summary);
        if (prepared.allowed) chosenSummary = prepared.text;
      }
      if (!chosenSummary) chosenSummary = this._summaryFromFindings(findings, questions);

      // Never leave a wiki-link to the temporary swarm directory that is about to be deleted.
      chosenSummary = chosenSummary
        .replace(/\[\[([^\]]+)\]\]/g, (match, target) => {
          const clean = String(target).trim();
          return /swarms\//i.test(clean) || clean.includes(rid) ? '' : match;
        })
        .replace(/\s+/g, ' ')
        .trim();
      if (!chosenSummary) chosenSummary = 'completed with no recorded findings';

      const line = `- Swarm ${rid}: ${chosenSummary}`;
      const memoryPath = path.join(this.memoryRepo.getProjectDir(pid), MEMORY_FILES.MEMORY);
      let memoryContent = isFile(memoryPath) ? fs.readFileSync(memoryPath, 'utf8') : '';
      const lines = memoryContent.replace(/\r\n?/g, '\n').split('\n');
      if (lines.length && lines[lines.length - 1] === '') lines.pop();

      const existingPrefix = `- Swarm ${rid}:`;
      const existingIndex = lines.findIndex((item) => item.startsWith(existingPrefix));
      if (existingIndex >= 0) {
        lines[existingIndex] = line;
      } else {
        let sectionIndex = lines.findIndex((item) => /^##\s+Swarm Notes\s*$/i.test(item.trim()));
        if (sectionIndex === -1) {
          if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
          lines.push('## Swarm Notes', line);
        } else {
          let insertAt = sectionIndex + 1;
          for (let i = sectionIndex + 1; i < lines.length; i += 1) {
            if (/^#{1,6}\s+/.test(lines[i].trim())) break;
            insertAt = i + 1;
          }
          while (insertAt > sectionIndex + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1;
          lines.splice(insertAt, 0, line);
        }
      }

      // Cap swarm index lines to MAX_SWARM_NOTES, dropping oldest first.
      const swarmLineIndexes = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (/^- Swarm /.test(lines[i])) swarmLineIndexes.push(i);
      }
      if (swarmLineIndexes.length > MEMORY_LIMITS.MAX_SWARM_NOTES) {
        const excess = swarmLineIndexes.length - MEMORY_LIMITS.MAX_SWARM_NOTES;
        const removeSet = new Set(swarmLineIndexes.slice(0, excess));
        const trimmed = lines.filter((_, index) => !removeSet.has(index));
        lines.length = 0;
        lines.push(...trimmed);
      }

      const nextMemory = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/g, '')}\n`;
      atomicWriteFile(memoryPath, nextMemory);
      const commit = this.memoryRepo.commitAll(pid, `memory: distill swarm ${rid}`);

      // Remove only the exact run directory under swarms/.
      const safeRoot = path.resolve(root);
      const safeDir = path.resolve(dir);
      if (path.dirname(safeDir) !== safeRoot) {
        throw new Error(`Refusing to clean up outside swarm root: ${runId}`);
      }
      fs.rmSync(safeDir, { recursive: true, force: true });

      return {
        ok: true,
        summary: chosenSummary,
        line,
        commitSha: commit.commitSha,
        cleaned: true,
      };
    });
  }
}
