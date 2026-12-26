// Hierarchy Monitor Client — Ultra-light Matte Carbon MCP Monitor.
// Connects SSE worker events to the pure SVG/CSS node graph, unified Settings
// modal (Harnesses | MCPs & Bridge | Engine & Data), Live/Diffs/Usage inspector,
// Dark/Light theme toggle, and Mina Memory & Auto-Dream inspector.

import { apiGet, apiPost, errorMessage } from '/components/api.js';
import {
  AUDIO_MUTED_STORAGE_KEY,
  RUN_STATES,
  STATE_LABELS,
  createAppState,
} from '/components/state.js';
import { initMonitorGraph } from '/components/monitor_graph.js';
import { initHudPanel } from '/components/hud_panel.js';
import { initUsagePanel } from '/components/usage_panel.js';
import { initSettingsModal } from '/components/settings_modal.js';
import { initProjectSwitcher, populateProjects, refreshGitStatus } from '/components/project_switcher.js';
import { initSSE } from '/components/sse_client.js';

const THEME_STORAGE_KEY = 'hierarchy.theme';
const DETAILED_STATS_KEY = 'hierarchy.showDetailedStats';

function slot(name) {
  return document.querySelector(`[data-slot="${name}"]`);
}

function readStoredTheme() {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    if (v === 'light' || v === 'dark') return v;
  } catch {
    // ignore storage errors
  }
  return 'dark';
}

function readStoredDetailedStats() {
  try {
    const v = localStorage.getItem(DETAILED_STATS_KEY);
    if (v === 'false') return false;
  } catch {
    // ignore storage errors
  }
  return true; // Default ON
}

let audioCtx = null;
function ensureAudioCtx() {
  if (audioCtx) return audioCtx;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  try {
    audioCtx = new Ctor();
  } catch {
    return null;
  }
  return audioCtx;
}

function playTone(kind, muted) {
  if (muted) return;
  const c = ensureAudioCtx();
  if (!c) return;
  if (c.state === 'suspended') c.resume().catch(() => {});
  const now = c.currentTime;
  const osc = c.createOscillator();
  const gain = c.createGain();
  const freqMap = { spawn: 523, done: 659, memory: 440, error: 220 };
  osc.type = kind === 'error' ? 'triangle' : 'sine';
  osc.frequency.setValueAtTime(freqMap[kind] || 494, now);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.04, now + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);
  osc.connect(gain);
  gain.connect(c.destination);
  osc.start(now);
  osc.stop(now + 0.26);
}

const state = createAppState();
state.showDetailedStats = readStoredDetailedStats();

let hud = null;
let usagePanel = null;
let settingsModal = null;

function setTheme(nextTheme) {
  const theme = nextTheme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // ignore
  }
  const btn = slot('theme-toggle');
  if (btn) {
    btn.textContent = theme === 'dark' ? '☾' : '☀';
    btn.title = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    btn.setAttribute('aria-label', btn.title);
  }
  settingsModal?.syncPreferences?.();
}

function setShowDetailedStats(enabled) {
  const next = Boolean(enabled);
  state.showDetailedStats = next;
  try {
    localStorage.setItem(DETAILED_STATS_KEY, String(next));
  } catch {
    // ignore
  }
  hud?.setShowDetailedStats(next);
  settingsModal?.syncPreferences?.();
}

function setAudioEnabled(enabled) {
  state.audioMuted = !enabled;
  try {
    localStorage.setItem(AUDIO_MUTED_STORAGE_KEY, String(state.audioMuted));
  } catch {
    // ignore
  }
  settingsModal?.syncPreferences?.();
}

const ctx = {
  state,
  showNotice,
  showError,
  clearError,
  setActivityState,
  setTheme,
  setShowDetailedStats,
  setAudioEnabled,
  playSound: (kind) => playTone(kind, state.audioMuted),
  refreshGitStatus: () => refreshGitStatus(ctx),
  reloadBootstrap: () => reloadBootstrap(),
  onUsageTabOpened: () => {
    void usagePanel?.refresh();
  },
  onConnectionsChanged: () => {
    void refreshMcpWarning();
  },
  onProjectSwitched,
  onProjectsImported: async (res) => {
    if (Array.isArray(res?.projects)) {
      state.projects = res.projects;
      populateProjects(res.projects, res.activeProjectId || state.activeProjectId);
    }
    await Promise.allSettled([refreshTelemetry(), refreshGitStatus(ctx)]);
  },
};

let noticeTimer = null;
function showNotice(text) {
  const el = slot('notice');
  if (!el) return;
  el.textContent = String(text || '');
  el.hidden = !text;
  if (noticeTimer) clearTimeout(noticeTimer);
  if (text) {
    noticeTimer = setTimeout(() => {
      el.hidden = true;
    }, 3600);
  }
}

function showError(text) {
  const banner = slot('error-banner');
  const msg = slot('error-text');
  if (msg) msg.textContent = String(text || 'An error occurred.');
  if (banner) banner.hidden = false;
  updateStatusPill('error', 'Error');
}

function clearError() {
  const banner = slot('error-banner');
  if (banner) banner.hidden = true;
  syncStatusPillFromWorkers();
}

function updateStatusPill(status, label) {
  const pill = slot('status-pill');
  const text = slot('status-pill-text');
  if (pill) pill.dataset.status = status;
  if (text) text.textContent = label;
}

const activeWorkerMap = new Map();
const workerDismissTimers = new Map(); // id -> timeout
let mcpWarningVisible = false;

function clearWorkerDismissTimer(id) {
  const t = workerDismissTimers.get(id);
  if (t) {
    clearTimeout(t);
    workerDismissTimers.delete(id);
  }
}

function scheduleWorkerDismiss(id) {
  clearWorkerDismissTimer(id);
  const delayTimer = setTimeout(() => {
    const current = activeWorkerMap.get(id);
    if (!current || current.status === 'running') {
      workerDismissTimers.delete(id);
      return;
    }
    const itemEl = document.querySelector(`[data-slot="checklist-list"] [data-item-id="${CSS.escape(id)}"]`);
    if (itemEl) itemEl.classList.add('is-fading');
    const fadeTimer = setTimeout(() => {
      workerDismissTimers.delete(id);
      const w = activeWorkerMap.get(id);
      if (!w || w.status === 'running') return;
      activeWorkerMap.delete(id);
      hud?.setChecklist([...activeWorkerMap.values()]);
      syncWorkerCounts();
    }, 600);
    workerDismissTimers.set(id, fadeTimer);
  }, 10_000);
  workerDismissTimers.set(id, delayTimer);
}

function syncWorkerCounts() {
  let deepseek = 0;
  let ember = 0;
  for (const w of activeWorkerMap.values()) {
    if (w.status === 'running') {
      if (w.color === 'blue') deepseek += 1;
      else ember += 1;
    }
  }
  hud?.updateSwarmCounts({ deepseek, ember, total: deepseek + ember });
  syncStatusPillFromWorkers();
}

function syncStatusPillFromWorkers() {
  const running = [...activeWorkerMap.values()].filter((w) => w.status === 'running').length;
  const errBanner = slot('error-banner');
  if (errBanner && !errBanner.hidden) {
    updateStatusPill('error', 'Error');
    return;
  }
  if (running > 0) {
    updateStatusPill('running', `Running (${running})`);
  } else if (mcpWarningVisible) {
    updateStatusPill('warning', 'MCP Offline');
  } else {
    updateStatusPill('idle', 'Idle');
  }
}

function setActivityState(nextState) {
  const normalized = STATE_LABELS[nextState] ? nextState : RUN_STATES.IDLE;
  state.activityState = normalized;
  document.body.dataset.state = normalized;
  const stage = slot('monitor-stage');
  if (stage) stage.dataset.state = normalized;
  graph.setAntigravityState(normalized);
  syncStatusPillFromWorkers();
}

async function restartServer() {
  const nativeHandler = window.webkit?.messageHandlers?.hierarchyApp;
  if (nativeHandler && typeof nativeHandler.postMessage === 'function') {
    showNotice('Restarting Hierarchy server…');
    nativeHandler.postMessage('restartServer');
    return;
  }
  showNotice('Reconnecting to Hierarchy server…');
  try {
    await apiGet('/api/v1/health');
    clearError();
    await Promise.allSettled([refreshTelemetry(), refreshMcpWarning(), refreshGitStatus(ctx)]);
    showNotice('Server is healthy and reconnected.');
  } catch (err) {
    showError(errorMessage(err, 'Server unreachable — restart Hierarchy.app or the Node process.'));
  }
}
ctx.restartServer = restartServer;

// Initialize lightweight SVG/CSS monitor graph + panels
const graph = initMonitorGraph(slot('monitor-graph'), {
  onMinaClick: () => hud?.openMemoryModal(),
});
ctx.canvas = graph;
hud = initHudPanel(ctx);
usagePanel = initUsagePanel(slot('usage-content'));
settingsModal = initSettingsModal(ctx);
initProjectSwitcher(ctx);
setTheme(readStoredTheme());

// Topbar actions
slot('error-dismiss')?.addEventListener('click', clearError);
slot('mcp-warning-action')?.addEventListener('click', () => settingsModal.open('harnesses'));
slot('theme-toggle')?.addEventListener('click', () => {
  const cur = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  setTheme(cur === 'dark' ? 'light' : 'dark');
});

slot('stop-button')?.addEventListener('click', async (e) => {
  try {
    if (e.shiftKey) {
      await apiPost('/api/v1/kill', {});
      showNotice('Emergency kill sent.');
    } else {
      await apiPost('/api/v1/swarm/stop', {});
      showNotice('Stop signal sent to active swarm.');
    }
    for (const t of workerDismissTimers.values()) clearTimeout(t);
    workerDismissTimers.clear();
    activeWorkerMap.clear();
    graph.clearWorkers();
    hud?.setChecklist([]);
    syncWorkerCounts();
    setActivityState(RUN_STATES.IDLE);
  } catch (err) {
    showError(errorMessage(err, 'Could not stop active swarm.'));
  }
});

// Battery optimization: pause all CSS animations when window/tab is hidden
document.addEventListener('visibilitychange', () => {
  document.body.classList.toggle('is-hidden-tab', document.hidden);
});

function renderConnectionsStrip(harnesses) {
  const strip = slot('connections-strip');
  if (!strip || !Array.isArray(harnesses)) return;

  // Merge duplicate Antigravity + MCP Bridge rows into one clear Antigravity card
  const bridge = harnesses.find((h) => h.id === 'bridge');
  const cards = harnesses
    .filter((h) => h.id !== 'bridge')
    .map((h) => {
      if (h.id === 'antigravity' && bridge) {
        if (bridge.status === 'stale') {
          return { ...h, status: 'stale', detail: bridge.detail || 'Bridge stale — reload' };
        }
        if (bridge.status === 'connected') {
          return { ...h, status: 'connected', detail: bridge.detail || h.detail };
        }
      }
      return h;
    });

  const frag = document.createDocumentFragment();
  for (const h of cards) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `conn-card is-${h.status || 'missing'}`;
    btn.title = h.hint ? `${h.label}: ${h.detail}` : `${h.label}: ${h.detail}`;
    btn.addEventListener('click', () => settingsModal.open('harnesses'));

    const head = document.createElement('div');
    head.className = 'conn-card-head';
    const dot = document.createElement('span');
    dot.className = `conn-dot is-${h.status || 'missing'}`;
    const name = document.createElement('span');
    name.className = 'conn-card-name';
    name.textContent = h.label;
    head.append(dot, name);

    const detail = document.createElement('div');
    detail.className = 'conn-card-detail';
    detail.textContent = h.detail || h.status;

    btn.append(head, detail);
    frag.append(btn);
  }
  strip.replaceChildren(frag);
}

async function refreshMcpWarning() {
  const banner = slot('mcp-warning-banner');
  const txt = slot('mcp-warning-text');
  try {
    const diag = await apiGet('/api/v1/setup/diagnostics');
    if (Array.isArray(diag?.harnesses)) {
      renderConnectionsStrip(diag.harnesses);
    }
    const notInstalled = !diag?.antigravity?.installed;
    const stale = Boolean(diag?.bridge?.running && diag?.bridge?.stale);
    if (notInstalled) {
      mcpWarningVisible = true;
      if (txt) txt.textContent = 'MCP not connected — Hierarchy is not configured in Antigravity yet.';
      if (banner) banner.hidden = false;
    } else if (stale) {
      mcpWarningVisible = true;
      if (txt) txt.textContent = 'MCP bridge is running stale code — restart bridge in Settings.';
      if (banner) banner.hidden = false;
    } else {
      mcpWarningVisible = false;
      if (banner) banner.hidden = true;
    }
    syncStatusPillFromWorkers();
  } catch {
    mcpWarningVisible = true;
    if (txt) txt.textContent = 'MCP status unavailable — check local Hierarchy server.';
    if (banner) banner.hidden = false;
    syncStatusPillFromWorkers();
  }
}

async function refreshTelemetry() {
  try {
    const res = await apiGet('/api/v1/telemetry');
    if (res?.telemetry) {
      hud.updateTelemetry(res.telemetry);
      const panelUsage = slot('panel-usage');
      if (panelUsage && !panelUsage.hidden) {
        usagePanel.render(res.telemetry);
      }
    }
  } catch {
    // ignore transient poll failures
  }
}

async function onProjectSwitched(project) {
  if (!project) return;
  state.activeProjectId = project.id;
  state.activeProject = project;
  hud.resetForProject();
  for (const t of workerDismissTimers.values()) clearTimeout(t);
  workerDismissTimers.clear();
  activeWorkerMap.clear();
  graph.clearWorkers();
  syncWorkerCounts();
  await Promise.allSettled([
    refreshGitStatus(ctx),
    hud.refreshMemory({ preserveSelection: false }),
    refreshTelemetry(),
  ]);
}

async function reloadBootstrap() {
  try {
    const bootData = await apiGet('/api/v1/bootstrap');
    const prevId = state.activeProjectId;
    state.projects = Array.isArray(bootData.projects) ? bootData.projects : [];
    state.activeProjectId = bootData.activeProjectId || null;
    state.activeProject = bootData.activeProject || null;
    populateProjects(state.projects, state.activeProjectId);
    if (bootData.quota) hud.updateTelemetry(bootData.quota);
    if (bootData.autoDream) {
      graph.setMinaInfo('Local Git (0 LLM) · Auto-Dream ~5m · Antigravity cleanup');
    }
    if (prevId && state.activeProjectId && String(prevId) !== String(state.activeProjectId)) {
      await onProjectSwitched(state.activeProject);
    } else {
      await Promise.allSettled([
        refreshGitStatus(ctx),
        hud.refreshMemory({ preserveSelection: true }),
      ]);
    }
  } catch (err) {
    showError(errorMessage(err, 'Failed to refresh Hierarchy state.'));
  }
}

function handleSseEvent(type, payload = {}) {
  const data = payload?.data || payload || {};
  switch (type) {
    case 'telemetry.updated':
      if (data.telemetry) hud.updateTelemetry(data.telemetry);
      void refreshTelemetry();
      break;
    case 'swarm.started':
      clearError();
      setActivityState(RUN_STATES.RUNNING_COMMAND);
      hud.addTimelineEntry({
        id: data.swarmId,
        kind: 'swarm',
        title: 'Swarm started',
        summary: data.prompt ? String(data.prompt).slice(0, 100) : 'Delegating workers…',
      });
      break;
    case 'swarm.worker.spawned': {
      const id = String(data.workerId || data.taskId || `w_${Date.now()}`);
      clearWorkerDismissTimer(id);
      const color = data.color === 'red' || String(data.modelFamily || '').includes('ember') ? 'red' : 'blue';
      const title = String(data.taskTitle || data.title || 'Worker task');
      activeWorkerMap.set(id, { id, color, modelFamily: color === 'red' ? 'ember' : 'deepseek', status: 'running', title });
      graph.spawnWorker({ ...data, id, color, title, status: 'running' });
      hud?.setChecklist([...activeWorkerMap.values()]);
      syncWorkerCounts();
      setActivityState(RUN_STATES.RUNNING_COMMAND);
      playTone('spawn', state.audioMuted);
      break;
    }
    case 'swarm.worker.updated': {
      const id = String(data.workerId || data.taskId || '');
      if (id && activeWorkerMap.has(id)) {
        const w = activeWorkerMap.get(id);
        if (data.status) w.status = data.status;
        if (data.taskTitle || data.title) w.title = String(data.taskTitle || data.title);
        graph.updateWorker({ ...data, id });
        hud?.setChecklist([...activeWorkerMap.values()]);
        syncWorkerCounts();
      }
      break;
    }
    case 'swarm.worker.done': {
      const id = String(data.workerId || data.taskId || '');
      if (id) {
        const w = activeWorkerMap.get(id);
        if (w) w.status = data.status || 'done';
        graph.finishWorker({ ...data, id, status: data.status || 'done' });
        hud?.setChecklist([...activeWorkerMap.values()]);
        syncWorkerCounts();
        scheduleWorkerDismiss(id);
      }
      if (data.status === 'error') {
        showError(data.summary || 'Worker failed.');
        playTone('error', state.audioMuted);
      } else {
        playTone('done', state.audioMuted);
      }
      break;
    }
    case 'swarm.checklist.updated':
      if (Array.isArray(data.items)) hud.setChecklist(data.items);
      break;
    case 'swarm.done':
      for (const [id, w] of activeWorkerMap.entries()) {
        if (w.status === 'running') {
          w.status = data.status || 'done';
          graph.finishWorker({ id, status: w.status });
          scheduleWorkerDismiss(id);
        }
      }
      hud?.setChecklist([...activeWorkerMap.values()]);
      syncWorkerCounts();
      setActivityState(data.status === 'error' ? RUN_STATES.ERROR : RUN_STATES.DONE);
      if (data.diff) hud.setDiff(data.diff, data.summary || '', data.runId || null);
      void refreshTelemetry();
      break;
    case 'dream.done':
    case 'memory.updated':
      graph.pulseMina();
      playTone('memory', state.audioMuted);
      if (hud.isMemoryModalOpen()) {
        void hud.refreshMemory({ preserveSelection: true });
        void hud.refreshDreams();
      }
      break;
    default:
      break;
  }
}

async function hydrateActiveWorkers() {
  try {
    const active = await apiGet('/api/v1/swarm/active');
    if (Array.isArray(active?.workers) && active.workers.length) {
      for (const w of active.workers) {
        const id = String(w.workerId || w.taskId || '');
        if (!id) continue;
        const color = w.color === 'red' || String(w.modelFamily || '').includes('ember') ? 'red' : 'blue';
        activeWorkerMap.set(id, { id, color, status: w.status || 'running', title: w.taskTitle || w.title || 'Worker task' });
        graph.spawnWorker({ ...w, id, color, status: w.status || 'running' });
      }
      syncWorkerCounts();
    }
    if (Array.isArray(active?.checklist) && active.checklist.length) {
      hud?.setChecklist(active.checklist);
    }
  } catch {
    // ignore transient failures
  }
}

async function boot() {
  await reloadBootstrap();

  initSSE({
    onState(connState) {
      const dot = slot('connection-state');
      if (dot) {
        dot.dataset.state = connState;
        dot.title = `Server stream: ${connState}`;
      }
    },
    onEvent(envelope) {
      if (envelope?.type) handleSseEvent(envelope.type, envelope);
    },
  });

  // Clean up SSE event when swarm finishes / update connection dot on hello/heartbeat
  await Promise.allSettled([
    refreshTelemetry(),
    refreshMcpWarning(),
    hydrateActiveWorkers(),
  ]);

  // Light 15s check for harness/bridge status (pauses when hidden)
  setInterval(() => {
    if (!document.hidden) void refreshMcpWarning();
  }, 15000);
}

void boot();
