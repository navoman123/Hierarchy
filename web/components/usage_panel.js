// Detailed Worker Stats Panel ("Usage" tab) — renders real swarm_telemetry.jsonl metrics.
// Plain-English labels, ZERO fake "$ Saved" or "100% Offloaded" estimates.
// Toggleable via Settings -> Preferences -> "Show detailed stats" (ON by default).
// Security invariant: strictly createElement + textContent (zero raw HTML injection).

import { apiGet, errorMessage } from '/components/api.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function fmtUsd(value, digits = 2) {
  const n = Number(value) || 0;
  return `$${n.toFixed(digits)}`;
}

function fmtDur(ms) {
  const n = Number(ms) || 0;
  if (!n) return '—';
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(1)}s`;
}

function kpiCard(label, value, sub, title) {
  const card = el('div', 'usage-kpi');
  if (title) card.title = title;
  card.append(
    el('div', 'usage-kpi-label', label),
    el('div', 'usage-kpi-value', value),
    ...(sub ? [el('div', 'usage-kpi-sub', sub)] : []),
  );
  return card;
}

export function initUsagePanel(container) {
  if (!container) return { refresh() {}, render() {}, destroy() {} };

  function render(telemetry) {
    container.replaceChildren();
    const real = telemetry?.realUsage;

    if (!real || !real.hasData) {
      const empty = el('div', 'usage-empty');
      empty.append(
        el('strong', null, 'No worker stats yet'),
        el('p', null, 'Once Antigravity hands tasks to DeepSeek or Ember, real run counts, clean pass rates, cache reuse, and OpenCode spend appear here.'),
      );
      container.append(empty);
      return;
    }

    const dsRuns = real.byFamily?.deepseek?.runs || 0;
    const emRuns = real.byFamily?.ember?.runs || 0;
    const totalRuns = dsRuns + emRuns || (real.measuredRuns + real.estimatedRuns);

    // Honest, plain-English KPI grid (zero fake "$ Saved" math)
    const grid = el('div', 'usage-kpi-grid');
    grid.append(
      kpiCard(
        'Worker Runs',
        String(totalRuns),
        `${dsRuns} DeepSeek · ${emRuns} Ember`,
        'Total completed tasks sent to OpenCode workers (excludes tasks Antigravity handled directly).',
      ),
      kpiCard(
        'Clean Passes',
        `${real.passRatePct}%`,
        `${real.stallRatePct}% stalled`,
        'Runs that finished without errors, stalls, failed checks, or spec conflicts.',
      ),
      kpiCard(
        'Cache Reuse',
        `${real.cacheHitPct}%`,
        `${real.cachedReadTokens.toLocaleString()} cached tok`,
        'Share of OpenCode input tokens served from prompt cache (cuts cost and wait time).',
      ),
      kpiCard(
        'OpenCode Spend',
        fmtUsd(real.totalWorkerCostUsd, real.totalWorkerCostUsd < 1 ? 3 : 2),
        `${real.measuredRuns} tracked run${real.measuredRuns === 1 ? '' : 's'}`,
        'Actual billable USD reported by OpenCode for runs with measured token usage.',
      ),
    );
    container.append(grid);

    if (real.estimatedRuns > 0) {
      container.append(
        el(
          'p',
          'usage-note',
          `${real.measuredRuns} run${real.measuredRuns === 1 ? '' : 's'} reported exact OpenCode tokens; ${real.estimatedRuns} older run${real.estimatedRuns === 1 ? '' : 's'} did not report tokens.`,
        ),
      );
    }

    // Per-worker reliability table
    container.append(el('h3', 'hud-section-title', 'WORKER RELIABILITY'));
    const table = el('div', 'usage-table');
    const header = el('div', 'usage-row usage-row-head');
    for (const col of ['Worker', 'Runs', 'Clean', 'Stall', 'Avg', 'Spend']) {
      header.append(el('span', null, col));
    }
    table.append(header);

    for (const [key, label] of [['deepseek', 'DeepSeek'], ['ember', 'Ember']]) {
      const fam = real.byFamily?.[key];
      if (!fam) continue;
      const row = el('div', `usage-row is-${key}`);
      row.append(
        el('span', 'usage-fam', label),
        el('span', 'num', String(fam.runs)),
        el('span', 'num', `${fam.passRatePct}%`),
        el('span', 'num', `${fam.stallRatePct}%`),
        el('span', 'num', fmtDur(fam.avgDurationMs)),
        el('span', 'num', fmtUsd(fam.workerCostUsd, 3)),
      );
      table.append(row);
    }
    container.append(table);

    // Recent runs list (single-line duration & spend; never wraps)
    if (Array.isArray(real.recentRuns) && real.recentRuns.length) {
      container.append(el('h3', 'hud-section-title', 'RECENT RUNS'));
      const list = el('ul', 'usage-recent');
      for (const r of real.recentRuns.slice(0, 12)) {
        const li = el('li', `usage-recent-item is-${r.status}`);
        const left = el('div', 'usage-recent-left');
        left.append(
          el('span', `mgraph-badge badge-${r.modelFamily === 'deepseek' ? 'blue' : 'red'}`, r.modelFamily === 'deepseek' ? 'DS' : 'EM'),
          el('span', 'usage-recent-title', r.taskTitle || 'Task'),
        );
        const right = el('div', 'usage-recent-right');
        const costText = r.measured ? fmtUsd(r.workerCostUsd, r.workerCostUsd < 0.01 ? 4 : 3) : 'untracked';
        right.append(
          el('span', 'usage-recent-meta num', fmtDur(r.durationMs)),
          el('span', `usage-recent-cost num${r.measured ? '' : ' is-muted'}`, costText),
        );
        li.append(left, right);
        list.append(li);
      }
      container.append(list);
    }
  }

  async function refresh() {
    try {
      const data = await apiGet('/api/v1/telemetry');
      if (data?.telemetry) render(data.telemetry);
    } catch (err) {
      container.replaceChildren(el('p', 'usage-note', errorMessage(err, 'Could not load usage stats.')));
    }
  }

  return { refresh, render, destroy() {} };
}
