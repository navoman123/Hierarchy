/**
 * Hard Antigravity quota guard.
 *
 * Tracks explicit Antigravity dispatches in rolling 5h and 7d windows, enforces
 * an optional cooldown, and permanently forbids antigravity/helium-low. State is
 * persisted atomically under <home>/quota_guard.json. Telemetry never lives here.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANTIGRAVITY_GUARD_DEFAULTS,
  ERROR_CODES,
  MODEL_CATALOG,
  MODELS,
  TIERS,
  resolveHierarchyHome,
} from '../contracts.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WINDOW_5H_MS = 5 * HOUR_MS;
const WINDOW_7D_MS = 7 * DAY_MS;
const STATE_VERSION = 1;

const CAP_KEYS = [
  'rolling5hCap',
  'rolling7dCap',
  'cooldownMs',
  'failuresBeforeHeliumHigh',
  'failuresBeforeGeminiNeon',
];

function normalizeCaps(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const caps = {};
  for (const key of CAP_KEYS) {
    const value = Number(source[key]);
    const fallback = ANTIGRAVITY_GUARD_DEFAULTS[key];
    caps[key] = Number.isFinite(value) && value >= 0 ? value : fallback;
  }
  return caps;
}

function atomicWriteJson(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // best effort temp cleanup
    }
    throw error;
  }
}

function readState(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const dispatches = Array.isArray(parsed.dispatches)
      ? parsed.dispatches.filter((ts) => typeof ts === 'number' && Number.isFinite(ts))
      : [];
    const cooldownUntil =
      typeof parsed.cooldownUntil === 'number' && Number.isFinite(parsed.cooldownUntil)
        ? parsed.cooldownUntil
        : null;
    return { dispatches, cooldownUntil };
  } catch {
    // Corrupt or unreadable guard state degrades to empty state.
    return null;
  }
}

export class QuotaGuardError extends Error {
  constructor(message = 'Quota guard blocked dispatch', options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    super(message);
    this.name = 'QuotaGuardError';
    this.code = opts.code ?? ERROR_CODES.QUOTA_GUARD;
    const statusCode =
      opts.statusCode ??
      (opts.reason === 'forbidden_model' || opts.check?.reason === 'forbidden_model' ? 403 : 429);
    this.statusCode = statusCode;
    const merged = {};
    if (opts.check && typeof opts.check === 'object') {
      for (const [key, value] of Object.entries(opts.check)) {
        if (key !== 'caps') merged[key] = value;
      }
    }
    if (opts.details && typeof opts.details === 'object') Object.assign(merged, opts.details);
    merged.reason = merged.reason ?? opts.reason ?? opts.check?.reason ?? null;
    merged.targetModel = opts.targetModel ?? merged.targetModel ?? null;
    this.details = merged;
    this.reason = merged.reason;
    this.targetModel = merged.targetModel;
  }
}

export class QuotaGuard {
  constructor({
    home = resolveHierarchyHome(),
    now = () => Date.now(),
    caps = {},
    persist = true,
  } = {}) {
    this.home = resolveHierarchyHome(home);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.caps = normalizeCaps({ ...ANTIGRAVITY_GUARD_DEFAULTS, ...(caps || {}) });
    this.persist = persist !== false;
    this.statePath = path.join(this.home, 'quota_guard.json');
    this.dispatches = [];
    this.cooldownUntil = null;
    this.cooldownReason = null;

    if (this.persist) {
      const loaded = readState(this.statePath);
      if (loaded) {
        this.dispatches = loaded.dispatches;
        this.cooldownUntil = loaded.cooldownUntil;
      }
    }
  }

  _resolveNow(now) {
    if (typeof now === 'number' && Number.isFinite(now)) return now;
    const value = this.now();
    return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
  }

  _isAntigravity(targetModel) {
    const entry = MODEL_CATALOG[targetModel];
    return Boolean(entry && (entry.antigravity === true || entry.tier === TIERS.TIER2));
  }

  _compute(nowMs) {
    const cutoff7d = nowMs - WINDOW_7D_MS;
    const cutoff5h = nowMs - WINDOW_5H_MS;
    let used5h = 0;
    let used7d = 0;
    for (const ts of this.dispatches) {
      if (ts >= cutoff7d) used7d += 1;
      if (ts >= cutoff5h) used5h += 1;
    }
    const remaining5h = Math.max(0, this.caps.rolling5hCap - used5h);
    const remaining7d = Math.max(0, this.caps.rolling7dCap - used7d);
    const cooldownUntil =
      typeof this.cooldownUntil === 'number' && this.cooldownUntil > nowMs
        ? this.cooldownUntil
        : null;
    return { used5h, used7d, remaining5h, remaining7d, cooldownUntil };
  }

  check(targetModel, { now } = {}) {
    const nowMs = this._resolveNow(now);
    const computed = this._compute(nowMs);
    const base = {
      used5h: computed.used5h,
      used7d: computed.used7d,
      remaining5h: computed.remaining5h,
      remaining7d: computed.remaining7d,
      cooldownUntil: computed.cooldownUntil,
      caps: { ...this.caps },
    };

    if (targetModel === MODELS.ANTIGRAVITY_FORBIDDEN) {
      return { allowed: false, reason: 'forbidden_model', ...base };
    }

    if (!this._isAntigravity(targetModel)) {
      return { allowed: true, ...base };
    }

    let reason;
    if (computed.cooldownUntil !== null) {
      reason = 'cooldown';
    } else if (computed.used5h >= this.caps.rolling5hCap) {
      reason = 'rolling_5h_cap';
    } else if (computed.used7d >= this.caps.rolling7dCap) {
      reason = 'rolling_7d_cap';
    }

    if (reason) return { allowed: false, reason, ...base };
    return { allowed: true, ...base };
  }

  authorize(targetModel, opts = {}) {
    const result = this.check(targetModel, opts);
    if (result.allowed) return result;
    const reason = result.reason || 'quota_guard';
    const messages = {
      forbidden_model: `${targetModel} is permanently forbidden`,
      cooldown: `Antigravity cooldown active until ${result.cooldownUntil}`,
      rolling_5h_cap: `Antigravity 5h rolling cap reached (${result.used5h}/${this.caps.rolling5hCap})`,
      rolling_7d_cap: `Antigravity 7d rolling cap reached (${result.used7d}/${this.caps.rolling7dCap})`,
    };
    throw new QuotaGuardError(messages[reason] || `Quota guard denied ${targetModel}: ${reason}`, {
      reason,
      targetModel,
      statusCode: reason === 'forbidden_model' ? 403 : 429,
      check: result,
    });
  }

  recordDispatch(targetModel, { at } = {}) {
    const nowMs = this._resolveNow(at);
    this.authorize(targetModel, { now: nowMs });
    const cutoff7d = nowMs - WINDOW_7D_MS;
    this.dispatches = this.dispatches.filter((ts) => ts >= cutoff7d);
    this.dispatches.push(nowMs);
    if (typeof this.cooldownUntil === 'number' && this.cooldownUntil <= nowMs) {
      this.cooldownUntil = null;
      this.cooldownReason = null;
    }
    this._save(nowMs);
    return { allowed: true, ...this.snapshot({ now: nowMs }) };
  }

  startCooldown(ms = this.caps.cooldownMs, { reason } = {}) {
    const duration =
      typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : this.caps.cooldownMs;
    const nowMs = this._resolveNow();
    this.cooldownUntil = nowMs + duration;
    this.cooldownReason = reason ?? null;
    this._save(nowMs);
    return this.snapshot({ now: nowMs });
  }

  clearCooldown() {
    const nowMs = this._resolveNow();
    this.cooldownUntil = null;
    this.cooldownReason = null;
    this._save(nowMs);
    return this.snapshot({ now: nowMs });
  }

  snapshot({ now } = {}) {
    const nowMs = this._resolveNow(now);
    const computed = this._compute(nowMs);
    const cutoff7d = nowMs - WINDOW_7D_MS;
    return {
      used5h: computed.used5h,
      used7d: computed.used7d,
      remaining5h: computed.remaining5h,
      remaining7d: computed.remaining7d,
      cooldownUntil: computed.cooldownUntil,
      caps: { ...this.caps },
      dispatches: this.dispatches.filter((ts) => ts >= cutoff7d),
    };
  }

  reset() {
    const nowMs = this._resolveNow();
    this.dispatches = [];
    this.cooldownUntil = null;
    this.cooldownReason = null;
    this._save(nowMs);
    return this.snapshot({ now: nowMs });
  }

  _save(nowMs = this._resolveNow()) {
    if (!this.persist) return;
    atomicWriteJson(this.statePath, {
      version: STATE_VERSION,
      dispatches: this.dispatches,
      cooldownUntil: this.cooldownUntil,
      cooldownReason: this.cooldownReason,
      updatedAt: new Date(nowMs).toISOString(),
    });
  }
}

export function createQuotaGuard(options = {}) {
  return new QuotaGuard(options);
}
