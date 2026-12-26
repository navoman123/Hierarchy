// Harnesses, Import & Diagnostics module for the unified Settings modal.
// Renders into two clean containers:
//   - harnessesContainer ("Harnesses" tab): Antigravity hero + 1-click pairing
//   - dataContainer ("Engine & Data" tab): Import Projects/Backup, Diagnostics, Snippet
// Security invariant: strictly createElement + textContent (zero raw HTML injection).

import { apiGet, apiPost, errorMessage } from '/components/api.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

export function initSetupPanel(ctx = {}, { harnessesContainer, dataContainer } = {}) {
  let destroyed = false;

  async function installIntoAntigravity(statusEl, btn) {
    btn.disabled = true;
    statusEl.textContent = 'Installing into Antigravity…';
    statusEl.className = 'form-status';
    try {
      const res = await apiPost('/api/v1/setup/install-mcp', {});
      const preserved = Array.isArray(res.preservedServers) && res.preservedServers.length
        ? ` Preserved: ${res.preservedServers.join(', ')}.`
        : '';
      const rulesNote = res.rules && res.skill
        ? ` Delegation rules (${res.rules.action}) & skill (${res.skill.action}) synced.`
        : '';
      statusEl.textContent = `${res.action === 'updated' ? 'Updated' : 'Installed'} at ${res.configPath}.${preserved}${rulesNote} Reload Antigravity MCP to activate.`;
      statusEl.className = 'form-status is-ok';
      ctx?.showNotice?.('Hierarchy MCP installed into Antigravity.');
      await refresh();
      ctx?.onConnectionsChanged?.();
    } catch (err) {
      statusEl.textContent = errorMessage(err, 'Could not install into Antigravity.');
      statusEl.className = 'form-status is-err';
    } finally {
      btn.disabled = false;
    }
  }

  function renderHarnesses(diag) {
    if (!harnessesContainer) return;
    harnessesContainer.replaceChildren();

    // Hero callout: Antigravity install + Zero-OpenRouter note
    const hero = el('div', 'setup-hero');
    const heroText = el('div', 'setup-hero-text');
    heroText.append(
      el(
        'strong',
        null,
        diag?.antigravity?.installed
          ? (diag?.antigravity?.rulesInstalled && diag?.antigravity?.skillInstalled
              ? 'Antigravity MCP + Delegation Rules Synced'
              : 'Antigravity MCP Configured (Sync Rules)')
          : 'Connect Hierarchy to Antigravity',
      ),
      el(
        'p',
        null,
        `Installs MCP config (${diag?.antigravity?.configPath || '~/.gemini/config/mcp_config.json'}) + Zero-Quality-Loss delegation rules & skill. No OpenRouter key needed.`,
      ),
    );
    const installBtn = el(
      'button',
      'btn-primary',
      diag?.antigravity?.installed ? 'Re-sync Config' : 'Install into Antigravity',
    );
    installBtn.type = 'button';
    const statusEl = el('p', 'form-status');
    statusEl.hidden = true;
    installBtn.addEventListener('click', () => {
      statusEl.hidden = false;
      void installIntoAntigravity(statusEl, installBtn);
    });
    hero.append(heroText, installBtn);
    harnessesContainer.append(hero, statusEl);

    // 1-Click Pair Harnesses (skip duplicate 'bridge' row; bridge has its own card in MCPs & Bridge)
    const rows = Array.isArray(diag?.harnesses)
      ? diag.harnesses.filter((h) => h.id !== 'bridge')
      : [];

    if (rows.length) {
      const hHeader = el('div', 'section-header');
      hHeader.append(el('h3', 'hud-section-title', '1-CLICK PAIR HARNESSES'));
      const pairAllBtn = el('button', 'btn-secondary', 'Pair All Detected');
      pairAllBtn.type = 'button';
      pairAllBtn.addEventListener('click', async () => {
        pairAllBtn.disabled = true;
        statusEl.hidden = false;
        statusEl.textContent = 'Pairing Hierarchy + OpenCode to all detected harnesses…';
        statusEl.className = 'form-status';
        try {
          const res = await apiPost('/api/v1/setup/connect-harness', { harness: 'all' });
          const names = Array.isArray(res.results) ? res.results.map((r) => r.harness).join(', ') : '';
          statusEl.textContent = `Paired ${res.count || 0} harness${res.count === 1 ? '' : 'es'}${names ? ` (${names})` : ''}. Reload that harness to activate.`;
          statusEl.className = 'form-status is-ok';
          ctx?.showNotice?.(statusEl.textContent);
          await refresh();
          ctx?.onConnectionsChanged?.();
        } catch (err) {
          statusEl.textContent = errorMessage(err, 'Pairing failed.');
          statusEl.className = 'form-status is-err';
        } finally {
          pairAllBtn.disabled = false;
        }
      });
      hHeader.append(pairAllBtn);
      harnessesContainer.append(hHeader);

      const hList = el('div', 'setup-checks');
      for (const h of rows) {
        const dotCls =
          h.status === 'connected'
            ? 'is-ok'
            : h.status === 'stale' || h.status === 'configured'
              ? 'is-warn'
              : 'is-muted';
        const row = el('div', 'setup-check-row');
        const info = el('div', 'setup-harness-info');
        info.append(el('span', 'setup-check-name', `${h.label} · ${h.role}`));
        if (h.hint && (h.id === 'claudeCode' || h.id === 'codex') && h.status !== 'connected') {
          const hint = el('pre', 'setup-harness-hint', h.hint);
          info.append(hint);
        }
        const meta = el('div', 'setup-row-actions');
        meta.append(el('span', 'setup-check-ver', h.detail || h.status));
        if (h.id === 'antigravity' || h.id === 'claudeCode' || h.id === 'codex') {
          const pairBtn = el(
            'button',
            'btn-secondary',
            h.status === 'connected' || h.status === 'configured' || h.status === 'stale' ? 'Re-sync' : 'Connect',
          );
          pairBtn.type = 'button';
          pairBtn.addEventListener('click', async () => {
            pairBtn.disabled = true;
            statusEl.hidden = false;
            statusEl.textContent = `Connecting ${h.label}…`;
            statusEl.className = 'form-status';
            try {
              const res = await apiPost('/api/v1/setup/connect-harness', { harness: h.id });
              const rulesSuffix = res.rules ? ` + rules (${res.rules.action})` : '';
              statusEl.textContent = `${res.action === 'updated' ? 'Updated' : 'Connected'} ${h.label} (${res.configPath}${rulesSuffix}). Reload ${h.label} MCP to activate.`;
              statusEl.className = 'form-status is-ok';
              ctx?.showNotice?.(`${h.label} paired with Hierarchy + OpenCode.`);
              await refresh();
              ctx?.onConnectionsChanged?.();
            } catch (err) {
              statusEl.textContent = errorMessage(err, `Could not connect ${h.label}.`);
              statusEl.className = 'form-status is-err';
            } finally {
              pairBtn.disabled = false;
            }
          });
          meta.append(pairBtn);
        }
        row.append(el('span', `status-indicator ${dotCls}`), info, meta);
        hList.append(row);
      }
      harnessesContainer.append(hList);
    }
  }

  function renderDataAndDiagnostics(diag) {
    if (!dataContainer) return;
    dataContainer.replaceChildren();

    // Import Projects & Old Data section
    const importSection = el('section', 'settings-section');
    importSection.append(el('h3', 'hud-section-title', 'IMPORT PROJECTS & DATA'));
    const importBox = el('div', 'setup-import-box');

    const pickFolder = async (input, { showHidden = false, prompt = 'Select Folder' } = {}) => {
      const native = window.webkit?.messageHandlers?.hierarchyApp;
      if (native && typeof native.postMessage === 'function') {
        const requestId = `pick_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        const picked = await new Promise((resolve) => {
          const prev = window.__hierarchyNativePickerResolve;
          let settled = false;
          let timer = null;
          const cleanup = () => {
            if (timer) clearTimeout(timer);
            if (window.__hierarchyNativePickerResolve === resolver) {
              if (typeof prev === 'function') window.__hierarchyNativePickerResolve = prev;
              else delete window.__hierarchyNativePickerResolve;
            }
          };
          function resolver(id, paths) {
            if (id !== requestId) {
              if (typeof prev === 'function') prev(id, paths);
              return;
            }
            if (settled) return;
            settled = true;
            cleanup();
            resolve(Array.isArray(paths) && paths[0] ? paths[0] : '');
          }
          window.__hierarchyNativePickerResolve = resolver;
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve('');
          }, 120000);
          try {
            native.postMessage({ action: 'pickProjectFolder', requestId, showHidden, prompt });
          } catch {
            settled = true;
            cleanup();
            resolve('');
          }
        });
        if (picked) input.value = picked;
      }
    };

    const makeImportRow = ({ placeholder, btnLabel, showHidden = false, prompt = 'Select Folder', onSubmit }) => {
      const row = el('div', 'setup-import-row');
      const input = el('input', 'field-input');
      input.type = 'text';
      input.placeholder = placeholder;
      const browseBtn = el('button', 'btn-secondary', 'Browse…');
      browseBtn.type = 'button';
      browseBtn.hidden = !window.webkit?.messageHandlers?.hierarchyApp;
      browseBtn.addEventListener('click', () => void pickFolder(input, { showHidden, prompt }));
      const goBtn = el('button', 'btn-secondary', btnLabel);
      goBtn.type = 'button';
      const msg = el('p', 'form-status');
      msg.hidden = true;
      goBtn.addEventListener('click', async () => {
        const val = input.value.trim();
        msg.hidden = false;
        if (!val) {
          msg.textContent = 'Enter or choose a folder path first.';
          msg.className = 'form-status is-err';
          return;
        }
        goBtn.disabled = true;
        msg.textContent = 'Importing…';
        msg.className = 'form-status';
        try {
          await onSubmit(val, msg);
        } catch (err) {
          msg.textContent = errorMessage(err, 'Import failed.');
          msg.className = 'form-status is-err';
        } finally {
          goBtn.disabled = false;
        }
      });
      row.append(input, browseBtn, goBtn);
      return { row, msg };
    };

    const projRow = makeImportRow({
      placeholder: 'Folder containing your project(s), e.g. ~/Documents/Roblox',
      btnLabel: 'Import Projects',
      onSubmit: async (folderPath, msg) => {
        const res = await apiPost('/api/v1/projects/import-folder', { folderPath });
        const count = Array.isArray(res.imported) ? res.imported.length : 0;
        const skipped = Array.isArray(res.skipped) ? res.skipped.length : 0;
        msg.textContent = `Imported ${count} project${count === 1 ? '' : 's'}${skipped ? ` (${skipped} skipped/already linked)` : ''}.`;
        msg.className = 'form-status is-ok';
        ctx?.showNotice?.(msg.textContent);
        if (typeof ctx?.onProjectsImported === 'function') await ctx.onProjectsImported(res);
      },
    });

    const homeRow = makeImportRow({
      placeholder: 'Old Hierarchy backup dir, e.g. ~/.hierarchy-backup',
      btnLabel: 'Import Backup',
      showHidden: true,
      prompt: 'Select Backup Folder',
      onSubmit: async (sourcePath, msg) => {
        const res = await apiPost('/api/v1/setup/import-home', { sourcePath });
        const s = res.summary || {};
        msg.textContent = `Merged ${s.projectsImported || 0} projects, ${s.memoryFilesCopied || 0} memory files, ${s.telemetryRowsAdded || 0} telemetry rows.`;
        msg.className = 'form-status is-ok';
        ctx?.showNotice?.(msg.textContent);
        if (typeof ctx?.onProjectsImported === 'function') await ctx.onProjectsImported(res);
      },
    });

    importBox.append(projRow.row, projRow.msg, homeRow.row, homeRow.msg);
    importSection.append(importBox);
    dataContainer.append(importSection);

    // Diagnostics
    const diagSection = el('section', 'settings-section');
    diagSection.append(el('h3', 'hud-section-title', 'DIAGNOSTICS'));
    const list = el('div', 'setup-checks');
    for (const check of Array.isArray(diag?.checks) ? diag.checks : []) {
      const row = el('div', 'setup-check-row');
      row.append(
        el('span', `status-indicator ${check.ok ? 'is-ok' : check.required ? 'is-err' : 'is-muted'}`),
        el('span', 'setup-check-name', check.label || check.name),
        el('span', 'setup-check-ver', check.ok ? (check.version || 'Found') : check.required ? 'Missing' : 'Optional'),
      );
      list.append(row);
    }
    diagSection.append(list);
    dataContainer.append(diagSection);

    // Manual Config Snippet (scrollable, never wraps mid-path)
    if (diag?.snippet) {
      const snipSection = el('section', 'settings-section');
      snipSection.append(el('h3', 'hud-section-title', 'MANUAL CONFIG SNIPPET'));
      snipSection.append(el('pre', 'code-block', JSON.stringify(diag.snippet, null, 2)));
      dataContainer.append(snipSection);
    }
  }

  async function refresh() {
    if (harnessesContainer && !harnessesContainer.children.length) {
      harnessesContainer.replaceChildren(el('p', 'form-status', 'Checking harnesses…'));
    }
    try {
      const data = await apiGet('/api/v1/setup/diagnostics');
      if (!destroyed) {
        renderHarnesses(data);
        renderDataAndDiagnostics(data);
      }
      return data;
    } catch (err) {
      if (!destroyed && harnessesContainer) {
        harnessesContainer.replaceChildren(el('p', 'form-status is-err', errorMessage(err, 'Diagnostics failed.')));
      }
      return null;
    }
  }

  return {
    refresh,
    destroy() {
      destroyed = true;
    },
  };
}
