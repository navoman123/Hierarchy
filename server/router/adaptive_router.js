/**
 * Outcome-Driven Adaptive Router using Decayed Beta-Bernoulli Thompson Sampling.
 *
 * Reads real worker outcomes from `<home>/swarm_telemetry.jsonl`, tracks exponentially
 * decayed pass/fail posteriors per (taskCategory, modelFamily), and auto-shifts routing:
 * - Promotes Ember -> DeepSeek when Ember's decayed pass rate in a category drops below 0.55 (>=4 obs)
 * - Flags `escalateToAntigravity: true` when DeepSeek also drops below 0.45 (>=4 obs)
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveHierarchyHome } from '../contracts.js';

const DEFAULT_DECAY = 0.96;
const PRIOR_ALPHA = 2.0;
const PRIOR_BETA = 1.0;
const MIN_OBSERVATIONS = 4;
const EMBER_PROMOTE_THRESHOLD = 0.55;
const DEEPSEEK_ESCALATE_THRESHOLD = 0.45;

const CATEGORY_RULES = [
  { category: 'bugfix', re: /\b(fix|bug|crash|error|broken|race|debug|regression|hotfix|null|undefined|exception)\b/i },
  { category: 'test', re: /\b(test|spec|unit[\s_-]*test|integration[\s_-]*test|coverage|assert|mock)\b/i },
  { category: 'refactor', re: /\b(refactor|rewrite|migrate|migration|restructure|decouple|extract|rename\s+across)\b/i },
  { category: 'ui', re: /\b(ui|css|style|layout|animation|component|button|modal|theme|glass|responsive)\b/i },
  { category: 'scaffold', re: /\b(scaffold|boilerplate|template|stub|crud|schema|generate)\b/i },
  { category: 'docs', re: /\b(readme|docs?|documentation|changelog|comment|typo|wording)\b/i },
];

export function classifyTaskCategory(prompt, title = '') {
  const text = `${String(title ?? '')} ${String(prompt ?? '')}`.trim();
  for (const rule of CATEGORY_RULES) {
    if (rule.re.test(text)) return rule.category;
  }
  return 'general';
}

function sampleGamma(shape, rng) {
  // Marsaglia and Tsang's method for shape >= 1
  if (shape < 1) {
    return sampleGamma(shape + 1, rng) * Math.pow(Math.max(1e-12, rng()), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let guard = 0; guard < 100; guard += 1) {
    let x;
    let v;
    do {
      const u1 = Math.max(1e-12, rng());
      const u2 = rng();
      x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(Math.max(1e-12, u)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return d;
}

export function sampleBeta(alpha, beta, rng = Math.random) {
  const x = sampleGamma(Math.max(0.1, alpha), rng);
  const y = sampleGamma(Math.max(0.1, beta), rng);
  return x + y > 0 ? x / (x + y) : 0.5;
}

function outcomeSucceeded(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.status !== 'done') return false;
  if (row.stallDetected === true) return false;
  if (row.verificationOk === false) return false;
  if (row.specConflict === true) return false;
  return true;
}

const VALID_CATEGORIES = new Set([...CATEGORY_RULES.map((r) => r.category), 'general']);

export class AdaptiveRouter {
  constructor({ home = null, decay = DEFAULT_DECAY, rng = Math.random } = {}) {
    this.home = home ? resolveHierarchyHome(home) : null;
    this.decay = decay;
    this.rng = rng;
    this._cache = null; // { filePath, mtimeMs, size, stats }
  }

  _telemetryPath() {
    if (!this.home) return null;
    return path.join(this.home, 'swarm_telemetry.jsonl');
  }

  loadPosteriors() {
    const filePath = this._telemetryPath();
    if (!filePath) return new Map();

    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      this._cache = null;
      return new Map();
    }
    if (
      this._cache &&
      this._cache.filePath === filePath &&
      this._cache.mtimeMs === stat.mtimeMs &&
      this._cache.size === stat.size
    ) {
      return this._cache.stats;
    }

    const stats = new Map(); // `${category}:${family}` -> { alpha, beta, count, successes, failures }
    let lines = [];
    try {
      lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
    } catch {
      return stats;
    }

    const ensure = (category, family) => {
      const key = `${category}:${family}`;
      let entry = stats.get(key);
      if (!entry) {
        entry = {
          category,
          modelFamily: family,
          alpha: PRIOR_ALPHA,
          beta: PRIOR_BETA,
          count: 0,
          successes: 0,
          failures: 0,
        };
        stats.set(key, entry);
      }
      return entry;
    };

    const record = (category, family, ok) => {
      if (family !== 'ember' && family !== 'deepseek') return;
      const entry = ensure(category, family);
      // Exponentially decay prior observations toward base prior so recent recoveries adapt fast.
      entry.alpha = PRIOR_ALPHA + (entry.alpha - PRIOR_ALPHA) * this.decay + (ok ? 1 : 0);
      entry.beta = PRIOR_BETA + (entry.beta - PRIOR_BETA) * this.decay + (ok ? 0 : 1);
      entry.count += 1;
      if (ok) entry.successes += 1;
      else entry.failures += 1;
    };

    // Process chronologically so exponential decay weights recent runs highest.
    for (const line of lines.slice(-500)) {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || row.status === 'stopped') continue;
      const category =
        typeof row.category === 'string' && VALID_CATEGORIES.has(row.category)
          ? row.category
          : classifyTaskCategory(row.taskPromptHint || '', row.taskTitle || '');
      if (row.retriedFrom === 'ember') {
        // Record the initial Ember stall as a failure for Ember, AND the DeepSeek retry outcome for DeepSeek.
        record(category, 'ember', false);
        record(category, 'deepseek', outcomeSucceeded(row));
      } else {
        record(category, row.modelFamily, outcomeSucceeded(row));
      }
    }

    this._cache = { filePath, mtimeMs: stat.mtimeMs, size: stat.size, stats };
    return stats;
  }

  recommend({ prompt, title = '', initialFamily = 'ember' } = {}) {
    const category = classifyTaskCategory(prompt, title);
    const stats = this.loadPosteriors();
    const ember = stats.get(`${category}:ember`) || null;
    const deepseek = stats.get(`${category}:deepseek`) || null;

    const emberMean = ember ? ember.alpha / (ember.alpha + ember.beta) : null;
    const deepseekMean = deepseek ? deepseek.alpha / (deepseek.alpha + deepseek.beta) : null;

    let recommendedFamily = initialFamily;
    let shifted = false;
    let escalateToAntigravity = false;
    let reason = `Kept ${initialFamily} for ${category}`;

    if (initialFamily === 'ember' && ember && ember.count >= MIN_OBSERVATIONS && emberMean < EMBER_PROMOTE_THRESHOLD) {
      recommendedFamily = 'deepseek';
      shifted = true;
      reason = `Auto-shifted ${category} from ember to deepseek (decayed ember pass rate ${Math.round(emberMean * 100)}% over ${ember.count} runs)`;
    } else if (
      initialFamily === 'ember' &&
      ember &&
      deepseek &&
      ember.count >= MIN_OBSERVATIONS &&
      deepseek.count >= MIN_OBSERVATIONS
    ) {
      const emberSample = sampleBeta(ember.alpha, ember.beta, this.rng);
      const deepseekSample = sampleBeta(deepseek.alpha, deepseek.beta, this.rng);
      // Promote only if DeepSeek wins Thompson sample by a clear reliability margin (>0.20)
      if (deepseekSample - emberSample > 0.2 && emberMean < 0.7) {
        recommendedFamily = 'deepseek';
        shifted = true;
        reason = `Thompson sampling promoted ${category} to deepseek (ember ${Math.round(emberMean * 100)}% vs deepseek ${Math.round(deepseekMean * 100)}%)`;
      }
    }

    if (
      recommendedFamily === 'deepseek' &&
      deepseek &&
      deepseek.count >= MIN_OBSERVATIONS &&
      deepseekMean < DEEPSEEK_ESCALATE_THRESHOLD
    ) {
      escalateToAntigravity = true;
      reason = `DeepSeek decayed pass rate for ${category} is ${Math.round(deepseekMean * 100)}% over ${deepseek.count} runs — recommend Antigravity`;
    }

    return {
      category,
      initialFamily,
      recommendedFamily,
      shifted,
      escalateToAntigravity,
      reason,
      posteriors: {
        ...(ember ? { ember: { mean: Math.round(emberMean * 1000) / 1000, count: ember.count } } : {}),
        ...(deepseek ? { deepseek: { mean: Math.round(deepseekMean * 1000) / 1000, count: deepseek.count } } : {}),
      },
    };
  }

  getSummary() {
    const stats = this.loadPosteriors();
    const out = [];
    for (const entry of stats.values()) {
      const mean = Math.round((entry.alpha / (entry.alpha + entry.beta)) * 1000) / 1000;
      out.push({
        category: entry.category,
        modelFamily: entry.modelFamily,
        count: entry.count,
        successes: entry.successes,
        failures: entry.failures,
        decayedPassRate: mean,
      });
    }
    return out.sort((a, b) => a.category.localeCompare(b.category) || a.modelFamily.localeCompare(b.modelFamily));
  }
}
