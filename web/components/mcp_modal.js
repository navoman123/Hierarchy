// MCPs & Bridge panel rendered inside Settings -> "MCPs & Bridge".
// Manages the stdio Hierarchy MCP bridge and OpenCode MCP servers (Roblox Studio, Blender, Context7, Custom, JSON).
// Security invariant: strictly createElement + textContent (zero raw HTML injection).

import { apiGet, apiPost, errorMessage } from '/components/api.js';

function slot(name) {
  return document.querySelector(`[data-slot="${name}"]`);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function statusMeta(server) {
  const status = String(server?.status || '').toLowerCase();
  if (status === 'connected') return { label: 'Connected', tone: 'ok' };
  if (status === 'disabled') return { label: 'Disabled', tone: 'muted' };
  if (status === 'missing') return { label: 'Missing', tone: 'warn' };
  if (status === 'unreachable') return { label: 'Unreachable', tone: 'err' };
  return { label: status || 'Unknown', tone: 'muted' };
}

function buildPresets(configPath) {
  const configDir = typeof configPath === 'string' && configPath.includes('/')
    ? configPath.slice(0, configPath.lastIndexOf('/'))
    : '~/.config/opencode';
  const proxyPath = `${configDir}/studio_mcp_proxy.py`;

  return [
    {
      name: 'roblox_studio',
      label: 'Roblox Studio',
      description: 'Connects to Roblox Studio MCP via local proxy',
      config: { type: 'local', command: ['/usr/bin/python3', proxyPath] },
    },
    {
      name: 'blender',
      label: 'Blender',
      description: 'Connects to Blender via uvx blender-mcp',
      config: { type: 'local', command: ['uvx', 'blender-mcp'] },
    },
    {
      name: 'context7',
      label: 'Context7 Docs',
      description: 'Remote library documentation lookup',
      config: { type: 'remote', url: 'https://mcp.context7.com/mcp' },
    },
  ];
}

export function initMcpModal(ctx = {}, { container } = {}) {
  const settingsBtn = slot('settings-button');
  const settingsDot = slot('settings-button-dot');

  let latestData = null;
  let busy = false;
  let statusNotice = null;
  let destroyed = false;

  function updateSettingsIndicator(data) {
    if (!settingsBtn) return;
    if (!data || !data.summary) {
      settingsBtn.dataset.status = 'unknown';
      if (settingsDot) settingsDot.dataset.tone = 'muted';
      return;
    }

    const { connected = 0, issues = 0 } = data.summary;
    const bridge = data.bridge || null;

    let tone = 'muted';
    if (bridge && bridge.stale) tone = 'warn';
    else if (issues > 0) tone = 'err';
    else if (connected > 0 || (bridge && bridge.running)) tone = 'ok';

    settingsBtn.dataset.status = tone;
    if (settingsDot) settingsDot.dataset.tone = tone;
  }

  function render() {
    if (!container) return;
    container.replaceChildren();

    if (!latestData) {
      container.append(el('p', 'form-status', 'Checking MCP bridge and servers…'));
      return;
    }

    if (statusNotice && statusNotice.text) {
      container.append(
        el('p', `form-status ${statusNotice.kind === 'error' ? 'is-err' : 'is-ok'}`, statusNotice.text),
      );
    }

    // 0. Hierarchy stdio MCP Bridge
    const bridge = latestData.bridge || null;
    const bridgeSection = el('section', 'settings-section');
    const bridgeHeader = el('div', 'section-header');
    bridgeHeader.append(el('h3', 'hud-section-title', 'HIERARCHY MCP BRIDGE (STDIO)'));
    const restartBtn = el(
      'button',
      bridge && bridge.stale ? 'btn-primary' : 'btn-secondary',
      busy ? 'Working…' : 'Restart Bridge',
    );
    restartBtn.type = 'button';
    restartBtn.disabled = busy;
    restartBtn.addEventListener('click', () => {
      void runAction(
        { action: 'restartBridge' },
        'Stopped stale MCP bridge & reset OpenCode host. Reload MCP in your harness if it does not auto-reconnect.',
      );
    });
    bridgeHeader.append(restartBtn);
    bridgeSection.append(bridgeHeader);

    const bridgeCard = el('div', 'settings-card');
    const bridgeTop = el('div', 'card-top-row');
    const bridgeTitle = el('div', 'card-title-group');
    bridgeTitle.append(el('strong', 'card-title', 'hierarchy_mcp.js'), el('span', 'chip', 'stdio'));

    let bridgeTone = 'muted';
    let bridgeLabel = 'Not running';
    if (bridge && bridge.stale) {
      bridgeTone = 'warn';
      bridgeLabel = 'Stale · Restart';
    } else if (bridge && bridge.running) {
      bridgeTone = 'ok';
      bridgeLabel = 'Running latest';
    }
    const bridgeStatus = el('span', `state-pill is-${bridgeTone}`);
    bridgeStatus.append(el('span', `status-indicator is-${bridgeTone}`), el('span', null, bridgeLabel));
    bridgeTop.append(bridgeTitle, bridgeStatus);

    let bridgeDetail = 'Starts automatically when Antigravity, Claude Code, or Codex calls a Hierarchy tool.';
    if (bridge && bridge.running) {
      const startedText = bridge.startedAt ? new Date(bridge.startedAt).toLocaleTimeString() : 'unknown time';
      const pidText = Array.isArray(bridge.pids) ? bridge.pids.join(', ') : '';
      bridgeDetail = bridge.stale
        ? `PID ${pidText} started ${startedText} (older than code on disk). Click Restart Bridge, then reload MCP.`
        : `PID ${pidText} started ${startedText} — running latest code.`;
    }
    bridgeCard.append(bridgeTop, el('p', 'card-detail', bridgeDetail));
    bridgeSection.append(bridgeCard);
    container.append(bridgeSection);

    // 1. OpenCode MCP Servers
    const serversSection = el('section', 'settings-section');
    const serversHeader = el('div', 'section-header');
    serversHeader.append(el('h3', 'hud-section-title', 'OPENCODE MCP SERVERS'));
    const refreshBtn = el('button', 'btn-secondary', busy ? 'Checking…' : 'Refresh');
    refreshBtn.type = 'button';
    refreshBtn.disabled = busy;
    refreshBtn.addEventListener('click', () => {
      statusNotice = null;
      void refresh();
    });
    serversHeader.append(refreshBtn);
    serversSection.append(serversHeader);

    const servers = Array.isArray(latestData.servers) ? latestData.servers : [];
    if (!servers.length) {
      serversSection.append(el('p', 'card-detail', 'No OpenCode MCP servers configured yet. Use a preset below.'));
    } else {
      const list = el('div', 'cards-stack');
      for (const server of servers) {
        const meta = statusMeta(server);
        const card = el('div', 'settings-card');

        const top = el('div', 'card-top-row');
        const titleWrap = el('div', 'card-title-group');
        titleWrap.append(
          el('strong', 'card-title', server.name),
          el('span', 'chip', server.type === 'remote' ? 'Remote' : 'Local'),
        );
        const statusWrap = el('span', `state-pill is-${meta.tone}`);
        statusWrap.append(el('span', `status-indicator is-${meta.tone}`), el('span', null, meta.label));
        top.append(titleWrap, statusWrap);
        card.append(top);

        if (server.detail) card.append(el('p', 'card-detail', server.detail));

        const targetText = server.type === 'remote'
          ? (server.url || '')
          : (Array.isArray(server.command) ? server.command.join(' ') : '');
        if (targetText) card.append(el('code', 'card-code-line', targetText));

        const actions = el('div', 'card-actions');
        const toggleBtn = el('button', 'btn-secondary', server.enabled ? 'Disable' : 'Enable');
        toggleBtn.type = 'button';
        toggleBtn.disabled = busy;
        toggleBtn.addEventListener('click', () => {
          void runAction(
            { action: 'toggle', name: server.name, enabled: !server.enabled },
            `${server.name} ${server.enabled ? 'disabled' : 'enabled'}.`,
          );
        });
        const removeBtn = el('button', 'btn-ghost btn-danger', 'Remove');
        removeBtn.type = 'button';
        removeBtn.disabled = busy;
        removeBtn.addEventListener('click', () => {
          void runAction({ action: 'remove', name: server.name }, `Removed ${server.name}.`);
        });
        actions.append(toggleBtn, removeBtn);
        card.append(actions);
        list.append(card);
      }
      serversSection.append(list);
    }

    if (latestData.configPath) {
      serversSection.append(el('p', 'card-footnote', `Config: ${latestData.configPath}`));
    }
    container.append(serversSection);

    // 2. Quick Connect Presets
    const presetsSection = el('section', 'settings-section');
    presetsSection.append(el('h3', 'hud-section-title', 'QUICK CONNECT (1-CLICK)'));
    const presetsGrid = el('div', 'preset-grid');
    const existingNames = new Set(servers.map((s) => s.name));
    for (const preset of buildPresets(latestData.configPath)) {
      const added = existingNames.has(preset.name);
      const btn = el('button', 'preset-card');
      btn.type = 'button';
      btn.disabled = busy;
      const topRow = el('div', 'card-top-row');
      topRow.append(
        el('strong', 'card-title', preset.label),
        el('span', `chip ${added ? 'chip-ok' : ''}`, added ? 'Added' : '+ Add'),
      );
      btn.append(topRow, el('span', 'card-detail', preset.description));
      btn.addEventListener('click', () => {
        void runAction(
          { action: 'upsert', name: preset.name, server: preset.config },
          `${preset.label} MCP saved to OpenCode config.`,
        );
      });
      presetsGrid.append(btn);
    }
    presetsSection.append(presetsGrid);
    container.append(presetsSection);

    // 3. Add Custom MCP Form
    const addSection = el('section', 'settings-section');
    addSection.append(el('h3', 'hud-section-title', 'ADD CUSTOM MCP'));
    const addForm = el('form', 'settings-card form-stack');
    const rowTop = el('div', 'form-grid-2');

    const nameField = el('div', 'field-group');
    nameField.append(el('label', 'field-label', 'Server Name'));
    const nameInput = el('input', 'field-input');
    nameInput.type = 'text';
    nameInput.placeholder = 'e.g. figma';
    nameInput.autocomplete = 'off';
    nameField.append(nameInput);

    const typeField = el('div', 'field-group');
    typeField.append(el('label', 'field-label', 'Connection Type'));
    const typeSelect = el('select', 'field-select');
    const optLocal = el('option', null, 'Local Command');
    optLocal.value = 'local';
    const optRemote = el('option', null, 'Remote URL');
    optRemote.value = 'remote';
    typeSelect.append(optLocal, optRemote);
    typeField.append(typeSelect);
    rowTop.append(nameField, typeField);

    const targetField = el('div', 'field-group');
    const targetLabel = el('label', 'field-label', 'Launch Command');
    const targetInput = el('input', 'field-input');
    targetInput.type = 'text';
    targetInput.placeholder = 'e.g. uvx blender-mcp';
    targetInput.autocomplete = 'off';
    targetField.append(targetLabel, targetInput);

    typeSelect.addEventListener('change', () => {
      if (typeSelect.value === 'remote') {
        targetLabel.textContent = 'Server URL';
        targetInput.placeholder = 'https://mcp.example.com/mcp';
      } else {
        targetLabel.textContent = 'Launch Command';
        targetInput.placeholder = 'e.g. uvx blender-mcp';
      }
    });

    const addActions = el('div', 'card-actions');
    const addSubmit = el('button', 'btn-primary', 'Connect MCP');
    addSubmit.type = 'submit';
    addSubmit.disabled = busy;
    addActions.append(addSubmit);

    addForm.append(rowTop, targetField, addActions);
    addForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = nameInput.value.trim();
      const target = targetInput.value.trim();
      if (!name || !target) {
        statusNotice = { kind: 'error', text: 'Enter both a server name and a command or URL.' };
        render();
        return;
      }
      const server = typeSelect.value === 'remote'
        ? { type: 'remote', url: target }
        : { type: 'local', command: target };
      void runAction({ action: 'upsert', name, server }, `Connected ${name}.`);
    });
    addSection.append(addForm);
    container.append(addSection);

    // 4. Paste JSON Importer
    const jsonSection = el('section', 'settings-section');
    jsonSection.append(el('h3', 'hud-section-title', 'PASTE MCP JSON'));
    const jsonCard = el('div', 'settings-card form-stack');
    jsonCard.append(el('p', 'card-detail', 'Paste any OpenCode mcp.servers or Claude/Cursor mcpServers JSON block.'));
    const jsonArea = el('textarea', 'field-textarea');
    jsonArea.rows = 6;
    jsonArea.placeholder = '{\n  "mcpServers": {\n    "blender": {\n      "command": "uvx",\n      "args": ["blender-mcp"]\n    }\n  }\n}';
    const jsonActions = el('div', 'card-actions');
    const importBtn = el('button', 'btn-secondary', 'Import JSON');
    importBtn.type = 'button';
    importBtn.disabled = busy;
    importBtn.addEventListener('click', () => {
      const raw = jsonArea.value.trim();
      if (!raw) {
        statusNotice = { kind: 'error', text: 'Paste a JSON snippet first.' };
        render();
        return;
      }
      void runAction({ action: 'importJson', json: raw }, 'Imported MCP servers from JSON.');
    });
    jsonActions.append(importBtn);
    jsonCard.append(jsonArea, jsonActions);
    jsonSection.append(jsonCard);
    container.append(jsonSection);
  }

  async function refresh() {
    if (destroyed) return;
    busy = true;
    try {
      const data = await apiGet('/api/v1/settings/mcp');
      if (destroyed) return;
      latestData = data;
      updateSettingsIndicator(data);
    } catch (err) {
      if (destroyed) return;
      statusNotice = { kind: 'error', text: errorMessage(err, 'Could not load MCP status.') };
    } finally {
      busy = false;
      if (!destroyed) render();
    }
  }

  async function runAction(payload, successText) {
    if (busy || destroyed) return;
    busy = true;
    statusNotice = null;
    render();
    try {
      const data = await apiPost('/api/v1/settings/mcp', payload);
      if (destroyed) return;
      latestData = data;
      updateSettingsIndicator(data);
      statusNotice = { kind: 'ok', text: successText };
      if (payload?.action === 'restartBridge' && data?.restarted) {
        const count = Array.isArray(data.restarted.killedPids) ? data.restarted.killedPids.length : 0;
        const pidNote = count > 0
          ? `Stopped ${count} bridge process(es) (PID ${data.restarted.killedPids.join(', ')})`
          : 'No old bridge process was running';
        const hostNote = data.restarted.hostReset ? ' and reset the OpenCode host' : '';
        statusNotice = {
          kind: 'ok',
          text: `${pidNote}${hostNote}. Reload MCP in your harness if it does not auto-reconnect.`,
        };
      }
      ctx?.showNotice?.(statusNotice.text);
      ctx?.onConnectionsChanged?.();
    } catch (err) {
      if (destroyed) return;
      statusNotice = { kind: 'error', text: errorMessage(err, 'Could not update MCP configuration.') };
    } finally {
      busy = false;
      if (!destroyed) render();
    }
  }

  // Immediately fetch once so the Settings button health dot is live
  void refresh();

  return {
    refresh,
    destroy() {
      destroyed = true;
    },
  };
}
