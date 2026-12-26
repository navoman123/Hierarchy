/**
 * Hierarchy v4 Frame - shared contracts.
 *
 * Every subsystem and the frontend frame import their shared vocabulary from
 * this file. Do not duplicate enum strings or route paths in feature modules.
 */

import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const APP_NAME = 'Hierarchy v4 Frame';
export const APP_VERSION = '4.0.0';
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4317;
export const HIERARCHY_HOME_ENV = 'HIERARCHY_HOME';
export const DEFAULT_HIERARCHY_HOME = path.join(os.homedir(), '.hierarchy');

export function resolveHierarchyHome(home = process.env[HIERARCHY_HOME_ENV]) {
  return path.resolve(home || DEFAULT_HIERARCHY_HOME);
}

export const PROJECTS_FILE_VERSION = 1;

/** Canonical on-disk locations under the Hierarchy home directory. */
export const hierarchyPaths = Object.freeze({
  projectsFile: (home = resolveHierarchyHome()) => path.join(resolveHierarchyHome(home), 'projects.json'),
  memoryDir: (projectId, home = resolveHierarchyHome()) =>
    path.join(resolveHierarchyHome(home), 'memory', String(projectId)),
  chatsDir: (projectId, home = resolveHierarchyHome()) =>
    path.join(resolveHierarchyHome(home), 'chats', String(projectId)),
  workspacesDir: (home = resolveHierarchyHome()) =>
    path.join(resolveHierarchyHome(home), 'workspaces'),
  settingsFile: (home = resolveHierarchyHome()) =>
    path.join(resolveHierarchyHome(home), 'settings.json'),
});

/** A registered project entry in ~/.hierarchy/projects.json. */
export const PROJECT_SCHEMA = Object.freeze({
  required: ['id', 'name', 'path', 'createdAt', 'updatedAt'],
  fileShape: { version: PROJECTS_FILE_VERSION, activeProjectId: 'string|null', projects: 'Project[]' },
});

// ---------------------------------------------------------------------------
// Runs and SSE
// ---------------------------------------------------------------------------

export const RUN_STATES = Object.freeze({
  IDLE: 'idle',
  ROUTING: 'routing',
  CLARIFYING: 'clarifying',
  THINKING: 'thinking',
  READING_FILES: 'reading_files',
  EDITING_FILES: 'editing_files',
  RUNNING_COMMAND: 'running_command',
  TESTING: 'testing',
  DREAMING: 'dreaming',
  AWAITING_ESCALATION: 'awaiting_escalation',
  DONE: 'done',
  ERROR: 'error',
});

export const RUN_STATE_VALUES = Object.freeze(Object.values(RUN_STATES));

export const TERMINAL_RUN_STATE_SET = new Set([
  RUN_STATES.IDLE,
  RUN_STATES.DONE,
  RUN_STATES.ERROR,
]);

export const ACTIVE_RUN_STATE_SET = new Set(
  RUN_STATE_VALUES.filter((state) => !TERMINAL_RUN_STATE_SET.has(state)),
);

export function isTerminalRunState(state) {
  return TERMINAL_RUN_STATE_SET.has(state);
}

export const SSE_EVENTS = Object.freeze({
  HELLO: 'hello',
  RUN_STARTED: 'run.started',
  RUN_ROUTE: 'run.route',
  RUN_STATE: 'run.state',
  RUN_DELTA: 'run.delta',
  RUN_TIMELINE: 'run.timeline',
  RUN_CLARIFY: 'run.clarify',
  RUN_ESCALATION: 'run.escalation',
  RUN_DONE: 'run.done',
  RUN_STOPPED: 'run.stopped',
  RUN_ERROR: 'run.error',
  CHAT_UPDATED: 'chat.updated',
  MEMORY_UPDATED: 'memory.updated',
  DREAM_DONE: 'dream.done',
  TELEMETRY_UPDATED: 'telemetry.updated',
  HEARTBEAT: 'heartbeat',

  SWARM_STARTED: 'swarm.started',
  SWARM_WORKER_SPAWNED: 'swarm.worker.spawned',
  SWARM_WORKER_UPDATED: 'swarm.worker.updated',
  SWARM_WORKER_DONE: 'swarm.worker.done',
  SWARM_CHECKLIST_UPDATED: 'swarm.checklist.updated',
  SWARM_DONE: 'swarm.done',
});

export const SSE_EVENT_TYPES = Object.freeze(Object.values(SSE_EVENTS));

/**
 * SSE envelope. Wire frame is:
 *   id: <envelope.id>
 *   event: <envelope.type>
 *   data: <JSON.stringify(envelope)>
 *
 * `data` payloads by event type:
 * - hello:              { message }
 * - run.started:        { runId, chatId, projectId, prompt, state, attachments }
 * - run.route:          { runId, route: RouteDecision }
 * - run.state:          { runId, state, label?, detail?, previousState? }
 * - run.delta:          { runId, delta, text? }
 * - run.timeline:       { runId, entry: TimelineEntry }
 * - run.clarify:        { runId, card: ClarifyCard }
 * - run.escalation:     { runId, escalation: EscalationRequest }
 * - run.done:           { runId, state, text, summary?, diff?, raw?, durationMs?, usage? }
 * - run.stopped:        { runId, state: 'idle', reason }
 * - run.error:          { runId, state: 'error', message, code? }
 * - chat.updated:       { chatId, projectId, message? }
 * - memory.updated:     { projectId, reason, commitSha?, files? }
 * - dream.done:         { projectId, dream: DreamRecord }
 * - telemetry.updated:  { telemetry: QuotaTelemetry }
 * - swarm.started:      { swarmId, runId, prompt, totalTasks }
 * - swarm.worker.spawned: { swarmId, workerId, modelFamily, color, targetModel, taskId, taskTitle, status: 'spawning' }
 * - swarm.worker.updated: { swarmId, workerId, status: 'working'|'testing'|'done'|'error', detail?, files? }
 * - swarm.worker.done:  { swarmId, workerId, modelFamily, color, taskId, status: 'done'|'error'|'stopped', summary, durationMs, usdSaved }
 * - swarm.checklist.updated: { swarmId, items: [{ id, title, modelFamily, color, status, workerId? }] }
 * - swarm.done:         { swarmId, runId, summary, status: 'done'|'error'|'stopped', stopped?, totalWorkers, deepseekCount, emberCount, usdSaved, offloadedPct, durationMs }
 */
export function createSseEnvelope(type, data = {}, meta = {}) {
  if (!SSE_EVENT_TYPES.includes(type)) {
    throw new Error(`Unknown SSE event type: ${type}`);
  }
  const envelope = {
    id: meta.id ?? crypto.randomUUID(),
    type,
    ts: meta.ts ?? new Date().toISOString(),
    runId: meta.runId ?? null,
    seq: Number.isInteger(meta.seq) ? meta.seq : 0,
    data,
  };
  return envelope;
}

export function formatSseFrame(envelope) {
  return `id: ${envelope.id}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

/**
 * A timeline entry rendered by the UI. `title` and `summary` are plain English;
 * `raw` holds the unmodified tool/diff/log payload for the expandable view.
 */
export const TIMELINE_ENTRY_KINDS = Object.freeze([
  'route',
  'status',
  'tool',
  'file_read',
  'file_edit',
  'command',
  'test',
  'clarify',
  'escalation',
  'memory_retrieve',
  'memory_commit',
  'dream',
  'diff',
  'reply',
  'error',
]);

/**
 * Escalation request attached to run.escalation / awaiting_escalation.
 * { id, runId, targetModel, tier: 'tier2', reason, status: 'pending'|'approved'|'denied',
 *   quota: { allowed, reason?, remaining5h?, remaining7d?, cooldownUntil? }, createdAt }
 */

// ---------------------------------------------------------------------------
// Routing, models and quota
// ---------------------------------------------------------------------------

export const TIERS = Object.freeze({
  TIER1A: 'tier1a',
  TIER1B: 'tier1b',
  TIER2: 'tier2',
});

export const ROUTE_TIERS = Object.freeze(Object.values(TIERS));

export const ROUTE_CATEGORIES = Object.freeze([
  'trivial',
  'multimodal',
  'mechanical',
  'fanout',
  'deep_reasoning',
  'creative_direction',
  'flagship_ui',
  'escalation',
  'manual_override',
]);

export const OVERRIDES = Object.freeze(['auto', 'ember', 'deepseek', 'oracle']);

export const OVERRIDE_PREFIXES = Object.freeze({
  '@auto': 'auto',
  '@ember': 'ember',
  '@deepseek': 'deepseek',
  '@oracle': 'oracle',
});

export const MODELS = Object.freeze({
  EMBER: 'opencode-go/muse-ember-1.1',
  DEEPSEEK: 'opencode-go/deepseek-v4.1-flash-1214',
  ANTIGRAVITY_HELIUM_HIGH: 'antigravity/helium-high',
  ANTIGRAVITY_GEMINI_NEON: 'antigravity/gemini-4-neon',
  ANTIGRAVITY_FORBIDDEN: 'antigravity/helium-low',
});

/**
 * targetModel is the canonical telemetry/routing identifier. execution carries
 * the providerID/modelID values actually passed to @opencode-ai/sdk.
 */
export const MODEL_CATALOG = Object.freeze({
  [MODELS.EMBER]: {
    tier: TIERS.TIER1A,
    label: 'Ember 1.1',
    providerID: 'opencode-go',
    modelID: 'muse-ember-1.1',
    fallbackTargetModel: MODELS.DEEPSEEK,
    antigravity: false,
  },
  [MODELS.DEEPSEEK]: {
    tier: TIERS.TIER1B,
    label: 'DeepSeek V4.1',
    providerID: 'opencode-go',
    // Local SDK model id is deepseek-v4.1-flash; routing keeps the full spec id.
    modelID: 'deepseek-v4.1-flash',
    variant: 'max',
    fallbackTargetModel: null,
    antigravity: false,
  },
  [MODELS.ANTIGRAVITY_HELIUM_HIGH]: {
    tier: TIERS.TIER2,
    label: 'Antigravity Helium High',
    providerID: 'antigravity',
    modelID: 'helium-high',
    fallbackTargetModel: null,
    antigravity: true,
  },
  [MODELS.ANTIGRAVITY_GEMINI_NEON]: {
    tier: TIERS.TIER2,
    label: 'Antigravity Gemini 4 Neon',
    providerID: 'antigravity',
    modelID: 'gemini-4-neon',
    fallbackTargetModel: null,
    antigravity: true,
  },
});

export function resolveExecutionModel(targetModel) {
  const entry = MODEL_CATALOG[targetModel];
  if (!entry) return null;
  return {
    providerID: entry.providerID,
    modelID: entry.modelID,
    ...(entry.variant ? { variant: entry.variant } : {}),
  };
}

export function modelLabel(targetModel) {
  return MODEL_CATALOG[targetModel]?.label ?? targetModel;
}

export const ANTIGRAVITY_GUARD_DEFAULTS = Object.freeze({
  rolling5hCap: 10,
  rolling7dCap: 40,
  cooldownMs: 30 * 60 * 1000,
  failuresBeforeHeliumHigh: 2,
  failuresBeforeGeminiNeon: 3,
  neverModels: Object.freeze([MODELS.ANTIGRAVITY_FORBIDDEN]),
});

export function quotaImpactForTier(tier) {
  const antigravity = tier === TIERS.TIER2;
  return {
    tier,
    antigravityPct: antigravity ? 100 : 0,
    quotaSaved: !antigravity,
    label: antigravity ? 'Antigravity quota' : '0% Antigravity',
  };
}

/**
 * Canonical RouteDecision shape returned by the router and route.preview:
 * {
 *   targetModel, tier, category, reason,
 *   estimatedQuotaImpact: { tier, antigravityPct, quotaSaved, label },
 *   requiresApproval: boolean,       // ALWAYS true for tier2
 *   override: override|null,
 *   fallbackTargetModel: string|null,
 *   matchedRule: string|null,
 *   confidence: number|null,         // 0..1 when known
 *   execution: { providerID, modelID, variant? } | null,
 *   attachments: { count, kinds, multimodal },
 *   quotaGuard?: { allowed, reason?, remaining5h?, remaining7d?, cooldownUntil? }
 * }
 */
export function createRouteDecision(partial = {}) {
  const tier = partial.tier;
  const targetModel = partial.targetModel;
  const antigravity = tier === TIERS.TIER2;
  return {
    targetModel,
    tier,
    category: partial.category,
    reason: partial.reason,
    estimatedQuotaImpact: partial.estimatedQuotaImpact ?? quotaImpactForTier(tier),
    requiresApproval: antigravity ? true : Boolean(partial.requiresApproval),
    override: partial.override ?? null,
    fallbackTargetModel: partial.fallbackTargetModel ?? MODEL_CATALOG[targetModel]?.fallbackTargetModel ?? null,
    matchedRule: partial.matchedRule ?? null,
    confidence: partial.confidence ?? null,
    execution: partial.execution ?? resolveExecutionModel(targetModel),
    attachments: partial.attachments ?? { count: 0, kinds: [], multimodal: false },
    ...(partial.quotaGuard ? { quotaGuard: partial.quotaGuard } : {}),
  };
}

export function validateRouteDecision(decision) {
  const errors = [];
  if (!decision || typeof decision !== 'object') {
    return { valid: false, errors: ['RouteDecision must be an object'] };
  }
  if (typeof decision.targetModel !== 'string' || !decision.targetModel) {
    errors.push('targetModel is required');
  }
  if (decision.targetModel === MODELS.ANTIGRAVITY_FORBIDDEN) {
    errors.push('antigravity/helium-low is forbidden');
  }
  if (!ROUTE_TIERS.includes(decision.tier)) {
    errors.push(`invalid tier: ${decision.tier}`);
  }
  if (typeof decision.category !== 'string' || !decision.category) {
    errors.push('category is required');
  }
  if (typeof decision.reason !== 'string' || !decision.reason) {
    errors.push('reason is required');
  }
  if (typeof decision.requiresApproval !== 'boolean') {
    errors.push('requiresApproval must be boolean');
  }
  if (decision.tier === TIERS.TIER2 && decision.requiresApproval !== true) {
    errors.push('tier2 decisions must require approval');
  }
  if (!decision.estimatedQuotaImpact || typeof decision.estimatedQuotaImpact.antigravityPct !== 'number') {
    errors.push('estimatedQuotaImpact.antigravityPct is required');
  }
  return { valid: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

export const ATTACHMENT_KINDS = Object.freeze({
  IMAGE: 'image',
  VIDEO: 'video',
  PDF: 'pdf',
  AUDIO: 'audio',
  FILE: 'file',
  FOLDER: 'folder',
});

export const MULTIMODAL_KINDS = Object.freeze([
  ATTACHMENT_KINDS.IMAGE,
  ATTACHMENT_KINDS.VIDEO,
  ATTACHMENT_KINDS.PDF,
  ATTACHMENT_KINDS.AUDIO,
]);

export const MULTIMODAL_MIME_TYPES = Object.freeze({
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/jpg': 'image',
  'image/webp': 'image',
  'image/gif': 'image',
  'video/mp4': 'video',
  'video/quicktime': 'video',
  'video/webm': 'video',
  'application/pdf': 'pdf',
  'audio/mpeg': 'audio',
  'audio/mp3': 'audio',
  'audio/wav': 'audio',
  'audio/x-wav': 'audio',
  'audio/webm': 'audio',
  'audio/mp4': 'audio',
  'audio/m4a': 'audio',
  'audio/ogg': 'audio',
});

export const MULTIMODAL_EXTENSIONS = Object.freeze({
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  webp: 'image',
  gif: 'image',
  mp4: 'video',
  mov: 'video',
  webm: 'video',
  pdf: 'pdf',
  mp3: 'audio',
  wav: 'audio',
  m4a: 'audio',
  ogg: 'audio',
});

/**
 * Attachment input accepted by the API and engine:
 * { name?, filename?, mime?, type?, path?, url?, size?, kind? }
 */
export function getAttachmentKind(attachment = {}) {
  const mime = String(attachment.mime || attachment.type || '').toLowerCase();
  if (MULTIMODAL_MIME_TYPES[mime]) return MULTIMODAL_MIME_TYPES[mime];
  if (mime.startsWith('image/')) return ATTACHMENT_KINDS.IMAGE;
  if (mime.startsWith('video/')) return ATTACHMENT_KINDS.VIDEO;
  if (mime.startsWith('audio/')) return ATTACHMENT_KINDS.AUDIO;
  if (mime === 'application/pdf' || mime.endsWith('+pdf')) return ATTACHMENT_KINDS.PDF;
  if (attachment.kind && Object.values(ATTACHMENT_KINDS).includes(attachment.kind)) {
    return attachment.kind;
  }
  const rawName = attachment.name || attachment.filename || attachment.path || attachment.url || '';
  const clean = String(rawName).split(/[?#]/)[0];
  const ext = path.extname(clean).slice(1).toLowerCase();
  if (MULTIMODAL_EXTENSIONS[ext]) return MULTIMODAL_EXTENSIONS[ext];
  if (attachment.isDirectory || attachment.directory) return ATTACHMENT_KINDS.FOLDER;
  return ATTACHMENT_KINDS.FILE;
}

export function summarizeAttachments(attachments = []) {
  const list = Array.isArray(attachments) ? attachments : [];
  const kinds = [];
  for (const attachment of list) {
    const kind = getAttachmentKind(attachment);
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  return {
    count: list.length,
    kinds,
    multimodal: kinds.some((kind) => MULTIMODAL_KINDS.includes(kind)),
  };
}

// ---------------------------------------------------------------------------
// Clarifying Question Cards
// ---------------------------------------------------------------------------

export const CLARIFY_LIMITS = Object.freeze({
  MIN_QUESTIONS: 1,
  MAX_QUESTIONS: 3,
  MIN_OPTIONS: 2,
  MAX_OPTIONS: 6,
});

export const CLARIFY_STATUS = Object.freeze({
  PENDING: 'pending',
  ANSWERED: 'answered',
  DELEGATED: 'delegated',
  CANCELLED: 'cancelled',
});

export const CLARIFY_QUESTION_TYPES = Object.freeze({
  SINGLE: 'single',
  MULTI: 'multi',
});

export const CLARIFY_SPECIAL_CHOICES = Object.freeze({
  YOU_DECIDE: 'You decide',
  YOU_DECIDE_ALL: 'You decide all & go',
});

export const CLARIFY_DELEGATION_INSTRUCTION =
  'Pick the best option, state what you chose, and proceed.';

/**
 * Vague prompts that trigger a Clarify Card unless `noClarify` is set.
 * Examples that MUST match: "make it better", "fix the bug", "improve the UI",
 * "add a feature", "refactor this", "clean this up".
 * Clear prompts with concrete targets/scope (or explicit @override + details)
 * must not match.
 */
export const CLARIFY_AMBIGUITY_PATTERNS = Object.freeze([
  /\b(make|build)\s+(it|this|something)\s+(better|cool|nice|pretty|good)\b/i,
  /\bimprove\s+(the\s+)?(ui|app|code|design|ux|performance)\b/i,
  /\bfix\s+(it|this|the\s+(app|bug|issue|problem))\b/i,
  /\b(refactor|clean\s+up)\s+(it|this|the\s+(app|code|project))\b/i,
  /\bclean\s+(it|this)\s+up\b/i,
  /\badd\s+a\s+(new\s+)?feature\b/i,
  /\bmake\s+(it|this)\s+(work|look)\s+(better|nicer|good)\b/i,
]);

export function matchesClarifyAmbiguity(prompt) {
  const value = String(prompt ?? '').trim();
  if (!value) return false;
  return CLARIFY_AMBIGUITY_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * ClarifyCard shape persisted with the chat and emitted in run.clarify:
 * {
 *   id, runId, projectId, chatId, prompt, status: 'pending'|'answered'|'delegated'|'cancelled',
 *   allowYouDecideAll: true, createdAt, answeredAt?,
 *   questions: [{
 *     id, prompt, header?, type: 'single'|'multi',
 *     options: [{ id, label, description? }],
 *     allowCustom: boolean, allowYouDecide: boolean
 *   }],
 *   answers?: [{ questionId, selectedOptionIds: string[], customText?: string, youDecide: boolean }]
 * }
 *
 * POST /api/v1/chat/clarify/respond body:
 * { cardId, youDecideAll?: boolean, answers?: [{ questionId, selectedOptionIds?, customText?, youDecide? }] }
 */
export function validateClarifyCard(card) {
  const errors = [];
  if (!card || typeof card !== 'object') return { valid: false, errors: ['card must be an object'] };
  if (typeof card.id !== 'string' || !card.id) errors.push('id is required');
  if (typeof card.runId !== 'string' || !card.runId) errors.push('runId is required');
  if (!card.prompt || typeof card.prompt !== 'string') errors.push('prompt is required');
  if (!Array.isArray(card.questions)) {
    errors.push('questions must be an array');
  } else {
    if (card.questions.length < CLARIFY_LIMITS.MIN_QUESTIONS || card.questions.length > CLARIFY_LIMITS.MAX_QUESTIONS) {
      errors.push(`questions must contain ${CLARIFY_LIMITS.MIN_QUESTIONS}-${CLARIFY_LIMITS.MAX_QUESTIONS} entries`);
    }
    for (const question of card.questions) {
      if (!question || typeof question !== 'object') {
        errors.push('question must be an object');
        continue;
      }
      if (!question.id || !question.prompt) errors.push('question id and prompt are required');
      if (![CLARIFY_QUESTION_TYPES.SINGLE, CLARIFY_QUESTION_TYPES.MULTI].includes(question.type)) {
        errors.push(`invalid question type: ${question.type}`);
      }
      if (!Array.isArray(question.options) || question.options.length < CLARIFY_LIMITS.MIN_OPTIONS) {
        errors.push('question must have at least two options');
      } else {
        for (const option of question.options) {
          if (!option || !option.id || !option.label) errors.push('option id and label are required');
        }
      }
      if (typeof question.allowCustom !== 'boolean') errors.push('allowCustom must be boolean');
      if (typeof question.allowYouDecide !== 'boolean') errors.push('allowYouDecide must be boolean');
    }
  }
  return { valid: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Memory, Codebase Atlas, Dreaming and Swarm Blackboard
// ---------------------------------------------------------------------------

export const MEMORY_FILES = Object.freeze({
  MEMORY: 'MEMORY.md',
  CODEBASE_MAP: 'CODEBASE_MAP.md',
  NOTES_DIR: 'notes',
  ARCHIVE_DIR: 'archive',
  SWARMS_DIR: 'swarms',
  FINDINGS: 'findings.md',
  QUESTIONS: 'questions.md',
});

export const MEMORY_LIMITS = Object.freeze({
  MAX_CONTEXT_TOKENS: 1800,
  MIN_RELEVANT_NOTES: 2,
  MAX_RELEVANT_NOTES: 4,
  MAX_CODEBASE_MAP_LINES: 50,
  STALE_NOTE_DAYS: 14,
  MAX_LESSON_CHARS: 400,
  MAX_SWARM_NOTES: 200,
});

export const MEMORY_NOTE_META_KEYS = Object.freeze([
  'pinned',
  'used',
  'last_used',
  'created',
  'source',
]);

export const MEMORY_WIKI_LINK_RE = /\[\[([^\]]+)\]\]/g;

/**
 * Wiki-link contract: Markdown targets omit `.md` ([[notes/gotchas]]), while
 * non-Markdown targets keep their extension ([[metrics/query.sql]]).
 */
export function wikiTargetToPath(target) {
  const clean = String(target ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return '';
  return path.posix.extname(clean) ? clean : `${clean}.md`;
}

export function extractWikiLinks(text) {
  const links = [];
  const seen = new Set();
  for (const match of String(text ?? '').matchAll(MEMORY_WIKI_LINK_RE)) {
    const target = match[1].trim();
    if (target && !seen.has(target)) {
      seen.add(target);
      links.push(target);
    }
  }
  return links;
}

/**
 * MEMORY.md: short entry point with universal essentials and a `## Index` of
 * [[wiki-links]] (including [[CODEBASE_MAP]]).
 *
 * CODEBASE_MAP.md: <= 50 lines. Each routing row:
 *   - Feature name -> path/to/file.js (symbolA, symbolB) [[notes/gotchas]]
 * Dreamer verifies every path token against the live project folder + git log.
 *
 * notes/*.md: one topic per file. Every lesson is one bullet line:
 *   - Concise lesson text [pinned: true] [used: 0] [last_used: null] [created: ISO] [source: path] [[link]]
 * Metadata tokens are optional, bracket-delimited, and stripped from the lesson
 * text. `[pinned: true]` entries are NEVER auto-archived and always preserved.
 * Retrieval increments `[used]` and updates `[last_used]` on every entry in the
 * retrieved note. A note is stale only when every entry has used === 0,
 * last_used === null, is older than 14 days, and none are pinned.
 *
 * archive/*.md: cold storage superseded by Dreaming; never used for retrieval.
 * swarms/<run-id>/{findings,questions}.md: temporary blackboard; distilled into
 * one durable MEMORY.md index line and removed when the swarm completes.
 */
export const MEMORY_LESSON_SCHEMA = Object.freeze({
  required: ['text'],
  optional: ['note', 'pinned', 'sourceLinks', 'tags', 'expectedBaseSha'],
  noteDefault: 'lessons',
});

/** recordLesson returns:
 * { ok: true, commitSha, baseSha, file, note, lesson, merged?: true, rebasedFrom?: string }
 * or on base-SHA conflict:
 * { ok: false, conflict: true, expectedBaseSha, actualHeadSha, file, reason, conflictingLines? }
 */
export const MEMORY_CONFLICT_SHAPE = Object.freeze({
  required: ['ok', 'conflict', 'expectedBaseSha', 'actualHeadSha', 'reason'],
});

/** DreamRecord returned by POST /memory/dream and GET /memory/dreams:
 * { id, projectId, trigger, commitSha, baseSha, startedAt, finishedAt, summary,
 *   changes: { merged, archived, mapUpdated, mapPathsChecked, mapPathsFixed, contradictions },
 *   diff, files: string[] }
 */

export const MEMORY_SECRET_REDACTION = '[REDACTED]';

/**
 * Do-not-save rules (minimum required, scrubber may add more). A lesson that
 * matches any rule MUST be rejected before writing. Secrets are scrubbed with
 * MEMORY_SECRET_REDACTION before any write (API keys, tokens, passwords,
 * bearer headers, private key blocks, connection strings with credentials).
 */
export const DO_NOT_SAVE_RULES = Object.freeze([
  {
    id: 'session_summary',
    pattern: /\b(session summary|summary of (this|the) session|in this session (we|i)|this session covered)\b/i,
  },
  {
    id: 'task_status',
    pattern: /\b(pr|pull request)\s*#?\d+\s+(status|is (open|merged|closed)|merged|opened)\b|\b(task|ticket|issue)\s+(status|complete|completed|in progress)\b/i,
  },
  {
    id: 'temporary_state',
    pattern: /\b(temporary|temp(orarily)?)\s+(port|url|server|file|workaround)\b|\bcurrently (working|running|debugging)\b/i,
  },
  {
    id: 'ephemeral_localhost',
    pattern: /\b(localhost|127\.0\.0\.1):\d{2,5}\b/i,
  },
  {
    id: 'ephemeral_pid',
    pattern: /\b(pid|process id)\s*[:=#]?\s*\d+\b/i,
  },
  {
    id: 'temp_high_port',
    pattern: /\bport\s+(?:3\d{4}|[4-6]\d{4})\b/i,
  },
]);

// ---------------------------------------------------------------------------
// Quota telemetry
// ---------------------------------------------------------------------------

/**
 * QuotaTelemetry shape (GET /api/v1/quota, GET /api/v1/telemetry, bootstrap.quota):
 * {
 *   totalRuns, zeroAntigravityRuns, antigravityRuns, quotaSavedPct,
 *   byModel: { [targetModel]: { runs, zeroAntigravity, lastUsedAt } },
 *   byTier: { tier1a, tier1b, tier2 },
 *   updatedAt: ISO string | null
 * }
 * quotaSavedPct = totalRuns === 0 ? 100 : round(zeroAntigravityRuns / totalRuns * 100).
 */
export function computeQuotaSavedPct(totalRuns, zeroAntigravityRuns) {
  if (!totalRuns) return 100;
  return Math.round((zeroAntigravityRuns / totalRuns) * 100);
}

export function createEmptyTelemetry() {
  return {
    totalRuns: 0,
    zeroAntigravityRuns: 0,
    antigravityRuns: 0,
    quotaSavedPct: 100,
    estimatedUsdSaved: 0,
    offloadedPct: 100,
    activeWorkers: { deepseek: 0, ember: 0, total: 0 },
    baselineModel: MODELS.ANTIGRAVITY_GEMINI_NEON,
    byModel: {},
    byTier: { tier1a: 0, tier1b: 0, tier2: 0 },
    updatedAt: null,
  };
}

// ---------------------------------------------------------------------------
// Permanent local chats and slash commands
// ---------------------------------------------------------------------------

export const CHAT_LIMITS = Object.freeze({
  MAX_TURNS: 8,
  MAX_CHARS: 3000,
});

export const DEFAULT_CHAT_TITLE = 'New chat';

/**
 * Chat shape persisted permanently at ~/.hierarchy/chats/<projectId>/<chatId>.json:
 * {
 *   id, projectId, title, goal: string|null, override: 'auto'|'ember'|'deepseek'|'oracle',
 *   createdAt, updatedAt,
 *   messages: [{
 *     id, role: 'user'|'assistant'|'system',
 *     kind: 'prompt'|'reply'|'clarify'|'route'|'system'|'command'|'timeline'|'escalation',
 *     text, ts, runId?, attachments?, route?, clarifyCard?, timeline?, diff?, raw?
 *   }]
 * }
 * ChatSummary: { id, projectId, title, createdAt, updatedAt, messageCount, lastMessagePreview }
 *
 * Bounded LLM history: at most CHAT_LIMITS.MAX_TURNS (8) recent messages and at
 * most CHAT_LIMITS.MAX_CHARS (3000) characters total, dropping oldest first.
 * Persistent storage keeps every message; only outgoing LLM context is bounded.
 */

export const SLASH_COMMANDS = Object.freeze([
  Object.freeze({ name: '/goal', usage: '/goal <goal>', description: 'Set the active chat goal', expectsArg: true }),
  Object.freeze({ name: '/plan', usage: '/plan <request>', description: 'Run a planning-first pass for the request', expectsArg: true }),
  Object.freeze({ name: '/dream', usage: '/dream', description: 'Run the memory Dreaming consolidator now', expectsArg: false }),
  Object.freeze({ name: '/memory', usage: '/memory [path|query]', description: 'Inspect memory and the codebase atlas', expectsArg: false }),
  Object.freeze({ name: '/route', usage: '/route <auto|ember|deepseek|oracle>', description: 'Set the routing override for this chat', expectsArg: true }),
  Object.freeze({ name: '/diff', usage: '/diff', description: 'Show the latest run diff', expectsArg: false }),
  Object.freeze({ name: '/stop', usage: '/stop', description: 'Stop the active run', expectsArg: false }),
  Object.freeze({ name: '/cost', usage: '/cost', description: 'Show quota and routing telemetry', expectsArg: false }),
  Object.freeze({ name: '/project', usage: '/project [list|switch <id>|link <path>|create <name> [path]]', description: 'Inspect or switch projects', expectsArg: false }),
]);

export const SLASH_COMMAND_NAMES = Object.freeze(SLASH_COMMANDS.map((command) => command.name));

export function parseSlashInput(input) {
  const raw = String(input ?? '').trim();
  if (!raw.startsWith('/')) return null;
  const match = raw.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return { name: '', args: '', raw, known: false };
  const name = `/${match[1].toLowerCase()}`;
  const args = (match[2] ?? '').trim();
  return { name, args, raw, known: SLASH_COMMAND_NAMES.includes(name) };
}

// ---------------------------------------------------------------------------
// HTTP API paths and response contract
// ---------------------------------------------------------------------------

export const API_ROUTES = Object.freeze({
  HEALTH: '/api/v1/health',
  BOOTSTRAP: '/api/v1/bootstrap',
  EVENTS: '/api/v1/events',

  PROJECTS: '/api/v1/projects',
  PROJECT_ACTIVE: '/api/v1/projects/active',
  PROJECT_SWITCH: '/api/v1/projects/switch',
  PROJECT_WORKTREE: '/api/v1/projects/worktree',

  CHAT_MESSAGE: '/api/v1/chat/message',
  CHAT_CLARIFY_RESPOND: '/api/v1/chat/clarify/respond',
  CHAT_STOP: '/api/v1/chat/stop',
  CHAT_EMERGENCY_KILL: '/api/v1/chat/emergency-kill',
  CHAT_COMMAND: '/api/v1/chat/command',
  CHATS: '/api/v1/chats',
  COMMANDS: '/api/v1/commands',

  ROUTE_PREVIEW: '/api/v1/route/preview',
  QUOTA: '/api/v1/quota',
  TELEMETRY: '/api/v1/telemetry',

  MEMORY: '/api/v1/memory',
  MEMORY_FILE: '/api/v1/memory/file',
  MEMORY_LESSONS: '/api/v1/memory/lessons',
  MEMORY_DREAM: '/api/v1/memory/dream',
  MEMORY_DREAMS: '/api/v1/memory/dreams',

  SWARM_RUN: '/api/v1/swarm/run',
  SWARM_INGEST: '/api/v1/swarm/ingest',
  SWARM_SIMULATE: '/api/v1/swarm/simulate',
  SWARM_ACTIVE: '/api/v1/swarm/active',
  SWARM_STOP: '/api/v1/swarm/stop',
  SWARM_STOP_ONE: '/api/v1/swarm/:swarmId/stop',

  SETTINGS_MODELS: '/api/v1/settings/models',
  SETTINGS_MCP: '/api/v1/settings/mcp',
});

export const API_ROUTE_BUILDERS = Object.freeze({
  run: (runId) => `/api/v1/runs/${encodeURIComponent(runId)}`,
  runStop: (runId) => `/api/v1/runs/${encodeURIComponent(runId)}/stop`,
  runEscalation: (runId) => `/api/v1/runs/${encodeURIComponent(runId)}/escalation`,
  chat: (chatId) => `/api/v1/chats/${encodeURIComponent(chatId)}`,
  chatMessages: (chatId) => `/api/v1/chats/${encodeURIComponent(chatId)}/messages`,
  swarmStop: (swarmId) => `/api/v1/swarm/${encodeURIComponent(swarmId)}/stop`,
});

export const ERROR_CODES = Object.freeze({
  BAD_REQUEST: 'BAD_REQUEST',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  QUOTA_GUARD: 'QUOTA_GUARD',
  NO_ACTIVE_PROJECT: 'NO_ACTIVE_PROJECT',
  ENGINE_ERROR: 'ENGINE_ERROR',
  INTERNAL: 'INTERNAL',
});

/**
 * HTTP JSON API contract (all requests/responses application/json):
 *
 * Errors: non-2xx body { ok: false, error: { code, message, details? } }.
 *
 * GET  /api/v1/health
 *   -> 200 { ok, status: 'ok', version, uptimeSec, timestamp, engine: EngineHealth }
 *
 * GET  /api/v1/bootstrap
 *   -> 200 { ok, version, app, health, projects, activeProjectId, activeProject,
 *            quota, commands: SLASH_COMMANDS, chats: ChatSummary[],
 *            activeChat: Chat|null, memory: MemorySummary|null }
 *
 * GET  /api/v1/events[?runId=<id>] (text/event-stream)
 *   Sends `hello` immediately, then createSseEnvelope frames via formatSseFrame.
 *   When runId is set, only frames for that run (plus hello/heartbeat) are sent.
 *
 * GET  /api/v1/projects -> 200 { ok, projects, activeProjectId, activeProject }
 * POST /api/v1/projects  body { name?, path?, mode?: 'create'|'link' }
 *   -> 201 { ok, project, projects, activeProjectId } (activates new project)
 * GET  /api/v1/projects/active -> 200 { ok, project } | 404 if none
 * POST /api/v1/projects/switch body { projectId } -> 200 { ok, project, projects, activeProjectId }
 * POST /api/v1/projects/worktree body { name?, runId?, projectId? }
 *   -> 201 { ok, worktree: { name, path, sourcePath, projectId, copyMethod, createdAt } }
 *
 * POST /api/v1/chat/message
 *   body { prompt, projectId?, chatId?, attachments?, override?, noClarify? }
 *   -> 202 { ok, runId, chatId, projectId, state, route, clarify?: ClarifyCard }
 *   If ambiguous -> state 'clarifying', clarify card returned and persisted; no engine run.
 *   Else run starts asynchronously (already routing) and streams via SSE.
 *
 * POST /api/v1/chat/clarify/respond
 *   body { cardId, youDecideAll?, answers?: [{ questionId, selectedOptionIds?, customText?, youDecide? }] }
 *   -> 202 { ok, runId, chatId, projectId, card, followUpPrompt, state, route }
 *   Persists answers, builds follow-up prompt containing CLARIFY_DELEGATION_INSTRUCTION
 *   for delegated questions, and starts the routed run for the same runId.
 *
 * GET  /api/v1/chats?projectId= -> 200 { ok, chats: ChatSummary[] }
 * POST /api/v1/chats body { projectId?, title? } -> 201 { ok, chat }
 * GET  /api/v1/chats/:chatId -> 200 { ok, chat }
 * GET  /api/v1/chats/:chatId/messages -> 200 { ok, chatId, messages }
 *
 * POST /api/v1/chat/command body { command, args?, chatId?, projectId?, runId? }
 *   -> 200 { ok, handled: true, command, args, action, message, ...extras }
 *   Actions: goal_set, run, dream, memory, route_set, diff, stop, cost, project.
 *
 * GET  /api/v1/runs/:runId -> 200 { ok, run }
 * POST /api/v1/runs/:runId/stop -> 200 { ok, runId, stopped, state: 'idle' }
 * POST /api/v1/runs/:runId/escalation body { approved: boolean, targetModel? }
 *   -> 202 { ok, runId, state: 'routing'|'done', escalation }
 *   Approval enforces quota guard; denial ends run without Antigravity dispatch.
 * POST /api/v1/chat/stop body { runId?, chatId? } -> 200 { ok, stopped: string[], state }
 * POST /api/v1/chat/emergency-kill -> 200 { ok, killed: true, runIds: string[], orphansCleaned }
 *
 * POST /api/v1/route/preview body { prompt, attachments?, override?, failureCount? }
 *   -> 200 { ok, route: RouteDecision } (never dispatches or records telemetry)
 * GET  /api/v1/commands -> 200 { ok, commands: SLASH_COMMANDS }
 * GET  /api/v1/quota and /api/v1/telemetry -> 200 { ok, telemetry: QuotaTelemetry }
 *
 * GET  /api/v1/memory?projectId=
 *   -> 200 { ok, projectId, memoryMd, codebaseMap, files: [{ path, type, title? }],
 *            notes: [{ path, title, entries, used, lastUsed, pinned }],
 *            stats: { notes, archived, pinned, totalUsed, baseSha? } }
 * GET  /api/v1/memory/file?projectId=&path=MEMORY.md
 *   -> 200 { ok, path, content }  (only MEMORY.md, CODEBASE_MAP.md, notes/*.md, archive/*.md)
 * POST /api/v1/memory/lessons
 *   body { projectId?, note?, text, pinned?, sourceLinks?, expectedBaseSha? }
 *   -> 201 { ok, commitSha, baseSha, file, note, lesson, merged?, rebasedFrom? }
 *   -> 409 { ok: false, conflict: true, expectedBaseSha, actualHeadSha, file, reason, ... }
 * POST /api/v1/memory/dream body { projectId?, trigger? } -> 200 { ok, dream: DreamRecord }
 * GET  /api/v1/memory/dreams?projectId=&limit=20 -> 200 { ok, dreams: DreamRecord[] }
 *
 * POST /api/v1/swarm/run
 *   body { prompt, tasks?: [{ title, prompt, modelFamily?: 'auto'|'deepseek'|'ember' }], projectId?, maxConcurrency? }
 *   -> 202 { ok, swarmId, runId, checklist } (workers stream via swarm.* SSE events)
 * POST /api/v1/swarm/ingest
 *   body single event { type, data } | { event, data } or { events: [...] }
 *   -> 200 { ok, ingested, events: [type...] } | 400 on invalid event type
 * POST /api/v1/swarm/simulate
 *   body { workers|workerCount|count?: 1..24, prompt?, durationMs? }
 *   -> 202 { ok, swarmId, runId, workerCount, checklist, durationMs }
 * GET  /api/v1/swarm/active
 *   -> 200 { ok, deepseekCount, emberCount, workers, checklist }
 * POST /api/v1/swarm/:swarmId/stop -> 200 { ok, swarmId, stopped, stoppedWorkers }
 * POST /api/v1/swarm/stop -> 200 { ok, stopped, swarms }
 *
 * GET  /api/v1/settings/models
 *   -> 200 { ok, providers: { opencodeGo, antigravityMcp }, models,
 *            defaultSwarmConcurrency, keys: { opencodeGo, antigravityMcp } }
 *   Keys are always masked to { hasKey, last4 }.
 * POST /api/v1/settings/models
 *   body { keys?, preferences? } -> 200 same shape as GET; persists ~/.hierarchy/settings.json
 *
 * Static frame UI (GET): / -> web/index.html, /app.js, /styles/*, /components/*.
 */

/** Default SDK / server-facing identifiers shared by engine and UI. */
export const ENGINE_CONTRACT = Object.freeze({
  modeValues: Object.freeze(['sdk', 'headless', 'unavailable', 'stopped']),
  engineModes: Object.freeze(['sdk', 'headless']),
  fallbackHttp: true,
  pollHealthMs: 5000,
});


