/**
 * Swarm runner: parallel blue/red workers (DeepSeek / Ember) with a bounded
 * concurrency pool, SSE event lifecycle, active-run mirroring and simulation.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES, MODELS, SSE_EVENTS, SSE_EVENT_TYPES, resolveHierarchyHome } from '../contracts.js';
import { generateRepoMap } from '../memory/repo_map.js';
import { distillVerifiedSwarmRun } from '../memory/staleness_pruner.js';
import { AdaptiveRouter } from '../router/adaptive_router.js';
import { normalizeDependsOn, normalizeWriteFiles, TaskDagScheduler, validateTaskDag } from './task_dag.js';
import { isRobloxLuauTask, ROBLOX_LUAU_GUARDRAILS } from './luau_checker.js';
import { captureGitSnapshot, verifyWorkerOutput } from './verification_gate.js';
import { cleanupWorktree, createWorkerWorktree, mergeWorktreePatch } from './worktree_manager.js';

export const DEFAULT_SWARM_MAX_CONCURRENCY = 6;
export const DEFAULT_USD_SAVED = Object.freeze({ deepseek: 0.8, ember: 0.4 });
export const STATIC_WORKER_ROLE_PREFIX = [
  'You are a focused Hierarchy swarm worker executing a strictly bounded subtask for a frontier orchestrator.',
  'Quality & Safety Rules (NON-NEGOTIABLE):',
  '1. Read the target file(s) before editing — never guess symbol names, imports, or signatures.',
  '2. Stay strictly inside the requested scope and declared writeFiles; never edit unrelated files or shared configs.',
  '3. Never modify, skip, weaken, or delete existing tests unless explicitly instructed.',
  '4. Never swallow errors (no empty catch blocks hiding failures) and never leave TODO/placeholder stubs.',
  '5. Verify your changes (run the requested verifyCommand if provided) and reply concisely with exact changed files and verbatim pass/fail output.',
  '6. If an existing test or code invariant directly contradicts the requested task, do NOT weaken the test—stop immediately and reply starting with "SPEC_CONFLICT: <reason>" and "FILES: <paths>".',
].join('\n');

const BASELINE_NEON_INPUT_PER_M = 3.0;
const BASELINE_NEON_OUTPUT_PER_M = 15.0;
const WORKER_PRICING_PER_M = Object.freeze({
  deepseek: { input: 0.3, cachedRead: 0.006, output: 1.2 },
  ember: { input: 0.05, cachedRead: 0.005, output: 0.15 },
});

function finiteNonNeg(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Build a cache-friendly worker prompt envelope ordered strictly coldest -> hottest:
 * - system: byte-identical frozen role rules + static MEMORY.md + static CODEBASE_MAP.md
 * - prompt: dynamic task title + task instructions + task-specific notes/*.md hits
 */
export function buildWorkerPromptEnvelope({ task, retrieved } = {}) {
  const coldParts = [STATIC_WORKER_ROLE_PREFIX];
  if (isRobloxLuauTask(task?.prompt, task?.title, task?.writeFiles)) {
    coldParts.push(ROBLOX_LUAU_GUARDRAILS);
  }
  const memoryMd = typeof retrieved?.memoryMd === 'string' ? retrieved.memoryMd.trim() : '';
  const codebaseMap = typeof retrieved?.codebaseMap === 'string' ? retrieved.codebaseMap.trim() : '';
  const repoMap = typeof retrieved?.repoMap === 'string' ? retrieved.repoMap.trim() : '';
  if (memoryMd || codebaseMap || repoMap) {
    coldParts.push(
      'Project Memory (static prefix — use CODEBASE_MAP.md and RepoMap to jump straight to the right files instead of scanning the repo):',
    );
    if (memoryMd) coldParts.push(`## MEMORY.md\n${memoryMd}`);
    if (codebaseMap) coldParts.push(`## CODEBASE_MAP.md\n${codebaseMap}`);
    if (repoMap) coldParts.push(`## RepoMap\n${repoMap}`);
  } else if (typeof retrieved?.contextText === 'string' && retrieved.contextText.trim()) {
    coldParts.push(`Project Memory:\n${retrieved.contextText.trim()}`);
  }
  const system = coldParts.join('\n\n');
  const prefixHash = crypto.createHash('sha256').update(system).digest('hex').slice(0, 12);

  const dynamicParts = [];
  const title = typeof task?.title === 'string' ? task.title.trim() : '';
  const body = typeof task?.prompt === 'string' ? task.prompt.trim() : '';
  if (title && body && !body.startsWith(title)) {
    dynamicParts.push(`Task: ${title}\n\n${body}`);
  } else {
    dynamicParts.push(body || title);
  }

  if (Array.isArray(task?.writeFiles) && task.writeFiles.length > 0) {
    dynamicParts.push(
      `Allowed writeFiles scope (DO NOT edit any files outside this list): ${task.writeFiles.join(', ')}`,
    );
  }
  if (typeof task?.verifyCommand === 'string' && task.verifyCommand.trim()) {
    dynamicParts.push(`Required verification command: ${task.verifyCommand.trim()}`);
  }

  const notes = Array.isArray(retrieved?.notes) ? retrieved.notes : [];
  const noteBlocks = notes
    .filter((note) => note && typeof note.content === 'string' && note.content.trim())
    .map((note) => `### ${note.path || note.title || 'note'}\n${note.content.trim()}`);
  if (noteBlocks.length > 0) {
    dynamicParts.push(`## Relevant Project Notes\n${noteBlocks.join('\n\n')}`);
  }

  return {
    system,
    prompt: dynamicParts.join('\n\n'),
    prefixHash,
  };
}

/**
 * Normalize OpenCode result.usage into real token counts, cache hit %, actual
 * worker cost, and true USD saved vs. Antigravity Gemini 4 Neon baseline.
 */
export function normalizeWorkerUsage(rawUsage, modelFamily) {
  if (!isPlainObject(rawUsage)) return null;
  const tokens = isPlainObject(rawUsage.tokens) ? rawUsage.tokens : rawUsage;
  const cache = isPlainObject(tokens.cache) ? tokens.cache : {};
  const input = finiteNonNeg(tokens.input ?? tokens.inputTokens ?? tokens.promptTokens);
  const output = finiteNonNeg(tokens.output ?? tokens.outputTokens ?? tokens.completionTokens);
  const cachedRead = finiteNonNeg(cache.read ?? tokens.cached_read ?? tokens.cacheRead ?? tokens.cachedRead);
  const cachedWrite = finiteNonNeg(cache.write ?? tokens.cached_write ?? tokens.cacheWrite ?? tokens.cachedWrite);
  const reasoning = finiteNonNeg(tokens.reasoning);
  const reportedCost = finiteNonNeg(rawUsage.cost ?? rawUsage.workerCostUsd);
  if (input === 0 && output === 0 && cachedRead === 0 && cachedWrite === 0 && reportedCost === 0) {
    return null;
  }
  const totalPromptTokens = input + cachedRead;
  const cacheHitPct = totalPromptTokens > 0 ? Math.round((cachedRead / totalPromptTokens) * 1000) / 10 : 0;
  const rates = WORKER_PRICING_PER_M[modelFamily] || WORKER_PRICING_PER_M.deepseek;
  const estimatedWorkerCost =
    (input / 1e6) * rates.input +
    (cachedRead / 1e6) * rates.cachedRead +
    ((output + reasoning) / 1e6) * rates.output;
  const workerCostUsd = Math.round((reportedCost > 0 ? reportedCost : estimatedWorkerCost) * 10000) / 10000;
  const baselineUsd =
    (totalPromptTokens / 1e6) * BASELINE_NEON_INPUT_PER_M +
    ((output + reasoning) / 1e6) * BASELINE_NEON_OUTPUT_PER_M;
  const usdSaved = Math.max(0, Math.round((baselineUsd - workerCostUsd) * 10000) / 10000);
  return {
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: cachedRead,
    cachedWriteTokens: cachedWrite,
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
    cacheHitPct,
    workerCostUsd,
    usdSaved,
  };
}
const SWARM_FAMILY_LIST = ['deepseek', 'ember'];
Object.defineProperties(SWARM_FAMILY_LIST, {
  deepseek: { value: 'deepseek' },
  ember: { value: 'ember' },
});
export const SWARM_FAMILIES = Object.freeze(SWARM_FAMILY_LIST);
const SWARM_COLOR_MAP = { deepseek: 'blue', ember: 'red' };
Object.defineProperties(SWARM_COLOR_MAP, {
  0: { value: 'blue' },
  1: { value: 'red' },
  length: { value: 2 },
  includes: { value: (value) => value === 'blue' || value === 'red' },
});
export const SWARM_COLORS = Object.freeze(SWARM_COLOR_MAP);

const FAMILY_TARGET_MODEL = Object.freeze({
  deepseek: MODELS.DEEPSEEK,
  ember: MODELS.EMBER,
});

const ACTIVE_WORKER_STATUSES = new Set(['spawning', 'working', 'testing']);
const CHECKLIST_STATUSES = new Set(['pending', 'running', 'done', 'error', 'stopped']);
const ALLOWED_TASK_FAMILIES = new Set(['auto', 'deepseek', 'ember']);
const AUTO_DEEPSEEK_RE =
  /\b(audit|architecture|stateful|state[\s_-]*machine|race|concurrency|security|refactor|migrat(?:e|ion)|debug|root[\s_-]*cause|integration[\s_-]*tests?|test plan|api|schema|data[\s_-]*model|design|plan|analy[sz]e|algorithm|backend|server|performance|invariant|qa|quality[\s_-]*assurance)\b/i;
const AUTO_EMBER_RE =
  /\b(typo|readme|docs?|documentation|format(?:ting)?|lint(?:ing)?|rename|css|styl(?:e|ing)|ui|visual|screenshot|copy|wording|changelog|scaffold|template|boilerplate|polish|multimodal|image)\b/i;

const DEEPSEEK_CUE_RE =
  /\b(deep[\s_-]*reasoning|multi(?:ple)?[\s_-]*files?|cross[\s_-]*files?|stateful|state[\s_-]*machine|qa|quality[\s_-]*assurance|audit(?:ing)?|integration[\s_-]*tests?|root[\s_-]*cause|architecture|concurrency|race[\s_-]*condition|migration)\b/i;
const EMBER_CUE_RE =
  /\b(mechanical|boilerplate|rename|format(?:ting)?|lint(?:ing)?|typo|multimodal|image|screenshot|visual|fan[\s_-]*out|parallel|explore|scaffold|template|css|styling|copy|readme|changelog)\b/i;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function badRequest(message) {
  const error = new Error(message);
  error.code = ERROR_CODES.BAD_REQUEST;
  error.statusCode = 400;
  return error;
}

function makeAbortError(message = 'Swarm worker aborted') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'ABORTED';
  return error;
}

function truncateSummary(value, max = 240) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  if (max <= 3) return clean.slice(0, max);
  return `${clean.slice(0, max - 3).trimEnd()}...`;
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100 + 0;
}

function normalizeConcurrency(value, fallback = DEFAULT_SWARM_MAX_CONCURRENCY) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(24, Math.max(1, Math.floor(num)));
}

function normalizeFamily(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return SWARM_FAMILIES.includes(clean) ? clean : null;
}

function hasDeepSeekCue(prompt) {
  return DEEPSEEK_CUE_RE.test(String(prompt ?? ''));
}

function hasEmberCue(prompt) {
  return EMBER_CUE_RE.test(String(prompt ?? ''));
}

function heuristicFamily(prompt) {
  if (hasDeepSeekCue(prompt)) return 'deepseek';
  if (hasEmberCue(prompt)) return 'ember';
  return 'ember';
}

function splitPromptSegments(prompt) {
  const raw = String(prompt ?? '').trim();
  if (!raw) return [];
  const clean = (value) =>
    String(value ?? '')
      .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')
      .replace(/[.;,]+$/g, '')
      .trim();
  let parts = raw
    .split(/\r?\n+/)
    .map(clean)
    .filter(Boolean);
  if (parts.length < 2) {
    parts = raw
      .split(/;\s*/)
      .map(clean)
      .filter(Boolean);
  }
  if (parts.length < 2) {
    const clauses = raw
      .split(/(?:,\s*(?:and\s+)?|\s+and\s+)/i)
      .map(clean)
      .filter((part) => part.length >= 6 && part.split(/\s+/).length >= 2);
    if (clauses.length >= 2) parts = clauses;
  }
  parts = parts.filter((part) => part.length >= 4);
  if (parts.length > 6) {
    parts = [...parts.slice(0, 5), parts.slice(5).join('; ')];
  }
  return parts;
}

function decomposeSwarmPrompt(prompt) {
  const raw = String(prompt ?? '').trim();
  const segments = splitPromptSegments(raw);
  if (segments.length < 2) {
    const title = truncateSummary(raw, 70) || 'Swarm task';
    return [
      {
        title: `DeepSeek: ${title}`,
        prompt: `Analyze and implement: ${raw}`,
        modelFamily: 'deepseek',
      },
      {
        title: `Ember: ${title}`,
        prompt: `Review, verify, and polish: ${raw}`,
        modelFamily: 'ember',
      },
    ];
  }
  const families = segments.map((segment, index) => {
    if (AUTO_DEEPSEEK_RE.test(segment)) return 'deepseek';
    if (AUTO_EMBER_RE.test(segment)) return 'ember';
    return index % 2 === 0 ? 'deepseek' : 'ember';
  });
  if (!families.includes('deepseek')) families[0] = 'deepseek';
  if (!families.includes('ember')) families[families.length - 1] = 'ember';
  return segments.map((segment, index) => ({
    title: truncateSummary(segment, 80) || `Swarm task ${index + 1}`,
    prompt: `${segment}\n\nContext (full request): ${raw}`,
    modelFamily: families[index],
  }));
}

function familyFromDecision(decision, prompt) {
  const dec = isPlainObject(decision) ? decision : {};
  const category = typeof dec.category === 'string' ? dec.category.trim().toLowerCase() : '';
  const targetModel = typeof dec.targetModel === 'string' ? dec.targetModel : '';
  const explicitFamily = normalizeFamily(dec.modelFamily);
  const deepCue = hasDeepSeekCue(prompt);

  if (explicitFamily) return explicitFamily;
  if (targetModel === MODELS.DEEPSEEK || category === 'deep_reasoning') return 'deepseek';
  if (/^antigravity\//i.test(targetModel) || targetModel === MODELS.ANTIGRAVITY_FORBIDDEN) {
    // Swarms never route to Antigravity; fall back to the safe local families.
    if (category === 'deep_reasoning' || deepCue) return 'deepseek';
    return 'ember';
  }
  if (category === 'mechanical' || category === 'multimodal' || category === 'fanout') {
    return deepCue ? 'deepseek' : 'ember';
  }
  if (targetModel === MODELS.EMBER) {
    return deepCue ? 'deepseek' : 'ember';
  }
  if (category === 'manual_override' || category === 'creative_direction' || category === 'trivial') {
    return deepCue && category === 'manual_override' ? 'deepseek' : 'ember';
  }
  return deepCue ? 'deepseek' : heuristicFamily(prompt);
}

function cloneChecklistItem(item) {
  const out = {
    id: item.id,
    title: item.title,
    modelFamily: item.modelFamily,
    color: item.color,
    status: item.status,
  };
  if (item.workerId !== undefined) out.workerId = item.workerId;
  return out;
}

function cloneChecklist(items) {
  return Array.isArray(items) ? items.map(cloneChecklistItem) : [];
}

function errorMessage(error) {
  if (!error) return 'Unknown error';
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string' && error.message) return error.message;
  return String(error);
}

function resultText(result) {
  if (typeof result === 'string') return result;
  if (!isPlainObject(result)) return '';
  if (typeof result.text === 'string') return result.text;
  if (typeof result.summary === 'string') return result.summary;
  return '';
}

function resultFailureMessage(result) {
  if (!isPlainObject(result)) return null;
  const errs = Array.isArray(result.errors) ? result.errors : [];
  if (errs.length) {
    const first = errs[0];
    if (isPlainObject(first)) return first.message || first.error || 'Worker returned an error';
    return String(first ?? 'Worker returned an error');
  }
  if (result.error) {
    if (isPlainObject(result.error)) return result.error.message || 'Worker returned an error';
    return String(result.error);
  }
  return null;
}

function isTestLikeEvent(ev) {
  if (!isPlainObject(ev)) return false;
  const type = String(ev.type || '').toLowerCase();
  const tool = String(ev.tool || ev.name || '').toLowerCase();
  const state = String(ev.state || '').toLowerCase();
  if (type === 'test' || state === 'testing') return true;
  if (type === 'tool' || type === 'file_edit') {
    if (/(test|spec|vitest|jest|pytest|playwright|cypress)/i.test(tool)) return true;
    let raw = '';
    try {
      raw = JSON.stringify(ev.args ?? ev.input ?? ev.raw ?? '');
    } catch {
      raw = '';
    }
    if (/\b(npm\s+test|node\s+--test|vitest|jest|pytest|test:unit|test:e2e)\b/i.test(raw)) return true;
  }
  const text = String(ev.text || ev.output || '');
  return /\b(test suite|running tests|integration tests)\b/i.test(text);
}

function extractFiles(ev) {
  if (!isPlainObject(ev)) return null;
  if (Array.isArray(ev.files) && ev.files.length) {
    return ev.files.filter((file) => typeof file === 'string').slice(0, 20);
  }
  const args = isPlainObject(ev.args) ? ev.args : isPlainObject(ev.input) ? ev.input : null;
  if (args) {
    for (const key of ['file', 'path', 'filePath', 'file_path', 'files']) {
      const value = args[key];
      if (Array.isArray(value)) {
        const files = value.filter((file) => typeof file === 'string');
        if (files.length) return files.slice(0, 20);
      } else if (typeof value === 'string' && value) {
        return [value];
      }
    }
  }
  return null;
}

function raceWithAbort(promise, signal) {
  const original = Promise.resolve(promise);
  original.catch(() => {});
  if (!signal) return original;
  if (signal.aborted) return Promise.reject(makeAbortError());
  if (typeof signal.addEventListener !== 'function') return original;
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeAbortError());
    };
    const cleanup = () => {
      if (typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    original.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

export function extractEventInput(raw) {
  if (!isPlainObject(raw)) {
    throw badRequest('Swarm event must be a JSON object.');
  }
  let type = null;
  let data;
  if (typeof raw.type === 'string') {
    type = raw.type;
    data = raw.data;
  } else if (typeof raw.event === 'string') {
    type = raw.event;
    data = raw.data;
  } else if (isPlainObject(raw.event) && typeof raw.event.type === 'string') {
    type = raw.event.type;
    data = raw.event.data ?? raw.data;
  } else if (typeof raw.eventType === 'string') {
    type = raw.eventType;
    data = raw.data;
  }
  if (typeof type !== 'string' || !type.trim()) {
    throw badRequest('Swarm event type is required.');
  }
  const cleanType = type.trim();
  if (!SSE_EVENT_TYPES.includes(cleanType) || !cleanType.startsWith('swarm.')) {
    throw badRequest(`Invalid swarm event type: ${cleanType}`);
  }
  if (!isPlainObject(data)) {
    const flat = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key === 'type' || key === 'event' || key === 'eventType' || key === 'events') continue;
      if (value !== undefined) flat[key] = value;
    }
    data = flat;
  }
  return { type: cleanType, data };
}

export class SwarmRunner {
  constructor(options = {}) {
    const opts = isPlainObject(options) ? options : {};
    this.host = opts.host ?? null;
    this.scopeRouter = opts.scopeRouter ?? opts.router ?? null;
    this.sseHub = opts.sseHub ?? null;
    this.broadcastSink = typeof opts.broadcast === 'function' ? opts.broadcast : null;
    this.emitSink = typeof opts.emit === 'function' ? opts.emit : null;
    this.onEventSink = typeof opts.onEvent === 'function' ? opts.onEvent : null;
    this.projectManager = opts.projectManager ?? null;
    this.memoryRepo = opts.memoryRepo ?? null;
    this.now = opts.now ?? (() => Date.now());
    this.maxConcurrency = normalizeConcurrency(opts.maxConcurrency, DEFAULT_SWARM_MAX_CONCURRENCY);
    this.enableVerificationGate = opts.enableVerificationGate !== false;
    this.isolatedWorktrees = Boolean(opts.isolatedWorktrees);
    this.enableRepoMap = opts.enableRepoMap !== false;
    this.enableAdaptiveRouter = opts.enableAdaptiveRouter !== false;
    this.enableAutoDistill = opts.enableAutoDistill !== false;
    this.events = Array.isArray(opts.eventBuffer) ? opts.eventBuffer : [];
    this.eventBuffer = this.events;
    this._active = new Map();
    this._mirror = new Map();
  }

  _nowMs() {
    try {
      const value = typeof this.now === 'function' ? this.now() : this.now;
      if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? ms : Date.now();
      }
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (value !== undefined && value !== null) {
        const parsed = new Date(value).getTime();
        if (Number.isFinite(parsed)) return parsed;
      }
    } catch {
      // fall through
    }
    return Date.now();
  }

  _makeId(prefix) {
    try {
      return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    } catch {
      return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    }
  }

  _emit(type, data) {
    if (this.eventBuffer) {
      try {
        this.eventBuffer.push({ type, data });
      } catch {
        // event buffering is best-effort
      }
    }
    if (this.sseHub && typeof this.sseHub.broadcast === 'function') {
      try {
        this.sseHub.broadcast(type, data);
        return;
      } catch {
        // fall through to other sinks
      }
    }
    if (this.broadcastSink) {
      try {
        this.broadcastSink(type, data);
        return;
      } catch {
        // fall through
      }
    }
    if (this.emitSink) {
      try {
        if (this.emitSink.length >= 2) this.emitSink(type, data);
        else this.emitSink({ type, data });
        return;
      } catch {
        // fall through
      }
    }
    if (this.onEventSink) {
      try {
        this.onEventSink({ type, data });
      } catch {
        // listener failures never crash the swarm
      }
    }
  }

  _emitChecklist(state) {
    this._emit(SSE_EVENTS.SWARM_CHECKLIST_UPDATED, {
      swarmId: state.swarmId,
      items: cloneChecklist(state.checklist),
    });
  }

  _normalizeTasks(input, prompt) {
    const rawTasks = input.tasks;
    if (rawTasks !== undefined && rawTasks !== null && !Array.isArray(rawTasks)) {
      throw badRequest('tasks must be an array.');
    }
    const provided = Array.isArray(rawTasks) ? rawTasks : [];
    const tasks = [];
    if (provided.length === 0) {
      if (!prompt) throw badRequest('prompt is required when tasks are empty.');
      return decomposeSwarmPrompt(prompt).map((task) => ({
        title: task.title,
        prompt: task.prompt,
        requestedFamily: task.modelFamily,
        explicitFamily: task.modelFamily,
      }));
    }
    for (let index = 0; index < provided.length; index += 1) {
      const raw = provided[index];
      if (!isPlainObject(raw)) {
        throw badRequest(`tasks[${index}] must be an object.`);
      }
      const rawPrompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
      const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
      if (!rawPrompt && !rawTitle) {
        throw badRequest(`tasks[${index}] requires a non-empty title or prompt.`);
      }
      let family = 'auto';
      if (raw.modelFamily !== undefined && raw.modelFamily !== null && raw.modelFamily !== '') {
        if (typeof raw.modelFamily !== 'string') {
          throw badRequest(`tasks[${index}].modelFamily must be auto, deepseek or ember.`);
        }
        const normalized = raw.modelFamily.trim().toLowerCase();
        if (!ALLOWED_TASK_FAMILIES.has(normalized)) {
          throw badRequest(`tasks[${index}].modelFamily must be auto, deepseek or ember.`);
        }
        family = normalized;
      }
      const taskPrompt = rawPrompt || rawTitle;
      const verifyCommand = typeof raw.verifyCommand === 'string' && raw.verifyCommand.trim() ? raw.verifyCommand.trim() : null;
      const key =
        typeof raw.id === 'string' && raw.id.trim()
          ? raw.id.trim()
          : typeof raw.key === 'string' && raw.key.trim()
            ? raw.key.trim()
            : null;
      const dependsOn = normalizeDependsOn(raw.dependsOn ?? raw.depends_on);
      const writeFiles = normalizeWriteFiles(raw.writeFiles ?? raw.write_files);
      const rawVariant = raw.variant ?? raw.reasoningEffort ?? input.variant ?? input.reasoningEffort ?? null;
      const variant =
        typeof rawVariant === 'string' && /^(?:low|medium|high|max)$/i.test(rawVariant.trim())
          ? rawVariant.trim().toLowerCase()
          : null;
      tasks.push({
        ...(key ? { key } : {}),
        title: rawTitle || truncateSummary(taskPrompt, 80) || `Swarm task ${index + 1}`,
        prompt: taskPrompt,
        requestedFamily: family,
        explicitFamily: family === 'auto' ? null : family,
        ...(dependsOn.length ? { dependsOn } : {}),
        ...(writeFiles.length ? { writeFiles } : {}),
        ...(verifyCommand ? { verifyCommand } : {}),
        ...(variant ? { variant } : {}),
      });
    }
    return tasks;
  }

  _resolveHome() {
    return this.scopeRouter?.home ?? this.memoryRepo?.home ?? this.projectManager?.home ?? null;
  }

  _routeTaskSync(task) {
    if (task.explicitFamily) return task.explicitFamily;
    let family = null;
    const router = this.scopeRouter;
    if (router && typeof router.classify === 'function') {
      try {
        const decision = router.classify({ prompt: task.prompt });
        if (decision && typeof decision.then !== 'function') {
          family = familyFromDecision(decision, task.prompt);
        }
      } catch {
        // fall back to heuristic
      }
    }
    if (!family) family = heuristicFamily(task.prompt);
    if (this.enableAdaptiveRouter) {
      const home = this._resolveHome();
      if (home) {
        try {
          const adaptive = new AdaptiveRouter({ home }).recommend({
            prompt: task.prompt,
            title: task.title,
            initialFamily: family,
          });
          if (adaptive.shifted) {
            family = adaptive.recommendedFamily;
            task.adaptiveNote = adaptive.reason;
          }
          if (adaptive.escalateToAntigravity) {
            task.escalateToAntigravity = true;
            task.adaptiveNote = adaptive.reason;
          }
        } catch {
          // adaptive routing is best-effort
        }
      }
    }
    return family;
  }

  async _routeTasksAsync(state) {
    const router = this.scopeRouter;
    if (!router) return;
    const classifyFn = typeof router.classify === 'function' ? router.classify.bind(router) : null;
    const routeFn =
      typeof router.route === 'function'
        ? router.route.bind(router)
        : typeof router.preview === 'function'
          ? router.preview.bind(router)
          : null;
    if (!classifyFn && !routeFn) return;
    let changed = false;
    for (const task of state.tasks) {
      if (state.finished || state.stopped) return;
      if (task.explicitFamily) continue;
      try {
        let decision;
        if (classifyFn) {
          const maybe = classifyFn({ prompt: task.prompt });
          if (!maybe || typeof maybe.then !== 'function') continue;
          decision = await maybe;
        } else {
          decision = await routeFn({ prompt: task.prompt });
        }
        if (state.finished || state.stopped) return;
        const family = familyFromDecision(decision, task.prompt);
        if (family !== task.modelFamily) {
          task.modelFamily = family;
          task.color = SWARM_COLORS[family];
          task.targetModel = FAMILY_TARGET_MODEL[family];
          const item = state.checklist.find((entry) => entry.id === task.id);
          if (item) {
            item.modelFamily = family;
            item.color = task.color;
          }
          changed = true;
        }
      } catch {
        // keep heuristic family
      }
    }
    if (changed && !state.finished && !state.stopped) this._emitChecklist(state);
  }

  async _resolveProjectPath(projectId) {
    if (projectId === undefined || projectId === null || String(projectId).trim() === '') return null;
    const pid = String(projectId).trim();
    if (this.projectManager && typeof this.projectManager.getProject === 'function') {
      try {
        const project = await this.projectManager.getProject(pid);
        if (project && typeof project.path === 'string' && project.path) return project.path;
      } catch {
        // fall through to memory repo root
      }
    }
    if (this.memoryRepo && typeof this.memoryRepo.getProjectRoot === 'function') {
      try {
        const root = await this.memoryRepo.getProjectRoot(pid);
        if (typeof root === 'string' && root) return root;
      } catch {
        // ignore
      }
    }
    return null;
  }

  _createState({ swarmId, runId, prompt, tasks, projectId, maxConcurrency, kind, attachments = [] }) {
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const checklist = tasks.map((task) => ({
      id: task.id,
      title: task.title,
      modelFamily: task.modelFamily,
      color: task.color,
      status: 'pending',
    }));
    return {
      swarmId,
      runId,
      prompt,
      tasks,
      checklist,
      projectId: projectId ?? null,
      attachments: Array.isArray(attachments) ? attachments : [],
      maxConcurrency,
      kind,
      startedAtMs: this._nowMs(),
      activeWorkers: new Map(),
      results: [],
      resultsByTask: new Map(),
      timers: new Set(),
      finished: false,
      stopped: false,
      isolatedWorktrees: Boolean(arguments[0]?.isolatedWorktrees),
      repoMapMarkdown: null,
      _mergeChain: Promise.resolve(),
      donePromise,
      resolveDone,
      _poolResolve: null,
    };
  }

  startSwarm(input = {}) {
    if (!isPlainObject(input)) throw badRequest('Swarm input must be an object.');
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const normalizedTasks = this._normalizeTasks(input, prompt);
    if (!prompt && normalizedTasks.length === 0) throw badRequest('prompt is required.');
    if (input.projectId !== undefined && input.projectId !== null && typeof input.projectId !== 'string') {
      throw badRequest('projectId must be a string.');
    }
    const rawAttachments =
      input.attachments === undefined || input.attachments === null ? [] : input.attachments;
    if (!Array.isArray(rawAttachments)) {
      throw badRequest('attachments must be an array.');
    }
    for (const attachment of rawAttachments) {
      if (!isPlainObject(attachment)) {
        throw badRequest('Each attachment must be an object.');
      }
    }
    const attachments = rawAttachments.map((attachment) => ({ ...attachment }));
    const maxConcurrency = normalizeConcurrency(input.maxConcurrency, this.maxConcurrency);
    const swarmId = this._makeId('swarm');
    const runId = this._makeId('run');
    const tasks = normalizedTasks.map((task) => {
      const family = task.explicitFamily || this._routeTaskSync(task);
      return {
        id: this._makeId('task'),
        ...(task.key ? { key: task.key } : {}),
        title: task.title,
        prompt: task.prompt,
        modelFamily: family,
        color: SWARM_COLORS[family],
        targetModel: FAMILY_TARGET_MODEL[family],
        explicitFamily: task.explicitFamily,
        ...(Array.isArray(task.dependsOn) && task.dependsOn.length ? { dependsOn: task.dependsOn } : {}),
        ...(Array.isArray(task.writeFiles) && task.writeFiles.length ? { writeFiles: task.writeFiles } : {}),
        ...(task.adaptiveNote ? { adaptiveNote: task.adaptiveNote } : {}),
        ...(task.escalateToAntigravity ? { escalateToAntigravity: true } : {}),
        ...(task.verifyCommand ? { verifyCommand: task.verifyCommand } : {}),
        ...(task.variant ? { variant: task.variant } : {}),
      };
    });
    validateTaskDag(tasks);
    const effectivePrompt = prompt || tasks.map((task) => task.title).join('; ');
    const state = this._createState({
      swarmId,
      runId,
      prompt: effectivePrompt,
      tasks,
      projectId: input.projectId ?? null,
      maxConcurrency,
      kind: 'run',
      attachments,
      isolatedWorktrees:
        input.isolatedWorktrees !== undefined ? Boolean(input.isolatedWorktrees) : this.isolatedWorktrees,
    });
    this._active.set(swarmId, state);

    this._emit(SSE_EVENTS.SWARM_STARTED, {
      swarmId,
      runId,
      prompt: effectivePrompt,
      totalTasks: tasks.length,
    });
    if (!state.finished) this._emitChecklist(state);

    queueMicrotask(() => {
      this._executeSwarm(state).catch((error) => {
        this._finalizeFailure(state, error);
      });
    });

    return {
      ok: true,
      swarmId,
      runId,
      checklist: cloneChecklist(state.checklist),
      done: state.donePromise,
    };
  }

  async runSwarm(input = {}) {
    const started = this.startSwarm(input);
    return started.done;
  }

  async _executeSwarm(state) {
    if (state.finished || state.stopped) return;
    try {
      await this._routeTasksAsync(state);
      if (state.finished || state.stopped) return;
      state.projectPath = await this._resolveProjectPath(state.projectId);
      if (state.finished || state.stopped) return;
      if (state.projectPath) {
        let exists = false;
        let isDirectory = false;
        try {
          exists = fs.existsSync(state.projectPath);
          if (exists) isDirectory = fs.statSync(state.projectPath).isDirectory();
        } catch {
          exists = false;
          isDirectory = false;
        }
        if (!exists || !isDirectory) {
          throw new Error(
            exists
              ? `Project path is not a directory: ${state.projectPath}`
              : `Project path not found: ${state.projectPath}`,
          );
        }
      } else if (state.projectId) {
        throw new Error(`Project path not found for project: ${state.projectId}`);
      }
      const shouldBuildRepoMap = (() => {
        if (!this.enableRepoMap || !state.projectPath) return false;
        const tasks = Array.isArray(state.tasks) ? state.tasks : [];
        if (tasks.length >= 2) return true;
        if (tasks.length === 1) {
          const only = tasks[0];
          const writeCount = Array.isArray(only.writeFiles) ? only.writeFiles.length : 0;
          const isSmallMechanical =
            only.modelFamily === 'ember' &&
            (writeCount === 1 || String(only.prompt || '').length < 400);
          if (isSmallMechanical && only.category !== 'deep_reasoning') return false;
        }
        return true;
      })();
      if (shouldBuildRepoMap) {
        try {
          const home = this.scopeRouter?.home ?? this.memoryRepo?.home ?? this.projectManager?.home ?? null;
          const cachePath = home
            ? path.join(resolveHierarchyHome(home), 'cache', String(state.projectId || 'default'), 'repo_map.json')
            : null;
          const generated = generateRepoMap(state.projectPath, { maxTokens: 1200, cachePath });
          if (generated?.markdown && generated.files.length > 0) {
            state.repoMapMarkdown = generated.markdown;
          }
        } catch {
          // repo map generation is best-effort and must never block a swarm
        }
      }
      await this._runPool(state);
      if (!state.finished && !state.stopped && this.enableAutoDistill && this.memoryRepo && state.projectId) {
        try {
          await distillVerifiedSwarmRun({
            memoryRepo: this.memoryRepo,
            projectId: state.projectId,
            workers: this._orderedResults(state),
          });
        } catch {
          // best-effort post-swarm distillation
        }
      }
      if (!state.finished && !state.stopped) this._finalizeSwarm(state);
    } catch (error) {
      this._finalizeFailure(state, error);
    }
  }

  _runPool(state) {
    return new Promise((resolve) => {
      const scheduler = new TaskDagScheduler(state.tasks);
      let active = 0;
      let resolved = false;
      let poolResolved = false;

      const finishPool = () => {
        if (resolved) return;
        resolved = true;
        poolResolved = true;
        resolve();
      };
      state._poolResolve = () => {
        if (poolResolved) return;
        poolResolved = true;
        finishPool();
      };

      const schedule = () => {
        if (resolved) return;
        if (state.finished || state.stopped) {
          finishPool();
          return;
        }
        const slots = state.maxConcurrency - active;
        const ready = scheduler.acquireReady(slots);
        for (const task of ready) {
          active += 1;
          this._runWorker(state, task)
            .catch(() => {})
            .finally(() => {
              scheduler.markFinished(task.id);
              active -= 1;
              schedule();
            });
        }
        if (active === 0 && (scheduler.isDone() || ready.length === 0)) finishPool();
      };

      state._poolResolve = () => finishPool();
      schedule();
    });
  }

  _checklistItem(state, taskId) {
    return state.checklist.find((item) => item.id === taskId) || null;
  }

  async _runWorker(state, task) {
    const workerId = this._makeId('worker');
    const controller = new AbortController();
    const startedAtMs = this._nowMs();
    const entry = {
      swarmId: state.swarmId,
      workerId,
      modelFamily: task.modelFamily,
      color: task.color,
      targetModel: task.targetModel,
      taskId: task.id,
      taskTitle: task.title,
      ...(task.adaptiveNote ? { adaptiveNote: task.adaptiveNote } : {}),
      ...(task.escalateToAntigravity ? { escalateToAntigravity: true } : {}),
      status: 'spawning',
      controller,
      startedAtMs,
      doneEmitted: false,
    };
    state.activeWorkers.set(workerId, entry);

    this._emit(SSE_EVENTS.SWARM_WORKER_SPAWNED, {
      swarmId: state.swarmId,
      workerId,
      modelFamily: task.modelFamily,
      color: task.color,
      targetModel: task.targetModel,
      taskId: task.id,
      taskTitle: task.title,
      status: 'spawning',
    });
    if (state.finished || state.stopped || entry.doneEmitted) return;

    entry.status = 'working';
    this._emit(SSE_EVENTS.SWARM_WORKER_UPDATED, {
      swarmId: state.swarmId,
      workerId,
      status: 'working',
    });
    if (state.finished || state.stopped || entry.doneEmitted) return;
    const item = this._checklistItem(state, task.id);
    if (item) {
      item.status = 'running';
      item.workerId = workerId;
      this._emitChecklist(state);
    }
    if (state.finished || state.stopped || entry.doneEmitted) return;

    let worktreeInfo = null;
    let workerDir = state.projectPath ?? null;
    try {
      if (state.isolatedWorktrees && state.projectPath) {
        worktreeInfo = createWorkerWorktree({
          projectPath: state.projectPath,
          swarmId: state.swarmId,
          workerId,
        });
        if (worktreeInfo.isolated) {
          workerDir = worktreeInfo.worktreePath;
        }
      }
      let sessionId;
      if (this.host && typeof this.host.createSession === 'function') {
        const created = await raceWithAbort(
          Promise.resolve().then(() =>
            this.host.createSession({
              directory: workerDir,
              title: task.title,
            }),
          ),
          controller.signal,
        );
        if (state.finished || state.stopped || controller.signal.aborted) return;
        sessionId =
          typeof created === 'string'
            ? created
            : created?.id ?? created?.sessionId ?? null;
        if (!sessionId) throw new Error('Engine host returned no session id');
      } else {
        sessionId = `swarm_${workerId}`;
      }
      if (typeof this.host?.runPrompt !== 'function') {
        throw new Error('Engine host does not support runPrompt');
      }
      entry.sessionId = sessionId;
      let testingEmitted = false;
      let externalToolUsed = false;
      const onEvent = (ev) => {
        try {
          if (state.finished || state.stopped || entry.doneEmitted) return;
          const toolName = String(ev?.tool || ev?.name || '');
          if (toolName && /(?:roblox|studio|mcp)/i.test(toolName)) {
            externalToolUsed = true;
          }
          if (testingEmitted || !isTestLikeEvent(ev)) return;
          testingEmitted = true;
          entry.status = 'testing';
          const files = extractFiles(ev);
          const detail =
            typeof ev?.tool === 'string' && ev.tool
              ? `Running ${ev.tool}`
              : Array.isArray(ev?.files) && ev.files.length
                ? 'Running tests'
                : 'Testing';
          const payload = {
            swarmId: state.swarmId,
            workerId,
            status: 'testing',
            detail,
          };
          if (files && files.length) payload.files = files;
          this._emit(SSE_EVENTS.SWARM_WORKER_UPDATED, payload);
        } catch {
          // engine event handling is best-effort
        }
      };

      let retrieved = null;
      if (this.memoryRepo && state.projectId && typeof this.memoryRepo.retrieveForTask === 'function') {
        try {
          if (state.projectPath && typeof this.memoryRepo.setProjectRoot === 'function') {
            this.memoryRepo.setProjectRoot(state.projectId, state.projectPath);
          }
          retrieved = await this.memoryRepo.retrieveForTask(state.projectId, task.prompt, []);
        } catch {
          // memory retrieval is best-effort and must never block a worker
        }
      }
      if (state.finished || state.stopped || controller.signal.aborted || entry.doneEmitted) return;

      const envelopeRetrieved = state.repoMapMarkdown
        ? { ...(isPlainObject(retrieved) ? retrieved : {}), repoMap: state.repoMapMarkdown }
        : retrieved;
      const envelope = buildWorkerPromptEnvelope({ task, retrieved: envelopeRetrieved });
      entry.prefixHash = envelope.prefixHash;
      const beforeSnapshot =
        this.enableVerificationGate && workerDir ? captureGitSnapshot(workerDir) : null;
      const runPromise = Promise.resolve().then(() =>
        this.host.runPrompt({
          sessionId,
          directory: workerDir,
          prompt: envelope.prompt,
          model: task.targetModel,
          ...(task.variant ? { variant: task.variant } : {}),
          attachments: state.attachments,
          system: envelope.system,
          runId: state.swarmId,
          signal: controller.signal,
          onEvent,
        }),
      );
      let result = await raceWithAbort(runPromise, controller.signal);
      if (state.finished || state.stopped || controller.signal.aborted || entry.doneEmitted) return;
      if (isPlainObject(result) && result.aborted) throw makeAbortError();
      let text = resultText(result);
      let failure = resultFailureMessage(result);
      if (!text.trim() && failure) throw new Error(failure);

      let verification = null;
      if (this.enableVerificationGate && workerDir) {
        verification = verifyWorkerOutput({
          projectPath: workerDir,
          beforeSnapshot,
          task,
          workerText: text,
          modelFamily: entry.modelFamily,
          verifyCommand: task.verifyCommand ?? null,
          externalToolUsed,
        });
        // Auto-retry once on DeepSeek when Ember claims edits with 0 git diff.
        if (verification.stallDetected && verification.retryRecommended && !entry.retriedFrom) {
          entry.retriedFrom = entry.modelFamily;
          entry.modelFamily = 'deepseek';
          entry.color = SWARM_COLORS.deepseek;
          entry.targetModel = FAMILY_TARGET_MODEL.deepseek;
          if (item) {
            item.modelFamily = 'deepseek';
            item.color = SWARM_COLORS.deepseek;
            this._emitChecklist(state);
          }
          this._emit(SSE_EVENTS.SWARM_WORKER_UPDATED, {
            swarmId: state.swarmId,
            workerId,
            modelFamily: 'deepseek',
            color: SWARM_COLORS.deepseek,
            status: 'working',
            detail: 'Ember 0-diff stall detected — auto-retrying on DeepSeek',
          });
          let retrySessionId = sessionId;
          if (this.host && typeof this.host.createSession === 'function') {
            const retryCreated = await raceWithAbort(
              Promise.resolve().then(() =>
                this.host.createSession({
                  directory: workerDir,
                  title: `${task.title} (DeepSeek retry)`,
                }),
              ),
              controller.signal,
            );
            if (state.finished || state.stopped || controller.signal.aborted || entry.doneEmitted) return;
            const nextId =
              typeof retryCreated === 'string'
                ? retryCreated
                : retryCreated?.id ?? retryCreated?.sessionId ?? null;
            if (nextId) retrySessionId = nextId;
          }
          entry.sessionId = retrySessionId;
          const retryPrompt = `${envelope.prompt}\n\n[Verification retry] A previous attempt produced 0 file edits. Apply the actual file edits directly on disk and report exact changed files.`;
          const retryPromise = Promise.resolve().then(() =>
            this.host.runPrompt({
              sessionId: retrySessionId,
              directory: workerDir,
              prompt: retryPrompt,
              model: FAMILY_TARGET_MODEL.deepseek,
              ...(task.variant ? { variant: task.variant } : {}),
              attachments: state.attachments,
              system: envelope.system,
              runId: state.swarmId,
              signal: controller.signal,
              onEvent,
            }),
          );
          result = await raceWithAbort(retryPromise, controller.signal);
          if (state.finished || state.stopped || controller.signal.aborted || entry.doneEmitted) return;
          if (isPlainObject(result) && result.aborted) throw makeAbortError();
          text = resultText(result);
          failure = resultFailureMessage(result);
          if (!text.trim() && failure) throw new Error(failure);
          verification = verifyWorkerOutput({
            projectPath: workerDir,
            beforeSnapshot,
            task,
            workerText: text,
            modelFamily: 'deepseek',
            verifyCommand: task.verifyCommand ?? null,
            externalToolUsed,
          });
        }

        // Auto-self-heal once (0% frontier quota) when zero-LLM syntax/lint checks
        // OR verifyCommand fail — NEVER self-heal on test-tampering/scope violations
        // (those must escalate immediately to the frontier orchestrator).
        const hasSyntaxErrors = Array.isArray(verification?.syntaxErrors) && verification.syntaxErrors.length > 0;
        const hasCleanTestFailure =
          Boolean(verification?.testResult && verification.testResult.ok === false) &&
          (!Array.isArray(verification?.violations) || verification.violations.length === 0);
        if (
          verification &&
          !verification.ok &&
          !verification.specConflict &&
          !verification.stallDetected &&
          (hasSyntaxErrors || hasCleanTestFailure) &&
          !entry.selfHealed
        ) {
          entry.selfHealed = true;
          const healDetail = hasSyntaxErrors
            ? `Auto-self-healing ${verification.syntaxErrors.length} syntax/lint error(s)`
            : `Auto-self-healing failed verification command (exit ${verification.testResult.exitCode})`;
          this._emit(SSE_EVENTS.SWARM_WORKER_UPDATED, {
            swarmId: state.swarmId,
            workerId,
            status: 'working',
            detail: healDetail,
          });
          const healBlocks = [];
          if (hasSyntaxErrors) {
            const errLines = verification.syntaxErrors
              .slice(0, 10)
              .map((e) => `- ${e.file}: ${e.message}`)
              .join('\n');
            healBlocks.push('[Automated Syntax/Linter Self-Heal — Fix These Exact Errors]', errLines);
          }
          if (hasCleanTestFailure) {
            const cmdLabel = task.verifyCommand ? `\`${task.verifyCommand}\`` : 'verification command';
            const outSnippet = String(verification.testResult.output || '(no output)').slice(0, 600);
            healBlocks.push(
              `[Automated Test Self-Heal — ${cmdLabel} failed with exit code ${verification.testResult.exitCode}]`,
              outSnippet,
            );
          }
          healBlocks.push(
            'Fix the implementation directly without weakening, skipping, or modifying existing tests and without adding TODO stubs. If an existing test directly contradicts the task spec, stop and reply starting with "SPEC_CONFLICT: <reason>" and "FILES: <paths>".',
          );
          const healPrompt = healBlocks.join('\n\n');
          const healPromise = Promise.resolve().then(() =>
            this.host.runPrompt({
              sessionId: entry.sessionId || sessionId,
              directory: workerDir,
              prompt: healPrompt,
              model: entry.targetModel,
              ...(task.variant ? { variant: task.variant } : {}),
              attachments: state.attachments,
              system: envelope.system,
              runId: state.swarmId,
              signal: controller.signal,
              onEvent,
            }),
          );
          const healResult = await raceWithAbort(healPromise, controller.signal);
          if (state.finished || state.stopped || controller.signal.aborted || entry.doneEmitted) return;
          if (isPlainObject(healResult) && healResult.aborted) throw makeAbortError();
          const healText = resultText(healResult);
          if (healText.trim()) text = healText;
          if (healResult?.usage) result = healResult;
          verification = verifyWorkerOutput({
            projectPath: workerDir,
            beforeSnapshot,
            task,
            workerText: text,
            modelFamily: entry.modelFamily,
            verifyCommand: task.verifyCommand ?? null,
            externalToolUsed,
          });
          verification.selfHealed = true;
        }
      }

      if (worktreeInfo?.isolated && state.projectPath && (!verification || verification.ok)) {
        const mergeOutcome = await new Promise((resolve) => {
          state._mergeChain = state._mergeChain
            .catch(() => {})
            .then(() => {
              const merged = mergeWorktreePatch({
                projectPath: state.projectPath,
                worktreePath: worktreeInfo.worktreePath,
              });
              resolve(merged);
            });
        });
        if (!verification) {
          verification = {
            ok: mergeOutcome.ok,
            isGitRepo: true,
            changedFiles: mergeOutcome.mergedFiles || [],
            diffStat: '',
            stallDetected: false,
            retryRecommended: false,
            syntaxErrors: [],
            violations: [],
          };
        }
        verification.worktreeMerge = mergeOutcome;
        if (mergeOutcome.conflict) {
          verification.ok = false;
          verification.violations = [
            ...(Array.isArray(verification.violations) ? verification.violations : []),
            {
              code: 'worktree_merge_conflict',
              detail: mergeOutcome.conflictDetail || '3-way patch merge conflict',
            },
          ];
        }
      }

      const summary = truncateSummary(
        text.trim() || `Completed task: ${task.title}`,
        1200,
      );
      this._finishWorker(state, entry, 'done', summary, {
        usage: result?.usage ?? null,
        verification,
      });
    } catch (error) {
      if (entry.doneEmitted || state.finished || state.stopped || controller.signal.aborted) return;
      const message = errorMessage(error) || 'Worker failed';
      try {
        console.error(
          `[hierarchy] swarm worker ${workerId} failed (${task.title}): ${error?.stack || message}`,
        );
      } catch {
        // logging must never break worker finalization
      }
      const summary = truncateSummary(message, 1200);
      this._finishWorker(state, entry, 'error', summary);
    } finally {
      if (worktreeInfo?.isolated && state.projectPath) {
        cleanupWorktree({ projectPath: state.projectPath, worktreePath: worktreeInfo.worktreePath });
      }
    }
  }

  _appendTelemetryRow(state, result) {
    if (state.kind === 'simulate') return;
    const home = this.scopeRouter?.home ?? this.memoryRepo?.home ?? this.projectManager?.home ?? null;
    if (!home) return;
    try {
      const filePath = path.join(resolveHierarchyHome(home), 'swarm_telemetry.jsonl');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const row = {
        ts: new Date(this._nowMs()).toISOString(),
        swarmId: state.swarmId,
        projectId: state.projectId ?? null,
        taskId: result.taskId,
        taskTitle: truncateSummary(result.taskTitle, 80),
        modelFamily: result.modelFamily,
        targetModel: result.targetModel,
        ...(result.category ? { category: result.category } : {}),
        status: result.status,
        durationMs: result.durationMs,
        usdSaved: result.usdSaved,
        ...(result.prefixHash ? { prefixHash: result.prefixHash } : {}),
        ...(result.retriedFrom ? { retriedFrom: result.retriedFrom } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.verification
          ? {
              verificationOk: Boolean(result.verification.ok),
              stallDetected: Boolean(result.verification.stallDetected),
              changedFilesCount: Array.isArray(result.verification.changedFiles)
                ? result.verification.changedFiles.length
                : 0,
              ...(Array.isArray(result.verification.violations) && result.verification.violations.length
                ? { violationCodes: result.verification.violations.map((v) => v.code) }
                : {}),
              ...(result.verification.specConflict ? { specConflict: true } : {}),
            }
          : {}),
      };
      fs.appendFileSync(filePath, `${JSON.stringify(row)}\n`, 'utf8');
    } catch {
      // telemetry logging is best-effort and must never break a swarm
    }
  }

  _finishWorker(state, entry, status, summary, options = {}) {
    if (!entry || entry.doneEmitted) return;
    entry.doneEmitted = true;
    entry.status = status;
    const durationMs =
      options.durationMs !== undefined
        ? Math.max(0, Math.round(options.durationMs))
        : Math.max(0, this._nowMs() - entry.startedAtMs);
    const normalizedUsage = normalizeWorkerUsage(options.usage, entry.modelFamily);
    const hasSubstantialUsage =
      normalizedUsage &&
      (normalizedUsage.workerCostUsd > 0 ||
        normalizedUsage.inputTokens + normalizedUsage.outputTokens + normalizedUsage.cachedReadTokens >= 100);
    const usdSaved = hasSubstantialUsage
      ? round2(normalizedUsage.usdSaved)
      : (DEFAULT_USD_SAVED[entry.modelFamily] ?? 0);
    const cleanSummary = truncateSummary(summary, 1200);
    entry.summary = cleanSummary;
    entry.durationMs = durationMs;
    entry.usdSaved = usdSaved;
    if (normalizedUsage) entry.usage = normalizedUsage;

    const result = {
      workerId: entry.workerId,
      taskId: entry.taskId,
      taskTitle: entry.taskTitle,
      modelFamily: entry.modelFamily,
      color: entry.color,
      targetModel: entry.targetModel,
      status,
      summary: cleanSummary,
      durationMs,
      usdSaved,
      ...(normalizedUsage ? { usage: normalizedUsage } : {}),
      ...(entry.prefixHash ? { prefixHash: entry.prefixHash } : {}),
      ...(entry.retriedFrom ? { retriedFrom: entry.retriedFrom } : {}),
      ...(entry.adaptiveNote ? { adaptiveNote: entry.adaptiveNote } : {}),
      ...(entry.escalateToAntigravity ? { escalateToAntigravity: true } : {}),
      ...(options.verification ? { verification: options.verification } : {}),
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    };
    state.results.push(result);
    state.resultsByTask.set(entry.taskId, result);
    this._appendTelemetryRow(state, result);

    const item = this._checklistItem(state, entry.taskId);
    if (item) {
      item.status = status === 'done' || status === 'stopped' ? status : 'error';
      item.workerId = entry.workerId;
    }

    this._emit(SSE_EVENTS.SWARM_WORKER_DONE, {
      swarmId: state.swarmId,
      workerId: entry.workerId,
      modelFamily: entry.modelFamily,
      color: entry.color,
      taskId: entry.taskId,
      status,
      summary: cleanSummary,
      durationMs,
      usdSaved,
    });
    if (options.emitChecklist !== false && !state.finished) this._emitChecklist(state);
  }

  _orderedResults(state) {
    const ordered = [];
    for (const task of state.tasks) {
      const result = state.resultsByTask.get(task.id);
      if (result) ordered.push(result);
    }
    for (const result of state.results) {
      if (!ordered.includes(result)) ordered.push(result);
    }
    return ordered;
  }

  _buildResult(state, summary, extra = {}) {
    const workers = this._orderedResults(state);
    const totalWorkers = workers.length;
    const deepseekCount = workers.filter((worker) => worker.modelFamily === 'deepseek').length;
    const emberCount = workers.filter((worker) => worker.modelFamily === 'ember').length;
    const usdSaved = round2(workers.reduce((sum, worker) => sum + (Number(worker.usdSaved) || 0), 0));
    const usageWorkers = workers.filter((worker) => isPlainObject(worker.usage));
    let aggregateUsage = null;
    if (usageWorkers.length > 0) {
      const inputTokens = usageWorkers.reduce((sum, w) => sum + finiteNonNeg(w.usage.inputTokens), 0);
      const outputTokens = usageWorkers.reduce((sum, w) => sum + finiteNonNeg(w.usage.outputTokens), 0);
      const cachedReadTokens = usageWorkers.reduce((sum, w) => sum + finiteNonNeg(w.usage.cachedReadTokens), 0);
      const cachedWriteTokens = usageWorkers.reduce((sum, w) => sum + finiteNonNeg(w.usage.cachedWriteTokens), 0);
      const workerCostUsd =
        Math.round(usageWorkers.reduce((sum, w) => sum + finiteNonNeg(w.usage.workerCostUsd), 0) * 10000) / 10000;
      const totalPromptTokens = inputTokens + cachedReadTokens;
      const cacheHitPct = totalPromptTokens > 0 ? Math.round((cachedReadTokens / totalPromptTokens) * 1000) / 10 : 0;
      aggregateUsage = {
        inputTokens,
        outputTokens,
        cachedReadTokens,
        cachedWriteTokens,
        cacheHitPct,
        workerCostUsd,
      };
    }
    const offloadedPct = totalWorkers > 0 ? 100 : 0;
    const durationMs = Math.max(0, Math.round(this._nowMs() - state.startedAtMs));
    const status = extra.status || (extra.stopped ? 'stopped' : 'done');
    const eventData = {
      swarmId: state.swarmId,
      runId: state.runId,
      summary: truncateSummary(summary, 240),
      status,
      ...(extra.stopped !== undefined ? { stopped: Boolean(extra.stopped) } : {}),
      ...(Array.isArray(extra.workerErrors) ? { workerErrors: extra.workerErrors } : {}),
      ...(aggregateUsage ? { usage: aggregateUsage } : {}),
      totalWorkers,
      deepseekCount,
      emberCount,
      usdSaved,
      offloadedPct,
      durationMs,
    };
    return {
      eventData,
      result: {
        ok: true,
        ...eventData,
        workers,
        checklist: cloneChecklist(state.checklist),
        ...extra,
      },
    };
  }

  _finalizeSwarm(state, options = {}) {
    if (state.finished) return;
    state.finished = true;
    this._clearTimers(state);
    this._active.delete(state.swarmId);

    const workers = this._orderedResults(state);
    const erroredWorkers = workers.filter((worker) => worker.status === 'error');
    const errors = erroredWorkers.length;
    const firstError = truncateSummary(erroredWorkers[0]?.summary || 'Worker failed', 240);
    const workerErrors = erroredWorkers.map((worker) => ({
      workerId: worker.workerId,
      taskId: worker.taskId,
      taskTitle: worker.taskTitle,
      modelFamily: worker.modelFamily,
      error: worker.summary,
      summary: worker.summary,
    }));
    const allFailed = errors > 0 && errors === workers.length;
    let summary = options.summary;
    if (!summary) {
      if (state.kind === 'simulate') {
        summary = `Simulated swarm complete: ${workers.length} workers finished.`;
      } else if (errors === 0) {
        summary = `Swarm complete: ${workers.length} worker${workers.length === 1 ? '' : 's'} finished.`;
      } else if (allFailed) {
        summary = `Swarm failed: ${firstError}`;
      } else {
        summary = `Swarm complete with ${errors} worker error${errors === 1 ? '' : 's'}: ${firstError} (${workers.length - errors}/${workers.length} succeeded).`;
      }
    }
    const extra = isPlainObject(options.extra) ? { ...options.extra } : {};
    if (allFailed && !extra.status) extra.status = 'error';
    if (errors > 0) extra.workerErrors = workerErrors;
    const built = this._buildResult(state, summary, extra);
    state.result = built.result;
    this._emit(SSE_EVENTS.SWARM_DONE, built.eventData);
    try {
      state.resolveDone(built.result);
    } catch {
      // ignore resolver issues
    }
  }

  _finalizeFailure(state, error) {
    if (state.finished) return;
    state.finished = true;
    this._clearTimers(state);
    this._active.delete(state.swarmId);
    for (const entry of state.activeWorkers.values()) {
      if (!entry.doneEmitted) {
        entry.doneEmitted = true;
        try {
          entry.controller?.abort?.();
        } catch {
          // ignore
        }
      }
    }
    for (const item of state.checklist) {
      if (item.status === 'pending' || item.status === 'running') item.status = 'error';
    }
    try {
      this._emitChecklist(state);
    } catch {
      // ignore
    }
    const built = this._buildResult(
      state,
      `Swarm failed: ${errorMessage(error)}`,
      { stopped: false, status: 'error' },
    );
    state.result = built.result;
    try {
      this._emit(SSE_EVENTS.SWARM_DONE, built.eventData);
    } catch {
      // ignore
    }
    try {
      state.resolveDone(built.result);
    } catch {
      // ignore
    }
  }

  _clearTimers(state) {
    if (!state || !state.timers) return;
    for (const timer of state.timers) {
      try {
        clearTimeout(timer);
      } catch {
        // ignore
      }
    }
    state.timers.clear();
  }

  stopSwarm(swarmId) {
    const id = swarmId === undefined || swarmId === null ? '' : String(swarmId);
    const state = this._active.get(id);
    if (!state || state.finished) {
      return { ok: true, swarmId: swarmId ?? null, stopped: false, stoppedWorkers: [] };
    }
    state.stopped = true;
    state.finished = true;
    this._clearTimers(state);
    const stoppedWorkers = [];
    const activeEntries = [...state.activeWorkers.values()].filter((entry) => !entry.doneEmitted);
    for (const entry of activeEntries) {
      try {
        entry.controller?.abort?.();
      } catch {
        // ignore
      }
      stoppedWorkers.push(entry.workerId);
    }
    for (const entry of activeEntries) {
      if (entry.doneEmitted) continue;
      this._finishWorker(state, entry, 'stopped', 'Stopped', { emitChecklist: false });
    }
    for (const item of state.checklist) {
      if (item.status === 'pending' || item.status === 'running') item.status = 'stopped';
    }
    this._clearTimers(state);
    this._active.delete(state.swarmId);
    try {
      this._emitChecklist(state);
    } catch {
      // ignore
    }
    const built = this._buildResult(state, 'Swarm stopped before completion.', {
      stopped: true,
      status: 'stopped',
    });
    state.result = built.result;
    try {
      this._emit(SSE_EVENTS.SWARM_DONE, built.eventData);
    } catch {
      // ignore
    }
    try {
      if (typeof state._poolResolve === 'function') state._poolResolve();
    } catch {
      // ignore
    }
    try {
      state.resolveDone(built.result);
    } catch {
      // ignore
    }
    return {
      ok: true,
      swarmId: state.swarmId,
      stopped: true,
      stoppedWorkers,
    };
  }

  stopAll() {
    const ids = [...this._active.keys()];
    const results = ids.map((id) => this.stopSwarm(id));
    this._mirror.clear();
    return {
      ok: true,
      stopped: results.filter((item) => item.stopped).length,
      swarms: results,
    };
  }

  simulate(input = {}) {
    const opts = isPlainObject(input) ? input : {};
    let rawCount = opts.workers ?? opts.workerCount ?? opts.count ?? 6;
    if (Array.isArray(rawCount)) rawCount = rawCount.length;
    let count = Number(rawCount);
    if (!Number.isFinite(count)) count = 6;
    count = Math.min(24, Math.max(1, Math.floor(count)));

    let durationMs = Number(opts.durationMs);
    if (!Number.isFinite(durationMs) || durationMs < 0) durationMs = 4000;
    durationMs = Math.floor(durationMs);

    const rawPrompt = typeof opts.prompt === 'string' ? opts.prompt.trim() : '';
    const prompt = rawPrompt || 'Simulated swarm';
    const swarmId = this._makeId('swarm');
    const runId = this._makeId('run');

    const tasks = [];
    for (let i = 0; i < count; i += 1) {
      const family = i % 2 === 0 ? 'deepseek' : 'ember';
      const baseTitle = rawPrompt
        ? `${rawPrompt.length > 60 ? `${rawPrompt.slice(0, 57)}...` : rawPrompt} (${i + 1})`
        : `Swarm task ${i + 1}`;
      tasks.push({
        id: this._makeId('task'),
        title: baseTitle,
        prompt: rawPrompt || `Simulated task ${i + 1}`,
        modelFamily: family,
        color: SWARM_COLORS[family],
        targetModel: FAMILY_TARGET_MODEL[family],
        explicitFamily: family,
      });
    }
    const state = this._createState({
      swarmId,
      runId,
      prompt,
      tasks,
      projectId: null,
      maxConcurrency: count,
      kind: 'simulate',
    });
    this._active.set(swarmId, state);

    this._emit(SSE_EVENTS.SWARM_STARTED, {
      swarmId,
      runId,
      prompt,
      totalTasks: count,
    });
    if (!state.finished) this._emitChecklist(state);
    const initialChecklist = cloneChecklist(state.checklist);

    const spawnAt = (index) =>
      count <= 1 ? 0 : Math.round((index / count) * 0.35 * durationMs);
    const doneAt = (index) =>
      Math.round(durationMs * (0.45 + (0.5 * (index + 1)) / count));

    const setTimer = (delay, fn) => {
      const timer = setTimeout(() => {
        state.timers.delete(timer);
        if (state.finished || state.stopped) return;
        try {
          fn();
        } catch {
          // simulated callbacks are best-effort
        }
      }, Math.max(0, Math.round(delay)));
      state.timers.add(timer);
      return timer;
    };

    const simulateSpawn = (index) => {
      if (state.finished || state.stopped) return;
      const task = state.tasks[index];
      if (!task) return;
      const item = this._checklistItem(state, task.id);
      if (item && item.status !== 'pending') return;
      const workerId = this._makeId('worker');
      const startedAtMs = this._nowMs();
      const entry = {
        swarmId,
        workerId,
        modelFamily: task.modelFamily,
        color: task.color,
        targetModel: task.targetModel,
        taskId: task.id,
        taskTitle: task.title,
        status: 'spawning',
        controller: null,
        startedAtMs,
        doneEmitted: false,
        scheduledStartDelay: spawnAt(index),
      };
      state.activeWorkers.set(workerId, entry);
      this._emit(SSE_EVENTS.SWARM_WORKER_SPAWNED, {
        swarmId,
        workerId,
        modelFamily: task.modelFamily,
        color: task.color,
        targetModel: task.targetModel,
        taskId: task.id,
        taskTitle: task.title,
        status: 'spawning',
      });
      if (state.finished || state.stopped) return;
      entry.status = 'working';
      this._emit(SSE_EVENTS.SWARM_WORKER_UPDATED, {
        swarmId,
        workerId,
        status: 'working',
      });
      if (state.finished || state.stopped) return;
      if (item) {
        item.status = 'running';
        item.workerId = workerId;
        this._emitChecklist(state);
      }
    };

    const simulateDone = (index) => {
      if (state.finished || state.stopped) return;
      const task = state.tasks[index];
      if (!task) return;
      const item = this._checklistItem(state, task.id);
      if (!item || !item.workerId) return;
      const entry = state.activeWorkers.get(item.workerId);
      if (!entry || entry.doneEmitted) return;
      const duration = Math.max(0, doneAt(index) - spawnAt(index));
      this._finishWorker(
        state,
        entry,
        'done',
        `Simulated ${entry.modelFamily} worker ${index + 1} completed.`,
        { durationMs: duration },
      );
    };

    // Emit the first worker synchronously so getActive() reflects a live swarm
    // right after simulate() returns; the rest are staggered in timers.
    simulateSpawn(0);
    for (let i = 1; i < count; i += 1) {
      setTimer(spawnAt(i), () => simulateSpawn(i));
    }
    for (let i = 0; i < count; i += 1) {
      setTimer(doneAt(i), () => simulateDone(i));
    }
    setTimer(durationMs, () => {
      if (state.finished || state.stopped) return;
      for (let i = 0; i < count; i += 1) {
        const task = state.tasks[i];
        const item = this._checklistItem(state, task.id);
        if (item && item.workerId) {
          const entry = state.activeWorkers.get(item.workerId);
          if (entry && !entry.doneEmitted) simulateDone(i);
        } else {
          // Ensure every simulated worker has been spawned before finalizing.
          simulateSpawn(i);
          simulateDone(i);
        }
      }
      this._finalizeSwarm(state);
    });

    return {
      ok: true,
      swarmId,
      runId,
      workerCount: count,
      checklist: initialChecklist,
      durationMs,
      done: state.donePromise,
    };
  }

  _mirrorRecord(swarmId) {
    const id = typeof swarmId === 'string' && swarmId ? swarmId : '__external__';
    let record = this._mirror.get(id);
    if (!record) {
      record = { swarmId: id, workers: new Map(), checklist: [] };
      this._mirror.set(id, record);
    }
    return record;
  }

  _findMirrorByWorker(workerId) {
    if (!workerId) return null;
    for (const record of this._mirror.values()) {
      if (record.workers.has(workerId)) return record;
    }
    return null;
  }

  _applyMirrorEvent(type, data) {
    const d = isPlainObject(data) ? data : {};
    switch (type) {
      case SSE_EVENTS.SWARM_STARTED: {
        if (typeof d.swarmId === 'string' && d.swarmId) this._mirrorRecord(d.swarmId);
        break;
      }
      case SSE_EVENTS.SWARM_WORKER_SPAWNED: {
        if (!d.workerId) break;
        const record = this._mirrorRecord(d.swarmId);
        record.workers.set(d.workerId, {
          swarmId: record.swarmId,
          workerId: d.workerId,
          modelFamily: normalizeFamily(d.modelFamily) || d.modelFamily || null,
          color: d.color || (normalizeFamily(d.modelFamily) ? SWARM_COLORS[normalizeFamily(d.modelFamily)] : null),
          targetModel: d.targetModel ?? null,
          taskId: d.taskId ?? null,
          taskTitle: d.taskTitle ?? null,
          status: d.status || 'spawning',
        });
        break;
      }
      case SSE_EVENTS.SWARM_WORKER_UPDATED: {
        if (!d.workerId) break;
        let record = d.swarmId ? this._mirrorRecord(d.swarmId) : this._findMirrorByWorker(d.workerId);
        if (!record) record = this._mirrorRecord(d.swarmId);
        const existing = record.workers.get(d.workerId) || {
          swarmId: record.swarmId,
          workerId: d.workerId,
          modelFamily: null,
          color: null,
          targetModel: null,
          taskId: null,
          taskTitle: null,
          status: 'working',
        };
        if (d.status) existing.status = d.status;
        if (d.detail !== undefined) existing.detail = d.detail;
        if (Array.isArray(d.files)) existing.files = d.files.slice(0, 20);
        if (d.modelFamily !== undefined) existing.modelFamily = d.modelFamily;
        if (d.color !== undefined) existing.color = d.color;
        record.workers.set(d.workerId, existing);
        break;
      }
      case SSE_EVENTS.SWARM_WORKER_DONE: {
        if (!d.workerId) break;
        const record = d.swarmId ? this._mirror.get(d.swarmId) : this._findMirrorByWorker(d.workerId);
        if (record) record.workers.delete(d.workerId);
        break;
      }
      case SSE_EVENTS.SWARM_CHECKLIST_UPDATED: {
        const record = this._mirrorRecord(d.swarmId);
        record.checklist = Array.isArray(d.items)
          ? d.items
              .filter((item) => isPlainObject(item))
              .map((item) => {
                const out = {
                  id: item.id,
                  title: item.title,
                  modelFamily: item.modelFamily,
                  color: item.color,
                  status: CHECKLIST_STATUSES.has(item.status) ? item.status : 'pending',
                };
                if (item.workerId !== undefined) out.workerId = item.workerId;
                return out;
              })
          : [];
        break;
      }
      case SSE_EVENTS.SWARM_DONE: {
        if (typeof d.swarmId === 'string' && d.swarmId) {
          this._mirror.delete(d.swarmId);
        } else {
          this._mirror.clear();
        }
        break;
      }
      default:
        break;
    }
  }

  ingestEvent(event) {
    const normalized = extractEventInput(event);
    this._applyMirrorEvent(normalized.type, normalized.data);
    this._emit(normalized.type, normalized.data);
    return { ok: true, events: [normalized.type] };
  }

  ingest(input) {
    let rawList;
    if (isPlainObject(input) && Array.isArray(input.events)) {
      rawList = input.events;
    } else if (Array.isArray(input)) {
      rawList = input;
    } else {
      rawList = [input];
    }
    const normalizedList = rawList.map(extractEventInput);
    for (const normalized of normalizedList) {
      this._applyMirrorEvent(normalized.type, normalized.data);
      this._emit(normalized.type, normalized.data);
    }
    return { ok: true, events: normalizedList.map((item) => item.type) };
  }

  getActive() {
    const workersById = new Map();
    const checklist = [];

    const addWorker = (worker) => {
      if (!worker || !worker.workerId) return;
      if (!ACTIVE_WORKER_STATUSES.has(worker.status)) return;
      const key = `${worker.swarmId ?? '__external__'}:${worker.workerId}`;
      if (workersById.has(key)) return;
      const out = {
        swarmId: worker.swarmId ?? null,
        workerId: worker.workerId,
        modelFamily: worker.modelFamily ?? null,
        color: worker.color ?? null,
        targetModel: worker.targetModel ?? null,
        taskId: worker.taskId ?? null,
        taskTitle: worker.taskTitle ?? null,
        status: worker.status,
      };
      if (worker.detail !== undefined) out.detail = worker.detail;
      if (Array.isArray(worker.files)) out.files = worker.files.slice(0, 20);
      workersById.set(key, out);
    };

    for (const state of this._active.values()) {
      if (state.finished) continue;
      for (const entry of state.activeWorkers.values()) {
        if (!entry.doneEmitted) addWorker(entry);
      }
      for (const item of state.checklist) checklist.push(cloneChecklistItem(item));
    }
    for (const record of this._mirror.values()) {
      for (const worker of record.workers.values()) addWorker(worker);
      for (const item of record.checklist) {
        if (isPlainObject(item)) checklist.push(cloneChecklistItem(item));
      }
    }

    const workers = [...workersById.values()];
    return {
      deepseekCount: workers.filter((worker) => worker.modelFamily === 'deepseek').length,
      emberCount: workers.filter((worker) => worker.modelFamily === 'ember').length,
      workers,
      checklist,
    };
  }
}

export function createSwarmRunner(options = {}) {
  return new SwarmRunner(options);
}

export default SwarmRunner;
