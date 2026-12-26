/**
 * Scope Auto-Router.
 *
 * Deterministic, offline rule engine with an optional injectable Tier-0 LLM
 * tie-breaker. Manual overrides, multimodal attachments, deep-reasoning rules,
 * creative direction, fan-out, mechanical work, trivial Q&A and Tier 2
 * approval-gated Antigravity routing all share one RouteDecision contract.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANTIGRAVITY_GUARD_DEFAULTS,
  ERROR_CODES,
  MODEL_CATALOG,
  MODELS,
  OVERRIDES,
  OVERRIDE_PREFIXES,
  ROUTE_CATEGORIES,
  ROUTE_TIERS,
  TIERS,
  computeQuotaSavedPct,
  createEmptyTelemetry,
  createRouteDecision,
  quotaImpactForTier,
  resolveHierarchyHome,
  summarizeAttachments,
  validateRouteDecision,
} from '../contracts.js';
import { QuotaGuard, QuotaGuardError } from './quota_guard.js';

const DEFAULT_CONFIG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../config/routing_rules.json',
);

const TIER_DEFAULT_MODEL = Object.freeze({
  [TIERS.TIER1A]: MODELS.EMBER,
  [TIERS.TIER1B]: MODELS.DEEPSEEK,
});

const MANUAL_OVERRIDE_MODELS = Object.freeze({
  ember: { tier: TIERS.TIER1A, targetModel: MODELS.EMBER },
  deepseek: { tier: TIERS.TIER1B, targetModel: MODELS.DEEPSEEK },
});

const OVERRIDE_TOKEN_RE = /(^|\s)@(auto|ember|deepseek|oracle)(?=$|[\s,;:])/gi;
const MAX_FAILURE_ENTRIES = 500;

/**
 * Antigravity Gemini 4 Neon baseline pricing used to estimate USD savings for
 * offloaded runs. Rates are per 1M tokens.
 */
export const GEMINI_NEON_PRICING = Object.freeze({
  baselineModel: MODELS.ANTIGRAVITY_GEMINI_NEON,
  inputPerMillionTokens: 3,
  outputPerMillionTokens: 15,
});

/**
 * Fallback per-run USD savings when a run provides neither an explicit
 * usdSaved/estimatedUsdSaved value nor token counts. Antigravity runs save $0.
 */
export const DEFAULT_OFFLOADED_USD_SAVINGS = Object.freeze({
  [MODELS.DEEPSEEK]: 0.8,
  [MODELS.EMBER]: 0.4,
});

const BASELINE_MODEL = MODELS.ANTIGRAVITY_GEMINI_NEON;

export function loadRoutingRules(configPath) {
  const resolved = path.resolve(configPath || DEFAULT_CONFIG_PATH);
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (error) {
    throw new Error(`Failed to read routing rules at ${resolved}: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid routing rules JSON at ${resolved}: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Routing rules at ${resolved} must be a JSON object`);
  }
  if (!parsed.ruleGroups || typeof parsed.ruleGroups !== 'object') {
    throw new Error(`Routing rules at ${resolved} are missing ruleGroups`);
  }
  return parsed;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileKeyword(keyword) {
  const normalized = String(keyword ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) return null;
  let source = escapeRegExp(normalized).replace(/\s+/g, '\\s+').replace(/\\-/g, '[\\s-]+');
  if (/^[a-z0-9]/i.test(normalized)) source = `\\b${source}`;
  if (/[a-z0-9]$/i.test(normalized)) source = `${source}\\b`;
  return new RegExp(source, 'i');
}

function compilePatterns(patterns) {
  const compiled = [];
  for (const entry of Array.isArray(patterns) ? patterns : []) {
    try {
      if (typeof entry === 'string') {
        compiled.push(new RegExp(entry, 'i'));
      } else if (entry && typeof entry === 'object' && typeof entry.regex === 'string') {
        compiled.push(new RegExp(entry.regex, entry.flags || 'i'));
      }
    } catch (error) {
      throw new Error(`Invalid routing regex ${JSON.stringify(entry)}: ${error.message}`);
    }
  }
  return compiled;
}

function compileRuleEntry(entry) {
  const keywords = (Array.isArray(entry.keywords) ? entry.keywords : [])
    .map(compileKeyword)
    .filter(Boolean);
  return {
    id: entry.id,
    patterns: compilePatterns(entry.patterns),
    keywords,
  };
}

function compileRuleGroup(entries) {
  const list = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object' || !entry.id) continue;
    list.push(compileRuleEntry(entry));
  }
  return list;
}

const compiledRulesCache = new WeakMap();

function compileRules(rules) {
  if (rules && typeof rules === 'object' && compiledRulesCache.has(rules)) {
    return compiledRulesCache.get(rules);
  }
  const groups = rules.ruleGroups || {};
  const quota = { ...ANTIGRAVITY_GUARD_DEFAULTS, ...(rules.quotaGuard || {}) };
  const compiled = {
    multimodal: compileRuleGroup(groups.multimodal),
    flagshipUi: compileRuleGroup(groups.flagship_ui),
    deep: compileRuleGroup(groups.deep_reasoning),
    creative: compileRuleGroup(groups.creative_direction),
    fanout: compileRuleGroup(groups.fanout),
    mechanical: compileRuleGroup(groups.mechanical),
    trivial: compileRuleGroup(groups.trivial),
    awakened: compileRuleGroup([
      {
        id: 'flagship.awakened',
        keywords: rules.flagshipUiAwakenedKeywords || [],
      },
    ]),
    trivialExcludes: compilePatterns(rules.trivialExcludePatterns),
    failuresBeforeHeliumHigh: quota.failuresBeforeHeliumHigh,
    failuresBeforeGeminiNeon: quota.failuresBeforeGeminiNeon,
  };

  for (const [field, target] of [
    ['multimodalKeywords', 'multimodal'],
    ['creativeKeywords', 'creative'],
    ['flagshipUiKeywords', 'flagshipUi'],
  ]) {
    if (Array.isArray(rules[field]) && rules[field].length > 0) {
      compiled[target] = compiled[target].concat(
        compileRuleGroup([{ id: `${field.replace(/Keywords$/, '')}.keywords`, keywords: rules[field] }]),
      );
    }
  }
  if (Array.isArray(rules.testCommandPatterns) && rules.testCommandPatterns.length > 0) {
    compiled.mechanical = compiled.mechanical.concat(
      compileRuleGroup([
        { id: 'mechanical.test_command', patterns: rules.testCommandPatterns },
      ]),
    );
  }

  if (rules && typeof rules === 'object') compiledRulesCache.set(rules, compiled);
  return compiled;
}

function matchEntries(entries, text) {
  for (const entry of entries) {
    for (const pattern of entry.patterns) {
      if (pattern.test(text)) return entry.id;
    }
    for (const keyword of entry.keywords) {
      if (keyword.test(text)) return entry.id;
    }
  }
  return null;
}

function matchesAnyPattern(patterns, text) {
  for (const pattern of patterns) {
    if (pattern.test(text)) return true;
  }
  return false;
}

function unquotePrompt(value) {
  const raw = String(value ?? '');
  const trimmed = raw.trim();
  if (trimmed.length < 2) return raw;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === '"' || first === "'") && first === last) {
    if (first === '"') {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string') return parsed;
      } catch {
        // fall through to manual unquote
      }
    }
    const inner = trimmed.slice(1, -1);
    if (!inner.includes(first)) {
      return inner.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\(["'])/g, '$1');
    }
  }
  return raw;
}

function badOverrideError(value) {
  const error = new Error(
    `Invalid routing override: ${JSON.stringify(value)}. Expected auto, ember, deepseek, or oracle (optionally prefixed with @).`,
  );
  error.code = ERROR_CODES.BAD_REQUEST;
  return error;
}

function normalizeExplicitOverride(value) {
  if (value === undefined || value === null) return { provided: false, override: null };
  if (typeof value !== 'string') throw badOverrideError(value);
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return { provided: false, override: null };
  const key = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
  if (!(key in OVERRIDE_PREFIXES)) throw badOverrideError(value);
  const mapped = OVERRIDE_PREFIXES[key];
  const override = mapped === 'auto' ? null : mapped;
  if (!OVERRIDES.includes(mapped)) throw badOverrideError(value);
  return { provided: true, override };
}

/**
 * Parse an explicit override option and inline @auto/@ember/@deepseek/@oracle
 * tokens. The explicit option wins; inline tokens are always stripped from the
 * returned prompt.
 */
export function parseOverride(promptText, explicitOverride) {
  const original = typeof promptText === 'string' ? promptText : String(promptText ?? '');
  const explicit = normalizeExplicitOverride(explicitOverride);

  let inlineOverride = null;
  let inlineToken = null;
  let stripped = original.replace(OVERRIDE_TOKEN_RE, (match, leading, token) => {
    const mapped = OVERRIDE_PREFIXES[`@${token.toLowerCase()}`];
    if (mapped) {
      inlineOverride = mapped === 'auto' ? null : mapped;
      inlineToken = `@${token.toLowerCase()}`;
    }
    return leading;
  });
  stripped = stripped
    .replace(/^[\s,;:\-–—]+/, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  if (!stripped && original.trim()) stripped = original.trim();

  const override = explicit.provided ? explicit.override : inlineOverride;
  return {
    prompt: stripped,
    override,
    inlineOverride,
    inlineToken,
    explicitOverride: explicit.override,
    explicitProvided: explicit.provided,
  };
}

function normalizeInput(input, envOptions = {}) {
  let rawPrompt = '';
  let attachments = [];
  let override = null;
  let failureCount = 0;
  let runId = null;
  let tieBreaker = null;

  if (typeof input === 'string') {
    rawPrompt = input;
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    const candidate =
      input.prompt ?? input.text ?? input.message ?? input.rawPrompt ?? input.query ?? '';
    rawPrompt = typeof candidate === 'string' ? candidate : String(candidate ?? '');
    attachments = Array.isArray(input.attachments) ? input.attachments : [];
    override = input.override ?? null;
    const fc = Number(input.failureCount);
    failureCount = Number.isFinite(fc) && fc > 0 ? Math.floor(fc) : 0;
    runId = input.runId != null ? String(input.runId) : null;
    tieBreaker = typeof input.tieBreaker === 'function' ? input.tieBreaker : null;
  } else if (input !== undefined && input !== null) {
    rawPrompt = String(input);
  }

  if (envOptions.override !== undefined && envOptions.override !== null) {
    override = envOptions.override;
  }
  if (Array.isArray(envOptions.attachments)) attachments = envOptions.attachments;
  if (envOptions.failureCount !== undefined) {
    const fc = Number(envOptions.failureCount);
    failureCount = Number.isFinite(fc) && fc > 0 ? Math.floor(fc) : 0;
  }

  return {
    prompt: unquotePrompt(rawPrompt),
    attachments,
    override,
    failureCount,
    runId,
    tieBreaker,
  };
}

function currentMs(nowFn) {
  const value = typeof nowFn === 'function' ? nowFn() : nowFn;
  return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
}

function buildDecision(compiled, summary, guard, nowFn, spec) {
  const tier = spec.tier;
  const partial = {
    targetModel: spec.targetModel,
    tier,
    category: spec.category,
    reason: spec.reason,
    estimatedQuotaImpact: quotaImpactForTier(tier),
    requiresApproval: tier === TIERS.TIER2,
    override: spec.override ?? null,
    matchedRule: spec.matchedRule ?? null,
    confidence: spec.confidence ?? null,
    attachments: summary,
  };
  const decision = createRouteDecision(partial);
  if (tier === TIERS.TIER2 && guard) {
    decision.quotaGuard = guard.check(decision.targetModel, { now: currentMs(nowFn) });
  }
  const validation = validateRouteDecision(decision);
  if (!validation.valid) {
    throw new Error(`Router produced an invalid RouteDecision: ${validation.errors.join('; ')}`);
  }
  return decision;
}

function classifyNormalized(norm, compiled, guard, nowFn) {
  const parsed = parseOverride(norm.prompt, norm.override);
  const summary = summarizeAttachments(norm.attachments);
  const prompt = parsed.prompt;

  const make = (tier, targetModel, category, reason, extra = {}) =>
    buildDecision(compiled, summary, guard, nowFn, {
      tier,
      targetModel,
      category,
      reason,
      override: extra.override ?? null,
      matchedRule: extra.matchedRule ?? null,
      confidence: extra.confidence ?? null,
    });

  // 1. Explicit @oracle override is always Antigravity Tier 2, approval-gated.
  if (parsed.override === 'oracle') {
    const awakened = Boolean(matchEntries(compiled.awakened, prompt));
    const targetModel = awakened ? MODELS.ANTIGRAVITY_GEMINI_NEON : MODELS.ANTIGRAVITY_HELIUM_HIGH;
    return make(
      TIERS.TIER2,
      targetModel,
      'manual_override',
      awakened
        ? 'Manual @oracle override with awakened/flagship cues; Antigravity Gemini 4 Neon requires approval'
        : 'Manual @oracle override; Antigravity Helium High requires approval',
      { override: 'oracle', matchedRule: 'override:oracle', confidence: 1 },
    );
  }

  // 2. Explicit @ember/@deepseek overrides win over content and failures.
  if (parsed.override && MANUAL_OVERRIDE_MODELS[parsed.override]) {
    const mapped = MANUAL_OVERRIDE_MODELS[parsed.override];
    return make(
      mapped.tier,
      mapped.targetModel,
      'manual_override',
      `Manual @${parsed.override} override`,
      {
        override: parsed.override,
        matchedRule: `override:${parsed.override}`,
        confidence: 1,
      },
    );
  }

  // 3. Strike escalation for repeated Tier 1 failures (never overrides manual).
  if (norm.failureCount >= compiled.failuresBeforeGeminiNeon) {
    return make(
      TIERS.TIER2,
      MODELS.ANTIGRAVITY_GEMINI_NEON,
      'escalation',
      `Strike escalation after ${norm.failureCount} failures reached Gemini 4 Neon threshold; requires approval`,
      { matchedRule: 'escalation:failure_count', confidence: 1 },
    );
  }
  if (norm.failureCount >= compiled.failuresBeforeHeliumHigh) {
    return make(
      TIERS.TIER2,
      MODELS.ANTIGRAVITY_HELIUM_HIGH,
      'escalation',
      `Strike escalation after ${norm.failureCount} failures reached Helium High threshold; requires approval`,
      { matchedRule: 'escalation:failure_count', confidence: 1 },
    );
  }

  // 4. Multimodal attachments and visual/audio requests route natively to Ember.
  if (summary.multimodal) {
    return make(
      TIERS.TIER1A,
      MODELS.EMBER,
      'multimodal',
      `Multimodal attachment (${summary.kinds.join(', ')}) routed to Ember`,
      { matchedRule: 'multimodal.attachments', confidence: 0.98 },
    );
  }
  const multimodalRule = matchEntries(compiled.multimodal, prompt);
  if (multimodalRule) {
    return make(
      TIERS.TIER1A,
      MODELS.EMBER,
      'multimodal',
      `Multimodal or visual/audio request matched ${multimodalRule}`,
      { matchedRule: multimodalRule, confidence: 0.95 },
    );
  }

  // 5. Greenfield flagship UI / premium motion auto-detection -> Tier 2 approval.
  const flagshipRule = matchEntries(compiled.flagshipUi, prompt);
  if (flagshipRule) {
    return make(
      TIERS.TIER2,
      MODELS.ANTIGRAVITY_GEMINI_NEON,
      'flagship_ui',
      `Greenfield flagship UI/motion request matched ${flagshipRule}; Antigravity Gemini 4 Neon requires approval`,
      { matchedRule: flagshipRule, confidence: 0.92 },
    );
  }

  // 6. Deep reasoning wins over mechanical, trivial and generic brainstorm rules.
  const deepRule = matchEntries(compiled.deep, prompt);
  if (deepRule) {
    return make(
      TIERS.TIER1B,
      MODELS.DEEPSEEK,
      'deep_reasoning',
      `Deep reasoning task matched ${deepRule}`,
      { matchedRule: deepRule, confidence: 0.9 },
    );
  }

  // 7. Creative direction -> Ember (Tier 1a).
  const creativeRule = matchEntries(compiled.creative, prompt);
  if (creativeRule) {
    return make(
      TIERS.TIER1A,
      MODELS.EMBER,
      'creative_direction',
      `Creative direction task matched ${creativeRule}`,
      { matchedRule: creativeRule, confidence: 0.88 },
    );
  }

  // 8. Parallel exploration / fan-out.
  const fanoutRule = matchEntries(compiled.fanout, prompt);
  if (fanoutRule) {
    return make(
      TIERS.TIER1A,
      MODELS.EMBER,
      'fanout',
      `Parallel exploration or fan-out task matched ${fanoutRule}`,
      { matchedRule: fanoutRule, confidence: 0.86 },
    );
  }

  // 9. Mechanical / local / boilerplate engineering.
  const mechanicalRule = matchEntries(compiled.mechanical, prompt);
  if (mechanicalRule) {
    return make(
      TIERS.TIER1A,
      MODELS.EMBER,
      'mechanical',
      `Mechanical or local engineering task matched ${mechanicalRule}`,
      { matchedRule: mechanicalRule, confidence: 0.82 },
    );
  }

  // 10. Conservative trivial Q&A / lightweight helper tasks.
  if (
    summary.count === 0 &&
    !matchesAnyPattern(compiled.trivialExcludes, prompt)
  ) {
    const trivialRule = matchEntries(compiled.trivial, prompt);
    if (trivialRule) {
      return make(
        TIERS.TIER1A,
        MODELS.EMBER,
        'trivial',
        `Trivial Q&A or lightweight task matched ${trivialRule}`,
        { matchedRule: trivialRule, confidence: 0.86 },
      );
    }
  }

  // 11. Low-signal fallback: Ember mechanical (or multimodal when attachments exist).
  const fallbackCategory = summary.count > 0 ? 'multimodal' : 'mechanical';
  return make(
    TIERS.TIER1A,
    MODELS.EMBER,
    fallbackCategory,
    summary.count > 0
      ? 'Low-signal prompt with attachment defaulted to Ember multimodal'
      : 'Low-signal prompt defaulted to Ember mechanical',
    { matchedRule: 'default', confidence: summary.count > 0 ? 0.35 : 0.4 },
  );
}

/**
 * Standalone synchronous classifier. By default no quota guard is attached;
 * pass envOptions.quotaGuard to include a Tier 2 quota check.
 */
export function classifyPrompt(input, envOptions = {}) {
  const options = envOptions && typeof envOptions === 'object' ? envOptions : {};
  const rules = options.rules ?? loadRoutingRules(options.configPath);
  const compiled = compileRules(rules);
  const guard = options.quotaGuard ?? null;
  const nowFn = options.now ?? (() => Date.now());
  const norm = normalizeInput(input, options);
  return classifyNormalized(norm, compiled, guard, nowFn);
}

function withTimeout(fn, arg, timeoutMs) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('tie_breaker_timeout')), timeoutMs);
  });
  const work = Promise.resolve().then(() => fn(arg));
  work.catch(() => {});
  return Promise.race([work, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function decisionFromTieBreaker(suggestion, deterministic, guard, nowFn) {
  if (!suggestion || typeof suggestion !== 'object' || Array.isArray(suggestion)) return null;
  let targetModel = typeof suggestion.targetModel === 'string' ? suggestion.targetModel.trim() : null;
  if (targetModel === MODELS.ANTIGRAVITY_FORBIDDEN) return null;
  let catalogEntry = targetModel ? MODEL_CATALOG[targetModel] : null;
  if (targetModel && !catalogEntry) return null;

  let tier = suggestion.tier;
  if (tier !== undefined && tier !== null && !ROUTE_TIERS.includes(tier)) return null;
  if (!tier) tier = catalogEntry?.tier;
  if (!ROUTE_TIERS.includes(tier)) return null;
  if (catalogEntry && catalogEntry.tier !== tier) return null;
  if (!catalogEntry) {
    if (tier === TIERS.TIER2) return null;
    targetModel = TIER_DEFAULT_MODEL[tier];
    catalogEntry = MODEL_CATALOG[targetModel];
  }
  if (!targetModel || !catalogEntry) return null;
  if (targetModel === MODELS.ANTIGRAVITY_FORBIDDEN) return null;
  if (tier === TIERS.TIER2 && ![
    MODELS.ANTIGRAVITY_HELIUM_HIGH,
    MODELS.ANTIGRAVITY_GEMINI_NEON,
  ].includes(targetModel)) {
    return null;
  }

  const category = ROUTE_CATEGORIES.includes(suggestion.category)
    ? suggestion.category
    : deterministic.category;
  const reason =
    typeof suggestion.reason === 'string' && suggestion.reason.trim()
      ? suggestion.reason.trim()
      : deterministic.reason;
  let confidence = 0.7;
  if (typeof suggestion.confidence === 'number' && Number.isFinite(suggestion.confidence)) {
    confidence = Math.min(1, Math.max(0, suggestion.confidence));
  }

  const decision = createRouteDecision({
    targetModel,
    tier,
    category,
    reason,
    estimatedQuotaImpact: quotaImpactForTier(tier),
    requiresApproval: tier === TIERS.TIER2,
    override: null,
    matchedRule: 'tie_breaker',
    confidence,
    attachments: deterministic.attachments,
  });
  if (tier === TIERS.TIER2 && guard) {
    decision.quotaGuard = guard.check(targetModel, { now: currentMs(nowFn) });
  }
  const validation = validateRouteDecision(decision);
  return validation.valid ? decision : null;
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
      // best effort cleanup
    }
    throw error;
  }
}

function roundUsd(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function extractTokenCounts(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const usage = meta.usage && typeof meta.usage === 'object' ? meta.usage : null;
  const usageTokens = usage?.tokens && typeof usage.tokens === 'object' ? usage.tokens : null;
  const tokens = meta.tokens && typeof meta.tokens === 'object' ? meta.tokens : null;
  const pairs = [
    [usageTokens?.input, usageTokens?.output],
    [usageTokens?.inputTokens, usageTokens?.outputTokens],
    [tokens?.input, tokens?.output],
    [meta.inputTokens, meta.outputTokens],
    [meta.promptTokens, meta.completionTokens],
    [usage?.inputTokens, usage?.outputTokens],
  ];
  for (const [rawInput, rawOutput] of pairs) {
    const input = finiteNonNegative(rawInput);
    const output = finiteNonNegative(rawOutput);
    if (input !== null || output !== null) {
      return { input: input ?? 0, output: output ?? 0 };
    }
  }
  return null;
}

function estimateSavedUsd(targetModel, antigravity, meta) {
  if (antigravity) return 0;
  const explicit =
    finiteNonNegative(meta?.usdSaved) ?? finiteNonNegative(meta?.estimatedUsdSaved);
  if (explicit !== null) return explicit;
  const tokens = extractTokenCounts(meta);
  if (tokens) {
    return (
      (tokens.input / 1e6) * GEMINI_NEON_PRICING.inputPerMillionTokens +
      (tokens.output / 1e6) * GEMINI_NEON_PRICING.outputPerMillionTokens
    );
  }
  return DEFAULT_OFFLOADED_USD_SAVINGS[targetModel] ?? 0;
}

function workerFamilyFor(value) {
  let candidate = value;
  if (candidate && typeof candidate === 'object') {
    candidate = candidate.targetModel ?? candidate.model ?? candidate.family ?? null;
  }
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const normalized = candidate.trim().toLowerCase();
  if (
    normalized === 'deepseek' ||
    normalized === MODELS.DEEPSEEK.toLowerCase() ||
    normalized.includes('deepseek')
  ) {
    return 'deepseek';
  }
  if (
    normalized === 'ember' ||
    normalized === MODELS.EMBER.toLowerCase() ||
    normalized.includes('ember')
  ) {
    return 'ember';
  }
  return null;
}

function sanitizeActiveWorkers(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const count = (value) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  const deepseek = count(source.deepseek);
  const ember = count(source.ember);
  return { deepseek, ember, total: deepseek + ember };
}

/**
 * QuotaTelemetry shape returned by getTelemetry()/recordRun()/resetTelemetry()
 * and GET /api/v1/quota:
 * {
 *   totalRuns, zeroAntigravityRuns, antigravityRuns, quotaSavedPct,
 *   estimatedUsdSaved, offloadedPct,
 *   activeWorkers: { deepseek, ember, total },
 *   baselineModel: 'antigravity/gemini-4-neon',
 *   byModel: { [targetModel]: { runs, zeroAntigravity, lastUsedAt } },
 *   byTier: { tier1a, tier1b, tier2 },
 *   updatedAt: ISO string | null
 * }
 * offloadedPct always mirrors quotaSavedPct. estimatedUsdSaved is rounded to
 * 2 decimals. Active workers are persisted and restore clamped to integers.
 */
function createTelemetryDefaults() {
  const base = createEmptyTelemetry();
  return {
    ...base,
    estimatedUsdSaved: 0,
    offloadedPct: base.quotaSavedPct,
    activeWorkers: { deepseek: 0, ember: 0, total: 0 },
    baselineModel: BASELINE_MODEL,
  };
}

function sanitizeTelemetry(raw) {
  const empty = createTelemetryDefaults();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
  empty.totalRuns = count(raw.totalRuns);
  empty.zeroAntigravityRuns = count(raw.zeroAntigravityRuns);
  empty.antigravityRuns = count(raw.antigravityRuns);
  empty.quotaSavedPct = computeQuotaSavedPct(empty.totalRuns, empty.zeroAntigravityRuns);
  empty.offloadedPct = empty.quotaSavedPct;
  empty.estimatedUsdSaved = roundUsd(
    typeof raw.estimatedUsdSaved === 'number' && Number.isFinite(raw.estimatedUsdSaved)
      ? raw.estimatedUsdSaved
      : 0,
  );
  empty.activeWorkers = sanitizeActiveWorkers(raw.activeWorkers);
  empty.baselineModel = BASELINE_MODEL;
  if (raw.byModel && typeof raw.byModel === 'object' && !Array.isArray(raw.byModel)) {
    for (const [model, stats] of Object.entries(raw.byModel)) {
      if (!stats || typeof stats !== 'object') continue;
      empty.byModel[model] = {
        runs: count(stats.runs),
        zeroAntigravity: count(stats.zeroAntigravity),
        lastUsedAt: typeof stats.lastUsedAt === 'string' ? stats.lastUsedAt : null,
      };
    }
  }
  if (raw.byTier && typeof raw.byTier === 'object' && !Array.isArray(raw.byTier)) {
    for (const tier of Object.keys(empty.byTier)) {
      empty.byTier[tier] = count(raw.byTier[tier]);
    }
  }
  empty.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
  return empty;
}

export class ScopeRouter {
  constructor({
    rules,
    configPath,
    home = resolveHierarchyHome(),
    quotaGuard = null,
    now = () => Date.now(),
    persistTelemetry = true,
    llmTieBreaker = null,
    tieBreakerTimeoutMs = 2000,
  } = {}) {
    this.home = resolveHierarchyHome(home);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.rules = rules ?? loadRoutingRules(configPath);
    this._compiled = compileRules(this.rules);
    this.persistTelemetry = persistTelemetry !== false;
    this.llmTieBreaker = typeof llmTieBreaker === 'function' ? llmTieBreaker : null;
    this.tieBreakerTimeoutMs =
      typeof tieBreakerTimeoutMs === 'number' && Number.isFinite(tieBreakerTimeoutMs) && tieBreakerTimeoutMs > 0
        ? tieBreakerTimeoutMs
        : 2000;
    this.telemetryPath = path.join(this.home, 'telemetry.json');

    if (quotaGuard === false) {
      this.quotaGuard = null;
    } else if (quotaGuard) {
      this.quotaGuard = quotaGuard;
    } else {
      this.quotaGuard = new QuotaGuard({
        home: this.home,
        now: this.now,
        caps: this.rules.quotaGuard || {},
      });
    }

    this.telemetry = this._loadTelemetry();
    this.failures = new Map();
  }

  _loadTelemetry() {
    if (!this.persistTelemetry) return createTelemetryDefaults();
    try {
      if (!fs.existsSync(this.telemetryPath)) return createTelemetryDefaults();
      const raw = fs.readFileSync(this.telemetryPath, 'utf8');
      return sanitizeTelemetry(JSON.parse(raw));
    } catch {
      return createTelemetryDefaults();
    }
  }

  _saveTelemetry() {
    if (!this.persistTelemetry) return;
    atomicWriteJson(this.telemetryPath, this.telemetry);
  }

  classify(input, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    return classifyPrompt(input, {
      rules: this.rules,
      quotaGuard: this.quotaGuard,
      now: this.now,
      override: opts.override,
      attachments: opts.attachments,
      failureCount: opts.failureCount,
    });
  }

  async route(input, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const decision = this.classify(input, opts);
    if (decision.matchedRule !== 'default') return decision;

    const inputTieBreaker =
      input && typeof input === 'object' && typeof input.tieBreaker === 'function'
        ? input.tieBreaker
        : null;
    const tieBreaker =
      opts.tieBreaker ?? opts.llmTieBreaker ?? inputTieBreaker ?? this.llmTieBreaker;
    if (typeof tieBreaker !== 'function') return decision;

    const norm = normalizeInput(input, opts);
    const parsed = parseOverride(norm.prompt, norm.override);
    const tieInput = {
      prompt: parsed.prompt,
      rawPrompt: norm.prompt,
      attachments: norm.attachments,
      attachmentSummary: decision.attachments,
      override: parsed.override,
      failureCount: norm.failureCount,
      runId: norm.runId,
      deterministic: decision,
    };
    const timeoutMs =
      typeof opts.tieBreakerTimeoutMs === 'number' &&
      Number.isFinite(opts.tieBreakerTimeoutMs) &&
      opts.tieBreakerTimeoutMs > 0
        ? opts.tieBreakerTimeoutMs
        : this.tieBreakerTimeoutMs;

    let suggestion;
    try {
      suggestion = await withTimeout(tieBreaker, tieInput, timeoutMs);
    } catch {
      return decision;
    }
    const applied = decisionFromTieBreaker(suggestion, decision, this.quotaGuard, this.now);
    return applied || decision;
  }

  async preview(input, options = {}) {
    return this.route(input, options);
  }

  recordRun(decisionOrTargetModel, meta = {}) {
    const metaObj = meta && typeof meta === 'object' ? meta : {};
    let targetModel;
    let declaredTier;
    if (typeof decisionOrTargetModel === 'string') {
      targetModel = decisionOrTargetModel;
    } else if (decisionOrTargetModel && typeof decisionOrTargetModel === 'object') {
      targetModel = decisionOrTargetModel.targetModel;
      declaredTier = decisionOrTargetModel.tier;
    }
    if (typeof targetModel !== 'string' || !targetModel) {
      throw new Error('recordRun requires a RouteDecision or targetModel string');
    }
    if (targetModel === MODELS.ANTIGRAVITY_FORBIDDEN) {
      if (this.quotaGuard) this.quotaGuard.recordDispatch(targetModel, { at: metaObj.at });
      throw new QuotaGuardError(`${targetModel} is permanently forbidden`, {
        reason: 'forbidden_model',
        targetModel,
        statusCode: 403,
      });
    }
    const catalogEntry = MODEL_CATALOG[targetModel];
    if (!catalogEntry) throw new Error(`Unknown target model: ${targetModel}`);
    if (declaredTier !== undefined && declaredTier !== catalogEntry.tier) {
      throw new Error(
        `Target model ${targetModel} belongs to ${catalogEntry.tier}, not ${declaredTier}`,
      );
    }
    const tier = catalogEntry.tier;
    const antigravity = catalogEntry.antigravity === true || tier === TIERS.TIER2;
    if (antigravity && this.quotaGuard) {
      this.quotaGuard.recordDispatch(targetModel, { at: metaObj.at });
    }

    const nowMs =
      typeof metaObj.at === 'number' && Number.isFinite(metaObj.at)
        ? metaObj.at
        : currentMs(this.now);
    const atIso = new Date(nowMs).toISOString();
    const telemetry = this.telemetry;

    telemetry.totalRuns += 1;
    if (antigravity) telemetry.antigravityRuns += 1;
    else telemetry.zeroAntigravityRuns += 1;
    telemetry.quotaSavedPct = computeQuotaSavedPct(
      telemetry.totalRuns,
      telemetry.zeroAntigravityRuns,
    );
    telemetry.offloadedPct = telemetry.quotaSavedPct;
    const previousSaved =
      typeof telemetry.estimatedUsdSaved === 'number' && Number.isFinite(telemetry.estimatedUsdSaved)
        ? telemetry.estimatedUsdSaved
        : 0;
    telemetry.estimatedUsdSaved = roundUsd(
      previousSaved + estimateSavedUsd(targetModel, antigravity, metaObj),
    );
    if (!telemetry.activeWorkers || typeof telemetry.activeWorkers !== 'object') {
      telemetry.activeWorkers = { deepseek: 0, ember: 0, total: 0 };
    }
    if (!antigravity) {
      const family = workerFamilyFor(targetModel);
      if (family) {
        telemetry.activeWorkers[family] = Math.max(
          0,
          Math.floor(Number(telemetry.activeWorkers[family]) || 0),
        ) + 1;
        telemetry.activeWorkers.total =
          Math.max(0, Math.floor(Number(telemetry.activeWorkers.deepseek) || 0)) +
          Math.max(0, Math.floor(Number(telemetry.activeWorkers.ember) || 0));
      }
    }
    telemetry.baselineModel = BASELINE_MODEL;
    if (!telemetry.byTier || typeof telemetry.byTier !== 'object') telemetry.byTier = {};
    for (const knownTier of ROUTE_TIERS) {
      if (!Number.isFinite(telemetry.byTier[knownTier])) telemetry.byTier[knownTier] = 0;
    }
    telemetry.byTier[tier] = (telemetry.byTier[tier] || 0) + 1;
    if (!telemetry.byModel || typeof telemetry.byModel !== 'object') telemetry.byModel = {};
    if (!telemetry.byModel[targetModel]) {
      telemetry.byModel[targetModel] = { runs: 0, zeroAntigravity: 0, lastUsedAt: null };
    }
    const modelStats = telemetry.byModel[targetModel];
    modelStats.runs += 1;
    if (!antigravity) modelStats.zeroAntigravity += 1;
    modelStats.lastUsedAt = atIso;
    telemetry.updatedAt = atIso;

    this._saveTelemetry();
    return structuredClone(telemetry);
  }

  getTelemetry() {
    const telemetry = this.telemetry;
    telemetry.offloadedPct = telemetry.quotaSavedPct;
    telemetry.estimatedUsdSaved = roundUsd(telemetry.estimatedUsdSaved);
    telemetry.activeWorkers = sanitizeActiveWorkers(telemetry.activeWorkers);
    telemetry.baselineModel = BASELINE_MODEL;
    return structuredClone(telemetry);
  }

  resetTelemetry() {
    this.telemetry = createTelemetryDefaults();
    this._saveTelemetry();
    return structuredClone(this.telemetry);
  }

  /**
   * Release an in-flight offloaded worker. Accepts a canonical target model
   * string, a RouteDecision, or a worker family ('deepseek'|'ember'). Clamped
   * at zero and never changes updatedAt or byModel timestamps.
   */
  releaseWorker(targetModelOrFamily) {
    const telemetry = this.telemetry;
    const active = sanitizeActiveWorkers(telemetry.activeWorkers);
    const family = workerFamilyFor(targetModelOrFamily);
    if (family) active[family] = Math.max(0, active[family] - 1);
    active.total = active.deepseek + active.ember;
    telemetry.activeWorkers = active;
    telemetry.offloadedPct = telemetry.quotaSavedPct;
    telemetry.estimatedUsdSaved = roundUsd(telemetry.estimatedUsdSaved);
    telemetry.baselineModel = BASELINE_MODEL;
    this._saveTelemetry();
    return structuredClone(telemetry);
  }

  workerFinished(targetModelOrFamily) {
    return this.releaseWorker(targetModelOrFamily);
  }

  workerStarted(familyOrModel) {
    const telemetry = this.telemetry;
    const active = sanitizeActiveWorkers(telemetry.activeWorkers);
    const family = workerFamilyFor(familyOrModel);
    if (family) active[family] += 1;
    active.total = active.deepseek + active.ember;
    telemetry.activeWorkers = active;
    telemetry.offloadedPct = telemetry.quotaSavedPct;
    telemetry.estimatedUsdSaved = roundUsd(telemetry.estimatedUsdSaved);
    telemetry.baselineModel = BASELINE_MODEL;
    this._saveTelemetry();
    return structuredClone(telemetry);
  }

  getQuotaGuard() {
    return this.quotaGuard;
  }

  getQuotaStatus(targetModel) {
    if (!this.quotaGuard) return null;
    if (targetModel !== undefined && targetModel !== null) {
      return this.quotaGuard.check(targetModel, { now: currentMs(this.now) });
    }
    return this.quotaGuard.snapshot({ now: currentMs(this.now) });
  }

  recordFailure(runId, decision = {}, error = null) {
    const key = runId !== undefined && runId !== null && String(runId).trim()
      ? String(runId)
      : '__anonymous__';
    const previous = this.failures.get(key) || 0;
    const failureCount = previous + 1;
    this.failures.delete(key);
    this.failures.set(key, failureCount);
    while (this.failures.size > MAX_FAILURE_ENTRIES) {
      const oldest = this.failures.keys().next().value;
      this.failures.delete(oldest);
    }

    const dec = decision && typeof decision === 'object' ? decision : {};
    const manualOverride =
      dec.category === 'manual_override' ||
      ['ember', 'deepseek', 'oracle'].includes(dec.override);
    const heliumThreshold = this._compiled.failuresBeforeHeliumHigh;
    const neonThreshold = this._compiled.failuresBeforeGeminiNeon;
    let strike = null;
    let escalation = null;

    if (!manualOverride) {
      if (failureCount >= neonThreshold) {
        strike = 'gemini_neon';
      } else if (failureCount >= heliumThreshold) {
        strike = 'helium_high';
      }
      if (strike) {
        const targetModel =
          strike === 'gemini_neon'
            ? MODELS.ANTIGRAVITY_GEMINI_NEON
            : MODELS.ANTIGRAVITY_HELIUM_HIGH;
        const attachments = dec.attachments ?? { count: 0, kinds: [], multimodal: false };
        const errorNote =
          error && typeof error.message === 'string' && error.message
            ? ` (last error: ${error.message.slice(0, 160)})`
            : '';
        escalation = createRouteDecision({
          targetModel,
          tier: TIERS.TIER2,
          category: 'escalation',
          reason: `Escalated to ${targetModel} after ${failureCount} failures${errorNote}`,
          estimatedQuotaImpact: quotaImpactForTier(TIERS.TIER2),
          requiresApproval: true,
          override: null,
          matchedRule: strike === 'gemini_neon'
            ? 'escalation:gemini_neon'
            : 'escalation:helium_high',
          confidence: 1,
          attachments,
        });
        if (this.quotaGuard) {
          escalation.quotaGuard = this.quotaGuard.check(targetModel, {
            now: currentMs(this.now),
          });
        }
      }
    }

    return {
      runId: runId ?? null,
      failureCount,
      strike,
      escalation,
      escalated: Boolean(escalation),
    };
  }

  clearFailures(runId) {
    const key = runId !== undefined && runId !== null && String(runId).trim()
      ? String(runId)
      : '__anonymous__';
    return this.failures.delete(key);
  }

  getFailureCount(runId) {
    const key = runId !== undefined && runId !== null && String(runId).trim()
      ? String(runId)
      : '__anonymous__';
    return this.failures.get(key) || 0;
  }
}

export function createScopeRouter(options = {}) {
  return new ScopeRouter(options);
}

export async function routePrompt(input, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const router = new ScopeRouter({
    rules: opts.rules,
    configPath: opts.configPath,
    home: opts.home ?? resolveHierarchyHome(),
    quotaGuard: opts.quotaGuard ?? false,
    now: opts.now ?? (() => Date.now()),
    persistTelemetry: false,
    llmTieBreaker: opts.llmTieBreaker ?? opts.tieBreaker ?? null,
    tieBreakerTimeoutMs: opts.tieBreakerTimeoutMs,
  });
  return router.route(input, {
    override: opts.override,
    tieBreaker: opts.tieBreaker ?? opts.llmTieBreaker,
    tieBreakerTimeoutMs: opts.tieBreakerTimeoutMs,
  });
}
