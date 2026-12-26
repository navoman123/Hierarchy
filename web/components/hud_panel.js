// Right-Hand Matte Carbon HUD Panel & Mina Memory/Dreaming Modal.
// Manages Live | Diffs | Usage tabs, active worker summary card,
// Live checklist with DeepSeek/Ember pills, syntax-highlighted Diffs + 1-click
// Rollback, compact run timeline, and the Mina Memory & Dreaming Inspector modal.
// Security invariant: strictly createElement + textContent (no raw HTML injection).

import { apiGet, apiPost, buildQuery, errorMessage } from '/components/api.js';
import {
  STATE_LABELS,
  extractWikiLinks,
  wikiTargetToPath,
} from '/components/state.js';

function slot(name, root = document) {
  return root ? root.querySelector(`[data-slot="${name}"]`) : null;
}

function el(tag, slotName, text) {
  const node = document.createElement(tag);
  if (slotName) node.dataset.slot = slotName;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function escapeAttr(value) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(String(value));
  }
  return String(value).replace(/["\\]/g, '\\$&');
}

function stringifyRaw(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function extractDiffText(diff) {
  if (diff === null || diff === undefined) return '';
  if (typeof diff === 'string') return diff;
  if (typeof diff === 'object') {
    if (typeof diff.raw === 'string') return diff.raw;
    if (typeof diff.diff === 'string') return diff.diff;
    if (typeof diff.patch === 'string') return diff.patch;
    if (typeof diff.unified === 'string') return diff.unified;
    if (Array.isArray(diff.files) && diff.files.length > 0) {
      const chunks = [];
      for (const file of diff.files) {
        if (!file || typeof file !== 'object') continue;
        const filePath = file.path || file.file || 'unknown';
        const status = file.status ? ` (${file.status})` : '';
        chunks.push(`diff --git a/${filePath} b/${filePath}${status}`);
        if (typeof file.patch === 'string' && file.patch) {
          chunks.push(file.patch);
        } else if (typeof file.diff === 'string' && file.diff) {
          chunks.push(file.diff);
        } else if (Array.isArray(file.hunks)) {
          for (const hunk of file.hunks) {
            if (typeof hunk === 'string') chunks.push(hunk);
            else if (hunk && typeof hunk.header === 'string') {
              chunks.push(hunk.header);
              if (Array.isArray(hunk.lines)) chunks.push(...hunk.lines.map(String));
            }
          }
        }
      }
      if (chunks.length) return chunks.join('\n');
    }
    return stringifyRaw(diff);
  }
  return String(diff);
}

function classifyDiffLine(line) {
  if (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('+++ ') ||
    line.startsWith('--- ') ||
    line.startsWith('new file mode') ||
    line.startsWith('deleted file mode') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ')
  ) {
    return 'diff-line diff-line-meta';
  }
  if (line.startsWith('@@')) {
    return 'diff-line diff-line-hunk';
  }
  if (line.startsWith('+')) {
    return 'diff-line diff-line-add';
  }
  if (line.startsWith('-')) {
    return 'diff-line diff-line-del';
  }
  return 'diff-line diff-line-ctx';
}

function detectLabelTemplate(node, fallbackLabel) {
  const initial = (node?.textContent || '').trim();
  // If HTML already embeds a label inside the count span (e.g. "0 DeepSeek" or "0 Blue"),
  // format with the suffix; if it's numeric-only ("0"), preserve sibling text in HTML.
  if (/[a-zA-Z]/.test(initial)) {
    const suffix = initial.replace(/^[\d.,\s]+/, '').trim();
    return suffix || fallbackLabel;
  }
  return '';
}

function formatCountNode(node, count, suffix) {
  if (!node) return;
  node.textContent = suffix ? `${count} ${suffix}` : String(count);
}

function normalizeFamily(item) {
  const family = String(item?.modelFamily || '').toLowerCase();
  const color = String(item?.color || '').toLowerCase();
  if (family === 'deepseek' || color === 'blue') return 'deepseek';
  if (family === 'ember' || color === 'red') return 'ember';
  return 'ember';
}

function normalizeChecklistStatus(raw) {
  const status = String(raw || 'pending').toLowerCase();
  if (status === 'done' || status === 'completed') return 'done';
  if (status === 'running' || status === 'working' || status === 'testing' || status === 'spawning') {
    return 'running';
  }
  if (status === 'error' || status === 'failed') return 'error';
  if (status === 'stopped' || status === 'cancelled') return 'stopped';
  return 'pending';
}

function sortMemoryFiles(files) {
  const priority = (path) => {
    if (path === 'MEMORY.md') return 0;
    if (path === 'CODEBASE_MAP.md') return 1;
    return 2;
  };
  return [...files].sort((a, b) => {
    const pathA = typeof a === 'string' ? a : String(a?.path || '');
    const pathB = typeof b === 'string' ? b : String(b?.path || '');
    const diff = priority(pathA) - priority(pathB);
    if (diff !== 0) return diff;
    return pathA.localeCompare(pathB);
  });
}

export function initHudPanel(ctx = {}) {
  // Tabs & Panes
  const hudTabs = slot('hud-tabs');
  const tabChecklist = slot('tab-checklist');
  const tabDiffs = slot('tab-diffs');
  const tabUsage = slot('tab-usage');
  const panelChecklist = slot('panel-checklist');
  const panelDiffs = slot('panel-diffs');
  const panelUsage = slot('panel-usage');

  // Hero Card (accurate live worker summary only — no fake $ or % offloaded)
  const heroHeadline = slot('hero-headline');
  const heroSub = slot('hero-sub');
  const heroDeepseekCount = slot('hero-deepseek-count');
  const heroEmberCount = slot('hero-ember-count');

  // Detect whether count slots expect a suffix label or raw number
  const heroDeepseekSuffix = detectLabelTemplate(heroDeepseekCount, 'DeepSeek');
  const heroEmberSuffix = detectLabelTemplate(heroEmberCount, 'Ember');

  // Checklist
  const checklistList = slot('checklist-list');
  const checklistEmpty = slot('checklist-empty');

  // Diffs & Timeline
  const rollbackButton = slot('rollback-button');
  const diffSummaryEl = slot('diff-summary');
  const diffViewerEl = slot('diff-viewer');
  const diffEmptyEl = slot('diff-empty');
  const timelineEl = slot('timeline');

  // Mina Footer & Memory Modal
  const minaFooterBtn = slot('mina-footer');
  const minaFooterText = slot('mina-footer-text');
  const memoryModal = slot('memory-modal');
  const memoryModalClose = slot('memory-modal-close');
  const memoryFilesEl = slot('memory-files');
  const dreamNowButton = slot('dream-now');
  const memoryRefreshButton = slot('memory-refresh');
  const memoryErrorEl = slot('memory-error');
  const dreamStatusEl = slot('dream-status');
  const memoryPathEl = slot('memory-current-path');
  const wikiLinksEl = slot('wiki-links');
  const memoryContentEl = slot('memory-content');
  const dreamListEl = slot('dream-list');

  // Internal state
  let activeTab = 'checklist';
  let activeDeepseekCount = 0;
  let activeEmberCount = 0;
  let showDetailedStats = ctx?.state?.showDetailedStats !== false;
  let hasDiffContent = false;
  let latestDiffRunId = null;
  let rollingBack = false;
  let currentMemoryPath = '';
  let memoryFilesCache = [];
  let destroyed = false;

  // ---------- Tabs ----------

  function setTab(tabName) {
    let next = tabName === 'diffs' || tabName === 'usage' ? tabName : 'checklist';
    if (next === 'usage' && !showDetailedStats) next = 'checklist';
    activeTab = next;

    const map = [
      ['checklist', tabChecklist, panelChecklist],
      ['diffs', tabDiffs, panelDiffs],
      ['usage', tabUsage, panelUsage],
    ];
    for (const [key, tab, panel] of map) {
      const active = key === next;
      if (tab) {
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
        tab.classList.toggle('is-active', active);
        tab.dataset.active = active ? 'true' : 'false';
      }
      if (panel) panel.hidden = !active;
    }
    if (next === 'usage') {
      ctx?.onUsageTabOpened?.();
    }
  }

  function setShowDetailedStats(enabled) {
    showDetailedStats = Boolean(enabled);
    if (tabUsage) tabUsage.hidden = !showDetailedStats;
    if (hudTabs) hudTabs.dataset.cols = showDetailedStats ? '3' : '2';
    if (!showDetailedStats && activeTab === 'usage') {
      setTab('checklist');
    }
  }

  // ---------- Hero Live Worker Card ----------

  function renderHeroHeadline() {
    if (!heroHeadline) return;
    const total = activeDeepseekCount + activeEmberCount;
    heroHeadline.textContent = total > 0
      ? `${total} Active Worker${total === 1 ? '' : 's'}`
      : '0 Active Workers';
    if (heroSub) {
      heroSub.textContent = total > 0 ? 'Antigravity grading' : 'Ready for MCP';
    }
  }

  function updateSwarmCounts(counts = {}) {
    activeDeepseekCount = Math.max(0, Math.floor(Number(counts?.deepseek) || 0));
    activeEmberCount = Math.max(0, Math.floor(Number(counts?.ember) || 0));
    formatCountNode(heroDeepseekCount, activeDeepseekCount, heroDeepseekSuffix);
    formatCountNode(heroEmberCount, activeEmberCount, heroEmberSuffix);
    renderHeroHeadline();
  }

  function updateTelemetry(telemetry) {
    const data = telemetry && typeof telemetry === 'object' ? telemetry : null;
    if (data?.activeWorkers && typeof data.activeWorkers === 'object') {
      const aw = data.activeWorkers;
      const d = Number(aw.deepseek) || 0;
      const e = Number(aw.ember) || 0;
      if (d > 0 || e > 0) {
        updateSwarmCounts({ deepseek: d, ember: e });
      }
    }
    renderHeroHeadline();
  }

  function addSessionSavings() {
    // Intentionally no-op: misleading dollar savings headline removed.
  }

  // ---------- Live Checklist ----------

  function createChecklistItem(item) {
    const family = normalizeFamily(item);
    const status = normalizeChecklistStatus(item.status);
    const title = String(item.title || item.taskTitle || item.label || 'Task');

    const li = el('li', 'checklist-item');
    li.className = `checklist-item is-${status}`;
    li.dataset.status = status;
    li.dataset.family = family;
    if (item.id) li.dataset.itemId = String(item.id);
    if (item.workerId) li.dataset.workerId = String(item.workerId);

    const check = el('span', 'checklist-check');
    check.className = `checklist-check is-${status} is-${family}`;
    check.setAttribute('aria-hidden', 'true');
    if (status === 'done') {
      check.textContent = '✓';
    } else if (status === 'error') {
      check.textContent = '×';
    } else if (status === 'running') {
      const dot = el('span', null);
      dot.className = `checklist-running-dot is-${family}`;
      check.append(dot);
    }

    const titleEl = el('span', 'checklist-title', title);
    titleEl.className = 'checklist-title';

    const pill = el('span', 'checklist-pill', family === 'deepseek' ? 'DeepSeek' : 'Ember');
    pill.className = `checklist-pill ${family === 'deepseek' ? 'pill-deepseek' : 'pill-ember'}`;

    li.append(check, titleEl, pill);
    return li;
  }

  function setChecklist(items) {
    if (!checklistList) return;
    const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : [];
    const frag = document.createDocumentFragment();
    for (const item of list) {
      frag.append(createChecklistItem(item));
    }
    checklistList.replaceChildren(frag);
    if (checklistEmpty) {
      checklistEmpty.hidden = list.length > 0;
    }
  }

  // ---------- Syntax-Highlighted Diffs & Rollback ----------

  function syncRollbackState() {
    if (!rollbackButton) return;
    rollbackButton.disabled = rollingBack || !hasDiffContent || !latestDiffRunId;
  }

  function setDiff(diff, summary, runId) {
    const rawText = extractDiffText(diff);
    hasDiffContent = Boolean(rawText && rawText.trim());

    if (runId) {
      latestDiffRunId = String(runId);
    } else if (!hasDiffContent) {
      latestDiffRunId = null;
    } else if (!latestDiffRunId && ctx?.state?.activeRunId) {
      latestDiffRunId = String(ctx.state.activeRunId);
    }

    if (diffViewerEl) {
      diffViewerEl.replaceChildren();
      diffViewerEl.hidden = !hasDiffContent;
      if (hasDiffContent) {
        const frag = document.createDocumentFragment();
        const lines = rawText.split(/\r?\n/);
        for (const line of lines) {
          const lineEl = el('div', 'diff-line', line === '' ? ' ' : line);
          lineEl.className = classifyDiffLine(line);
          frag.append(lineEl);
        }
        diffViewerEl.append(frag);
      }
    }

    if (diffEmptyEl) {
      diffEmptyEl.hidden = hasDiffContent;
    }

    if (diffSummaryEl) {
      const text = summary ? String(summary) : '';
      diffSummaryEl.textContent = text;
      diffSummaryEl.hidden = !text;
    }

    syncRollbackState();
  }

  async function handleRollback() {
    if (!latestDiffRunId || rollingBack) return;
    const targetRunId = latestDiffRunId;
    rollingBack = true;
    const originalLabel = rollbackButton?.textContent || 'Rollback';
    if (rollbackButton) {
      rollbackButton.disabled = true;
      rollbackButton.textContent = 'Rolling back…';
    }

    try {
      const result = await apiPost(`/api/v1/runs/${encodeURIComponent(targetRunId)}/rollback`, {});
      const revertedList = Array.isArray(result?.revertedFiles)
        ? result.revertedFiles
        : Array.isArray(result?.files)
          ? result.files
          : [];
      const count = revertedList.length;
      const notice =
        count > 0
          ? `Reverted ${count} file${count === 1 ? '' : 's'}.`
          : 'Rollback complete — no modified files to revert.';
      ctx?.showNotice?.(notice);
      if (diffSummaryEl) {
        diffSummaryEl.textContent = notice;
        diffSummaryEl.hidden = false;
      }
      latestDiffRunId = null;
      await ctx?.refreshGitStatus?.();
    } catch (err) {
      ctx?.showError?.(errorMessage(err, 'Could not roll back run changes.'));
    } finally {
      rollingBack = false;
      if (rollbackButton) {
        rollbackButton.textContent = originalLabel;
      }
      syncRollbackState();
    }
  }

  // ---------- Compact Timeline ----------

  function entryElement(entry = {}) {
    const article = el('article', 'timeline-entry');
    article.className = 'timeline-entry';
    article.dataset.kind = String(entry.kind || '');
    const stateValue = entry.state && STATE_LABELS[entry.state] ? String(entry.state) : '';
    article.dataset.state = stateValue;
    if (entry.id) article.dataset.entryId = String(entry.id);

    const title = entry.title || entry.label || entry.kind || 'Update';
    article.append(el('strong', 'timeline-title', String(title)));

    const summary = entry.summary || entry.detail || entry.text || '';
    if (summary) {
      article.append(el('p', 'timeline-summary', String(summary)));
    }

    const raw =
      entry.raw !== undefined && entry.raw !== null && entry.raw !== '' ? entry.raw : null;
    if (raw !== null) {
      const details = el('details', 'raw-entry');
      details.className = 'raw-entry';
      const summaryEl = el('summary', null, 'Raw output');
      const pre = el('pre', 'raw-stream', stringifyRaw(raw));
      details.append(summaryEl, pre);
      article.append(details);
    }
    return article;
  }

  function setTimeline(entries) {
    if (!timelineEl) return;
    const frag = document.createDocumentFragment();
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entry && typeof entry === 'object') frag.append(entryElement(entry));
    }
    timelineEl.replaceChildren(frag);
  }

  function addTimelineEntry(entry) {
    if (!timelineEl || !entry || typeof entry !== 'object') return;
    if (entry.id) {
      const existing = timelineEl.querySelector(
        `[data-entry-id="${escapeAttr(entry.id)}"]`,
      );
      if (existing) {
        existing.replaceWith(entryElement(entry));
        return;
      }
    }
    timelineEl.append(entryElement(entry));
  }

  function clearTimelineAndDiff() {
    setTimeline([]);
    latestDiffRunId = null;
    setDiff(null, '', null);
  }

  // ---------- Mina Footer & Memory / Dreaming Modal ----------

  function setMemoryError(message) {
    if (!memoryErrorEl) return;
    memoryErrorEl.textContent = message ? String(message) : '';
    memoryErrorEl.hidden = !message;
  }

  function setDreamStatus(message) {
    if (!dreamStatusEl) return;
    dreamStatusEl.textContent = message ? String(message) : '';
    dreamStatusEl.hidden = !message;
  }

  function updateMinaFooterText(files) {
    if (!minaFooterText) return;
    const list = Array.isArray(files) ? files : [];
    const paths = list
      .map((file) => (typeof file === 'string' ? file : String(file?.path || '')))
      .filter(Boolean);
    const hasMap = paths.includes('CODEBASE_MAP.md');
    const hasMemory = paths.includes('MEMORY.md');
    const noteCount = paths.filter((p) => p.startsWith('notes/')).length;

    if (hasMap && hasMemory) {
      minaFooterText.textContent =
        noteCount > 0
          ? `Mina · CODEBASE_MAP & MEMORY.md · ${noteCount} note${noteCount === 1 ? '' : 's'}`
          : 'Mina · CODEBASE_MAP & MEMORY.md loaded';
    } else if (paths.length > 0) {
      minaFooterText.textContent = `Mina · ${paths.length} memory file${paths.length === 1 ? '' : 's'} loaded`;
    } else {
      minaFooterText.textContent = 'Mina · CODEBASE_MAP & MEMORY.md loaded';
    }
  }

  function renderWikiLinks(content) {
    if (!wikiLinksEl) return;
    wikiLinksEl.replaceChildren();
    const links = extractWikiLinks(content);
    for (const target of links) {
      const button = el('button', 'wiki-link', `[[${target}]]`);
      button.type = 'button';
      button.className = 'wiki-link-btn';
      button.dataset.target = target;
      button.dataset.path = wikiTargetToPath(target);
      button.setAttribute('aria-label', `Open ${target}`);
      button.addEventListener('click', () => {
        void openMemoryFile(wikiTargetToPath(target));
      });
      wikiLinksEl.append(button);
    }
  }

  function showMemoryContent(path, content) {
    currentMemoryPath = path ? String(path) : '';
    if (memoryContentEl) memoryContentEl.textContent = content != null ? String(content) : '';
    if (memoryPathEl) memoryPathEl.textContent = currentMemoryPath || 'No file selected';
    renderWikiLinks(content);
    memoryFilesEl?.querySelectorAll('[data-slot="memory-file-button"]').forEach((btn) => {
      const selected = String(btn.dataset.path) === currentMemoryPath;
      btn.dataset.selected = selected ? 'true' : 'false';
      btn.classList.toggle('is-active', selected);
    });
  }

  function renderMemoryFiles(files) {
    memoryFilesCache = sortMemoryFiles(Array.isArray(files) ? files : []);
    updateMinaFooterText(memoryFilesCache);
    if (!memoryFilesEl) return;
    memoryFilesEl.replaceChildren();

    for (const file of memoryFilesCache) {
      const path = typeof file === 'string' ? file : file && file.path;
      if (!path) continue;
      const label = typeof file === 'object' && file.title ? String(file.title) : String(path);
      const button = el('button', 'memory-file-button', label);
      button.type = 'button';
      button.className = 'memory-file-btn';
      button.dataset.path = String(path);
      const isSelected = currentMemoryPath === String(path);
      button.dataset.selected = isSelected ? 'true' : 'false';
      button.classList.toggle('is-active', isSelected);
      button.addEventListener('click', () => {
        void openMemoryFile(String(path));
      });
      memoryFilesEl.append(button);
    }

    if (!memoryFilesCache.length) {
      memoryFilesEl.append(el('span', 'memory-files-empty', 'No memory files yet.'));
    }
  }

  async function openMemoryFile(path) {
    const targetPath = String(path || '').trim();
    if (!targetPath) return;
    setMemoryError('');
    try {
      const result = await apiGet(
        `/api/v1/memory/file${buildQuery({
          projectId: ctx?.state?.activeProjectId || undefined,
          path: targetPath,
        })}`,
      );
      if (destroyed) return;
      const content = result && result.content !== undefined ? result.content : '';
      showMemoryContent(result && result.path ? result.path : targetPath, content);
    } catch (err) {
      if (destroyed) return;
      setMemoryError(errorMessage(err, `Could not load ${targetPath}.`));
    }
  }

  async function refreshMemory(options = {}) {
    const preserve = options.preserveSelection !== false;
    setMemoryError('');
    try {
      const result = await apiGet(
        `/api/v1/memory${buildQuery({
          projectId: ctx?.state?.activeProjectId || undefined,
        })}`,
      );
      if (destroyed) return;
      const files = result && Array.isArray(result.files) ? result.files : [];
      const previousPath = currentMemoryPath;
      renderMemoryFiles(files);

      const paths = files
        .map((f) => (typeof f === 'string' ? f : f && f.path))
        .filter(Boolean);
      let defaultPath = '';
      if (preserve && previousPath && paths.includes(previousPath)) {
        defaultPath = previousPath;
      } else if (paths.includes('MEMORY.md')) {
        defaultPath = 'MEMORY.md';
      } else if (paths.includes('CODEBASE_MAP.md')) {
        defaultPath = 'CODEBASE_MAP.md';
      } else {
        defaultPath = paths[0] || '';
      }

      if (defaultPath) {
        if (!(preserve && defaultPath === previousPath && memoryContentEl?.textContent)) {
          await openMemoryFile(defaultPath);
        } else {
          showMemoryContent(defaultPath, memoryContentEl.textContent);
        }
      } else {
        const fallbackContent = result && (result.memoryMd || result.codebaseMap);
        if (fallbackContent) {
          showMemoryContent(result.memoryMd ? 'MEMORY.md' : 'CODEBASE_MAP.md', fallbackContent);
        } else {
          showMemoryContent('', '');
        }
      }
    } catch (err) {
      if (destroyed) return;
      setMemoryError(errorMessage(err, 'Could not load memory.'));
    }
  }

  function renderDreams(dreams) {
    if (!dreamListEl) return;
    dreamListEl.replaceChildren();
    const list = Array.isArray(dreams) ? dreams : [];
    if (!list.length) {
      dreamListEl.append(el('p', 'dream-empty', 'No dreams recorded yet.'));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const dream of list) {
      if (!dream || typeof dream !== 'object') continue;
      const article = el('article', 'dream-entry');
      article.className = 'dream-entry';
      if (dream.id) article.dataset.dreamId = String(dream.id);
      if (dream.commitSha) article.dataset.commit = String(dream.commitSha);

      const summary = dream.summary || 'Dream complete.';
      article.append(el('strong', 'dream-summary', String(summary)));

      const meta = [];
      if (dream.commitSha) meta.push(`Commit: ${String(dream.commitSha).slice(0, 8)}`);
      if (dream.finishedAt) meta.push(String(dream.finishedAt));
      if (meta.length) {
        article.append(el('p', 'dream-meta', meta.join(' · ')));
      }

      if (dream.diff) {
        const details = el('details', 'dream-raw');
        details.className = 'raw-entry';
        const pre = el('pre', 'dream-diff', stringifyRaw(dream.diff));
        details.append(el('summary', null, 'Diff'), pre);
        article.append(details);
      }
      frag.append(article);
    }
    dreamListEl.append(frag);
  }

  async function refreshDreams() {
    try {
      const result = await apiGet(
        `/api/v1/memory/dreams${buildQuery({
          projectId: ctx?.state?.activeProjectId || undefined,
          limit: 20,
        })}`,
      );
      if (destroyed) return;
      const dreams = result && (result.dreams || (Array.isArray(result) ? result : []));
      renderDreams(Array.isArray(dreams) ? dreams : []);
    } catch (err) {
      if (destroyed) return;
      setDreamStatus(errorMessage(err, 'Could not load recent dreams.'));
    }
  }

  async function dreamNow() {
    if (!ctx?.state?.activeProjectId) {
      setDreamStatus('Select a project first.');
      return;
    }
    if (dreamNowButton) dreamNowButton.disabled = true;
    setDreamStatus('Mina is dreaming…');
    ctx?.setActivityState?.('dreaming');
    ctx?.canvas?.pulseMina?.();

    try {
      const result = await apiPost('/api/v1/memory/dream', {
        projectId: ctx.state.activeProjectId,
      });
      if (destroyed) return;
      const dream = result && (result.dream || result);
      const summary = dream && dream.summary ? String(dream.summary) : 'Dreaming complete.';
      setDreamStatus(summary);
      ctx?.showNotice?.(`Dreaming complete: ${summary}`);
      ctx?.playSound?.('memory');
      if (dream && dream.diff) setDiff(dream.diff, summary);
      await refreshMemory({ preserveSelection: true });
      await refreshDreams();
      ctx?.setActivityState?.('done');
    } catch (err) {
      if (destroyed) return;
      setDreamStatus(errorMessage(err, 'Dreaming failed.'));
      ctx?.setActivityState?.('error');
    } finally {
      if (dreamNowButton) dreamNowButton.disabled = false;
    }
  }

  function isMemoryModalOpen() {
    return Boolean(memoryModal && !memoryModal.hidden);
  }

  function openMemoryModal() {
    if (!memoryModal) return;
    memoryModal.hidden = false;
    memoryModal.dataset.open = 'true';
    void refreshMemory({ preserveSelection: true });
    void refreshDreams();
  }

  function closeMemoryModal() {
    if (!memoryModal) return;
    memoryModal.hidden = true;
    memoryModal.dataset.open = 'false';
  }

  function resetForProject() {
    currentMemoryPath = '';
    memoryFilesCache = [];
    if (memoryContentEl) memoryContentEl.textContent = '';
    if (memoryPathEl) memoryPathEl.textContent = '';
    if (wikiLinksEl) wikiLinksEl.replaceChildren();
    if (dreamListEl) dreamListEl.replaceChildren();
    setMemoryError('');
    setDreamStatus('');
    setChecklist([]);
    clearTimelineAndDiff();
    updateSwarmCounts({ deepseek: 0, ember: 0, total: 0 });
    updateMinaFooterText([]);
  }

  // ---------- Event Listeners ----------

  function onTabChecklistClick() {
    setTab('checklist');
  }

  function onTabDiffsClick() {
    setTab('diffs');
  }

  function onTabUsageClick() {
    setTab('usage');
  }

  function onRollbackClick() {
    void handleRollback();
  }

  function onMinaFooterClick() {
    openMemoryModal();
  }

  function onMemoryCloseClick() {
    closeMemoryModal();
  }

  function onMemoryBackdropClick(event) {
    if (event.target === memoryModal) {
      closeMemoryModal();
    }
  }

  function onDreamNowClick() {
    void dreamNow();
  }

  function onMemoryRefreshClick() {
    void refreshMemory({ preserveSelection: true });
    void refreshDreams();
  }

  function onKeyDown(event) {
    if (event.key === 'Escape' && isMemoryModalOpen()) {
      event.preventDefault();
      closeMemoryModal();
    }
  }

  tabChecklist?.addEventListener('click', onTabChecklistClick);
  tabDiffs?.addEventListener('click', onTabDiffsClick);
  tabUsage?.addEventListener('click', onTabUsageClick);
  rollbackButton?.addEventListener('click', onRollbackClick);
  minaFooterBtn?.addEventListener('click', onMinaFooterClick);
  memoryModalClose?.addEventListener('click', onMemoryCloseClick);
  memoryModal?.addEventListener('click', onMemoryBackdropClick);
  dreamNowButton?.addEventListener('click', onDreamNowClick);
  memoryRefreshButton?.addEventListener('click', onMemoryRefreshClick);
  document.addEventListener('keydown', onKeyDown);

  // Initialize default view state
  setShowDetailedStats(showDetailedStats);
  setTab(activeTab);
  renderHeroHeadline();
  syncRollbackState();

  function destroy() {
    destroyed = true;
    tabChecklist?.removeEventListener('click', onTabChecklistClick);
    tabDiffs?.removeEventListener('click', onTabDiffsClick);
    tabUsage?.removeEventListener('click', onTabUsageClick);
    rollbackButton?.removeEventListener('click', onRollbackClick);
    minaFooterBtn?.removeEventListener('click', onMinaFooterClick);
    memoryModalClose?.removeEventListener('click', onMemoryCloseClick);
    memoryModal?.removeEventListener('click', onMemoryBackdropClick);
    dreamNowButton?.removeEventListener('click', onDreamNowClick);
    memoryRefreshButton?.removeEventListener('click', onMemoryRefreshClick);
    document.removeEventListener('keydown', onKeyDown);
  }

  const api = {
    setTab,
    setShowDetailedStats,
    updateTelemetry,
    updateSwarmCounts,
    addSessionSavings,
    setChecklist,
    setDiff,
    addTimelineEntry,
    setTimeline,
    clearTimelineAndDiff,
    openMemoryModal,
    closeMemoryModal,
    isMemoryModalOpen,
    refreshMemory,
    refreshDreams,
    renderMemoryFiles,
    renderDreams,
    showMemoryContent,
    resetForProject,
    destroy,
  };

  if (ctx && typeof ctx === 'object') {
    ctx.hud = api;
  }

  return api;
}
