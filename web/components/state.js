// Canonical vocabulary mirrored from server/contracts.js (browser cannot
// import the server module). Keep strings exact.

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

export const TERMINAL_RUN_STATES = Object.freeze([
  RUN_STATES.IDLE,
  RUN_STATES.DONE,
  RUN_STATES.ERROR,
]);

export function isTerminalRunState(state) {
  return TERMINAL_RUN_STATES.includes(state);
}

export const SSE_EVENTS = Object.freeze([
  'hello',
  'run.started',
  'run.route',
  'run.state',
  'run.delta',
  'run.timeline',
  'run.clarify',
  'run.escalation',
  'run.done',
  'run.stopped',
  'run.error',
  'chat.updated',
  'memory.updated',
  'dream.done',
  'telemetry.updated',
  'heartbeat',
  'swarm.started',
  'swarm.worker.spawned',
  'swarm.worker.updated',
  'swarm.worker.done',
  'swarm.checklist.updated',
  'swarm.done',
]);

export const STATE_LABELS = Object.freeze({
  idle: 'Idle',
  routing: 'Routing locally',
  clarifying: 'Clarifying',
  thinking: 'Thinking',
  reading_files: 'Reading files',
  editing_files: 'Editing files',
  running_command: 'Running command',
  testing: 'Testing',
  dreaming: 'Dreaming',
  awaiting_escalation: 'Waiting for approval',
  done: 'Done',
  error: 'Error',
});

export const FALLBACK_COMMANDS = Object.freeze([
  { name: '/goal', usage: '/goal <goal>', description: 'Set the active chat goal', expectsArg: true },
  { name: '/plan', usage: '/plan <request>', description: 'Run a planning-first pass for the request', expectsArg: true },
  { name: '/dream', usage: '/dream', description: 'Run the memory Dreaming consolidator now', expectsArg: false },
  { name: '/memory', usage: '/memory [path|query]', description: 'Inspect memory and the codebase atlas', expectsArg: false },
  { name: '/route', usage: '/route <auto|ember|deepseek|oracle>', description: 'Set the routing override for this chat', expectsArg: true },
  { name: '/diff', usage: '/diff', description: 'Show the latest run diff', expectsArg: false },
  { name: '/stop', usage: '/stop', description: 'Stop the active run', expectsArg: false },
  { name: '/cost', usage: '/cost', description: 'Show quota and routing telemetry', expectsArg: false },
  { name: '/project', usage: '/project [list|switch <id>|link <path>|create <name> [path]]', description: 'Inspect or switch projects', expectsArg: false },
]);

export const MODEL_LABELS = Object.freeze({
  'opencode-go/muse-ember-1.1': 'Ember 1.1',
  'opencode-go/deepseek-v4.1-flash-1214': 'DeepSeek V4.1',
  'antigravity/helium-high': 'Antigravity Guard',
  'antigravity/gemini-4-neon': 'Antigravity Guard',
});

export const AUDIO_MUTED_STORAGE_KEY = 'hierarchy_audio_muted';

function readStoredAudioMuted() {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage.getItem(AUDIO_MUTED_STORAGE_KEY) === 'true';
    }
  } catch {
    // Ignore storage access errors in restricted webviews.
  }
  return false;
}

export function modelLabelForRoute(route) {
  if (!route || typeof route !== 'object') return '';
  const model = String(route.targetModel || '');
  if (route.tier === 'tier2' || model.startsWith('antigravity/')) {
    return 'Antigravity Guard';
  }
  if (MODEL_LABELS[model]) return MODEL_LABELS[model];
  if (route.tier === 'tier1a') return 'Ember 1.1';
  if (route.tier === 'tier1b') return 'DeepSeek V4.1';
  return model || 'Route';
}

export function escalationTargetLabel(targetModel) {
  const model = String(targetModel || '');
  if (model.includes('gemini')) return 'Gemini 4 Neon';
  if (model.includes('helium')) return 'Helium High';
  if (model.startsWith('antigravity/')) return 'Antigravity Guard';
  return model || 'Antigravity Guard';
}

export function createAppState() {
  return {
    projects: [],
    activeProjectId: null,
    activeProject: null,
    activeChatId: null,
    chatOverride: 'auto',
    commands: FALLBACK_COMMANDS.map((c) => ({ ...c })),
    attachments: [],
    submitting: false,
    activeRunId: null,
    activityState: RUN_STATES.IDLE,
    telemetry: null,
    routePreview: null,
    selectedCommandIndex: 0,
    commandMenuOpen: false,
    submittedRunIds: new Set(),
    swarmMode: true,
    activeSwarmId: null,
    swarmWorkers: new Map(),
    swarmChecklist: [],
    gitStatus: { branch: null, dirtyCount: 0, isGitRepo: false },
    audioMuted: readStoredAudioMuted(),
  };
}

export function attachmentKindFor(name, mime) {
  const type = String(mime || '').toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  if (type === 'application/pdf' || type.endsWith('+pdf')) return 'pdf';
  const ext = String(name || '').split('.').pop().toLowerCase();
  const byExt = {
    png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image',
    mp4: 'video', mov: 'video', webm: 'video',
    pdf: 'pdf',
    mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio',
  };
  return byExt[ext] || 'file';
}

export function wikiTargetToPath(target) {
  const clean = String(target ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return '';
  const last = clean.split('/').pop() || '';
  return last.includes('.') ? clean : `${clean}.md`;
}

export function extractWikiLinks(text) {
  const links = [];
  const seen = new Set();
  for (const match of String(text ?? '').matchAll(/\[\[([^\]]+)\]\]/g)) {
    const target = match[1].trim();
    if (target && !seen.has(target)) {
      seen.add(target);
      links.push(target);
    }
  }
  return links;
}
