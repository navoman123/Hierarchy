// Lightweight 0%-Idle SVG/CSS Monitor Node Graph.
// Zero requestAnimationFrame loops, zero 2D canvas redraws.
// Animates SVG beam dashes ONLY while workers are actively running or Mina is dreaming.
// Security invariant: strictly createElement/createElementNS + textContent.

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, val] of Object.entries(attrs)) {
    node.setAttribute(key, String(val));
  }
  return node;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function resolveColor(input) {
  const c = String(input?.color || '').toLowerCase();
  const fam = String(input?.modelFamily || input?.family || '').toLowerCase();
  if (c === 'red' || fam.includes('ember')) return 'red';
  return 'blue';
}

function normalizeStatus(raw) {
  const s = String(raw || 'running').toLowerCase();
  if (s === 'done' || s === 'completed') return 'done';
  if (s === 'error' || s === 'failed') return 'error';
  if (s === 'stopped' || s === 'cancelled') return 'stopped';
  return 'running';
}

export function initMonitorGraph(root, { onMinaClick } = {}) {
  if (!root) {
    return {
      syncWorkers() {},
      spawnWorker() {},
      updateWorker() {},
      finishWorker() {},
      clearWorkers() {},
      pulseMina() {},
      setAntigravityState() {},
      setMinaInfo() {},
      destroy() {},
    };
  }

  root.replaceChildren();
  const wrap = el('div', 'mgraph');
  const svg = svgEl('svg', { class: 'mgraph-beams', viewBox: '0 0 800 420', preserveAspectRatio: 'none', 'aria-hidden': 'true' });

  // Center-top hub: Antigravity (hard grader / orchestrator)
  const agNode = el('div', 'mgraph-node mgraph-node-ag is-idle');
  agNode.dataset.state = 'idle';
  const agDot = el('span', 'mgraph-node-dot');
  const agTitle = el('div', 'mgraph-node-title', 'Antigravity');
  const agSub = el('div', 'mgraph-node-sub', 'Grader · Ready for MCP');
  const agText = el('div', 'mgraph-node-text');
  agText.append(agTitle, agSub);
  agNode.append(agDot, agText);

  // Worker rail
  const workerRail = el('div', 'mgraph-workers');
  const emptyWorkers = el('div', 'mgraph-empty', 'No active OpenCode workers — bounded tasks appear here while Antigravity grades results.');
  workerRail.append(emptyWorkers);

  // Lower node: Mina Memory & Auto-Dream (clickable to open Memory modal)
  const minaNode = el('button', 'mgraph-node mgraph-node-mina');
  minaNode.type = 'button';
  minaNode.setAttribute('aria-label', 'Open Mina Memory and Auto-Dream');
  const minaDot = el('span', 'mgraph-node-dot');
  const minaTitle = el('div', 'mgraph-node-title', 'Mina · Memory & Auto-Dream');
  const minaSub = el('div', 'mgraph-node-sub', 'Local Git (0 LLM) · Antigravity semantic cleanup');
  const minaText = el('div', 'mgraph-node-text');
  minaText.append(minaTitle, minaSub);
  minaNode.append(minaDot, minaText);
  if (typeof onMinaClick === 'function') {
    minaNode.addEventListener('click', onMinaClick);
  }

  wrap.append(svg, agNode, workerRail, minaNode);
  root.append(wrap);

  const workers = new Map(); // id -> { id, title, color, status, el, fadeTimer, removeTimer }
  const AUTO_DISMISS_MS = 10_000;
  const FADE_DURATION_MS = 600;
  let agState = 'idle';
  let minaTimer = null;
  let minaDreaming = false;
  let beamResizeRaf = 0;

  function clearWorkerTimers(entry) {
    if (!entry) return;
    if (entry.fadeTimer) {
      clearTimeout(entry.fadeTimer);
      entry.fadeTimer = null;
    }
    if (entry.removeTimer) {
      clearTimeout(entry.removeTimer);
      entry.removeTimer = null;
    }
  }

  function scheduleWorkerFade(entry) {
    clearWorkerTimers(entry);
    entry.fadeTimer = setTimeout(() => {
      entry.fadeTimer = null;
      if (!workers.has(entry.id)) return;
      if (entry.el) entry.el.classList.add('is-fading');
      entry.removeTimer = setTimeout(() => {
        entry.removeTimer = null;
        if (!workers.has(entry.id)) return;
        workers.delete(entry.id);
        renderWorkers();
        setAntigravityState(agState);
      }, FADE_DURATION_MS);
    }, AUTO_DISMISS_MS);
  }

  function drawBeams() {
    svg.replaceChildren();
    const rect = wrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    svg.setAttribute('viewBox', `0 0 ${Math.round(rect.width)} ${Math.round(rect.height)}`);

    const agR = agNode.getBoundingClientRect();
    const agX = agR.left - rect.left + agR.width / 2;
    const agY = agR.top - rect.top + agR.height;

    const activeWorkers = [...workers.values()].filter((w) => w.el && w.el.isConnected);
    for (const w of activeWorkers) {
      const wr = w.el.getBoundingClientRect();
      const wx = wr.left - rect.left + wr.width / 2;
      const wy = wr.top - rect.top;
      const midY = (agY + wy) / 2;
      const d = `M ${agX.toFixed(1)} ${agY.toFixed(1)} C ${agX.toFixed(1)} ${midY.toFixed(1)}, ${wx.toFixed(1)} ${midY.toFixed(1)}, ${wx.toFixed(1)} ${wy.toFixed(1)}`;
      const cls = `mgraph-beam is-${w.color} is-${w.status}`;
      svg.append(svgEl('path', { d, class: cls }));
    }

    // Subtle spine to Mina
    const minaR = minaNode.getBoundingClientRect();
    const mx = minaR.left - rect.left + minaR.width / 2;
    const my = minaR.top - rect.top;
    const spine = `M ${agX.toFixed(1)} ${agY.toFixed(1)} L ${mx.toFixed(1)} ${my.toFixed(1)}`;
    svg.append(svgEl('path', { d: spine, class: `mgraph-spine${minaDreaming ? ' is-dreaming' : ''}` }));
  }

  function scheduleBeams() {
    if (beamResizeRaf) return;
    beamResizeRaf = requestAnimationFrame(() => {
      beamResizeRaf = 0;
      drawBeams();
    });
  }

  function renderWorkers() {
    const list = [...workers.values()];
    if (!list.length) {
      workerRail.replaceChildren(emptyWorkers);
    } else {
      const frag = document.createDocumentFragment();
      for (const w of list) {
        if (!w.el) {
          const card = el('div', `mgraph-worker is-${w.color} is-${w.status}`);
          const head = el('div', 'mgraph-worker-head');
          const badge = el('span', `mgraph-badge badge-${w.color}`, w.color === 'blue' ? 'DeepSeek' : 'Ember');
          const statePill = el('span', 'mgraph-worker-state', w.status);
          head.append(badge, statePill);
          const title = el('div', 'mgraph-worker-title', w.title);
          card.append(head, title);
          w.el = card;
          w.stateEl = statePill;
          w.titleEl = title;
        } else {
          w.el.className = `mgraph-worker is-${w.color} is-${w.status}`;
          if (w.stateEl) w.stateEl.textContent = w.status;
          if (w.titleEl) w.titleEl.textContent = w.title;
        }
        frag.append(w.el);
      }
      workerRail.replaceChildren(frag);
    }
    const hasRunning = list.some((w) => w.status === 'running');
    wrap.classList.toggle('is-active', hasRunning || minaDreaming);
    scheduleBeams();
  }

  function setAntigravityState(state) {
    agState = String(state || 'idle').toLowerCase();
    const runningCount = [...workers.values()].filter((w) => w.status === 'running').length;
    const isErr = agState === 'error';
    const isRun = runningCount > 0 || ['running', 'working', 'thinking', 'testing', 'editing_files', 'reading_files', 'running_command', 'dreaming'].includes(agState);
    agNode.className = `mgraph-node mgraph-node-ag ${isErr ? 'is-error' : isRun ? 'is-running' : 'is-idle'}`;
    agNode.dataset.state = agState;
    agSub.textContent = isErr
      ? 'Error detected · Check banner'
      : runningCount > 0
        ? `Grading · ${runningCount} active worker${runningCount === 1 ? '' : 's'}`
        : isRun
          ? `Active · ${agState.replace(/_/g, ' ')}`
          : 'Grader · Ready for MCP';
    scheduleBeams();
  }

  function spawnWorker(item) {
    if (!item || typeof item !== 'object') return;
    const id = String(item.workerId ?? item.id ?? `w_${workers.size + 1}`);
    const existing = workers.get(id);
    const entry = existing || { id, el: null, fadeTimer: null, removeTimer: null };
    clearWorkerTimers(entry);
    if (entry.el) entry.el.classList.remove('is-fading');
    entry.title = String(item.title || item.taskTitle || 'Worker task');
    entry.color = resolveColor(item);
    entry.status = normalizeStatus(item.status || 'running');
    workers.set(id, entry);
    if (entry.status !== 'running') scheduleWorkerFade(entry);
    // Keep at most 12 recent cards so layout stays light
    while (workers.size > 12) {
      const firstKey = workers.keys().next().value;
      clearWorkerTimers(workers.get(firstKey));
      workers.delete(firstKey);
    }
    renderWorkers();
    setAntigravityState(agState);
  }

  function updateWorker(item) {
    if (!item || typeof item !== 'object') return;
    const id = String(item.workerId ?? item.id ?? '');
    if (!id) return;
    const entry = workers.get(id);
    if (!entry) {
      spawnWorker(item);
      return;
    }
    if (item.title || item.taskTitle) entry.title = String(item.title || item.taskTitle);
    if (item.status) entry.status = normalizeStatus(item.status);
    renderWorkers();
    setAntigravityState(agState);
  }

  function finishWorker(item) {
    if (!item || typeof item !== 'object') return;
    const id = String(item.workerId ?? item.id ?? '');
    const entry = workers.get(id);
    if (entry) {
      entry.status = normalizeStatus(item.status || 'done');
      renderWorkers();
      setAntigravityState(agState);
      scheduleWorkerFade(entry);
    }
  }

  function syncWorkers(list) {
    if (!Array.isArray(list)) return;
    for (const entry of workers.values()) clearWorkerTimers(entry);
    workers.clear();
    for (const item of list.slice(-12)) {
      spawnWorker(item);
    }
    renderWorkers();
    setAntigravityState(agState);
  }

  function clearWorkers() {
    for (const entry of workers.values()) clearWorkerTimers(entry);
    workers.clear();
    renderWorkers();
    setAntigravityState('idle');
  }

  function pulseMina() {
    minaDreaming = true;
    minaNode.classList.add('is-dreaming');
    wrap.classList.add('is-active');
    scheduleBeams();
    if (minaTimer) clearTimeout(minaTimer);
    minaTimer = setTimeout(() => {
      minaDreaming = false;
      minaNode.classList.remove('is-dreaming');
      const hasRunning = [...workers.values()].some((w) => w.status === 'running');
      wrap.classList.toggle('is-active', hasRunning);
      scheduleBeams();
    }, 3200);
  }

  function setMinaInfo(text) {
    if (text) minaSub.textContent = String(text);
  }

  function onResize() {
    scheduleBeams();
  }
  window.addEventListener('resize', onResize, { passive: true });
  scheduleBeams();

  return {
    syncWorkers,
    spawnWorker,
    updateWorker,
    finishWorker,
    clearWorkers,
    pulseMina,
    setAntigravityState,
    setMinaInfo,
    destroy() {
      for (const entry of workers.values()) clearWorkerTimers(entry);
      if (minaTimer) clearTimeout(minaTimer);
      if (beamResizeRaf) cancelAnimationFrame(beamResizeRaf);
      window.removeEventListener('resize', onResize);
    },
  };
}
