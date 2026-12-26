import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MODELS,
  TIERS,
  createRouteDecision,
  quotaImpactForTier,
  validateRouteDecision,
} from '../server/contracts.js';
import { QuotaGuard, QuotaGuardError } from '../server/router/quota_guard.js';
import { ScopeRouter, classifyPrompt, parseOverride } from '../server/router/scope_router.js';
import { cleanupTempDir, makeTempDir, mutableClock, withTempHome } from './fixtures/helpers.js';

const MODEL_BY_KEY = {
  ember: MODELS.EMBER,
  deepseek: MODELS.DEEPSEEK,
  heliumHigh: MODELS.ANTIGRAVITY_HELIUM_HIGH,
  geminiNeon: MODELS.ANTIGRAVITY_GEMINI_NEON,
};

function assertDecision(decision, { tier, category, targetModel }) {
  assert.equal(decision.tier, tier, `tier for ${JSON.stringify(decision)}`);
  assert.equal(decision.category, category);
  assert.equal(decision.targetModel, targetModel);
  assert.notEqual(decision.targetModel, MODELS.ANTIGRAVITY_FORBIDDEN, 'helium-low must never be chosen');
  assert.equal(decision.requiresApproval, tier === TIERS.TIER2);
  assert.deepEqual(
    { pct: decision.estimatedQuotaImpact.antigravityPct, saved: decision.estimatedQuotaImpact.quotaSaved },
    tier === TIERS.TIER2 ? { pct: 100, saved: false } : { pct: 0, saved: true },
  );
  const validation = validateRouteDecision(decision);
  assert.equal(validation.valid, true, `validateRouteDecision: ${validation.errors.join('; ')}`);
  return decision;
}

/** Table runner: one subtest per row so failures name the exact prompt. */
function routingTable(groupName, cases) {
  test(groupName, async (t) => {
    for (const row of cases) {
      await t.test(row.name, () => {
        const decision = classifyPrompt(row.prompt, {
          ...(row.attachments ? { attachments: row.attachments } : {}),
          ...(row.override !== undefined ? { override: row.override } : {}),
          ...(row.failureCount !== undefined ? { failureCount: row.failureCount } : {}),
        });
        assertDecision(decision, row);
        if (row.matchedRule) assert.equal(decision.matchedRule, row.matchedRule);
        if (row.override !== undefined && !('explicitOverride' in row)) {
          assert.equal(decision.override, row.expectOverride ?? null);
        }
      });
    }
  });
}

const EMBER_TRIVIAL = { tier: 'tier1a', category: 'trivial', targetModel: MODELS.EMBER };
const EMBER_MM = { tier: 'tier1a', category: 'multimodal', targetModel: MODELS.EMBER };
const EMBER_MECH = { tier: 'tier1a', category: 'mechanical', targetModel: MODELS.EMBER };
const EMBER_FAN = { tier: 'tier1a', category: 'fanout', targetModel: MODELS.EMBER };
const DEEP = { tier: 'tier1b', category: 'deep_reasoning', targetModel: MODELS.DEEPSEEK };
const EMBER_CREATIVE = { tier: 'tier1a', category: 'creative_direction', targetModel: MODELS.EMBER };

describe('routing tables', () => {
  routingTable('ember trivial cases', [
    { name: 'plain Q&A', prompt: 'What is a closure in JavaScript?', ...EMBER_TRIVIAL },
    { name: 'explanation', prompt: 'Explain how promises work', ...EMBER_TRIVIAL },
    { name: 'clarifying-question generation', prompt: 'Generate clarifying questions for onboarding', ...EMBER_TRIVIAL },
    { name: 'plain-English log translation', prompt: 'Translate this log to plain English: error traceback blah', ...EMBER_TRIVIAL },
    { name: 'memory lesson extraction', prompt: 'Extract memory lessons from this session', ...EMBER_TRIVIAL },
    { name: 'checklist status update', prompt: 'Update the checklist status for the release', ...EMBER_TRIVIAL },
  ]);

  routingTable('cold-path: fixture routing cases', []);

  test('fixtures/routing_cases.json agrees with classifier', () => {
    const fixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'routing_cases.json');
    const cases = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    assert.ok(cases.length >= 5);
    for (const row of cases) {
      assertDecision(classifyPrompt(row.prompt), {
        tier: row.tier,
        category: row.category,
        targetModel: MODEL_BY_KEY[row.model],
      });
    }
  });

  routingTable('ember multimodal attachments', [
    { name: 'image attachment', prompt: 'Summarize this', attachments: [{ name: 'screen.png' }], ...EMBER_MM },
    { name: 'video attachment', prompt: 'Summarize this', attachments: [{ mime: 'video/mp4' }], ...EMBER_MM },
    { name: 'pdf attachment', prompt: 'Summarize this', attachments: [{ filename: 'report.pdf' }], ...EMBER_MM },
    { name: 'audio attachment', prompt: 'Summarize this', attachments: [{ kind: 'audio', name: 'memo.m4a' }], ...EMBER_MM },
    { name: 'mixed multimodal attachments win over deep words', prompt: 'Debug a race condition in this', attachments: [{ name: 'shot.jpg' }], ...EMBER_MM },
  ]);

  routingTable('ember multimodal prompt keywords', [
    { name: 'broken layout screenshot', prompt: 'Fix this broken layout screenshot shows', ...EMBER_MM },
    { name: 'screen recording flicker and jank', prompt: 'Review this screen recording flicker and jank', ...EMBER_MM },
    { name: 'mobile emulator VM error screenshot', prompt: 'Mobile emulator shows VM error screenshot', ...EMBER_MM },
    { name: 'Figma whiteboard to JSX/CSS', prompt: 'Turn this Figma whiteboard into JSX and CSS from image', ...EMBER_MM },
    { name: 'before/after visual regression', prompt: 'Compare before and after visual regression screenshots', ...EMBER_MM },
    { name: 'scanned design spec PDF', prompt: 'Read this scanned design spec PDF', ...EMBER_MM },
    { name: 'brand guide PDF and chart', prompt: 'Read this brand guide PDF chart', ...EMBER_MM },
    { name: 'invoice image/PDF', prompt: 'Parse these invoices from the attached invoice images', ...EMBER_MM },
    { name: 'architecture diagram', prompt: 'Analyze this architecture diagram image', ...EMBER_MM },
    { name: 'voice memo transcription', prompt: 'Transcribe this voice memo audio', ...EMBER_MM },
    { name: 'meeting audio transcription', prompt: 'Transcribe the meeting audio recording', ...EMBER_MM },
    { name: 'alt text, captions, SVG icons, empty states', prompt: 'Write alt text and captions for these SVG icons and empty state illustration', ...EMBER_MM },
  ]);

  routingTable('clear engineering prompts stay mechanical, not multimodal', [
    { name: 'REST endpoint is mechanical', prompt: 'Add a POST /api/users endpoint that creates a user', ...EMBER_MECH },
  ]);

  routingTable('ember fan-out cases', [
    { name: 'parallel explore subagents', prompt: 'Launch parallel explore subagents to map the repo', ...EMBER_FAN },
    { name: '4-5 simultaneous repo searches', prompt: 'Run 4 simultaneous repo searches for config usage', ...EMBER_FAN },
    { name: '5 parallel searches', prompt: 'Run five parallel searches across the repository', ...EMBER_FAN },
    { name: 'config flag usages', prompt: 'Find all config flag usages across the repo', ...EMBER_FAN },
    { name: 'deprecated library inventory', prompt: 'Inventory deprecated library dependencies', ...EMBER_FAN },
    { name: 'summarize module headers', prompt: 'Summarize module headers in server/', ...EMBER_FAN },
  ]);

  routingTable('ember mechanical cases', [
    { name: 'scaffold CRUD', prompt: 'Scaffold CRUD endpoints for posts', ...EMBER_MECH },
    { name: 'DTO/Zod/Pydantic schemas', prompt: 'Define Zod DTO schemas for the user payload', ...EMBER_MECH },
    { name: 'JS to TS file loop', prompt: 'Convert JS to TS file by file', ...EMBER_MECH },
    { name: 'barrel exports and import sorting', prompt: 'Sort imports and fix barrel exports', ...EMBER_MECH },
    { name: 'single-component CSS/Tailwind tweak', prompt: 'Tweak the Tailwind CSS for a single-component button', ...EMBER_MECH },
    { name: 'port pure utility', prompt: 'Port this pure utility function to Rust', ...EMBER_MECH },
    { name: 'ESLint/Ruff/compiler fixes', prompt: 'Fix ESLint compiler errors and Ruff warnings', ...EMBER_MECH },
    { name: 'group repetitive logs', prompt: 'Group repetitive log lines from the test run', ...EMBER_MECH },
    { name: 'table-driven unit tests', prompt: 'Write table-driven unit tests for the parser', ...EMBER_MECH },
    { name: 'snapshot/fixture JSON', prompt: 'Update snapshot fixture JSON files', ...EMBER_MECH },
    { name: 'getter/mapper tests', prompt: 'Add getter and mapper tests', ...EMBER_MECH },
    { name: 'broken mock shapes', prompt: 'Fix broken mock shapes in tests', ...EMBER_MECH },
    { name: 'CSV/JSON reshape script', prompt: 'Write a CSV reshape script to normalize JSON', ...EMBER_MECH },
    { name: 'regex drafting', prompt: 'Draft a regex for email validation', ...EMBER_MECH },
    { name: 'Dockerfile/Makefile', prompt: 'Add a Dockerfile and Makefile', ...EMBER_MECH },
    { name: 'YAML/TOML/GitHub Actions formatting', prompt: 'Format YAML TOML and GitHub Actions workflow files', ...EMBER_MECH },
    { name: 'commit message / PR description', prompt: 'Write a commit message and PR description', ...EMBER_MECH },
    { name: 'JSDoc + changelog', prompt: 'Add JSDoc docstring stubs and update the changelog', ...EMBER_MECH },
    { name: 'locale JSON / CLI prompt copy', prompt: 'Update locale JSON translations for CLI prompt copy', ...EMBER_MECH },
    { name: 'typo fix', prompt: 'Fix a typo in the README', ...EMBER_MECH },
  ]);

  routingTable('deepseek deep-reasoning cases', [
    { name: 'cross-package symbol rename', prompt: 'Rename the userId symbol across all packages in the monorepo', ...DEEP },
    { name: 'rename with re-exports/barrels/dynamic imports/mocks', prompt: 'Rename this symbol including re-exports, barrels, dynamic imports and mocks', ...DEEP },
    { name: 'full-pack API contract sweep', prompt: 'Do a full-stack API contract sweep between backend handlers and frontend fetch calls', ...DEEP },
    { name: 'split god-file, no circular imports/init-order', prompt: 'Split this god-file into modules avoiding circular imports and init order issues', ...DEEP },
    { name: 'state machine rewrite', prompt: 'Rewrite the state machine', ...DEEP },
    { name: 'reducer rewrite', prompt: 'Refactor the reducer to a finite state machine', ...DEEP },
    { name: 'DB schema migration/backfill/index ordering', prompt: 'Database schema migration with backfill and composite index ordering', ...DEEP },
    { name: 'port stateful subsystem', prompt: 'Port the stateful session subsystem to the new runtime', ...DEEP },
    { name: 'race condition', prompt: 'Debug a race condition in the worker queue', ...DEEP },
    { name: 'deadlock', prompt: 'Fix the deadlock between the writer and flusher threads', ...DEEP },
    { name: 'flaky test', prompt: 'The checkout test is flaky in CI', ...DEEP },
    { name: 'memory leak heap summary', prompt: 'Memory leak heap summary analysis for the long-running server', ...DEEP },
    { name: 'git bisect / off-by-one / timezone DST / minimal repro', prompt: 'Git bisect the off-by-one timezone DST bug to a minimal repro', ...DEEP },
    { name: 'keyboard focus trap + ARIA', prompt: 'Add a keyboard focus trap and ARIA labels to the modal', ...DEEP },
    { name: 'complex dependent form validation', prompt: 'Complex dependent form validation for checkout', ...DEEP },
    { name: 'CSS specificity + z-index stacking context', prompt: 'Fix CSS specificity and z-index stacking context in the dialog', ...DEEP },
    { name: 'execution tracing through many files', prompt: 'Trace execution through 12 files end to end', ...DEEP },
    { name: 'SQL/shell taint audit', prompt: 'Audit SQL taint injection and shell taint flow', ...DEEP },
    { name: 'git-blame why workaround', prompt: 'Use git-blame to explain why this workaround was added', ...DEEP },
    { name: 'dead-code verification', prompt: 'Verify dead code is fully unused before deletion', ...DEEP },
    { name: 'adversarial edge-case tests', prompt: 'Write adversarial edge-case tests for the parser', ...DEEP },
    { name: 'real-DB integration test', prompt: 'Add a real DB integration test against Postgres', ...DEEP },
    { name: 'auditing false-green tests', prompt: 'Auditing false-green tests that pass without assertions', ...DEEP },
    { name: 'full git diff pre-push review', prompt: 'Review the full git diff before push', ...DEEP },
    { name: 'SQL window function / CTE', prompt: 'Write a SQL window function with a recursive CTE', ...DEEP },
    { name: 'IAM/RBAC/firewall', prompt: 'Update IAM RBAC firewall rules for the service', ...DEEP },
    { name: 'Terraform/K8s rollout', prompt: 'Plan a Terraform Kubernetes rollout with canary deploy', ...DEEP },
    { name: 'destructive shell script rewrite', prompt: 'Rewrite this destructive shell script with set -euo pipefail', ...DEEP },
    { name: 'idempotent retry / webhook ingestion', prompt: 'Make webhook ingestion idempotent with retry logic', ...DEEP },
    { name: 'technical RFC + subtle invariants', prompt: 'Write a technical RFC about subtle invariants', ...DEEP },
    { name: 'multi-turn debugging summary', prompt: 'Summarize this multi-turn debugging session', ...DEEP },
    { name: '3-way git merge conflict', prompt: 'Resolve a 3-way git merge conflict', ...DEEP },
    { name: 'on-call incident runbook', prompt: 'Write an on-call incident runbook for database outages', ...DEEP },
  ]);

  routingTable('ember creative cases', [
    { name: 'brainstorm', prompt: 'Brainstorm ideas for a habit app', ...EMBER_CREATIVE },
    { name: 'product names', prompt: 'Brainstorm product names for a habit app', ...EMBER_CREATIVE },
    { name: 'product concept', prompt: 'Explore a product concept for offline-first notes', ...EMBER_CREATIVE },
    { name: 'visual direction', prompt: 'Set the visual direction for the rebrand', ...EMBER_CREATIVE },
    { name: 'brand/moodboard/tagline', prompt: 'Create a moodboard with a tagline and brand identity', ...EMBER_CREATIVE },
    { name: 'naming', prompt: 'Suggest naming ideas and a naming scheme for the feature', ...EMBER_CREATIVE },
    { name: 'deep technical wording beats accidental brainstorm', prompt: 'Brainstorm a race condition fix in the worker', ...DEEP },
  ]);

  routingTable('manual overrides', [
    { name: '@auto normal classification (trivial)', prompt: '@auto What is a closure?', ...EMBER_TRIVIAL, expectOverride: null },
    { name: '@auto normal classification (deep)', prompt: '@auto Debug a race condition in the worker', ...DEEP, expectOverride: null },
    { name: '@ember wins over deep content', prompt: '@ember fix the race condition deadlock', tier: 'tier1a', category: 'manual_override', targetModel: MODELS.EMBER, expectOverride: 'ember' },
    { name: '@deepseek wins over mechanical', prompt: '@deepseek fix a typo in the README', tier: 'tier1b', category: 'manual_override', targetModel: MODELS.DEEPSEEK, expectOverride: 'deepseek' },
    { name: '@oracle plain is helium-high tier2', prompt: '@oracle build this', tier: 'tier2', category: 'manual_override', targetModel: MODELS.ANTIGRAVITY_HELIUM_HIGH, expectOverride: 'oracle' },
    { name: '@oracle awakened/neon cues are gemini-neon', prompt: '@oracle awakened flagship neon UI', tier: 'tier2', category: 'manual_override', targetModel: MODELS.ANTIGRAVITY_GEMINI_NEON, expectOverride: 'oracle' },
  ]);

  routingTable('tier2 flagship and failure escalation', [
    { name: 'greenfield flagship UI + liquid glass', prompt: 'Build a greenfield flagship UI with liquid glass motion', tier: 'tier2', category: 'flagship_ui', targetModel: MODELS.ANTIGRAVITY_GEMINI_NEON },
    { name: 'flagship landing + premium motion', prompt: 'Design a flagship landing page with premium motion polish', tier: 'tier2', category: 'flagship_ui', targetModel: MODELS.ANTIGRAVITY_GEMINI_NEON },
    { name: 'one failure does not escalate', prompt: 'Do this task', failureCount: 1, ...EMBER_MECH, matchedRule: 'default' },
    { name: 'two failures escalate to helium-high', prompt: 'Do this task', failureCount: 2, tier: 'tier2', category: 'escalation', targetModel: MODELS.ANTIGRAVITY_HELIUM_HIGH },
    { name: 'three failures escalate to gemini-neon', prompt: 'Do this task', failureCount: 3, tier: 'tier2', category: 'escalation', targetModel: MODELS.ANTIGRAVITY_GEMINI_NEON },
    { name: 'manual @ember not overridden by failures', prompt: '@ember do this task', failureCount: 3, tier: 'tier1a', category: 'manual_override', targetModel: MODELS.EMBER, expectOverride: 'ember' },
    { name: 'manual @deepseek not overridden by failures', prompt: '@deepseek do this task', failureCount: 3, tier: 'tier1b', category: 'manual_override', targetModel: MODELS.DEEPSEEK, expectOverride: 'deepseek' },
  ]);
});

describe('override parsing details', () => {
  test('explicit option override wins over inline token', () => {
    const d = classifyPrompt('@deepseek do a typo fix', { override: 'ember' });
    assertDecision(d, { tier: 'tier1a', category: 'manual_override', targetModel: MODELS.EMBER });
    assert.equal(d.override, 'ember');
  });

  test('explicit @auto option wins over inline manual token and classifies normally', () => {
    const d = classifyPrompt('@ember What is a closure?', { override: '@auto' });
    assertDecision(d, EMBER_TRIVIAL);
    assert.equal(d.override, null);
  });

  test('invalid explicit override throws BAD_REQUEST', () => {
    assert.throws(
      () => classifyPrompt('hello world task', { override: 'bogus' }),
      (error) => error.code === 'BAD_REQUEST' && /Invalid routing override/.test(error.message),
    );
    assert.throws(() => parseOverride('task', 'nope'), /Invalid routing override/);
    assert.throws(() => classifyPrompt('task', { override: 123 }), /Invalid routing override/);
  });

  test('inline token is stripped from the parsed prompt', () => {
    const parsed = parseOverride('@ember fix the typo now');
    assert.equal(parsed.prompt, 'fix the typo now');
    assert.equal(parsed.inlineToken, '@ember');
    assert.equal(parsed.override, 'ember');
    const atEnd = parseOverride('fix the typo @deepseek');
    assert.equal(atEnd.prompt, 'fix the typo');
    assert.equal(atEnd.override, 'deepseek');
  });

  test('validateRouteDecision rejects tier2 without approval and forbidden model', () => {
    const tier2NoApproval = createRouteDecision({
      targetModel: MODELS.ANTIGRAVITY_HELIUM_HIGH,
      tier: 'tier2',
      category: 'escalation',
      reason: 'test',
      requiresApproval: false,
    });
    // createRouteDecision forces approval for tier2; break it manually to test the validator.
    tier2NoApproval.requiresApproval = false;
    const v1 = validateRouteDecision(tier2NoApproval);
    assert.equal(v1.valid, false);
    assert.ok(v1.errors.some((e) => /approval/i.test(e)), v1.errors.join('; '));

    const forbidden = createRouteDecision({
      targetModel: MODELS.ANTIGRAVITY_FORBIDDEN,
      tier: 'tier2',
      category: 'escalation',
      reason: 'test',
    });
    const v2 = validateRouteDecision(forbidden);
    assert.equal(v2.valid, false);
    assert.ok(v2.errors.some((e) => /forbidden|helium-low/.test(e)), v2.errors.join('; '));

    assert.equal(validateRouteDecision(null).valid, false);
    assert.equal(quotaImpactForTier('tier1a').antigravityPct, 0);
  });

  test('no sampled prompt ever routes to helium-low', () => {
    const prompts = [
      'What is a closure?', '@oracle build it', '@oracle awakened neon flagship',
      'greenfield flagship UI with liquid glass', 'fix a typo', 'debug a race condition',
      'brainstorm product names', 'do this task',
    ];
    for (const failureCount of [0, 1, 2, 3, 9]) {
      for (const prompt of prompts) {
        const d = classifyPrompt(prompt, { failureCount });
        assert.notEqual(d.targetModel, MODELS.ANTIGRAVITY_FORBIDDEN, `${prompt} fc=${failureCount}`);
      }
    }
  });
});

describe('quota guard', () => {
  test('rolling 5h cap, authorize throws, denied dispatch does not consume', async () => {
    await withTempHome(async (home) => {
      const t0 = Date.parse('2026-06-15T12:00:00.000Z');
      const guard = new QuotaGuard({
        home,
        now: () => t0,
        caps: { rolling5hCap: 2, rolling7dCap: 40, cooldownMs: 60_000 },
      });
      assert.equal(guard.check(MODELS.EMBER).allowed, true, 'non-antigravity always allowed');
      guard.recordDispatch(MODELS.ANTIGRAVITY_HELIUM_HIGH);
      guard.recordDispatch(MODELS.ANTIGRAVITY_GEMINI_NEON);
      const denied = guard.check(MODELS.ANTIGRAVITY_HELIUM_HIGH);
      assert.equal(denied.allowed, false);
      assert.equal(denied.reason, 'rolling_5h_cap');
      assert.equal(denied.remaining5h, 0);
      assert.throws(
        () => guard.authorize(MODELS.ANTIGRAVITY_HELIUM_HIGH),
        (e) => e instanceof QuotaGuardError && e.reason === 'rolling_5h_cap' && e.statusCode === 429,
      );
      // Cap race: a further recordDispatch is denied and consumes nothing.
      assert.throws(() => guard.recordDispatch(MODELS.ANTIGRAVITY_HELIUM_HIGH), QuotaGuardError);
      assert.equal(guard.snapshot().dispatches.length, 2);
      assert.equal(guard.snapshot().used5h, 2);
      // Persistence: a fresh guard on the same home sees both dispatches.
      const reloaded = new QuotaGuard({
        home,
        now: () => t0,
        caps: { rolling5hCap: 2, rolling7dCap: 40 },
      });
      assert.equal(reloaded.snapshot().used5h, 2);
      assert.equal(fs.existsSync(path.join(home, 'quota_guard.json')), true);
    });
  });

  test('rolling 7d cap binds after 5h window expires', async () => {
    await withTempHome(async (home) => {
      const t0 = Date.parse('2026-06-15T12:00:00.000Z');
      const guard = new QuotaGuard({
        home,
        now: () => t0,
        caps: { rolling5hCap: 2, rolling7dCap: 2, cooldownMs: 1000 },
      });
      guard.recordDispatch(MODELS.ANTIGRAVITY_HELIUM_HIGH, { at: t0 });
      // Isolate the 5h window: with cap 2 the second same-instant dispatch
      // is the one that fills it (covered fully in the previous test).
      assert.equal(guard.check(MODELS.ANTIGRAVITY_HELIUM_HIGH, { now: t0 }).allowed, true);
      const sixHoursLater = t0 + 6 * 60 * 60 * 1000;
      assert.equal(guard.check(MODELS.ANTIGRAVITY_HELIUM_HIGH, { now: sixHoursLater }).allowed, true);
      guard.recordDispatch(MODELS.ANTIGRAVITY_GEMINI_NEON, { at: sixHoursLater });
      const denied7d = guard.check(MODELS.ANTIGRAVITY_HELIUM_HIGH, { now: sixHoursLater + 1 });
      assert.equal(denied7d.allowed, false);
      assert.equal(denied7d.reason, 'rolling_7d_cap');
      assert.equal(denied7d.remaining7d, 0);
    });
  });

  test('cooldown blocks then expires; clearCooldown lifts it', async () => {
    await withTempHome(async (home) => {
      const clock = mutableClock('2026-06-15T12:00:00.000Z');
      const guard = new QuotaGuard({
        home,
        now: () => clock.ms(),
        caps: { rolling5hCap: 10, rolling7dCap: 40, cooldownMs: 5000 },
      });
      guard.startCooldown(5000);
      clock.advance(1000);
      const during = guard.check(MODELS.ANTIGRAVITY_HELIUM_HIGH);
      assert.equal(during.allowed, false);
      assert.equal(during.reason, 'cooldown');
      assert.equal(during.cooldownUntil, clock.ms() - 1000 + 5000);
      clock.advance(5000);
      assert.equal(guard.check(MODELS.ANTIGRAVITY_HELIUM_HIGH).allowed, true, 'cooldown expired');
      guard.startCooldown(5000);
      guard.clearCooldown();
      assert.equal(guard.check(MODELS.ANTIGRAVITY_GEMINI_NEON).allowed, true);
    });
  });

  test('helium-low is forbidden for check, authorize and recordDispatch', async () => {
    await withTempHome(async (home) => {
      const guard = new QuotaGuard({ home, now: () => Date.parse('2026-06-15T12:00:00.000Z') });
      const result = guard.check(MODELS.ANTIGRAVITY_FORBIDDEN);
      assert.equal(result.allowed, false);
      assert.equal(result.reason, 'forbidden_model');
      assert.throws(
        () => guard.authorize(MODELS.ANTIGRAVITY_FORBIDDEN),
        (e) => e instanceof QuotaGuardError && e.reason === 'forbidden_model' && e.statusCode === 403,
      );
      assert.throws(() => guard.recordDispatch(MODELS.ANTIGRAVITY_FORBIDDEN), QuotaGuardError);
      assert.equal(guard.snapshot().dispatches.length, 0);
    });
  });

  test('ScopeRouter attaches quotaGuard to tier2 decisions only', async () => {
    await withTempHome(async (home) => {
      const t0 = Date.parse('2026-06-15T12:00:00.000Z');
      const guard = new QuotaGuard({ home, now: () => t0, caps: { rolling5hCap: 1, rolling7dCap: 40 } });
      const router = new ScopeRouter({ home, quotaGuard: guard, now: () => t0 });
      const ok = router.classify('@oracle build this');
      assert.equal(ok.tier, 'tier2');
      assert.equal(ok.quotaGuard.allowed, true);
      const nonTier2 = router.classify('What is a closure?');
      assert.equal(nonTier2.quotaGuard, undefined);
      guard.recordDispatch(MODELS.ANTIGRAVITY_HELIUM_HIGH);
      const blocked = router.classify('build a greenfield flagship UI with liquid glass motion');
      assert.equal(blocked.tier, 'tier2');
      assert.equal(blocked.quotaGuard.allowed, false);
      assert.equal(blocked.quotaGuard.reason, 'rolling_5h_cap');
      // Standalone classifyPrompt attaches no guard by default.
      assert.equal(classifyPrompt('@oracle build this').quotaGuard, undefined);
    });
  });
});

describe('telemetry and failure strikes', () => {
  test('recordRun math: 2 zero-antigravity + 1 antigravity = 67%', async () => {
    await withTempHome(async (home) => {
      const clock = mutableClock('2026-06-15T12:00:00.000Z');
      const router = new ScopeRouter({ home, now: () => clock.ms() });
      router.recordRun(classifyPrompt('What is a closure?'));
      clock.advance(1000);
      router.recordRun(classifyPrompt('Fix a typo in the README'));
      clock.advance(1000);
      const telemetry = router.recordRun(classifyPrompt('@oracle build this'));
      assert.equal(telemetry.totalRuns, 3);
      assert.equal(telemetry.zeroAntigravityRuns, 2);
      assert.equal(telemetry.antigravityRuns, 1);
      assert.equal(telemetry.quotaSavedPct, 67);
      assert.equal(telemetry.byTier.tier1a, 2);
      assert.equal(telemetry.byTier.tier2, 1);
      assert.equal(telemetry.byModel[MODELS.EMBER].runs, 2);
      assert.equal(telemetry.byModel[MODELS.EMBER].zeroAntigravity, 2);
      assert.equal(telemetry.byModel[MODELS.ANTIGRAVITY_HELIUM_HIGH].zeroAntigravity, 0);
      assert.equal(telemetry.byModel[MODELS.EMBER].lastUsedAt, '2026-06-15T12:00:01.000Z');
      assert.equal(telemetry.updatedAt, '2026-06-15T12:00:02.000Z');
      // The antigravity run also consumed quota-guard budget.
      assert.equal(router.getQuotaStatus().used5h, 1);
      assert.equal(fs.existsSync(path.join(home, 'telemetry.json')), true);
    });
  });

  test('telemetry persists and reloads in a new ScopeRouter', async () => {
    await withTempHome(async (home) => {
      const now = () => Date.parse('2026-06-15T12:00:00.000Z');
      const first = new ScopeRouter({ home, now });
      first.recordRun(MODELS.DEEPSEEK);
      first.recordRun(MODELS.EMBER);
      const second = new ScopeRouter({ home, now });
      const telemetry = second.getTelemetry();
      assert.equal(telemetry.totalRuns, 2);
      assert.equal(telemetry.zeroAntigravityRuns, 2);
      assert.equal(telemetry.quotaSavedPct, 100);
      assert.equal(telemetry.byTier.tier1b, 1);
      assert.equal(telemetry.byTier.tier1a, 1);
      second.resetTelemetry();
      assert.equal(second.getTelemetry().totalRuns, 0);
      assert.equal(second.getTelemetry().quotaSavedPct, 100);
    });
  });

  test('recordRun rejects helium-low and unknown models', async () => {
    await withTempHome(async (home) => {
      const router = new ScopeRouter({ home });
      assert.throws(() => router.recordRun(MODELS.ANTIGRAVITY_FORBIDDEN), QuotaGuardError);
      assert.throws(() => router.recordRun('no/such-model'), /Unknown target model/);
      assert.equal(router.getTelemetry().totalRuns, 0);
    });
  });

  test('recordFailure strikes escalate at 2 and 3, clearFailures resets, manual overrides never escalate', async () => {
    await withTempHome(async (home) => {
      const router = new ScopeRouter({ home, now: () => Date.parse('2026-06-15T12:00:00.000Z') });
      const plain = classifyPrompt('Fix a typo in the README');

      const s1 = router.recordFailure('run-1', plain);
      assert.deepEqual(
        { count: s1.failureCount, strike: s1.strike, escalation: s1.escalation },
        { count: 1, strike: null, escalation: null },
      );
      const s2 = router.recordFailure('run-1', plain, new Error('boom'));
      assert.equal(s2.failureCount, 2);
      assert.equal(s2.strike, 'helium_high');
      assert.equal(s2.escalation.targetModel, MODELS.ANTIGRAVITY_HELIUM_HIGH);
      assert.equal(s2.escalation.tier, 'tier2');
      assert.equal(s2.escalation.requiresApproval, true);
      const s3 = router.recordFailure('run-1', plain);
      assert.equal(s3.failureCount, 3);
      assert.equal(s3.strike, 'gemini_neon');
      assert.equal(s3.escalation.targetModel, MODELS.ANTIGRAVITY_GEMINI_NEON);
      // Escalation is advisory only: no antigravity dispatch was recorded.
      assert.equal(router.getQuotaStatus().used5h, 0);

      assert.equal(router.clearFailures('run-1'), true);
      assert.equal(router.getFailureCount('run-1'), 0);
      assert.equal(router.recordFailure('run-1', plain).failureCount, 1);

      const manual = classifyPrompt('@ember do this task');
      router.recordFailure('run-2', manual);
      router.recordFailure('run-2', manual);
      const m3 = router.recordFailure('run-2', manual);
      assert.equal(m3.failureCount, 3);
      assert.equal(m3.strike, null);
      assert.equal(m3.escalation, null);
    });
  });
});

describe('llm tie-breaker', () => {
  const LOW_SIGNAL = 'some low signal prompt xyzzy';

  test('tie-breaker is called only for default (low-signal) decisions', async () => {
    await withTempHome(async (home) => {
      let calls = 0;
      const router = new ScopeRouter({
        home,
        tieBreakerTimeoutMs: 50,
        llmTieBreaker: async () => {
          calls += 1;
          return { tier: 'tier1b', category: 'deep_reasoning', reason: 'tie-breaker picked deep', confidence: 0.9 };
        },
      });
      const def = await router.route(LOW_SIGNAL);
      assert.equal(calls, 1);
      assertDecision(def, { tier: 'tier1b', category: 'deep_reasoning', targetModel: MODELS.DEEPSEEK });
      assert.equal(def.matchedRule, 'tie_breaker');
      assert.equal(def.reason, 'tie-breaker picked deep');

      const confident = await router.route('What is a closure?');
      assert.equal(calls, 1, 'tie-breaker must not run for confident decisions');
      assertDecision(confident, EMBER_TRIVIAL);
    });
  });

  test('invalid, helium-low, throwing and timing-out suggestions fall back to deterministic decision', async () => {
    await withTempHome(async (home) => {
      const suggestions = [
        async () => ({ tier: 'tier2', targetModel: MODELS.ANTIGRAVITY_FORBIDDEN }),
        async () => ({ tier: 'tier1b', targetModel: 'no/such-model' }),
        async () => ({ tier: 'bogus-tier' }),
        async () => null,
        async () => { throw new Error('tie breaker exploded'); },
      ];
      for (const llmTieBreaker of suggestions) {
        const router = new ScopeRouter({ home, tieBreakerTimeoutMs: 50, llmTieBreaker });
        const decision = await router.route(LOW_SIGNAL);
        assertDecision(decision, EMBER_MECH);
        assert.equal(decision.matchedRule, 'default');
      }
    });
  });

  test('tie-breaker times out quickly and keeps the deterministic decision', async () => {
    await withTempHome(async (home) => {
      const router = new ScopeRouter({
        home,
        tieBreakerTimeoutMs: 20,
        llmTieBreaker: async () => {
          await new Promise((resolve) => setTimeout(resolve, 500));
          return { tier: 'tier1b' };
        },
      });
      const started = Date.now();
      const decision = await router.route(LOW_SIGNAL);
      assert.ok(Date.now() - started < 400, 'route() must not wait for the slow tie-breaker');
      assertDecision(decision, EMBER_MECH);
    });
  });

  test('tier2 tie-breaker suggestion is normalized to requiresApproval=true with quota guard', async () => {
    // contracts.js: requiresApproval is ALWAYS true for tier2. The router
    // therefore never applies a tier2 suggestion without approval; it forces
    // approval (and attaches the quota guard) when applying one.
    await withTempHome(async (home) => {
      const router = new ScopeRouter({
        home,
        tieBreakerTimeoutMs: 50,
        llmTieBreaker: async () => ({
          tier: 'tier2',
          targetModel: MODELS.ANTIGRAVITY_HELIUM_HIGH,
          category: 'escalation',
          requiresApproval: false,
          reason: 'needs the big model',
        }),
      });
      const decision = await router.route(LOW_SIGNAL);
      assert.equal(decision.tier, 'tier2');
      assert.equal(decision.targetModel, MODELS.ANTIGRAVITY_HELIUM_HIGH);
      assert.equal(decision.requiresApproval, true);
      assert.equal(decision.quotaGuard.allowed, true);
      assert.equal(validateRouteDecision(decision).valid, true);
    });
  });
});

test('temp-dir helper smoke: directories are created under os.tmpdir and removed', () => {
  const dir = makeTempDir('hierarchy-smoke-');
  try {
    assert.equal(fs.existsSync(dir), true);
    assert.ok(dir.includes('hierarchy-smoke-'));
  } finally {
    cleanupTempDir(dir);
  }
  assert.equal(fs.existsSync(dir), false);
});
