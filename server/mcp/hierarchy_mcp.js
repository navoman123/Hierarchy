/**
 * Hierarchy MCP stdio server (zero extra dependencies).
 *
 * Newline-delimited JSON-RPC 2.0 on stdin/stdout. Stdout is reserved for
 * protocol frames; diagnostics must never be printed there.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_VERSION,
  MODELS,
  TIERS,
  resolveHierarchyHome,
} from '../contracts.js';
import { ProjectManager } from '../projects/project_manager.js';
import { MemoryRepo } from '../memory/memory_repo.js';
import { Dreamer } from '../memory/dreamer.js';
import { ScopeRouter } from '../router/scope_router.js';
import { scrubSecrets } from '../memory/scrubber.js';
import { readSymbolSlice } from '../memory/repo_map.js';
import { createSseHub } from '../sse_hub.js';
import { checkLuauFiles } from '../swarm/luau_checker.js';
import { pushLuauFilesToStudio } from '../studio/studio_sync.js';
import { captureStudioClip } from '../studio/studio_capture.js';
import {
  MCP_PROMPTS,
  buildDelegationRuleMarkdown,
  buildMcpInstructions,
  renderMcpPrompt,
} from './delegation_rules.js';

export const PROTOCOL_VERSION = '2024-11-05';
export const MAX_TOOL_TEXT_CHARS = 1400;
export const MAX_SWARM_EXEC_TEXT_CHARS = 4000;
const MIRROR_TIMEOUT_MS = 250;
const DEFAULT_MIRROR_PORT = 4317;
const MIRROR_BACKOFF_MS = Object.freeze([2000, 5000, 15000, 30000]);
const mirrorBreaker = new Map(); // ingestUrl -> { failures: number, retryAfterMs: number }

export function resetMirrorCircuitBreaker() {
  mirrorBreaker.clear();
}

export function getMirrorCircuitState(url) {
  const entry = mirrorBreaker.get(String(url || ''));
  return entry ? { ...entry } : { failures: 0, retryAfterMs: 0 };
}

const KEEP_ON_ANTIGRAVITY_PATTERNS = Object.freeze([
  { code: 'architecture', label: 'Architecture or dependency design', re: /\b(architect(?:ure)?|dependency design|system design|redesign\s+(?:the\s+)?(?:app|system|layer))\b/i },
  { code: 'security_auth', label: 'Security, auth, or data-loss logic', re: /\b(security|auth(?:entication|orization)?|oauth|jwt|crypt(?:o|ography)|encryption|credential|password|data[\s_-]*loss|destructive\s+migration)\b/i },
  { code: 'shared_config', label: 'Shared config or contract file', re: /\b(package\.json|contracts\.js|tsconfig\.json|mcp_config\.json)\b/i },
  { code: 'ui_taste', label: 'Ambiguous UI/UX taste or flagship polish', re: /\b(flagship\s+ui|liquid\s+glass|visual\s+polish|design\s+direction|ui\s+taste|ambiguous\s+spec)\b/i },
  { code: 'multi_coupled', label: 'Cross-component (>2 coupled files)', re: /\b(cross[- ]component|across\s+(?:all|multiple|\d{2,}|[3-9])\s+(?:files|modules|packages))\b/i },
]);

export function detectKeepOnAntigravityWarning(prompt) {
  const text = String(prompt ?? '');
  const reasons = [];
  for (const rule of KEEP_ON_ANTIGRAVITY_PATTERNS) {
    if (rule.re.test(text)) reasons.push(rule.label);
  }
  if (!reasons.length) return null;
  return {
    recommended: true,
    reasons,
    note: 'Zero Quality Loss rule: consider keeping this task on Antigravity unless strictly bounded with a deterministic pass/fail oracle.',
  };
}
export const DEFAULT_SYNC_WAIT_MS = 140_000;
export const MAX_SYNC_WAIT_MS = 155_000;
const DEFAULT_DEEPSEEK_REASONING = 'medium';
const MAX_STORED_JOBS = 40;
const ACTIVE_JOBS = new Map(); // jobId -> { jobId, tool, status, startedAtMs, finishedAtMs, result, promise }
const WARM_HOSTS = new Map(); // resolved home -> persistent OpenCodeHost
let warmHostCleanupInstalled = false;

export async function disposeWarmHosts() {
  const hosts = [...WARM_HOSTS.values()];
  WARM_HOSTS.clear();
  await Promise.allSettled(
    hosts.map((host) => (host && typeof host.dispose === 'function' ? host.dispose() : Promise.resolve())),
  );
}

function installWarmHostCleanup() {
  if (warmHostCleanupInstalled) return;
  warmHostCleanupInstalled = true;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    try {
      process.once(sig, () => {
        disposeWarmHosts().catch(() => {});
      });
    } catch {
      // ignore unsupported signal
    }
  }
}

export async function getWarmHost(home) {
  const key = resolveHierarchyHome(home);
  const existing = WARM_HOSTS.get(key);
  if (existing && !existing.disposed && existing.mode !== 'stopped' && existing.mode !== 'unavailable') {
    return existing;
  }
  const hostModule = await import('../engine/opencode_host.js');
  const host = hostModule.createOpenCodeHost({ home: key });
  WARM_HOSTS.set(key, host);
  installWarmHostCleanup();
  return host;
}

const SERVER_INFO = Object.freeze({ name: 'hierarchy', version: APP_VERSION || '4.0.0' });
export const INSTRUCTIONS = buildMcpInstructions();
export const MCP_RESOURCES = Object.freeze([
  {
    uri: 'hierarchy://rules/delegation',
    name: 'Hierarchy Zero-Quality-Loss Delegation Rules',
    description: 'Universal Keep-vs-Delegate matrix, 6-field handoff packet, verification & fast-rollback gate.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'hierarchy://memory/codebase-map',
    name: 'Active Project CODEBASE_MAP.md',
    description: 'Active project structural atlas maintained by Mina (0 LLM tokens).',
    mimeType: 'text/markdown',
  },
  {
    uri: 'hierarchy://memory/lessons',
    name: 'Active Project MEMORY.md',
    description: 'Active project durable lessons and gotchas maintained by Mina.',
    mimeType: 'text/markdown',
  },
]);

export const TOOL_DEFINITIONS = [
  {
    name: 'hierarchy_route_and_run',
    description: 'Auto-route a bounded 1-2 file subtask to DeepSeek (logic/tests/debug) or Ember (mechanical/read-only) and execute it (or preview with dryRun:true). Include exact file paths, forbidden files, and a verification command in prompt; inspect git diff after.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Scoped 6-field task prompt (verb, file paths, contract, forbidden files, verification command, output format)' },
        projectId: { type: 'string' },
        projectPath: { type: 'string', description: 'Optional absolute workspace directory path (auto-links the project if not yet registered in Hierarchy)' },
        override: { type: 'string', description: 'auto|ember|deepseek|oracle' },
        writeFiles: { type: 'array', items: { type: 'string' }, description: 'Exact allowed file paths the worker may edit (enforces out_of_scope_edit verification gate)' },
        verifyCommand: { type: 'string', description: 'Optional shell verification command run after edits (also enables 1 zero-frontier-quota self-heal on failure)' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], description: 'Reasoning effort for DeepSeek (default "medium" for fast bounded tasks)' },
        background: { type: 'boolean', description: 'If true, start immediately and return { status:"running", jobId }' },
        waitTimeoutMs: { type: 'integer', minimum: 1000, maximum: 155000, description: 'Soft wait cap before returning jobId (default 140000ms)' },
        execute: { type: 'boolean' },
        dryRun: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'hierarchy_delegate_deepseek',
    description: 'Delegate a bounded 1-2 file backend/logic, debugging-with-repro, unit-test, or spec-driven refactor task to DeepSeek V4.1 Flash (tier1b, blue). Pass writeFiles and verifyCommand for deterministic scope/test gating + 1 zero-frontier-quota self-heal pass. Always inspect git diff after.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Scoped 6-field task prompt with file paths, contract, "do NOT delete/weaken tests", and verification command' },
        projectId: { type: 'string' },
        projectPath: { type: 'string', description: 'Optional absolute workspace directory path (auto-links the project if not yet registered in Hierarchy)' },
        writeFiles: { type: 'array', items: { type: 'string' }, description: 'Exact allowed file paths the worker may edit (enforces out_of_scope_edit verification gate)' },
        verifyCommand: { type: 'string', description: 'Optional shell verification command run after edits (auto-self-heals once on failure at 0% frontier quota)' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], description: 'Reasoning effort (default "medium"; use "high" only for hard algorithms)' },
        background: { type: 'boolean', description: 'If true, start in background and return { status:"running", jobId }' },
        waitTimeoutMs: { type: 'integer', minimum: 1000, maximum: 155000, description: 'Soft wait cap before returning jobId (default 140000ms)' },
        execute: { type: 'boolean' },
        dryRun: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'hierarchy_delegate_ember',
    description: 'Delegate a strictly mechanical single-step edit (renames, typos, formatting, docs, simple CSS/boilerplate) or read-only exploration (Locate/ReadSummarize/RunTests) to Muse Ember 1.1 (tier1a, red). Pass writeFiles on edits; deterministic verification catches 0-diff narration stalls and auto-retries once on DeepSeek.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Explicit single-step mechanical or read-only prompt with exact file paths and verification check' },
        projectId: { type: 'string' },
        projectPath: { type: 'string', description: 'Optional absolute workspace directory path (auto-links the project if not yet registered in Hierarchy)' },
        writeFiles: { type: 'array', items: { type: 'string' }, description: 'Exact allowed file paths the worker may edit (omit for read-only exploration)' },
        verifyCommand: { type: 'string', description: 'Optional shell verification command run after edits' },
        background: { type: 'boolean' },
        waitTimeoutMs: { type: 'integer', minimum: 1000, maximum: 155000 },
        execute: { type: 'boolean' },
        dryRun: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'hierarchy_run_swarm',
    description: 'Execute a parallel DeepSeek/Ember swarm ONLY for tasks with strictly disjoint file ownership (never let two workers edit the same file). Returns per-worker summaries; always inspect git diff and run tests before signing off. Pass dryRun:true to preview routing.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              prompt: { type: 'string' },
              modelFamily: { type: 'string', enum: ['auto', 'deepseek', 'ember'] },
              reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
              dependsOn: { type: 'array', items: { type: 'string' } },
              writeFiles: { type: 'array', items: { type: 'string' } },
              verifyCommand: { type: 'string' },
            },
          },
        },
        projectId: { type: 'string' },
        projectPath: { type: 'string', description: 'Optional absolute workspace directory path (auto-links the project if not yet registered in Hierarchy)' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
        background: { type: 'boolean' },
        waitTimeoutMs: { type: 'integer', minimum: 1000, maximum: 155000 },
        maxConcurrency: { type: 'integer', minimum: 1 },
        isolatedWorktrees: { type: 'boolean' },
        execute: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        mirror: { type: 'boolean' },
        hierarchyUrl: { type: 'string' },
      },
    },
  },
  {
    name: 'hierarchy_job_status',
    description: 'Check or wait for a background/long-running Hierarchy delegation or swarm job started when a run exceeded the 140s soft deadline or ran with background:true. Omit jobId to list active/recent jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Job ID returned when status was "running"' },
        waitSeconds: { type: 'integer', minimum: 0, maximum: 140, description: 'Seconds to wait for completion before returning current status (default 30)' },
      },
    },
  },
  {
    name: 'hierarchy_luau_check',
    description: 'Run zero-LLM Roblox Luau verification (luau-lsp analyze with official globalTypes.d.luau + selene Roblox std + Roblox semantic invariants) on local .lua/.luau files.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute or repo-relative paths to .lua/.luau files to check',
        },
      },
      required: ['files'],
    },
  },
  {
    name: 'hierarchy_studio_push_luau',
    description: 'Verify local .lua/.luau files with luau-lsp + selene and push them directly from disk into the active Roblox Studio place (Edit DataModel) via StudioMCP in 1 batched call (0 Antigravity output tokens).',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          description: 'Array of local file paths (auto-maps ReplicatedStorage/ServerScriptService/StarterPlayerScripts/etc.) or { path, target?, className? } objects',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  target: { type: 'string', description: 'Optional Studio path e.g. ServerScriptService/Services/RAMService' },
                  className: { type: 'string', enum: ['Script', 'LocalScript', 'ModuleScript'] },
                },
                required: ['path'],
              },
            ],
          },
        },
        studioId: { type: 'string', description: 'Optional Studio ID; auto-discovers active Studio when omitted' },
        skipVerify: { type: 'boolean', description: 'Skip luau-lsp/selene gate before pushing (default false)' },
      },
      required: ['files'],
    },
  },
  {
    name: 'hierarchy_studio_capture_clip',
    description: 'Atomically capture a tight Roblox Studio Play Solo Client video clip (start -> trigger -> exact wait -> stop in ONE StudioMCP session with zero LLM dead air), auto-trim idle frames via ffmpeg, and emit a compact high-res contact sheet JPEG for 1-call visual inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        studioId: { type: 'string', description: 'Optional Studio ID; auto-discovers active Play Solo Studio when omitted' },
        setupLuau: { type: 'string', description: 'Optional Client Luau run BEFORE recording starts (positioning, resetting dummies)' },
        keyCode: { type: 'string', description: 'Optional Roblox KeyCode to press once recording starts (e.g. "X", "One", "Q")' },
        triggerLuau: { type: 'string', description: 'Optional Client Luau run during recording (triggers abilities/telemetry and waits for active window)' },
        durationSec: { type: 'number', description: 'Active event duration in seconds (default 4.2, max 24)' },
        preWaitSec: { type: 'number', description: 'Short settle delay before trigger in seconds (default 0.2)' },
        postWaitSec: { type: 'number', description: 'Short tail after durationSec before stopping in seconds (default 0.35)' },
        contactSheetFps: { type: 'number', description: 'Optional FPS for contact sheet (auto-fits tile grid when omitted)' },
        tileCols: { type: 'integer', description: 'Contact sheet columns (default 4)' },
        tileRows: { type: 'integer', description: 'Contact sheet rows (default 3)' },
        tileWidth: { type: 'integer', description: 'Width per tile in pixels (default 640)' },
        outDir: { type: 'string', description: 'Optional directory for trimmed clip and contact sheet' },
      },
    },
  },
  {
    name: 'hierarchy_memory_lookup',
    description: 'Retrieve bounded project memory: codebase map and top relevant notes.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        query: { type: 'string' },
        prompt: { type: 'string' },
        path: { type: 'string' },
      },
    },
  },
  {
    name: 'hierarchy_memory_record',
    description: 'Record one scrubbed, do-not-save checked lesson in project memory.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        note: { type: 'string' },
        text: { type: 'string' },
        pinned: { type: 'boolean' },
        sourceLinks: { type: 'array', items: { type: 'string' } },
      },
      required: ['text'],
    },
  },
  {
    name: 'hierarchy_memory_dream',
    description: 'Run a Dreaming consolidation pass on project memory. Pass markSemanticCleanupDone:true after Antigravity completes a semantic cleanup pass to commit edits and reset the cleanup timer.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        trigger: { type: 'string' },
        markSemanticCleanupDone: {
          type: 'boolean',
          description: 'Set true after Antigravity finishes a semantic consolidation pass over project memory notes.',
        },
        summary: { type: 'string', description: 'Optional one-line summary of the semantic cleanup performed.' },
      },
    },
  },
  {
    name: 'hierarchy_flag_spec_conflict',
    description: 'Report a direct contradiction between an existing test/spec and the assigned task instead of weakening or modifying tests.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        reason: { type: 'string', description: 'Concise description of the contradiction' },
        conflictingFiles: { type: 'array', items: { type: 'string' } },
        evidence: { type: 'string' },
      },
      required: ['reason'],
    },
  },
  {
    name: 'hierarchy_symbol_read',
    description: 'Read only a specific symbol definition (function/class/method) or bounded line range from a project file instead of dumping the whole file.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        file: { type: 'string', description: 'Repo-relative file path' },
        symbol: { type: 'string', description: 'Function, class, or method name to slice' },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
        maxLines: { type: 'integer', minimum: 5, maximum: 160 },
      },
      required: ['file'],
    },
  },
];

export const TOOLS = TOOL_DEFINITIONS;
const KNOWN_TOOLS = new Set(TOOL_DEFINITIONS.map((tool) => tool.name));

// ---------------------------------------------------------------------------
// Compact helpers and hard payload budget
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function serializedLength(value) {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 0 : text.length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function truncateChars(value, maxChars, marker = '...') {
  const text = String(value ?? '');
  const max = Math.max(0, Math.floor(maxChars));
  if (text.length <= max) return text;
  if (max <= marker.length) return text.slice(0, max);
  return `${text.slice(0, max - marker.length).trimEnd()}${marker}`;
}

function clipOneLine(value, maxChars) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  return truncateChars(clean, maxChars);
}

function clipScrubbedLine(value, maxChars) {
  return clipOneLine(scrubSecrets(String(value ?? '')), maxChars);
}

function cleanReason(value, maxChars = 160) {
  let clean = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/antigravity\/[a-z0-9._#-]+/gi, 'tier2')
    .replace(/\bantigravity(?:\s+(?:helium high|gemini 4 neon))?\b/gi, 'tier2');
  if (!clean) clean = 'Routed within zero-tier2 quota';
  return truncateChars(clean, maxChars);
}

function numberOr(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function findLongestString(value, holder = null, key = null, depth = 0) {
  if (depth > 20 || value === null || value === undefined) return null;
  if (typeof value === 'string') {
    return holder ? { holder, key, value } : null;
  }
  if (typeof value !== 'object') return null;
  let best = null;
  for (const [childKey, child] of Object.entries(value)) {
    if (childKey === 'truncated') continue;
    const found = findLongestString(child, value, Array.isArray(value) ? Number(childKey) : childKey, depth + 1);
    if (found && (!best || found.value.length > best.value.length)) best = found;
  }
  return best;
}

function findLargestArray(value, depth = 0) {
  if (depth > 20 || value === null || typeof value !== 'object') return null;
  let best = null;
  if (Array.isArray(value) && value.length > 0) best = { holder: null, key: null, value };
  for (const [key, child] of Object.entries(value)) {
    if (key === 'truncated') continue;
    const found = findLargestArray(child, depth + 1);
    if (found && (!best || found.value.length > best.value.length)) best = found;
  }
  return best;
}

const PROTECTED_KEYS = new Set([
  'ok', 'error', 'truncated', 'projectId', 'targetModel', 'modelFamily', 'color', 'executed', 'mode', 'tool',
]);

function findRemovableKey(value, depth = 0) {
  if (depth > 20 || value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  for (const [key, child] of Object.entries(value)) {
    if (PROTECTED_KEYS.has(key) || key === 'truncated') continue;
    if (child !== null && typeof child === 'object') {
      const nested = findRemovableKey(child, depth + 1);
      if (nested) return nested;
    }
    return { holder: value, key };
  }
  return null;
}

function enforceBudget(payload, maxChars = MAX_TOOL_TEXT_CHARS) {
  if (serializedLength(payload) <= maxChars) return payload;
  let value;
  try {
    value = JSON.parse(JSON.stringify(payload));
  } catch {
    return { ok: false, error: 'Tool output is not serializable', truncated: true };
  }
  if (!isPlainObject(value)) {
    const fallback = { ok: true, value: truncateChars(String(value), Math.max(0, maxChars - 48)), truncated: true };
    return serializedLength(fallback) <= maxChars ? fallback : { ok: false, error: 'Output truncated', truncated: true };
  }
  value.truncated = true;
  for (let guard = 0; guard < 500 && serializedLength(value) > maxChars; guard += 1) {
    const before = serializedLength(value);
    const over = before - maxChars;
    const longest = findLongestString(value);
    if (longest && longest.value.length > 12) {
      const drop = Math.max(over, Math.ceil(longest.value.length * 0.2), 4);
      const nextLen = Math.max(12, longest.value.length - drop);
      if (nextLen < longest.value.length) {
        longest.holder[longest.key] = truncateChars(longest.value, nextLen);
        if (serializedLength(value) < before) continue;
      }
    }
    const array = findLargestArray(value);
    if (array && array.value.length > 0) {
      array.value.pop();
      if (serializedLength(value) < before) continue;
    }
    const removable = findRemovableKey(value);
    if (removable) {
      delete removable.holder[removable.key];
      if (serializedLength(value) < before) continue;
    }
    break;
  }
  if (serializedLength(value) <= maxChars) return value;
  const minimal = {};
  if (value.ok !== undefined) minimal.ok = value.ok;
  if (value.error !== undefined) minimal.error = truncateChars(String(value.error), Math.max(12, maxChars - 64));
  minimal.truncated = true;
  if (serializedLength(minimal) <= maxChars) return minimal;
  return { ok: false, error: 'Output exceeded budget', truncated: true };
}

// ---------------------------------------------------------------------------
// Routing: always off Antigravity
// ---------------------------------------------------------------------------

const EMBER_CATEGORIES = new Set(['mechanical', 'multimodal', 'fanout', 'creative_direction', 'trivial']);
const DEEP_CUE_RE =
  /\b(audit|architecture|architect|stateful|state machine|multi-?file|multiple files|across (?:the )?(?:codebase|repo|files)|concurrency|race condition|deadlock|security review|threat model|root cause|complex|refactor|migrat(?:e|ion)|schema design|distributed|algorithm|performance profile|quality assurance|qa|test plan|edge cases|deep reasoning|analy[sz]e|debug|system design|api design|data model|invariants?)\b/i;
const EMBER_CUE_RE =
  /\b(mechanical|rename|typo|format|lint|boilerplate|scaffold|template|multimodal|image|screenshot|audio|video|creative|copywriting|brainstorm|fan-?out|parallel|trivial|summari[sz]e|summary|explain|what is|how do i|ui polish|visual|animation|css|style|landing page)\b/i;

function familyInfo(family) {
  if (family === 'deepseek') {
    return {
      targetModel: MODELS.DEEPSEEK,
      modelFamily: 'deepseek',
      color: 'blue',
      tier: TIERS.TIER1B,
    };
  }
  return {
    targetModel: MODELS.EMBER,
    modelFamily: 'ember',
    color: 'red',
    tier: TIERS.TIER1A,
  };
}

function mapFamilyOffAntigravity(decision, prompt) {
  const target = String(decision?.targetModel ?? '');
  if (target === MODELS.DEEPSEEK) return 'deepseek';
  if (target === MODELS.EMBER) return 'ember';

  const category = String(decision?.category ?? '');
  if (EMBER_CATEGORIES.has(category)) return 'ember';
  if (category === 'deep_reasoning') return 'deepseek';

  const deepCue = DEEP_CUE_RE.test(String(prompt ?? ''));
  const emberCue = EMBER_CUE_RE.test(String(prompt ?? ''));

  if (category === 'flagship_ui') {
    if (deepCue && !emberCue) return 'deepseek';
    if (emberCue) return 'ember';
    return 'ember';
  }
  if (category === 'escalation') {
    if (emberCue && !deepCue) return 'ember';
    return 'deepseek';
  }
  if (category === 'manual_override') {
    if (deepCue) return 'deepseek';
    if (emberCue) return 'ember';
    return decision?.override === 'ember' ? 'ember' : 'deepseek';
  }
  if (deepCue && !emberCue) return 'deepseek';
  if (emberCue) return 'ember';
  if (decision?.tier === TIERS.TIER2) return 'deepseek';
  return 'ember';
}

function toDate(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value);
  if (typeof value === 'string' && value) {
    const parsed = new Date(value);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }
  return new Date();
}

function getContextServices(context = {}) {
  const home = resolveHierarchyHome(context?.home);
  const now = typeof context?.now === 'function' ? context.now : () => new Date();
  const projectManager =
    context?.projectManager ?? new ProjectManager({ home, clock: () => toDate(now()) });
  const memoryRepo = context?.memoryRepo ?? new MemoryRepo({ home, now, projectManager });
  return { home, now, projectManager, memoryRepo };
}

function getScopeRouter(context = {}) {
  if (context?.scopeRouter && typeof context.scopeRouter.route === 'function') {
    return context.scopeRouter;
  }
  const home = resolveHierarchyHome(context?.home);
  const wallNow = typeof context?.now === 'function' ? context.now : () => new Date();
  return new ScopeRouter({
    home,
    now: () => {
      const value = wallNow();
      return value instanceof Date ? value.getTime() : numberOr(value, Date.now());
    },
    quotaGuard: false,
    persistTelemetry: false,
  });
}

function normalizeRoutedDecision(decision, prompt) {
  const routedTarget = String(decision?.targetModel ?? '');
  let family;
  let remappedFallback = false;
  if (routedTarget === MODELS.DEEPSEEK) family = 'deepseek';
  else if (
    routedTarget === MODELS.EMBER &&
    decision?.matchedRule === 'default' &&
    DEEP_CUE_RE.test(String(prompt ?? '')) &&
    !EMBER_CUE_RE.test(String(prompt ?? ''))
  ) {
    // Low-signal router fallback still offloads obvious deep/stateful work to tier1b.
    family = 'deepseek';
    remappedFallback = true;
  } else if (routedTarget === MODELS.EMBER) family = 'ember';
  else family = mapFamilyOffAntigravity(decision, prompt);
  const info = familyInfo(family);
  const category = remappedFallback
    ? 'deep_reasoning'
    : typeof decision?.category === 'string' && decision.category
      ? decision.category
      : family === 'deepseek'
        ? 'deep_reasoning'
        : 'mechanical';
  const reason = remappedFallback
    ? 'Deep/stateful reasoning cues routed to DeepSeek'
    : cleanReason(decision?.reason || `Routed to ${family}`, 160);
  return { ...info, category, reason, routedTarget };
}

function readOptionalString(args, key) {
  const value = args[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${key} must be a non-empty string`);
  return trimmed;
}

function requireNonEmptyString(args, key) {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} is required`);
  return value.trim();
}

function shouldExecute(args, context) {
  if (args.dryRun === true) return false;
  if (args.dryRun === false) return true;
  if (args.execute === false) return false;
  if (args.execute === true) return true;
  if (context?.execute === false) return false;
  if (context?.execute === true) return true;
  return true;
}

// ---------------------------------------------------------------------------
// Routing tools
// ---------------------------------------------------------------------------

async function toolRouteAndRun(name, args, context) {
  const prompt = requireNonEmptyString(args, 'prompt');
  if (args.override !== undefined && args.override !== null && typeof args.override !== 'string') {
    throw new Error('override must be a string');
  }
  const router = getScopeRouter(context);
  const decision = await router.route({ prompt, override: args.override ?? null });
  const routed = normalizeRoutedDecision(decision, prompt);
  const keepOnAntigravityWarning = detectKeepOnAntigravityWarning(prompt);
  if (!shouldExecute(args, context)) {
    return {
      ok: true,
      tool: name,
      mode: 'dry-run',
      targetModel: routed.targetModel,
      modelFamily: routed.modelFamily,
      color: routed.color,
      tier: routed.tier,
      category: routed.category,
      reason: routed.reason,
      ...(keepOnAntigravityWarning ? { keepOnAntigravityWarning } : {}),
      executed: false,
    };
  }
  const run = await runWithAsyncSoftDeadline({
    tool: name,
    args,
    meta: { targetModel: routed.targetModel, modelFamily: routed.modelFamily, color: routed.color },
    runFn: async () => {
      const inner = await executeSingleTask({
        prompt,
        args,
        context,
        family: routed.modelFamily,
        targetModel: routed.targetModel,
        color: routed.color,
      });
      if (!inner.ok) return { ok: false, error: clipScrubbedLine(inner.error, 200) };
      return {
        ok: true,
        tool: name,
        mode: 'executed',
        targetModel: routed.targetModel,
        modelFamily: routed.modelFamily,
        color: routed.color,
        status: inner.status,
        summary: inner.summary,
        durationMs: inner.durationMs,
        usdSaved: inner.usdSaved,
        ...(keepOnAntigravityWarning ? { keepOnAntigravityWarning } : {}),
        ...(inner.retriedFrom ? { retriedFrom: inner.retriedFrom } : {}),
        ...(inner.verification ? { verification: inner.verification } : {}),
        executed: true,
      };
    },
  });
  return run;
}

async function toolDelegate(name, args, context, family) {
  const prompt = requireNonEmptyString(args, 'prompt');
  const info = familyInfo(family);
  const keepOnAntigravityWarning = detectKeepOnAntigravityWarning(prompt);
  if (!shouldExecute(args, context)) {
    const router = getScopeRouter(context);
    const decision = await router.route({ prompt });
    const category =
      typeof decision?.category === 'string' && decision.category
        ? decision.category
        : family === 'deepseek'
          ? 'deep_reasoning'
          : 'mechanical';
    const label = family === 'deepseek' ? 'DeepSeek' : 'Ember';
    const reason = cleanReason(`Forced ${label} delegation: ${decision?.reason || prompt}`, 160);
    return {
      ok: true,
      tool: name,
      mode: 'dry-run',
      targetModel: info.targetModel,
      modelFamily: info.modelFamily,
      color: info.color,
      tier: info.tier,
      category,
      reason,
      ...(keepOnAntigravityWarning ? { keepOnAntigravityWarning } : {}),
      executed: false,
    };
  }
  return runWithAsyncSoftDeadline({
    tool: name,
    args,
    meta: { targetModel: info.targetModel, modelFamily: info.modelFamily, color: info.color },
    runFn: async () => {
      const run = await executeSingleTask({
        prompt,
        args,
        context,
        family: info.modelFamily,
        targetModel: info.targetModel,
        color: info.color,
      });
      if (!run.ok) return { ok: false, error: clipScrubbedLine(run.error, 200) };
      return {
        ok: true,
        tool: name,
        mode: 'executed',
        targetModel: info.targetModel,
        modelFamily: info.modelFamily,
        color: info.color,
        status: run.status,
        summary: run.summary,
        durationMs: run.durationMs,
        usdSaved: run.usdSaved,
        ...(keepOnAntigravityWarning ? { keepOnAntigravityWarning } : {}),
        ...(run.retriedFrom ? { retriedFrom: run.retriedFrom } : {}),
        ...(run.verification ? { verification: run.verification } : {}),
        executed: true,
      };
    },
  });
}

// ---------------------------------------------------------------------------
// Swarm planning, mirroring, execution
// ---------------------------------------------------------------------------

async function buildSwarmPlan(args, context) {
  const promptArg = readOptionalString(args, 'prompt');
  const rawTasks = args.tasks;
  if (rawTasks !== undefined && rawTasks !== null && !Array.isArray(rawTasks)) {
    throw new Error('tasks must be an array');
  }
  let taskEntries;
  if (Array.isArray(rawTasks) && rawTasks.length > 0) {
    taskEntries = rawTasks;
  } else {
    if (!promptArg) throw new Error('prompt is required');
    taskEntries = [{ title: clipOneLine(promptArg, 60), prompt: promptArg, modelFamily: 'auto' }];
  }

  const router = getScopeRouter(context);
  const tasks = [];
  for (let index = 0; index < taskEntries.length; index += 1) {
    const entry = taskEntries[index];
    let taskObj;
    if (typeof entry === 'string') taskObj = { prompt: entry };
    else if (isPlainObject(entry)) taskObj = entry;
    else throw new Error(`tasks[${index}] must be an object`);

    let rawTaskPrompt = null;
    if (taskObj.prompt !== undefined && taskObj.prompt !== null) {
      if (typeof taskObj.prompt !== 'string') throw new Error(`tasks[${index}].prompt must be a string`);
      rawTaskPrompt = taskObj.prompt.trim();
    }
    let rawTitle = null;
    if (taskObj.title !== undefined && taskObj.title !== null) {
      if (typeof taskObj.title !== 'string') throw new Error(`tasks[${index}].title must be a string`);
      rawTitle = taskObj.title.trim();
    }
    const effectivePrompt = rawTaskPrompt || rawTitle || promptArg;
    if (!effectivePrompt) throw new Error(`tasks[${index}].prompt is required`);
    const title = clipOneLine(rawTitle || effectivePrompt, 60);

    let family;
    const requested = taskObj.modelFamily;
    if (requested === undefined || requested === null || requested === 'auto') {
      const decision = await router.route({ prompt: effectivePrompt });
      family = normalizeRoutedDecision(decision, effectivePrompt).modelFamily;
    } else if (requested === 'deepseek' || requested === 'ember') {
      family = requested;
    } else {
      throw new Error(`tasks[${index}].modelFamily must be auto, deepseek, or ember`);
    }
    const info = familyInfo(family);
    const verifyCommand =
      typeof taskObj.verifyCommand === 'string' && taskObj.verifyCommand.trim()
        ? taskObj.verifyCommand.trim()
        : null;
    const key =
      typeof taskObj.id === 'string' && taskObj.id.trim()
        ? taskObj.id.trim()
        : typeof taskObj.key === 'string' && taskObj.key.trim()
          ? taskObj.key.trim()
          : null;
    const dependsOn = Array.isArray(taskObj.dependsOn ?? taskObj.depends_on) ? (taskObj.dependsOn ?? taskObj.depends_on) : [];
    const writeFiles = Array.isArray(taskObj.writeFiles ?? taskObj.write_files) ? (taskObj.writeFiles ?? taskObj.write_files) : [];
    const variant = resolveReasoningVariant(taskObj.reasoningEffort ?? taskObj.variant ?? args.reasoningEffort ?? args.variant, info.modelFamily);
    tasks.push({
      taskId: key || `task_${index + 1}`,
      ...(key ? { key } : {}),
      title,
      prompt: effectivePrompt,
      modelFamily: info.modelFamily,
      color: info.color,
      targetModel: info.targetModel,
      tier: info.tier,
      ...(dependsOn.length ? { dependsOn } : {}),
      ...(writeFiles.length ? { writeFiles } : {}),
      ...(verifyCommand ? { verifyCommand } : {}),
      ...(variant ? { variant } : {}),
    });
  }

  let maxConcurrency = Math.min(4, tasks.length);
  if (args.maxConcurrency !== undefined && args.maxConcurrency !== null) {
    const num = Number(args.maxConcurrency);
    if (!Number.isInteger(num) || num < 1) {
      throw new Error('maxConcurrency must be a positive integer');
    }
    maxConcurrency = num;
  }

  const deepseekCount = tasks.filter((task) => task.modelFamily === 'deepseek').length;
  const emberCount = tasks.length - deepseekCount;
  return {
    swarmId: `swarm_${crypto.randomUUID()}`,
    runId: `run_${crypto.randomUUID()}`,
    tasks,
    totalWorkers: tasks.length,
    deepseekCount,
    emberCount,
    maxConcurrency,
    topPrompt: promptArg || tasks[0].prompt,
  };
}

function resolveIngestUrl(args) {
  const port = process.env.HIERARCHY_PORT || DEFAULT_MIRROR_PORT;
  const raw =
    (typeof args.hierarchyUrl === 'string' && args.hierarchyUrl.trim()) ||
    process.env.HIERARCHY_URL ||
    process.env.HIERARCHY_UI_URL ||
    `http://127.0.0.1:${port}`;
  const base = String(raw).trim().replace(/\/+$/, '');
  if (!base) return null;
  return `${base}/api/v1/swarm/ingest`;
}

async function postIngest(url, event) {
  if (!url) return false;
  const key = String(url);
  const now = Date.now();
  const state = mirrorBreaker.get(key);
  if (state && now < state.retryAfterMs) {
    return false;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MIRROR_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetch(key, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(event),
      signal: controller.signal,
    });
    try {
      await response.arrayBuffer();
    } catch {
      // ignore body drain failures
    }
    if (response && response.ok) {
      mirrorBreaker.delete(key);
      return true;
    }
  } catch {
    // trip breaker below
  } finally {
    clearTimeout(timer);
  }
  const failures = (state?.failures ?? 0) + 1;
  const delayMs = MIRROR_BACKOFF_MS[Math.min(failures - 1, MIRROR_BACKOFF_MS.length - 1)];
  mirrorBreaker.set(key, { failures, retryAfterMs: now + delayMs });
  return false;
}

async function settlePendingMirrors(pending, maxWaitMs = 300) {
  const list = [...pending];
  if (!list.length) return;
  let timer = null;
  try {
    await Promise.race([
      Promise.allSettled(list),
      new Promise((resolve) => {
        timer = setTimeout(resolve, maxWaitMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function resolveMirrorProjectId(args, context) {
  if (typeof args.projectId === 'string' && args.projectId.trim()) return args.projectId.trim();
  try {
    const { projectManager } = getContextServices(context);
    const active = await projectManager.getActiveProject();
    if (active?.id) return active.id;
  } catch {
    // fall through to a stable placeholder
  }
  return 'default';
}

function buildDryRunEvents(plan, workers, projectId) {
  const events = [];
  const usdByFamily = { deepseek: 0.8, ember: 0.4 };
  events.push({
    type: 'swarm.started',
    data: {
      swarmId: plan.swarmId,
      runId: plan.runId,
      prompt: plan.topPrompt,
      totalTasks: plan.totalWorkers,
      projectId,
    },
  });
  events.push({
    type: 'swarm.checklist.updated',
    data: {
      swarmId: plan.swarmId,
      items: workers.map((worker) => ({
        id: worker.taskId,
        title: worker.title,
        modelFamily: worker.modelFamily,
        color: worker.color,
        status: 'pending',
        workerId: worker.workerId,
      })),
    },
  });
  for (const worker of workers) {
    events.push({
      type: 'swarm.worker.spawned',
      data: {
        swarmId: plan.swarmId,
        workerId: worker.workerId,
        modelFamily: worker.modelFamily,
        color: worker.color,
        targetModel: worker.targetModel,
        taskId: worker.taskId,
        taskTitle: worker.title,
        status: 'spawning',
      },
    });
  }
  for (const worker of workers) {
    events.push({
      type: 'swarm.worker.updated',
      data: {
        swarmId: plan.swarmId,
        workerId: worker.workerId,
        status: 'working',
        detail: 'dry-run plan',
      },
    });
  }
  events.push({
    type: 'swarm.checklist.updated',
    data: {
      swarmId: plan.swarmId,
      items: workers.map((worker) => ({
        id: worker.taskId,
        title: worker.title,
        modelFamily: worker.modelFamily,
        color: worker.color,
        status: 'running',
        workerId: worker.workerId,
      })),
    },
  });
  let usdSaved = 0;
  for (const worker of workers) {
    const saved = usdByFamily[worker.modelFamily] ?? 0;
    usdSaved += saved;
    events.push({
      type: 'swarm.worker.done',
      data: {
        swarmId: plan.swarmId,
        workerId: worker.workerId,
        modelFamily: worker.modelFamily,
        color: worker.color,
        taskId: worker.taskId,
        status: 'done',
        summary: 'dry-run',
        durationMs: 0,
        usdSaved: saved,
      },
    });
  }
  events.push({
    type: 'swarm.checklist.updated',
    data: {
      swarmId: plan.swarmId,
      items: workers.map((worker) => ({
        id: worker.taskId,
        title: worker.title,
        modelFamily: worker.modelFamily,
        color: worker.color,
        status: 'done',
        workerId: worker.workerId,
      })),
    },
  });
  events.push({
    type: 'swarm.done',
    data: {
      swarmId: plan.swarmId,
      runId: plan.runId,
      summary: 'dry-run plan',
      totalWorkers: plan.totalWorkers,
      deepseekCount: plan.deepseekCount,
      emberCount: plan.emberCount,
      usdSaved: Math.round(usdSaved * 100) / 100,
      offloadedPct: 100,
      durationMs: 0,
    },
  });
  return events;
}

async function mirrorEventsInOrder(url, events) {
  let mirrored = false;
  for (const event of events) {
    const ok = await postIngest(url, event);
    if (!ok) {
      if (!mirrored) break;
      continue;
    }
    mirrored = true;
  }
  return mirrored;
}

async function toolRunSwarm(args, context) {
  const plan = await buildSwarmPlan(args, context);
  const mirror = args.mirror !== false;
  const execute = shouldExecute(args, context);

  if (!execute) {
    const workers = plan.tasks.map((task) => ({
      workerId: `worker_${crypto.randomUUID()}`,
      taskId: task.taskId,
      title: task.title,
      modelFamily: task.modelFamily,
      color: task.color,
      targetModel: task.targetModel,
    }));
    let mirrored = false;
    if (mirror) {
      const url = resolveIngestUrl(args);
      if (url) {
        const projectId = await resolveMirrorProjectId(args, context);
        const events = buildDryRunEvents(plan, workers, projectId);
        mirrored = await mirrorEventsInOrder(url, events);
      }
    }
    return {
      ok: true,
      mode: 'dry-run',
      swarmId: plan.swarmId,
      workers: workers.slice(0, 4).map((worker) => ({
        workerId: worker.workerId,
        taskId: worker.taskId,
        title: worker.title,
        modelFamily: worker.modelFamily,
        color: worker.color,
        targetModel: worker.targetModel,
      })),
      totalWorkers: plan.totalWorkers,
      deepseekCount: plan.deepseekCount,
      emberCount: plan.emberCount,
      mirrored,
      executed: false,
    };
  }

  return runWithAsyncSoftDeadline({
    tool: 'hierarchy_run_swarm',
    args,
    meta: { swarmId: plan.swarmId, totalWorkers: plan.totalWorkers },
    runFn: async () => {
      try {
        const projectId = await resolveExecuteProjectId(args, context);
        const run = await runWithSwarmRunner({
          args,
          context,
          projectId,
          prompt: plan.topPrompt,
          tasks: plan.tasks.map((task) => ({
            ...(task.key ? { key: task.key } : {}),
            title: task.title,
            prompt: task.prompt,
            modelFamily: task.modelFamily,
            targetModel: task.targetModel,
            color: task.color,
            ...(task.dependsOn ? { dependsOn: task.dependsOn } : {}),
            ...(task.writeFiles ? { writeFiles: task.writeFiles } : {}),
            ...(task.verifyCommand ? { verifyCommand: task.verifyCommand } : {}),
            ...(task.variant ? { variant: task.variant } : {}),
          })),
          maxConcurrency: plan.maxConcurrency,
          mirror,
        });
        const summary = extractRunSummary(
          run.result,
          {
            swarmId: plan.swarmId,
            totalWorkers: plan.totalWorkers,
            deepseekCount: plan.deepseekCount,
            emberCount: plan.emberCount,
          },
          run.elapsedMs,
        );
        return {
          ok: true,
          mode: 'executed',
          swarmId: summary.swarmId,
          summary: truncateChars(summary.summary, 320),
          workers: summary.workers,
          totalWorkers: summary.totalWorkers,
          deepseekCount: summary.deepseekCount,
          emberCount: summary.emberCount,
          usdSaved: summary.usdSaved,
          offloadedPct: summary.offloadedPct,
          durationMs: summary.durationMs,
          executed: true,
        };
      } catch (error) {
        return { ok: false, error: clipScrubbedLine(error?.message || String(error), 180) };
      }
    },
  });
}

async function autoLinkWorkspacePath(rawPath, projectManager) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const resolved = path.resolve(rawPath.trim());
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  if (!projectManager || typeof projectManager.linkProject !== 'function') return null;
  try {
    const linked = await projectManager.linkProject({ path: resolved, name: path.basename(resolved) });
    return linked || null;
  } catch {
    return null;
  }
}

async function resolveExecuteProjectId(args, context) {
  const { projectManager } = getContextServices(context);
  const rawProjectPath =
    typeof args.projectPath === 'string' && args.projectPath.trim()
      ? args.projectPath.trim()
      : typeof args.cwd === 'string' && args.cwd.trim()
        ? args.cwd.trim()
        : null;
  if (rawProjectPath) {
    const linked = await autoLinkWorkspacePath(rawProjectPath, projectManager);
    if (linked?.id) return linked.id;
    throw new Error(`projectPath is not a valid directory: ${rawProjectPath}`);
  }
  if (typeof args.projectId === 'string' && args.projectId.trim()) return args.projectId.trim();
  if (args.projectId !== undefined && args.projectId !== null) {
    throw new Error('projectId must be a string');
  }
  try {
    const active = await projectManager.getActiveProject();
    if (active?.id) return active.id;
  } catch {
    // fall through
  }
  return null;
}

function extractRunSummary(raw, fallback, elapsedMs) {
  const out = isPlainObject(raw) ? raw : {};
  const rawWorkers = Array.isArray(out.workers)
    ? out.workers
    : Array.isArray(out.results)
      ? out.results
      : Array.isArray(out.tasks)
        ? out.tasks
        : [];
  const firstWorker = isPlainObject(rawWorkers[0]) ? rawWorkers[0] : {};
  const totalWorkers = Math.max(
    0,
    Math.round(numberOr(out.totalWorkers, numberOr(out.workerCount, rawWorkers.length || fallback.totalWorkers || 0))),
  );
  let deepseekCount = numberOr(out.deepseekCount, null);
  if (deepseekCount === null) {
    deepseekCount = rawWorkers.length
      ? rawWorkers.filter(
          (worker) =>
            worker?.modelFamily === 'deepseek' || String(worker?.targetModel ?? '').includes('deepseek'),
        ).length
      : numberOr(fallback.deepseekCount, 0);
  }
  const emberCount = numberOr(out.emberCount, numberOr(fallback.emberCount, Math.max(0, totalWorkers - deepseekCount)));
  const usdSaved = numberOr(out.usdSaved ?? out.savedUsd ?? firstWorker.usdSaved, 0);
  const offloadedPct = numberOr(
    out.offloadedPct ?? out.quotaSavedPct,
    totalWorkers > 0 && deepseekCount + emberCount >= totalWorkers ? 100 : 0,
  );
  const durationMs = numberOr(out.durationMs ?? firstWorker.durationMs, elapsedMs);
  const status =
    (typeof out.status === 'string' && out.status) ||
    (typeof firstWorker.status === 'string' && firstWorker.status) ||
    'done';
  const perWorkerCap = rawWorkers.length <= 2 ? 1200 : rawWorkers.length <= 4 ? 700 : 450;
  const workers = rawWorkers
    .filter((worker) => isPlainObject(worker))
    .slice(0, 8)
    .map((worker) => ({
      workerId: worker.workerId ?? null,
      taskId: worker.taskId ?? null,
      title: clipOneLine(worker.taskTitle || worker.title || '', 80),
      modelFamily:
        worker.modelFamily ||
        (String(worker.targetModel ?? '').includes('deepseek') ? 'deepseek' : 'ember'),
      status: typeof worker.status === 'string' && worker.status ? worker.status : 'done',
      summary: clipScrubbedLine(worker.summary || worker.text || worker.error || '', perWorkerCap),
      ...(worker.retriedFrom ? { retriedFrom: worker.retriedFrom } : {}),
      ...(worker.adaptiveNote ? { adaptiveNote: clipOneLine(worker.adaptiveNote, 160) } : {}),
      ...(worker.escalateToAntigravity ? { escalateToAntigravity: true } : {}),
      ...(worker.usage ? { usage: worker.usage } : {}),
      ...(isPlainObject(worker.verification)
        ? {
            verification: {
              ok: Boolean(worker.verification.ok),
              changedFiles: Array.isArray(worker.verification.changedFiles)
                ? worker.verification.changedFiles.slice(0, 12)
                : [],
              ...(worker.verification.diffStat
                ? { diffStat: clipOneLine(worker.verification.diffStat, 180) }
                : {}),
              ...(worker.verification.stallDetected ? { stallDetected: true } : {}),
              ...(Array.isArray(worker.verification.syntaxErrors) && worker.verification.syntaxErrors.length
                ? { syntaxErrors: worker.verification.syntaxErrors.slice(0, 4) }
                : {}),
              ...(Array.isArray(worker.verification.violations) && worker.verification.violations.length
                ? { violations: worker.verification.violations.slice(0, 4) }
                : {}),
              ...(worker.verification.selfHealed ? { selfHealed: true } : {}),
              ...(worker.verification.specConflict ? { specConflict: worker.verification.specConflict } : {}),
              ...(worker.verification.testResult
                ? {
                    testResult: {
                      ok: Boolean(worker.verification.testResult.ok),
                      exitCode: worker.verification.testResult.exitCode,
                      ...(!worker.verification.testResult.ok && worker.verification.testResult.output
                        ? { output: clipScrubbedLine(worker.verification.testResult.output, 280) }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
    }));
  const singleWorkerReply =
    totalWorkers === 1 && typeof firstWorker.summary === 'string' && firstWorker.summary.trim()
      ? firstWorker.summary.trim()
      : null;
  const summary =
    singleWorkerReply ||
    out.summary ||
    firstWorker.summary ||
    out.text ||
    `Swarm ${out.swarmId ?? fallback.swarmId ?? ''} completed ${totalWorkers} worker${totalWorkers === 1 ? '' : 's'}`.trim();
  return {
    swarmId: typeof out.swarmId === 'string' && out.swarmId ? out.swarmId : fallback.swarmId ?? null,
    status,
    summary: String(summary),
    workers,
    durationMs: Math.max(0, Math.round(numberOr(durationMs, 0))),
    usdSaved: numberOr(usdSaved, 0),
    ...(out.usage ? { usage: out.usage } : firstWorker.usage ? { usage: firstWorker.usage } : {}),
    totalWorkers,
    deepseekCount: Math.max(0, Math.round(deepseekCount)),
    emberCount: Math.max(0, Math.round(emberCount)),
    offloadedPct: numberOr(offloadedPct, 0),
  };
}

async function runWithSwarmRunner({ args, context, projectId, prompt, tasks, maxConcurrency, mirror }) {
  const { home, now, projectManager, memoryRepo } = getContextServices(context);
  const scopeRouter = getScopeRouter(context);
  const host = context?.host ?? (await getWarmHost(home));
  const baseSseHub = context?.sseHub ?? createSseHub({ heartbeatMs: 0, now: () => toDate(now()) });
  const url = mirror ? resolveIngestUrl(args) : null;
  const pending = new Set();
  const broadcast = (type, data) => {
    if (typeof type !== 'string' || !type) return;
    if (typeof context?.broadcast === 'function') {
      try {
        context.broadcast(type, data);
      } catch {
        // user callback failures never break a swarm
      }
    }
    if (url) {
      const pendingMirror = postIngest(url, { type, data }).catch(() => false);
      pending.add(pendingMirror);
      pendingMirror.finally(() => pending.delete(pendingMirror));
    }
  };
  // SwarmRunner prefers sseHub.broadcast over the broadcast option, so wrap the
  // hub to keep the original hub notified and mirror every emitted event.
  const sseHub = {
    broadcast(type, data, options) {
      if (baseSseHub && typeof baseSseHub.broadcast === 'function') {
        try {
          baseSseHub.broadcast(type, data, options);
        } catch {
          // sse hub failures never break a swarm
        }
      }
      broadcast(type, data);
    },
  };
  const runnerOptions = {
    host,
    scopeRouter,
    sseHub,
    projectManager,
    memoryRepo,
    maxConcurrency,
    now,
    broadcast,
  };
  try {
    let runner;
    if (context?.swarmRunner && typeof context.swarmRunner.runSwarm === 'function') {
      runner = context.swarmRunner;
    } else {
      const module = await import('../swarm/swarm_runner.js');
      const factory =
        typeof context?.createSwarmRunner === 'function' ? context.createSwarmRunner : module.createSwarmRunner;
      if (typeof factory === 'function') runner = factory(runnerOptions);
      else if (typeof module.SwarmRunner === 'function') runner = new module.SwarmRunner(runnerOptions);
      else throw new Error('SwarmRunner export not found');
    }
    if (!runner || typeof runner.runSwarm !== 'function') {
      throw new Error('Swarm runner does not expose runSwarm');
    }
    const startMs = Date.now();
    const result = await runner.runSwarm({
      projectId,
      prompt,
      tasks,
      maxConcurrency,
      ...(args.isolatedWorktrees !== undefined ? { isolatedWorktrees: Boolean(args.isolatedWorktrees) } : {}),
    });
    const elapsedMs = Date.now() - startMs;
    await settlePendingMirrors(pending);
    return { result, elapsedMs };
  } finally {
    await settlePendingMirrors(pending).catch(() => {});
  }
}

function resolveReasoningVariant(raw, family) {
  if (typeof raw === 'string' && /^(?:low|medium|high|max)$/i.test(raw.trim())) {
    return raw.trim().toLowerCase();
  }
  if (family === 'deepseek') return DEFAULT_DEEPSEEK_REASONING;
  return null;
}

function pruneStoredJobs() {
  if (ACTIVE_JOBS.size <= MAX_STORED_JOBS) return;
  for (const [id, job] of ACTIVE_JOBS.entries()) {
    if (job.status !== 'running') {
      ACTIVE_JOBS.delete(id);
      if (ACTIVE_JOBS.size <= MAX_STORED_JOBS) break;
    }
  }
}

async function runWithAsyncSoftDeadline({ tool, args, meta = {}, runFn }) {
  const background = args?.background === true;
  const rawWait = Number(args?.waitTimeoutMs);
  const waitTimeoutMs = Number.isFinite(rawWait)
    ? Math.max(1000, Math.min(MAX_SYNC_WAIT_MS, Math.floor(rawWait)))
    : DEFAULT_SYNC_WAIT_MS;

  const jobId = `job_${crypto.randomUUID().slice(0, 12)}`;
  const startedAtMs = Date.now();
  const job = {
    jobId,
    tool,
    meta,
    status: 'running',
    startedAtMs,
    finishedAtMs: null,
    result: null,
    promise: null,
  };

  job.promise = Promise.resolve()
    .then(() => runFn())
    .then((result) => {
      job.status = result?.ok === false ? 'error' : 'done';
      job.finishedAtMs = Date.now();
      job.result = result;
      return result;
    })
    .catch((err) => {
      const failed = { ok: false, error: clipScrubbedLine(err?.message || String(err), 200) };
      job.status = 'error';
      job.finishedAtMs = Date.now();
      job.result = failed;
      return failed;
    });

  ACTIVE_JOBS.set(jobId, job);
  pruneStoredJobs();

  if (background) {
    return {
      ok: true,
      tool,
      mode: 'executed',
      status: 'running',
      jobId,
      elapsedMs: Date.now() - startedAtMs,
      ...meta,
      message: `Job started in background; call hierarchy_job_status({ jobId: "${jobId}" }) to collect result.`,
    };
  }

  let timer = null;
  const timedOutToken = Symbol('soft_deadline');
  try {
    const outcome = await Promise.race([
      job.promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(timedOutToken), waitTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    if (outcome === timedOutToken) {
      return {
        ok: true,
        tool,
        mode: 'executed',
        status: 'running',
        jobId,
        elapsedMs: Date.now() - startedAtMs,
        ...meta,
        message: `Still running past ${Math.round(waitTimeoutMs / 1000)}s soft deadline (worker NOT aborted). Call hierarchy_job_status({ jobId: "${jobId}", waitSeconds: 120 }) to collect result.`,
      };
    }
    return outcome;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function toolJobStatus(args) {
  const jobId = readOptionalString(args, 'jobId');
  if (!jobId) {
    const jobs = [...ACTIVE_JOBS.values()].slice(-15).map((j) => ({
      jobId: j.jobId,
      tool: j.tool,
      status: j.status,
      elapsedMs: (j.finishedAtMs ?? Date.now()) - j.startedAtMs,
    }));
    return { ok: true, jobs };
  }
  const job = ACTIVE_JOBS.get(jobId);
  if (!job) {
    return { ok: false, error: `Unknown jobId: ${jobId}` };
  }
  if (job.status !== 'running' && job.result) {
    return { ...job.result, jobId };
  }
  const rawWaitSec = args.waitSeconds === undefined || args.waitSeconds === null ? 30 : Number(args.waitSeconds);
  const waitMs = Number.isFinite(rawWaitSec) ? Math.max(0, Math.min(140, rawWaitSec)) * 1000 : 30000;
  if (waitMs > 0 && job.promise) {
    let timer = null;
    const token = Symbol('poll_wait');
    try {
      const outcome = await Promise.race([
        job.promise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(token), waitMs);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
      if (outcome !== token) {
        return { ...outcome, jobId };
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return {
    ok: true,
    jobId,
    tool: job.tool,
    status: job.status,
    elapsedMs: (job.finishedAtMs ?? Date.now()) - job.startedAtMs,
    ...job.meta,
    message: `Job ${jobId} is still running; call hierarchy_job_status again.`,
  };
}

async function toolLuauCheck(args, context) {
  if (!Array.isArray(args.files) || args.files.length === 0) {
    throw new Error('files must be a non-empty array of file paths');
  }
  const { home } = getContextServices(context);
  const res = checkLuauFiles(args.files, { home });
  return {
    ok: res.ok,
    checkedCount: res.checkedFiles.length,
    tools: res.tools,
    errors: res.errors.slice(0, 12),
  };
}

async function toolStudioPushLuau(args, context) {
  if (!Array.isArray(args.files) || args.files.length === 0) {
    throw new Error('files must be a non-empty array');
  }
  const { home } = getContextServices(context);
  const studioId = readOptionalString(args, 'studioId');
  return pushLuauFilesToStudio({
    files: args.files,
    studioId,
    skipVerify: args.skipVerify === true,
    home,
    rpcRunner: typeof context?.studioRpcRunner === 'function' ? context.studioRpcRunner : null,
  });
}

async function toolStudioCaptureClip(args, context) {
  const studioId = readOptionalString(args, 'studioId');
  return captureStudioClip({
    studioId,
    setupLuau: readOptionalString(args, 'setupLuau'),
    triggerLuau: readOptionalString(args, 'triggerLuau'),
    keyCode: readOptionalString(args, 'keyCode'),
    durationSec: args.durationSec,
    preWaitSec: args.preWaitSec,
    postWaitSec: args.postWaitSec,
    contactSheetFps: args.contactSheetFps,
    tileCols: args.tileCols,
    tileRows: args.tileRows,
    tileWidth: args.tileWidth,
    outDir: readOptionalString(args, 'outDir'),
    rpcRunner: typeof context?.studioRpcRunner === 'function' ? context.studioRpcRunner : null,
  });
}

async function executeSingleTask({ prompt, args, context, family, targetModel, color }) {
  try {
    const projectId = await resolveExecuteProjectId(args, context);
    const verifyCommand =
      typeof args.verifyCommand === 'string' && args.verifyCommand.trim() ? args.verifyCommand.trim() : null;
    const writeFiles = Array.isArray(args.writeFiles ?? args.write_files)
      ? (args.writeFiles ?? args.write_files).filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim())
      : [];
    const variant = resolveReasoningVariant(args.reasoningEffort ?? args.variant, family);
    const task = {
      title: clipOneLine(prompt, 60),
      prompt,
      modelFamily: family,
      targetModel,
      color,
      ...(writeFiles.length ? { writeFiles } : {}),
      ...(verifyCommand ? { verifyCommand } : {}),
      ...(variant ? { variant } : {}),
    };
    const run = await runWithSwarmRunner({
      args,
      context,
      projectId,
      prompt,
      tasks: [task],
      maxConcurrency: 1,
      mirror: args.mirror !== false,
    });
    const summary = extractRunSummary(
      run.result,
      {
        swarmId: null,
        totalWorkers: 1,
        deepseekCount: family === 'deepseek' ? 1 : 0,
        emberCount: family === 'ember' ? 1 : 0,
      },
      run.elapsedMs,
    );
    const primaryWorker = Array.isArray(summary.workers) ? summary.workers[0] : null;
    return {
      ok: true,
      status: summary.status,
      summary: clipScrubbedLine(summary.summary, 900),
      durationMs: summary.durationMs,
      usdSaved: summary.usdSaved,
      ...(primaryWorker?.retriedFrom ? { retriedFrom: primaryWorker.retriedFrom } : {}),
      ...(primaryWorker?.verification ? { verification: primaryWorker.verification } : {}),
    };
  } catch (error) {
    return { ok: false, error: clipScrubbedLine(error?.message || String(error), 180) };
  }
}

// ---------------------------------------------------------------------------
// Memory tools
// ---------------------------------------------------------------------------

async function resolveMemoryProject(args, context, { allowWrite = false } = {}) {
  const argProjectId = readOptionalString(args, 'projectId');
  const rawProjectPath = readOptionalString(args, 'projectPath') || readOptionalString(args, 'cwd');
  const services = getContextServices(context);
  const { projectManager, memoryRepo } = services;
  let projectId = argProjectId;
  let project = null;

  if (rawProjectPath) {
    project = await autoLinkWorkspacePath(rawProjectPath, projectManager);
    if (project?.id) projectId = project.id;
  } else if (projectId) {
    try {
      project = await projectManager.getProject(projectId);
    } catch {
      project = null;
    }
    memoryRepo.getProjectDir(projectId);
  } else {
    try {
      project = await projectManager.getActiveProject();
    } catch {
      project = null;
    }
    projectId = project?.id || 'default';
  }

  if (project?.path) memoryRepo.setProjectRoot(projectId, project.path);
  memoryRepo.initProject(projectId, {
    projectName: project?.name ?? null,
    projectRoot: project?.path ?? null,
  });
  return { ...services, projectId, project };
}

async function toolMemoryLookup(args, context) {
  const pathArg = readOptionalString(args, 'path');
  if (args.query !== undefined && args.query !== null && typeof args.query !== 'string') {
    throw new Error('query must be a string');
  }
  if (args.prompt !== undefined && args.prompt !== null && typeof args.prompt !== 'string') {
    throw new Error('prompt must be a string');
  }
  const query =
    (typeof args.query === 'string' && args.query.trim()) ||
    (typeof args.prompt === 'string' && args.prompt.trim()) ||
    'project overview';
  const { projectId, memoryRepo } = await resolveMemoryProject(args, context, { allowWrite: false });
  const retrieved = await memoryRepo.retrieveForTask(projectId, query, []);
  const rawMap = String(retrieved?.codebaseMap ?? '');
  const rawNotes = (Array.isArray(retrieved?.notes) ? retrieved.notes : [])
    .map((note) => ({
      path: String(note?.path ?? '').trim(),
      title: typeof note?.title === 'string' ? note.title.trim() : '',
      content: scrubSecrets(String(note?.content ?? '')),
    }))
    .filter((note) => Boolean(note.path));

  let fileInfo = null;
  if (pathArg) {
    const content = memoryRepo.readFile(projectId, pathArg);
    fileInfo = { path: pathArg, content: scrubSecrets(String(content ?? '')) };
  }

  const semanticCleanup =
    typeof memoryRepo.getSemanticCleanupStatus === 'function'
      ? memoryRepo.getSemanticCleanupStatus(projectId)
      : { recommended: false };

  let mapCap = 520;
  let excerptCap = 200;
  let fileCap = 360;
  let notes = rawNotes.slice(0, 3);

  const build = () => {
    const out = { ok: true, projectId };
    out.codebaseMap = truncateChars(scrubSecrets(rawMap), mapCap);
    out.notes = notes.map((note) => {
      const item = { path: note.path };
      if (note.title) item.title = truncateChars(note.title, 48);
      item.excerpt = clipOneLine(note.content, excerptCap);
      return item;
    });
    if (retrieved?.baseSha) out.baseSha = String(retrieved.baseSha);
    if (fileInfo) out.file = { path: fileInfo.path, content: truncateChars(fileInfo.content, fileCap) };
    if (semanticCleanup?.recommended) {
      out.semanticCleanupRecommended = true;
      out.semanticCleanupReasons = semanticCleanup.reasons;
      out.activeNoteCount = semanticCleanup.activeNoteCount;
      out.memoryDir = semanticCleanup.memoryDir;
    }
    return out;
  };

  let payload = build();
  for (let guard = 0; guard < 120 && serializedLength(payload) > MAX_TOOL_TEXT_CHARS - 24; guard += 1) {
    if (excerptCap > 140 && notes.length > 0) excerptCap -= 10;
    else if (mapCap > 360) mapCap -= 20;
    else if (fileInfo && fileCap > 180) fileCap -= 30;
    else if (notes.length > 2) notes = notes.slice(0, -1);
    else if (excerptCap > 80 && notes.length > 0) excerptCap -= 10;
    else if (mapCap > 160) mapCap -= 20;
    else if (fileInfo) fileInfo = null;
    else break;
    payload = build();
  }
  return payload;
}

async function toolMemoryRecord(args, context) {
  const text = requireNonEmptyString(args, 'text');
  const note = readOptionalString(args, 'note');
  if (args.pinned !== undefined && args.pinned !== null && typeof args.pinned !== 'boolean') {
    throw new Error('pinned must be a boolean');
  }
  let sourceLinks;
  if (args.sourceLinks !== undefined && args.sourceLinks !== null) {
    if (
      typeof args.sourceLinks !== 'string' &&
      !(Array.isArray(args.sourceLinks) && args.sourceLinks.every((item) => typeof item === 'string'))
    ) {
      throw new Error('sourceLinks must be a string or an array of strings');
    }
    sourceLinks = args.sourceLinks;
  }
  const { projectId, memoryRepo } = await resolveMemoryProject(args, context, { allowWrite: true });
  const entry = { text };
  if (note) entry.note = note;
  if (args.pinned === true) entry.pinned = true;
  if (sourceLinks !== undefined) entry.sourceLinks = sourceLinks;

  const result = await memoryRepo.recordLesson(projectId, entry);
  if (!result || result.ok !== true) {
    const reason = clipScrubbedLine(result?.reason || result?.error?.message || result?.error || 'Lesson rejected', 180);
    const out = { ok: false };
    if (result?.rejected) {
      out.rejected = true;
      if (result.ruleId) out.ruleId = String(result.ruleId);
    }
    if (result?.conflict) {
      out.conflict = true;
      if (result.expectedBaseSha) out.expectedBaseSha = String(result.expectedBaseSha);
      if (result.actualHeadSha) out.actualHeadSha = String(result.actualHeadSha);
    }
    out.reason = reason;
    out.error = reason;
    return out;
  }

  const out = {
    ok: true,
    projectId,
    file: result.file ?? null,
    note: result.note ?? note ?? 'lessons',
    lesson: clipScrubbedLine(result.lesson ?? '', 160),
  };
  if (result.commitSha) out.commitSha = String(result.commitSha);
  if (result.baseSha) out.baseSha = String(result.baseSha);
  if (result.merged) out.merged = true;
  if (result.duplicate) out.duplicate = true;
  if (result.rebasedFrom) out.rebasedFrom = String(result.rebasedFrom);
  return out;
}

async function toolMemoryDream(args, context) {
  if (args.trigger !== undefined && args.trigger !== null && typeof args.trigger !== 'string') {
    throw new Error('trigger must be a string');
  }
  if (
    args.markSemanticCleanupDone !== undefined &&
    args.markSemanticCleanupDone !== null &&
    typeof args.markSemanticCleanupDone !== 'boolean'
  ) {
    throw new Error('markSemanticCleanupDone must be a boolean');
  }
  const trigger = typeof args.trigger === 'string' && args.trigger.trim() ? args.trigger.trim() : 'mcp';
  const cleanupSummary = readOptionalString(args, 'summary');
  const { projectId, project, projectManager, memoryRepo, now } = await resolveMemoryProject(args, context, {
    allowWrite: true,
  });
  const dreamer =
    context?.dreamer && typeof context.dreamer.dream === 'function'
      ? context.dreamer
      : new Dreamer({ memoryRepo, projectManager, now });
  const startedMs = Date.now();
  const dream = await dreamer.dream(projectId, {
    trigger,
    projectRoot: project?.path ?? memoryRepo.getProjectRoot(projectId) ?? null,
  });
  let semanticCleanupMarked = false;
  if (args.markSemanticCleanupDone === true && typeof memoryRepo.markSemanticCleanupDone === 'function') {
    memoryRepo.markSemanticCleanupDone(projectId, {
      ...(cleanupSummary ? { summary: cleanupSummary } : {}),
    });
    semanticCleanupMarked = true;
  }
  const changes = isPlainObject(dream?.changes) ? dream.changes : {};
  const contradictions = Array.isArray(changes.contradictions)
    ? changes.contradictions.length
    : numberOr(changes.contradictions, 0);
  const semanticCleanup =
    typeof memoryRepo.getSemanticCleanupStatus === 'function'
      ? memoryRepo.getSemanticCleanupStatus(projectId, { contradictions })
      : { recommended: false };
  const files = (Array.isArray(dream?.files) ? dream.files : []).slice(0, 8).map((file) => String(file));
  const startedAt = Date.parse(dream?.startedAt);
  const finishedAt = Date.parse(dream?.finishedAt);
  const durationMs =
    Number.isFinite(startedAt) && Number.isFinite(finishedAt) && finishedAt >= startedAt
      ? finishedAt - startedAt
      : Date.now() - startedMs;
  return {
    ok: true,
    projectId,
    dreamId: dream?.id ?? null,
    commitSha: dream?.commitSha ?? null,
    summary: clipOneLine(dream?.summary || 'Dreaming complete', 200),
    changes: {
      merged: numberOr(changes.merged, 0),
      archived: numberOr(changes.archived, 0),
      mapUpdated: Boolean(changes.mapUpdated),
      mapPathsChecked: numberOr(changes.mapPathsChecked, 0),
      mapPathsFixed: numberOr(changes.mapPathsFixed, 0),
      contradictions,
    },
    ...(semanticCleanupMarked ? { semanticCleanupMarked: true } : {}),
    ...(semanticCleanup?.recommended
      ? {
          semanticCleanupRecommended: true,
          semanticCleanupReasons: semanticCleanup.reasons,
          activeNoteCount: semanticCleanup.activeNoteCount,
          memoryDir: semanticCleanup.memoryDir,
        }
      : { semanticCleanupRecommended: false }),
    files,
    durationMs: Math.max(0, Math.round(durationMs)),
  };
}

// ---------------------------------------------------------------------------
// Tool dispatcher
// ---------------------------------------------------------------------------

async function toolFlagSpecConflict(args, context) {
  const reason = clipScrubbedLine(requireNonEmptyString(args, 'reason'), 240);
  const conflictingFiles = Array.isArray(args.conflictingFiles)
    ? args.conflictingFiles
        .filter((f) => typeof f === 'string' && f.trim())
        .map((f) => f.trim())
        .slice(0, 12)
    : [];
  const evidence =
    typeof args.evidence === 'string' && args.evidence.trim()
      ? clipScrubbedLine(args.evidence, 240)
      : null;

  let projectId = readOptionalString(args, 'projectId');
  let logged = false;
  try {
    const resolved = await resolveMemoryProject(args, context, { allowWrite: true });
    projectId = resolved.projectId;
    const filesText = conflictingFiles.length ? ` (${conflictingFiles.join(', ')})` : '';
    const lessonText = `Spec conflict flagged${filesText}: ${reason}${evidence ? ` — ${evidence}` : ''}`;
    const recorded = await resolved.memoryRepo.recordLesson(projectId, {
      note: 'spec-conflicts',
      text: lessonText,
    });
    logged = Boolean(recorded && recorded.ok);
  } catch {
    // logging to memory is best-effort; still return the structured escalation
  }

  return {
    ok: true,
    kind: 'spec_conflict',
    projectId: projectId || 'default',
    reason,
    conflictingFiles,
    ...(evidence ? { evidence } : {}),
    logged,
    actionRequired: 'Escalate to Antigravity to resolve the spec/test contradiction without weakening tests.',
  };
}

async function toolSymbolRead(args, context) {
  const file = requireNonEmptyString(args, 'file');
  const symbol = readOptionalString(args, 'symbol');
  const { projectId, project, memoryRepo } = await resolveMemoryProject(args, context, { allowWrite: false });
  const projectRoot = project?.path ?? memoryRepo.getProjectRoot(projectId) ?? null;
  if (!projectRoot) {
    return { ok: false, error: `Project root not found for project: ${projectId}` };
  }
  const slice = readSymbolSlice({
    projectRoot,
    file,
    symbol,
    startLine: Number.isInteger(args.startLine) ? args.startLine : null,
    endLine: Number.isInteger(args.endLine) ? args.endLine : null,
    maxLines: Number.isInteger(args.maxLines) ? args.maxLines : 80,
  });
  return { ...slice, projectId };
}

export async function handleToolCall(name, inputArgs = {}, context = {}) {
  try {
    if (typeof name !== 'string' || !KNOWN_TOOLS.has(name)) {
      return enforceBudget({ ok: false, error: `Unknown tool: ${String(name)}` });
    }
    const args = inputArgs === undefined || inputArgs === null ? {} : inputArgs;
    if (!isPlainObject(args)) {
      return enforceBudget({ ok: false, error: 'Tool arguments must be an object' });
    }
    let result;
    switch (name) {
      case 'hierarchy_route_and_run':
        result = await toolRouteAndRun(name, args, context);
        break;
      case 'hierarchy_delegate_deepseek':
        result = await toolDelegate(name, args, context, 'deepseek');
        break;
      case 'hierarchy_delegate_ember':
        result = await toolDelegate(name, args, context, 'ember');
        break;
      case 'hierarchy_run_swarm':
        result = await toolRunSwarm(args, context);
        break;
      case 'hierarchy_job_status':
        result = await toolJobStatus(args);
        break;
      case 'hierarchy_luau_check':
        result = await toolLuauCheck(args, context);
        break;
      case 'hierarchy_studio_push_luau':
        result = await toolStudioPushLuau(args, context);
        break;
      case 'hierarchy_studio_capture_clip':
        result = await toolStudioCaptureClip(args, context);
        break;
      case 'hierarchy_memory_lookup':
        result = await toolMemoryLookup(args, context);
        break;
      case 'hierarchy_memory_record':
        result = await toolMemoryRecord(args, context);
        break;
      case 'hierarchy_memory_dream':
        result = await toolMemoryDream(args, context);
        break;
      case 'hierarchy_flag_spec_conflict':
        result = await toolFlagSpecConflict(args, context);
        break;
      case 'hierarchy_symbol_read':
        result = await toolSymbolRead(args, context);
        break;
      default:
        result = { ok: false, error: `Unknown tool: ${name}` };
    }
    const budget =
      (name === 'hierarchy_run_swarm' && result?.mode === 'executed') ||
      name === 'hierarchy_symbol_read' ||
      name === 'hierarchy_job_status' ||
      name === 'hierarchy_luau_check' ||
      name === 'hierarchy_studio_push_luau' ||
      name === 'hierarchy_studio_capture_clip'
        ? MAX_SWARM_EXEC_TEXT_CHARS
        : MAX_TOOL_TEXT_CHARS;
    return enforceBudget(result, budget);
  } catch (error) {
    return enforceBudget({
      ok: false,
      error: clipScrubbedLine(error?.message || String(error) || 'Tool failed', 200),
    });
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0
// ---------------------------------------------------------------------------

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

function validId(id) {
  return id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

export async function handleJsonRpcMessage(message, context = {}) {
  if (Array.isArray(message)) {
    if (message.length === 0) return rpcError(null, -32600, 'Invalid Request');
    const responses = [];
    for (const item of message) {
      const response = await handleJsonRpcMessage(item, context);
      if (response !== null && response !== undefined) {
        if (Array.isArray(response)) responses.push(...response);
        else responses.push(response);
      }
    }
    return responses.length ? responses : null;
  }

  if (!isPlainObject(message)) return rpcError(null, -32600, 'Invalid Request');
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
  if (hasId && !validId(message.id)) return rpcError(null, -32600, 'Invalid Request');
  const id = hasId ? message.id : undefined;

  if (message.jsonrpc !== '2.0') return rpcError(hasId ? id : null, -32600, 'Invalid Request');
  if (typeof message.method !== 'string' || !message.method) {
    return rpcError(hasId ? id : null, -32600, 'Invalid Request');
  }

  // Notifications never receive a response.
  if (!hasId) return null;

  try {
    const params = message.params;
    switch (message.method) {
      case 'initialize': {
        const requested =
          isPlainObject(params) && typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
            ? params.protocolVersion.trim()
            : PROTOCOL_VERSION;
        return rpcResult(id, {
          protocolVersion: requested,
          capabilities: { tools: {}, prompts: {}, resources: {} },
          serverInfo: { ...SERVER_INFO },
          instructions: INSTRUCTIONS,
        });
      }
      case 'notifications/initialized':
        return rpcResult(id, {});
      case 'ping':
        return rpcResult(id, { ok: true });
      case 'tools/list':
        return rpcResult(id, { tools: structuredClone(TOOL_DEFINITIONS) });
      case 'prompts/list':
        return rpcResult(id, { prompts: structuredClone(MCP_PROMPTS) });
      case 'prompts/get': {
        if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name.trim()) {
          return rpcError(id, -32602, 'Invalid params: prompt name is required');
        }
        const promptArgs = isPlainObject(params.arguments) ? params.arguments : {};
        const rendered = renderMcpPrompt(params.name.trim(), promptArgs);
        if (!rendered) {
          return rpcError(id, -32602, `Unknown prompt: ${params.name}`);
        }
        return rpcResult(id, rendered);
      }
      case 'resources/list':
        return rpcResult(id, { resources: structuredClone(MCP_RESOURCES) });
      case 'resources/read': {
        if (!isPlainObject(params) || typeof params.uri !== 'string' || !params.uri.trim()) {
          return rpcError(id, -32602, 'Invalid params: resource uri is required');
        }
        const uri = params.uri.trim();
        if (uri === 'hierarchy://rules/delegation') {
          return rpcResult(id, {
            contents: [{ uri, mimeType: 'text/markdown', text: buildDelegationRuleMarkdown({ harness: 'universal' }) }],
          });
        }
        if (uri === 'hierarchy://memory/codebase-map' || uri === 'hierarchy://memory/lessons') {
          const targetFile = uri.endsWith('codebase-map') ? 'CODEBASE_MAP.md' : 'MEMORY.md';
          const { projectId, memoryRepo } = await resolveMemoryProject({}, context, { allowWrite: false });
          let text = '';
          try {
            text = scrubSecrets(String(memoryRepo.readFile(projectId, targetFile) ?? ''));
          } catch {
            text = `# ${targetFile}\n\n(Not generated yet — run hierarchy_memory_dream or link a project.)\n`;
          }
          return rpcResult(id, {
            contents: [{ uri, mimeType: 'text/markdown', text }],
          });
        }
        return rpcError(id, -32602, `Unknown resource uri: ${uri}`);
      }
      case 'tools/call': {
        if (!isPlainObject(params)) return rpcError(id, -32602, 'Invalid params: expected an object');
        if (typeof params.name !== 'string' || !params.name.trim()) {
          return rpcError(id, -32602, 'Invalid params: tool name is required');
        }
        const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
        if (!isPlainObject(args)) {
          return rpcError(id, -32602, 'Invalid params: arguments must be an object');
        }
        if (!KNOWN_TOOLS.has(params.name)) {
          return rpcError(id, -32602, `Unknown tool: ${params.name}`);
        }
        const payload = await handleToolCall(params.name, args, context);
        const text = JSON.stringify(payload);
        return rpcResult(id, {
          content: [{ type: 'text', text }],
          isError: Boolean(payload && payload.ok === false),
        });
      }
      default:
        return rpcError(id, -32601, `Method not found: ${message.method}`);
    }
  } catch (error) {
    return rpcError(id, -32603, `Internal error: ${clipScrubbedLine(error?.message || 'failure', 160)}`);
  }
}

// ---------------------------------------------------------------------------
// Stdio transport
// ---------------------------------------------------------------------------

function parseFramedHeader(buffer) {
  const headText = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
  return /^[A-Za-z][A-Za-z0-9-]*:\s*/.test(headText);
}

export function startStdioServer({ input = process.stdin, output = process.stdout, context = {}, exitOnClose = true } = {}) {
  let buffer = Buffer.alloc(0);
  let queue = Promise.resolve();
  let closed = false;

  const writeLine = (value) => {
    if (value === null || value === undefined || closed) return;
    try {
      output.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
    } catch {
      // stream gone; nothing else to do
    }
  };

  const enqueue = (task) => {
    queue = queue.then(task).catch(() => {});
  };

  const handleRawText = (text) => {
    enqueue(async () => {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        writeLine(rpcError(null, -32700, 'Parse error'));
        return;
      }
      const response = await handleJsonRpcMessage(parsed, context);
      writeLine(response);
    });
  };

  const consume = () => {
    while (buffer.length > 0) {
      if (buffer[0] === 0x0a || buffer[0] === 0x0d) {
        buffer = buffer.subarray(1);
        continue;
      }
      if (parseFramedHeader(buffer)) {
        let headEnd = buffer.indexOf('\r\n\r\n');
        let sepLen = 4;
        const altEnd = buffer.indexOf('\n\n');
        if (altEnd !== -1 && (headEnd === -1 || altEnd < headEnd)) {
          headEnd = altEnd;
          sepLen = 2;
        }
        if (headEnd === -1) {
          if (buffer.length > 64 * 1024) {
            buffer = Buffer.alloc(0);
            enqueue(async () => writeLine(rpcError(null, -32700, 'Parse error')));
          }
          return;
        }
        const headers = buffer.subarray(0, headEnd).toString('utf8');
        const match = /content-length\s*:\s*(\d+)/i.exec(headers);
        if (!match) {
          buffer = buffer.subarray(headEnd + sepLen);
          enqueue(async () => writeLine(rpcError(null, -32700, 'Parse error')));
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        const bodyStart = headEnd + sepLen;
        if (!Number.isFinite(length) || length < 0 || length > 16 * 1024 * 1024) {
          buffer = Buffer.alloc(0);
          enqueue(async () => writeLine(rpcError(null, -32700, 'Parse error')));
          return;
        }
        if (buffer.length < bodyStart + length) return;
        const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
        buffer = buffer.subarray(bodyStart + length);
        handleRawText(body);
        continue;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return;
      const line = buffer.subarray(0, newline).toString('utf8').replace(/\r$/, '');
      buffer = buffer.subarray(newline + 1);
      const trimmed = line.trim();
      if (!trimmed) continue;
      handleRawText(trimmed);
    }
  };

  const finish = () => {
    if (closed) return;
    // Flush any final unterminated line before closing.
    const trailing = buffer.toString('utf8').trim();
    buffer = Buffer.alloc(0);
    if (trailing) handleRawText(trailing);
    queue = queue
      .catch(() => {})
      .then(
        () =>
          new Promise((resolve) => {
            closed = true;
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              if (exitOnClose) {
                disposeWarmHosts().catch(() => {}).finally(() => process.exit(0));
              } else {
                resolve();
              }
            };
            try {
              output.write('', done);
            } catch {
              done();
            }
          }),
      );
  };

  return new Promise((resolve) => {
    let finished = false;
    const onData = (chunk) => {
      try {
        buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')]);
        consume();
      } catch {
        enqueue(async () => writeLine(rpcError(null, -32600, 'Invalid Request')));
      }
    };
    const onEnd = () => {
      if (finished) return;
      finished = true;
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      try {
        input.pause();
      } catch {
        // ignore
      }
      finish();
      queue.finally(() => resolve());
    };
    const onError = () => onEnd();
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
    if (typeof input.resume === 'function') input.resume();
  });
}

export function main(options) {
  return startStdioServer(options);
}

const isDirectRun = (() => {
  try {
    if (!process.argv[1]) return false;
    const argvPath = path.resolve(process.argv[1]);
    const selfPath = fileURLToPath(import.meta.url);
    if (argvPath === selfPath) return true;
    return fs.realpathSync(argvPath) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main();
}
