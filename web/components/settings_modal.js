// Unified Settings Modal orchestrator.
// Consolidates Harnesses (1-click pairing), MCPs & Bridge, and Engine & Data
// (Preferences, OpenCode Go key, Concurrency, Import Projects/Backup, Diagnostics).
// Security invariant: strictly createElement + textContent (zero raw HTML injection).

import { initSetupPanel } from '/components/setup_panel.js';
import { initMcpModal } from '/components/mcp_modal.js';
import { initModelsModal } from '/components/models_modal.js';

function slot(name) {
  return document.querySelector(`[data-slot="${name}"]`);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

export function initSettingsModal(ctx = {}) {
  const modal = slot('settings-modal');
  const openBtn = slot('settings-button');
  const closeBtn = slot('settings-modal-close');

  const tabs = {
    harnesses: slot('settings-tab-harnesses'),
    mcps: slot('settings-tab-mcps'),
    engine: slot('settings-tab-engine'),
  };
  const panels = {
    harnesses: slot('settings-panel-harnesses'),
    mcps: slot('settings-panel-mcps'),
    engine: slot('settings-panel-engine'),
  };

  // Mount sub-containers inside Engine & Data tab so each module owns its own DOM
  const prefsHost = el('section', 'settings-section');
  const modelsHost = el('div', 'settings-models-host');
  const dataHost = el('div', 'settings-data-host');
  if (panels.engine) {
    panels.engine.replaceChildren(prefsHost, modelsHost, dataHost);
  }

  let activeTab = 'harnesses';
  let themeDarkBtn = null;
  let themeLightBtn = null;
  let statsToggle = null;
  let audioToggle = null;

  function renderPreferences() {
    prefsHost.replaceChildren();
    prefsHost.append(el('h3', 'hud-section-title', 'PREFERENCES'));

    const card = el('div', 'settings-card');

    // Theme row (Dark default / Light)
    const themeRow = el('div', 'pref-row');
    const themeInfo = el('div', 'pref-info');
    themeInfo.append(
      el('div', 'pref-title', 'Appearance'),
      el('div', 'pref-desc', 'Matte Carbon high-contrast dark mode (default) or light mode.'),
    );
    const seg = el('div', 'segmented-control');
    themeDarkBtn = el('button', 'seg-btn', 'Dark');
    themeDarkBtn.type = 'button';
    themeLightBtn = el('button', 'seg-btn', 'Light');
    themeLightBtn.type = 'button';
    themeDarkBtn.addEventListener('click', () => ctx.setTheme?.('dark'));
    themeLightBtn.addEventListener('click', () => ctx.setTheme?.('light'));
    seg.append(themeDarkBtn, themeLightBtn);
    themeRow.append(themeInfo, seg);

    // Show detailed stats toggle (default ON)
    const statsRow = el('div', 'pref-row');
    const statsInfo = el('div', 'pref-info');
    statsInfo.append(
      el('div', 'pref-title', 'Show detailed stats'),
      el('div', 'pref-desc', 'Display the Usage tab with worker runs, clean passes, cache reuse, and OpenCode spend.'),
    );
    const statsLabel = el('label', 'toggle-switch');
    statsToggle = document.createElement('input');
    statsToggle.type = 'checkbox';
    statsToggle.setAttribute('aria-label', 'Show detailed stats');
    statsToggle.addEventListener('change', () => ctx.setShowDetailedStats?.(statsToggle.checked));
    statsLabel.append(statsToggle, el('span', 'toggle-track'));
    statsRow.append(statsInfo, statsLabel);

    // Sound chimes toggle
    const audioRow = el('div', 'pref-row');
    const audioInfo = el('div', 'pref-info');
    audioInfo.append(
      el('div', 'pref-title', 'Sound chimes'),
      el('div', 'pref-desc', 'Play subtle tones when workers spawn, finish, error, or Mina dreams.'),
    );
    const audioLabel = el('label', 'toggle-switch');
    audioToggle = document.createElement('input');
    audioToggle.type = 'checkbox';
    audioToggle.setAttribute('aria-label', 'Enable sound chimes');
    audioToggle.addEventListener('change', () => ctx.setAudioEnabled?.(audioToggle.checked));
    audioLabel.append(audioToggle, el('span', 'toggle-track'));
    audioRow.append(audioInfo, audioLabel);

    // Server restart row
    const srvRow = el('div', 'pref-row');
    const srvInfo = el('div', 'pref-info');
    srvInfo.append(
      el('div', 'pref-title', 'Local monitor server'),
      el('div', 'pref-desc', 'Restart the local Hierarchy UI server (separate from the stdio MCP bridge).'),
    );
    const restartBtn = el('button', 'btn-secondary', 'Restart Server');
    restartBtn.type = 'button';
    restartBtn.addEventListener('click', () => {
      if (typeof ctx.restartServer === 'function') void ctx.restartServer();
    });
    srvRow.append(srvInfo, restartBtn);

    card.append(themeRow, statsRow, audioRow, srvRow);
    prefsHost.append(card);
    syncPreferences();
  }

  function syncPreferences() {
    const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    if (themeDarkBtn) themeDarkBtn.dataset.active = theme === 'dark' ? 'true' : 'false';
    if (themeLightBtn) themeLightBtn.dataset.active = theme === 'light' ? 'true' : 'false';
    if (statsToggle) statsToggle.checked = ctx.state?.showDetailedStats !== false;
    if (audioToggle) audioToggle.checked = !ctx.state?.audioMuted;
  }

  const setupPanel = initSetupPanel(ctx, {
    harnessesContainer: panels.harnesses,
    dataContainer: dataHost,
  });
  const mcpPanel = initMcpModal(ctx, {
    container: panels.mcps,
  });
  const modelsPanel = initModelsModal(ctx, {
    container: modelsHost,
  });

  function setTab(tabName) {
    const next = tabName === 'mcps' || tabName === 'engine' ? tabName : 'harnesses';
    activeTab = next;
    for (const [key, btn] of Object.entries(tabs)) {
      const isCurrent = key === next;
      if (btn) {
        btn.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
        btn.dataset.active = isCurrent ? 'true' : 'false';
      }
      if (panels[key]) panels[key].hidden = !isCurrent;
    }
    if (!modal || modal.hidden) return;
    if (next === 'harnesses') void setupPanel.refresh();
    else if (next === 'mcps') void mcpPanel.refresh();
    else if (next === 'engine') {
      syncPreferences();
      void modelsPanel.refresh();
      void setupPanel.refresh();
    }
  }

  function open(tabName = 'harnesses') {
    if (!modal) return;
    modal.hidden = false;
    syncPreferences();
    setTab(tabName);
  }

  function close() {
    if (!modal) return;
    modal.hidden = true;
  }

  function onOpenClick() {
    if (modal && !modal.hidden) close();
    else open(activeTab);
  }
  function onCloseClick() {
    close();
  }
  function onBackdrop(e) {
    if (e.target === modal) close();
  }
  function onKey(e) {
    if (e.key === 'Escape' && modal && !modal.hidden) {
      e.preventDefault();
      close();
    }
  }

  tabs.harnesses?.addEventListener('click', () => setTab('harnesses'));
  tabs.mcps?.addEventListener('click', () => setTab('mcps'));
  tabs.engine?.addEventListener('click', () => setTab('engine'));
  openBtn?.addEventListener('click', onOpenClick);
  closeBtn?.addEventListener('click', onCloseClick);
  modal?.addEventListener('click', onBackdrop);
  document.addEventListener('keydown', onKey);

  renderPreferences();

  return {
    open,
    close,
    setTab,
    syncPreferences,
    refreshHarnesses: () => setupPanel.refresh(),
    refreshMcps: () => mcpPanel.refresh(),
    destroy() {
      setupPanel.destroy();
      mcpPanel.destroy();
      modelsPanel.destroy();
      openBtn?.removeEventListener('click', onOpenClick);
      closeBtn?.removeEventListener('click', onCloseClick);
      modal?.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
    },
  };
}
