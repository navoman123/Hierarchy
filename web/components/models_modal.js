// Engine & OpenCode Go Key panel rendered inside Settings -> "Engine & Data".
// Shows ONLY OpenCode Go API key (Antigravity connects via stdio MCP — no API key needed),
// active worker/grader models, and swarm concurrency (1..24).
// Security invariant: strictly createElement + textContent (zero raw HTML injection).

import { apiGet, apiPost, errorMessage } from '/components/api.js';

const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 24;

const FALLBACK_MODELS = Object.freeze([
  { key: 'deepseek', label: 'DeepSeek V4.1 Flash', id: 'opencode-go/deepseek-v4.1-flash-1214', color: 'blue', role: 'Worker' },
  { key: 'ember', label: 'Ember 1.1', id: 'opencode-go/muse-ember-1.1', color: 'red', role: 'Fast Worker' },
  { key: 'antigravityNeon', label: 'Antigravity Gemini 4 Neon', id: 'antigravity/gemini-4-neon', color: 'emerald', role: 'Grader' },
  { key: 'antigravityHeliumHigh', label: 'Antigravity Helium High', id: 'antigravity/helium-high', color: 'emerald', role: 'Grader' },
]);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function clampConcurrency(value, fallback = 6) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.round(num)));
}

function statusDisplay(status) {
  const clean = String(status || 'unavailable').toLowerCase();
  if (clean === 'ok') return { text: 'OK', tone: 'ok' };
  if (clean === 'available') return { text: 'Available', tone: 'ok' };
  if (clean === 'missing_key') return { text: 'Missing key', tone: 'muted' };
  if (clean === 'unauthorized') return { text: 'Unauthorized', tone: 'err' };
  if (clean === 'degraded') return { text: 'Degraded', tone: 'warn' };
  if (clean === 'unreachable') return { text: 'Unreachable', tone: 'err' };
  return { text: 'Unavailable', tone: 'err' };
}

function resolveActiveModels(payload) {
  const details = payload?.modelDetails && typeof payload.modelDetails === 'object' ? payload.modelDetails : {};
  const ids = payload?.models && typeof payload.models === 'object' ? payload.models : {};
  return FALLBACK_MODELS.map((fallback) => {
    const detail = details[fallback.key];
    return {
      key: fallback.key,
      label: detail?.label ? String(detail.label) : fallback.label,
      id: detail?.id ? String(detail.id) : ids[fallback.key] ? String(ids[fallback.key]) : fallback.id,
      color: fallback.color,
      role: fallback.role,
    };
  });
}

export function initModelsModal(ctx = {}, { container } = {}) {
  let latestPayload = null;
  let loadedConcurrency = 6;
  let loading = false;
  let saving = false;
  let destroyed = false;

  function renderPayload(payload, { statusMessage = '', statusTone = 'ok' } = {}) {
    if (!container || !payload || typeof payload !== 'object') return;
    latestPayload = payload;
    loadedConcurrency = clampConcurrency(payload.defaultSwarmConcurrency, 6);

    const providers = payload.providers && typeof payload.providers === 'object' ? payload.providers : {};
    const keys = (payload.keys && typeof payload.keys === 'object' ? payload.keys : null)
      || (payload.apiKeys && typeof payload.apiKeys === 'object' ? payload.apiKeys : {});
    const ocInfo = providers.opencodeGo || {};
    const ocKey = keys.opencodeGo || { hasKey: Boolean(ocInfo.hasKey), last4: ocInfo.last4 || null };
    const ocStatus = statusDisplay(ocInfo.status);

    container.replaceChildren();

    const section = el('section', 'settings-section');
    const header = el('div', 'section-header');
    header.append(el('h3', 'hud-section-title', 'OPENCODE ENGINE & KEYS'));
    const refreshBtn = el('button', 'btn-secondary', 'Refresh');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => void refresh());
    header.append(refreshBtn);
    section.append(header);

    const statusBanner = el('p', `form-status ${statusTone === 'error' ? 'is-err' : 'is-ok'}`, statusMessage);
    statusBanner.hidden = !statusMessage;
    section.append(statusBanner);

    // OpenCode Go health card + key form
    const form = el('form', 'settings-card form-stack');
    form.setAttribute('autocomplete', 'off');

    const top = el('div', 'card-top-row');
    const titleGroup = el('div', 'card-title-group');
    titleGroup.append(el('strong', 'card-title', 'OpenCode Go'));
    if (ocKey.hasKey) {
      titleGroup.append(el('span', 'chip chip-ok', ocKey.last4 ? `••••${ocKey.last4}` : 'Key set'));
    } else {
      titleGroup.append(el('span', 'chip', 'No key set'));
    }
    if (ocInfo.mode) titleGroup.append(el('span', 'chip', `Mode: ${String(ocInfo.mode)}`));
    const pill = el('span', `state-pill is-${ocStatus.tone}`);
    pill.append(el('span', `status-indicator is-${ocStatus.tone}`), el('span', null, ocStatus.text));
    top.append(titleGroup, pill);
    form.append(top);

    // Concurrency slider
    const concField = el('div', 'field-group');
    concField.append(el('label', 'field-label', 'Max Parallel Workers (Swarm Concurrency)'));
    const concRow = el('div', 'concurrency-row');
    const rangeInput = document.createElement('input');
    rangeInput.type = 'range';
    rangeInput.min = String(MIN_CONCURRENCY);
    rangeInput.max = String(MAX_CONCURRENCY);
    rangeInput.step = '1';
    rangeInput.value = String(loadedConcurrency);
    rangeInput.className = 'field-range';
    rangeInput.setAttribute('aria-label', 'Swarm concurrency slider');

    const numInput = document.createElement('input');
    numInput.type = 'number';
    numInput.min = String(MIN_CONCURRENCY);
    numInput.max = String(MAX_CONCURRENCY);
    numInput.step = '1';
    numInput.value = String(loadedConcurrency);
    numInput.className = 'field-input field-number';
    numInput.setAttribute('aria-label', 'Swarm concurrency count');

    rangeInput.addEventListener('input', () => {
      numInput.value = rangeInput.value;
    });
    numInput.addEventListener('input', () => {
      rangeInput.value = String(clampConcurrency(numInput.value, loadedConcurrency));
    });
    concRow.append(rangeInput, numInput);
    concField.append(concRow);
    form.append(concField);

    // OpenCode Go API key input
    const keyField = el('div', 'field-group');
    const keyTop = el('div', 'field-top-row');
    const keyLabel = el('label', 'field-label', 'OpenCode Go API Key');
    keyLabel.htmlFor = 'opencode-go-key-input';
    keyTop.append(keyLabel);

    let clearBox = null;
    if (ocKey.hasKey) {
      const clearLabel = el('label', 'checkbox-label');
      clearBox = document.createElement('input');
      clearBox.type = 'checkbox';
      clearLabel.append(clearBox, el('span', null, 'Clear saved key'));
      keyTop.append(clearLabel);
    }

    const keyInput = document.createElement('input');
    keyInput.id = 'opencode-go-key-input';
    keyInput.type = 'password';
    keyInput.className = 'field-input';
    keyInput.autocomplete = 'new-password';
    keyInput.spellcheck = false;
    keyInput.placeholder = ocKey.hasKey
      ? `Saved (${ocKey.last4 ? `••••${ocKey.last4}` : 'configured'}) — leave blank to keep`
      : 'Enter OpenCode Go API key…';

    if (clearBox) {
      clearBox.addEventListener('change', () => {
        keyInput.disabled = clearBox.checked;
        if (clearBox.checked) keyInput.value = '';
      });
    }
    keyField.append(keyTop, keyInput);
    form.append(keyField);

    form.append(el('p', 'card-footnote', 'Workers run through the OpenCode Go API. Antigravity connects locally via stdio MCP — no Antigravity API key is required.'));

    const actions = el('div', 'card-actions');
    const saveBtn = el('button', 'btn-primary', 'Save Settings');
    saveBtn.type = 'submit';
    actions.append(saveBtn);
    form.append(actions);

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (saving) return;

      const setInline = (msg, tone) => {
        statusBanner.textContent = msg;
        statusBanner.className = `form-status ${tone === 'error' ? 'is-err' : 'is-ok'}`;
        statusBanner.hidden = !msg;
      };

      const rawConc = Number(numInput.value);
      if (!Number.isInteger(rawConc) || rawConc < MIN_CONCURRENCY || rawConc > MAX_CONCURRENCY) {
        setInline(`Concurrency must be between ${MIN_CONCURRENCY} and ${MAX_CONCURRENCY}.`, 'error');
        return;
      }

      const patch = {};
      if (rawConc !== loadedConcurrency) patch.defaultSwarmConcurrency = rawConc;
      const trimmed = keyInput.value.trim();
      if (clearBox && clearBox.checked) patch.keys = { opencodeGo: '' };
      else if (trimmed) patch.keys = { opencodeGo: trimmed };

      if (!Object.keys(patch).length) {
        setInline('No changes to save.', 'ok');
        return;
      }

      saving = true;
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';

      void apiPost('/api/v1/settings/models', patch)
        .then((updated) => {
          if (destroyed) return;
          saving = false;
          renderPayload(updated, { statusMessage: 'Settings saved — health refreshed.', statusTone: 'ok' });
          ctx?.showNotice?.('Engine settings saved.');
        })
        .catch((err) => {
          if (destroyed) return;
          saving = false;
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save Settings';
          setInline(errorMessage(err, 'Could not save settings.'), 'error');
        });
    });

    section.append(form);

    // Active models list
    const modelsTitle = el('h3', 'hud-section-title', 'ACTIVE MODELS');
    const modelsList = el('ul', 'models-list');
    for (const model of resolveActiveModels(payload)) {
      const li = el('li', 'model-row');
      const left = el('div', 'model-row-left');
      left.append(el('span', `model-dot is-${model.color}`), el('span', 'model-label', model.label), el('span', 'chip', model.role));
      li.append(left, el('code', 'model-id', model.id));
      modelsList.append(li);
    }
    section.append(modelsTitle, modelsList);
    container.append(section);
  }

  async function refresh() {
    if (loading || destroyed || !container) return null;
    loading = true;
    if (!latestPayload) container.replaceChildren(el('p', 'form-status', 'Loading engine settings…'));
    try {
      const payload = await apiGet('/api/v1/settings/models');
      if (destroyed) return null;
      renderPayload(payload);
      return payload;
    } catch (err) {
      if (destroyed) return null;
      container.replaceChildren(el('p', 'form-status is-err', errorMessage(err, 'Could not load engine settings.')));
      return null;
    } finally {
      loading = false;
    }
  }

  return {
    refresh,
    destroy() {
      destroyed = true;
    },
  };
}
