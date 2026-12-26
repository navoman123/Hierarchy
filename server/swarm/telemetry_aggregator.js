/**
 * Real Usage Telemetry Aggregator for Hierarchy v4.
 *
 * Stat-cached reader over `<home>/swarm_telemetry.jsonl` that separates measured
 * token-backed runs from legacy fallback estimates ($0.80/$0.40), computes
 * cache-hit %, worker spend vs. saved USD, and per-family pass/stall/retry rates.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveHierarchyHome } from '../contracts.js';

const MAX_RECENT_RUNS = 20;
const MAX_SCAN_LINES = 2000;
const cacheByPath = new Map(); // filePath -> { mtimeMs, size, data }

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round4(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

function emptyFamilyStats() {
  return {
    runs: 0,
    passed: 0,
    failed: 0,
    stalls: 0,
    retries: 0,
    passRatePct: 0,
    stallRatePct: 0,
    avgDurationMs: 0,
    totalDurationMs: 0,
    workerCostUsd: 0,
    usdSaved: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cacheHitPct: 0,
  };
}

export function createEmptyRealUsage() {
  return {
    hasData: false,
    totalRows: 0,
    measuredRuns: 0,
    estimatedRuns: 0,
    stoppedRuns: 0,
    totalWorkerCostUsd: 0,
    totalUsdSaved: 0,
    netSavingsUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cacheHitPct: 0,
    passRatePct: 0,
    stallRatePct: 0,
    byFamily: {
      deepseek: emptyFamilyStats(),
      ember: emptyFamilyStats(),
    },
    recentRuns: [],
  };
}

function hasMeasuredUsage(usage) {
  if (!usage || typeof usage !== 'object') return false;
  const input = Number(usage.inputTokens) || 0;
  const output = Number(usage.outputTokens) || 0;
  const cached = Number(usage.cachedReadTokens) || 0;
  const cost = Number(usage.workerCostUsd) || 0;
  return cost > 0 || input + output + cached >= 100;
}

function finalizeFamily(fam) {
  const decided = fam.runs;
  fam.passRatePct = decided > 0 ? Math.round((fam.passed / decided) * 100) : 0;
  fam.stallRatePct = decided > 0 ? Math.round((fam.stalls / decided) * 100) : 0;
  fam.avgDurationMs = decided > 0 ? Math.round(fam.totalDurationMs / decided) : 0;
  fam.workerCostUsd = round4(fam.workerCostUsd);
  fam.usdSaved = round2(fam.usdSaved);
  const totalIn = fam.inputTokens + fam.cachedReadTokens;
  fam.cacheHitPct = totalIn > 0 ? Math.round((fam.cachedReadTokens / totalIn) * 100) : 0;
  delete fam.totalDurationMs;
}

export function aggregateSwarmTelemetry(home) {
  const resolved = resolveHierarchyHome(home);
  const filePath = path.join(resolved, 'swarm_telemetry.jsonl');

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    cacheByPath.delete(filePath);
    return createEmptyRealUsage();
  }

  const cached = cacheByPath.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.data;
  }

  let lines;
  try {
    lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return createEmptyRealUsage();
  }

  const out = createEmptyRealUsage();
  const slice = lines.length > MAX_SCAN_LINES ? lines.slice(-MAX_SCAN_LINES) : lines;
  const recent = [];
  let totalPassed = 0;
  let totalStalls = 0;
  let totalCompleted = 0;

  for (const line of slice) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    out.totalRows += 1;

    if (row.status === 'stopped') {
      out.stoppedRuns += 1;
      continue;
    }

    const familyKey = row.modelFamily === 'deepseek' ? 'deepseek' : row.modelFamily === 'ember' ? 'ember' : null;
    const measured = hasMeasuredUsage(row.usage);
    const usage = row.usage && typeof row.usage === 'object' ? row.usage : null;
    const inputTokens = Math.max(0, Number(usage?.inputTokens) || 0);
    const outputTokens = Math.max(0, Number(usage?.outputTokens) || 0);
    const cachedReadTokens = Math.max(0, Number(usage?.cachedReadTokens) || 0);
    const workerCostUsd = Math.max(0, Number(usage?.workerCostUsd) || 0);
    const usdSaved = Math.max(0, Number(row.usdSaved) || 0);
    const durationMs = Math.max(0, Number(row.durationMs) || 0);
    const stalled = row.stallDetected === true;
    const passed = row.status === 'done' && !stalled && row.verificationOk !== false && row.specConflict !== true;

    out.hasData = true;
    if (measured) out.measuredRuns += 1;
    else out.estimatedRuns += 1;

    totalCompleted += 1;
    if (passed) totalPassed += 1;
    if (stalled) totalStalls += 1;

    out.inputTokens += inputTokens;
    out.outputTokens += outputTokens;
    out.cachedReadTokens += cachedReadTokens;
    out.totalWorkerCostUsd += workerCostUsd;
    out.totalUsdSaved += usdSaved;

    if (familyKey) {
      const fam = out.byFamily[familyKey];
      fam.runs += 1;
      if (passed) fam.passed += 1;
      else fam.failed += 1;
      if (stalled) fam.stalls += 1;
      if (row.retriedFrom) fam.retries += 1;
      fam.totalDurationMs += durationMs;
      fam.workerCostUsd += workerCostUsd;
      fam.usdSaved += usdSaved;
      fam.inputTokens += inputTokens;
      fam.outputTokens += outputTokens;
      fam.cachedReadTokens += cachedReadTokens;
    }

    recent.push({
      ts: typeof row.ts === 'string' ? row.ts : null,
      taskTitle: typeof row.taskTitle === 'string' ? row.taskTitle.slice(0, 64) : 'Task',
      modelFamily: familyKey || String(row.modelFamily || 'unknown'),
      status: passed ? 'done' : stalled ? 'stall' : String(row.status || 'error'),
      durationMs,
      measured,
      workerCostUsd: round4(workerCostUsd),
      usdSaved: round2(usdSaved),
      inputTokens,
      cachedReadTokens,
      ...(row.retriedFrom ? { retriedFrom: row.retriedFrom } : {}),
    });
  }

  out.totalWorkerCostUsd = round4(out.totalWorkerCostUsd);
  out.totalUsdSaved = round2(out.totalUsdSaved);
  out.netSavingsUsd = round2(out.totalUsdSaved - out.totalWorkerCostUsd);
  const totalIn = out.inputTokens + out.cachedReadTokens;
  out.cacheHitPct = totalIn > 0 ? Math.round((out.cachedReadTokens / totalIn) * 100) : 0;
  out.passRatePct = totalCompleted > 0 ? Math.round((totalPassed / totalCompleted) * 100) : 0;
  out.stallRatePct = totalCompleted > 0 ? Math.round((totalStalls / totalCompleted) * 100) : 0;
  finalizeFamily(out.byFamily.deepseek);
  finalizeFamily(out.byFamily.ember);
  out.recentRuns = recent.slice(-MAX_RECENT_RUNS).reverse();

  cacheByPath.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data: out });
  return out;
}

export function clearTelemetryAggregatorCache() {
  cacheByPath.clear();
}
