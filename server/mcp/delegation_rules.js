/**
 * Canonical Zero-Quality-Loss Delegation Rules, Skills, and MCP Prompts.
 *
 * Single source of truth shared across:
 *   1. Auto-installed native harness rules & skills:
 *      - Antigravity: ~/.gemini/config/rules/hierarchy-delegation.md
 *                     ~/.gemini/config/skills/hierarchy-delegation/SKILL.md
 *      - Claude Code: ~/.claude/CLAUDE.md (sentinel block)
 *                     ~/.claude/commands/hierarchy-delegate.md
 *      - Codex CLI:   ~/.codex/AGENTS.md (sentinel block)
 *   2. MCP stdio server `initialize.instructions`
 *   3. MCP native `prompts/list` & `prompts/get` (universal slash-command skills)
 *   4. MCP native `resources/list` & `resources/read` (`hierarchy://rules/delegation`)
 */

export const HIERARCHY_RULES_START = '<!-- HIERARCHY:DELEGATION_RULES:START -->';
export const HIERARCHY_RULES_END = '<!-- HIERARCHY:DELEGATION_RULES:END -->';
export const HIERARCHY_RULES_VERSION = '4.0.0';

/**
 * Concise, high-signal MCP `initialize.instructions` surfaced automatically to
 * every connected frontier harness (Antigravity, Claude Code, Codex, Cursor, etc.).
 */
export function buildMcpInstructions() {
  return [
    'Hierarchy delegates strictly bounded coding subtasks from your frontier orchestrator (Antigravity / Claude Code / Codex) to local OpenCode workers (DeepSeek V4.1 Flash = Tier 1b blue; Muse Ember 1.1 = Tier 1a red) and manages Git-backed project memory. Execution tools run for real by default; pass dryRun:true to preview.',
    'ZERO QUALITY LOSS RULE (NON-NEGOTIABLE): Your frontier model is the default architect & writer for maximum quality. NEVER trade code quality for quota savings and NEVER force delegation if there is any risk of worse results. Delegate ONLY when quality will be 100% equivalent: strictly bounded (1-2 files per worker), unambiguous spec, and verified by an automated pass/fail oracle or read-only exploration.',
    'KEEP ON ANTIGRAVITY / FRONTIER MODEL (do NOT delegate): architecture & dependency design, cross-component features (>2 coupled files), ambiguous specs or flagship UI/UX taste, complex state/concurrency invariants, security/auth/billing/data-loss logic, shared config/router edits (package.json, contracts.js), tiny <15-line edits in already-open files, final git diff review, and recovery after worker failure.',
    'DELEGATE TO DEEPSEEK (hierarchy_delegate_deepseek): strictly bounded 1-2 file backend/logic implementation with an explicit I/O contract, bug fixes with a reproducible failing command, unit/integration tests from explicit specs, and localized refactors with a test/typecheck oracle. Always pass writeFiles:[...] and verifyCommand:"...". Defaults to reasoningEffort:"medium" (~30-60s; use "high" only for hard algorithms). Auto-runs zero-LLM syntax checks (JS/JSON/Python/Luau) + 1 zero-frontier-quota self-heal pass on syntax or test failures.',
    'DELEGATE TO EMBER (hierarchy_delegate_ember): strictly mechanical single-step edits (renames, typos, formatting, docs, simple CSS/boilerplate) and read-only exploration (Locate, ReadSummarize, RunTests) that would dump 200+ lines of raw logs into frontier context. Always pass writeFiles:[...] on edits; deterministic verification catches Ember 0-diff narration stalls and auto-escalates once to DeepSeek.',
    'PARALLEL SWARMS (hierarchy_run_swarm): ONLY parallelize tasks with strictly disjoint file ownership (pass writeFiles[] on every write task). Use dependsOn for staged pipelines and isolatedWorktrees:true for parallel write tasks to prevent working-tree collisions. Preview uncertain splits with dryRun:true first.',
    'MANDATORY 6-FIELD HANDOFF PROMPT: Every delegated prompt MUST specify: (1) atomic task verb (Locate|ReadSummarize|RunTests|Implement|Refactor|FixBug), (2) exact file path(s) & symbol names, (3) explicit objective/I/O contract & edge cases, (4) forbidden files + "Do NOT modify or delete existing tests", (5) exact verifyCommand & pass criterion, and (6) required return format (changed files + verbatim pass/fail output + blockers).',
    'MANDATORY REVIEW & ESCALATION GATE (FAST-ROLLBACK): Treat every worker output as an untrusted junior PR. Inspect returned verification fields (changedFiles, diffStat, syntaxErrors, violations, testResult) and git diff for weakened/skipped tests, swallowed errors, out-of-scope edits, or TODO stubs. Max 1-2 retries total; revert immediately on drift or test tampering and finish cleanly on the frontier model.',
    'CONTEXT & MEMORY-FIRST LOOP: Pass projectPath (your current workspace root) on your first Hierarchy call in any new or switched repo so Hierarchy auto-links it seamlessly. Call hierarchy_memory_lookup FIRST when starting work in a project to load CODEBASE_MAP.md and durable gotchas instead of blind grepping. Use hierarchy_symbol_read to inspect single functions/classes instead of dumping whole files. Call hierarchy_memory_record after fixing non-obvious bugs or learning durable conventions, and hierarchy_memory_dream after major file moves (when semanticCleanupRecommended:true, consolidate notes in memoryDir and call hierarchy_memory_dream with markSemanticCleanupDone:true).',
    'ASYNC SAFETY (NO 3-MIN TIMEOUTS): Execution tools auto-return { status:"running", jobId } at 140s without aborting workers; collect via hierarchy_job_status({ jobId, waitSeconds }).',
    'OPTIONAL ROBLOX/LUAU TOOLS: When editing .lua/.luau files, Hierarchy auto-applies Luau guardrails + luau-lsp/selene and also provides hierarchy_luau_check, hierarchy_studio_push_luau, and hierarchy_studio_capture_clip. Also check MCP prompts (hierarchy_delegate, hierarchy_swarm_plan, hierarchy_review_diff) and resource hierarchy://rules/delegation.',
  ].join('\n');
}

/**
 * Full, portable Zero-Quality-Loss Delegation Rules markdown installed into
 * Antigravity (~/.gemini/config/rules/hierarchy-delegation.md),
 * Claude Code (~/.claude/CLAUDE.md), and Codex (~/.codex/AGENTS.md).
 */
export function buildDelegationRuleMarkdown({ harness = 'universal' } = {}) {
  const harnessLabel =
    harness === 'antigravity'
      ? 'Antigravity'
      : harness === 'claudeCode'
        ? 'Claude Code'
        : harness === 'codex'
          ? 'Codex'
          : 'Frontier Orchestrator';

  const body = [
    `# Hierarchy Zero-Quality-Loss Delegation Rules (${harnessLabel})`,
    '',
    `> Managed by Hierarchy v${HIERARCHY_RULES_VERSION}. Safe to re-sync; edit outside the HIERARCHY sentinel markers to preserve custom notes.`,
    '',
    `## 0. Core Invariant — ZERO QUALITY LOSS (NON-NEGOTIABLE)`,
    `- **${harnessLabel} is the default architect and writer for maximum quality.** NEVER trade code quality for quota savings and NEVER force delegation to DeepSeek or Ember if there is any chance of lower quality.`,
    '- Delegate ONLY when output quality will be **100% equivalent**: strictly bounded (**1–2 files** per task), unambiguous specification, and backed by an automated pass/fail test/typecheck oracle or read-only exploration.',
    '',
    '## 1. Keep-vs-Delegate Decision Matrix',
    `- **Keep on ${harnessLabel} (do NOT delegate):**`,
    '  - Architecture, dependency design, and cross-component features spanning >2 tightly coupled files.',
    '  - Ambiguous specs, flagship UI/UX taste, complex state/concurrency logic, and security/auth/billing/data-loss code.',
    '  - Shared config/router/contract edits (`package.json`, `tsconfig.json`, `contracts.js`, route tables).',
    '  - Tiny <15-line tweaks in a file you already have open (delegation overhead loses time/tokens).',
    '  - Final `git diff` review, merge conflict resolution, and recovery after a worker fails.',
    '- **Delegate to DeepSeek V4.1 Flash (`hierarchy_delegate_deepseek`, Tier 1b / Blue):**',
    '  - Strictly bounded 1–2 file backend/logic implementation with an explicit I/O contract.',
    '  - Bug fixes with a deterministic reproducible failing command.',
    '  - Unit/integration test authoring from explicit I/O contracts and localized refactors with a test/typecheck oracle.',
    '  - Always pass `writeFiles: [...]` and `verifyCommand: "..."`. Default `reasoningEffort: "medium"` (~30–60s); use `"high"` only for hard algorithms.',
    '  - Auto-runs zero-LLM syntax checks (JS/JSON/Python/Luau) + 1 zero-frontier-quota self-heal pass on syntax or `verifyCommand` failures.',
    '- **Delegate to Muse Ember 1.1 (`hierarchy_delegate_ember`, Tier 1a / Red):**',
    '  - Strictly mechanical single-step edits (renames, typos, formatting, docs, simple CSS/boilerplate).',
    '  - **Read-only** exploration (`Locate`, `ReadSummarize`, `RunTests`) that would otherwise dump 200+ lines of raw logs into your context.',
    '  - Always pass `writeFiles: [...]` on edits so the deterministic gate catches Ember 0-diff narration stalls and auto-escalates once to DeepSeek.',
    '- **Parallel Swarms (`hierarchy_run_swarm`):**',
    '  - ONLY fan out tasks with **strictly disjoint `writeFiles[]`**. Never let two parallel workers edit the same file.',
    '  - Pass `isolatedWorktrees: true` for multi-worker write swarms and use `dependsOn` for staged pipelines. Pass `dryRun: true` first if routing is uncertain.',
    '',
    '## 2. Mandatory 6-Field Handoff Packet',
    'Every delegated prompt MUST include all 6 fields so workers cannot guess or drift:',
    '1. **Task Type (1 atomic verb):** `Locate`, `ReadSummarize`, `RunTests`, `Implement`, `Refactor`, or `FixBug`.',
    '2. **Exact Scope:** Explicit file path(s), symbol/function names, and line ranges (plus pass `writeFiles: [...]`).',
    '3. **Objective & Contract:** Exact expected behavior, signatures/JSON shapes, and edge cases.',
    '4. **Forbidden / Non-Goals:** Explicit guardrails — always include *"Do NOT modify or delete existing tests or unrelated files."*',
    '5. **Verification Command:** Pass `verifyCommand` (e.g., `node --test tests/foo.test.js`, `pytest -q`, `npm run typecheck`) and required pass criterion.',
    '6. **Required Return Format:** Changed file list, verbatim verification pass/fail output, and any blockers.',
    '',
    '## 3. Mandatory Review & Fast-Rollback Gate',
    'Treat every worker result as an **untrusted junior PR** before reporting done:',
    '- Inspect returned `verification` (`changedFiles`, `diffStat`, `syntaxErrors`, `violations`, `testResult`) and run `git diff`.',
    '- Check for reward hacking: skipped/weakened/deleted assertions, swallowed errors (`catch {}`), out-of-scope signature changes, or `TODO` stubs.',
    '- **Fast-Rollback:** Revert immediately on drift, test tampering, or repeated errors (max 1–2 retries total) and finish cleanly yourself — never patch on top of broken worker output.',
    '',
    '## 4. Memory-First & Token-Efficient Context Loop',
    '- Pass `projectPath` (your current workspace root directory) on your first call in a new or switched workspace so Hierarchy auto-links it automatically.',
    '- Call `hierarchy_memory_lookup` **FIRST** when starting work in a project to load `CODEBASE_MAP.md` and durable gotchas before grepping.',
    '- Use `hierarchy_symbol_read` to read a single function/class instead of dumping an entire 800-line file.',
    '- After solving a non-obvious bug or learning a durable command/convention, call `hierarchy_memory_record` with a concise one-line lesson (never secrets or transient status).',
    '- Call `hierarchy_memory_dream` after major file moves/refactors (and consolidate notes when `semanticCleanupRecommended: true`).',
    '- **Async Safety:** Execution tools return `{ status: "running", jobId }` at 140s without aborting workers; collect via `hierarchy_job_status({ jobId, waitSeconds })`.',
    '- **Roblox/Luau projects (optional):** Hierarchy auto-enforces Luau guardrails + `luau-lsp`/`selene`, and provides `hierarchy_luau_check`, `hierarchy_studio_push_luau`, and `hierarchy_studio_capture_clip`.',
  ].join('\n');

  return `${HIERARCHY_RULES_START}\n${body}\n${HIERARCHY_RULES_END}\n`;
}

/**
 * Full Antigravity Skill (`SKILL.md` with YAML frontmatter) & Claude Code command playbook.
 */
export function buildDelegationSkillMarkdown({ includeFrontmatter = true } = {}) {
  const frontmatter = includeFrontmatter
    ? [
        '---',
        'name: hierarchy-delegation',
        'description: Delegates strictly bounded 1-2 file coding subtasks, tests, mechanical edits, and read-only exploration to Hierarchy MCP workers (DeepSeek V4.1 Flash / Muse Ember 1.1) with zero quality loss, deterministic verification, and fast-rollback review.',
        '---',
        '',
      ].join('\n')
    : '';

  const skillBody = [
    '# Hierarchy Zero-Quality-Loss Delegation Playbook',
    '',
    'Use this workflow whenever a coding task contains bounded, verifiable leaf work that can be offloaded to Hierarchy MCP workers (**DeepSeek V4.1 Flash** or **Muse Ember 1.1**) to save frontier quota with **zero loss in code quality**.',
    '',
    '## Step 1: Pre-Flight Keep-vs-Delegate Gate',
    'Ask these 4 questions before delegating:',
    '1. **Is it bounded to 1–2 explicit files with an unambiguous contract?** If >2 tightly coupled files, architecture, security/auth/billing, or flagship UI taste → **keep on the frontier model**.',
    '2. **Is there a deterministic pass/fail oracle (test, typecheck, linter, CLI repro) or is it read-only?** If no oracle for a write task → **keep on the frontier model**.',
    '3. **Is it a tiny <15-line edit in a file already open?** If yes → **edit directly** (faster and cleaner).',
    '4. **Which worker tier fits?**',
    '   - **DeepSeek (`hierarchy_delegate_deepseek`)**: logic, bug fixes with repro, unit tests, localized refactors (`reasoningEffort: "medium"` default; `"high"` only for hard algorithms).',
    '   - **Ember (`hierarchy_delegate_ember`)**: single-step mechanical edits (renames, typos, formatting, docs, simple CSS) or read-only exploration (`Locate`, `ReadSummarize`, `RunTests`) that would dump 200+ lines into context.',
    '',
    '## Step 2: Memory-First Context (0 Blind Greps)',
    '1. Call `hierarchy_memory_lookup({ query: "<area>" })` to load `CODEBASE_MAP.md` and project gotchas.',
    '2. Use `hierarchy_symbol_read({ file: "path/to/file.js", symbol: "targetFn" })` to inspect exact signatures before writing the handoff spec.',
    '',
    '## Step 3: Build the 6-Field Handoff Packet',
    'Always pass `writeFiles` (for edits) and `verifyCommand` (whenever an automated check exists):',
    '',
    '```json',
    '{',
    '  "prompt": "Task Type: FixBug\\nScope: server/parser.js :: parseHeader()\\nObjective: Handle empty and multi-colon header values without throwing; return { key, value } trimmed.\\nForbidden: Do NOT modify or delete existing tests or touch any file outside server/parser.js.\\nVerification: Run `node --test tests/parser.test.js` — all tests must pass.\\nReturn Format: List changed files, verbatim test output, and any blockers.",',
    '  "writeFiles": ["server/parser.js"],',
    '  "verifyCommand": "node --test tests/parser.test.js",',
    '  "reasoningEffort": "medium"',
    '}',
    '```',
    '',
    '## Step 4: Parallel Swarms (Disjoint Files Only)',
    'When fanning out 2+ independent subtasks via `hierarchy_run_swarm`:',
    '- Give every write task a strictly disjoint `writeFiles: [...]` array.',
    '- Pass `isolatedWorktrees: true` for parallel write swarms so workers execute in isolated APFS-cloned worktrees and merge cleanly.',
    '- Use `dependsOn: ["task-a"]` when a downstream task depends on an upstream task.',
    '- Preview with `dryRun: true` if routing or task boundaries are uncertain.',
    '',
    '## Step 5: Mandatory Senior-PR Review & Fast-Rollback Gate',
    'Never trust a worker summary blindly:',
    '1. Check the returned `verification` object (`ok`, `changedFiles`, `diffStat`, `syntaxErrors`, `violations`, `testResult`).',
    '2. Inspect actual `git diff` on disk for:',
    '   - Weakened, skipped, or deleted tests',
    '   - Swallowed errors (`catch {}` returning success)',
    '   - Out-of-scope signature edits or `TODO`/placeholder stubs',
    '3. If a worker returns `SPEC_CONFLICT:` or fails verification after self-heal, do **not** keep retrying (max 1–2 retries total). Revert broken changes (`git checkout -- <file>`) and finish cleanly on the frontier model.',
    '4. Record any newly discovered durable gotcha with `hierarchy_memory_record`.',
  ].join('\n');

  return `${frontmatter}${HIERARCHY_RULES_START}\n${skillBody}\n${HIERARCHY_RULES_END}\n`;
}

/**
 * Idempotently merges a sentinel-wrapped Hierarchy block into an existing
 * markdown file (e.g., ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, or a rule file)
 * without touching any user-authored text outside the sentinels.
 */
export function mergeSentinelMarkdownBlock(existingContent, blockWithSentinels) {
  const raw = String(existingContent ?? '');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const normalizedBlock = String(blockWithSentinels ?? '').trim().replace(/\r?\n/g, eol);

  const startIdx = raw.indexOf(HIERARCHY_RULES_START);
  const endIdx = raw.indexOf(HIERARCHY_RULES_END);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = raw.slice(0, startIdx).replace(/[ \t]+$/, '');
    const after = raw.slice(endIdx + HIERARCHY_RULES_END.length);
    const merged = `${before}${normalizedBlock}${after}`;
    const trimmedEnd = merged.replace(/(\r?\n)+$/, '');
    return {
      action: 'updated',
      content: `${trimmedEnd}${eol}`,
    };
  }

  const trimmed = raw.trimEnd();
  if (!trimmed) {
    return {
      action: 'installed',
      content: `${normalizedBlock}${eol}`,
    };
  }
  return {
    action: 'installed',
    content: `${trimmed}${eol}${eol}${normalizedBlock}${eol}`,
  };
}

export function hasHierarchyRulesBlock(content) {
  const text = String(content ?? '');
  return text.includes(HIERARCHY_RULES_START) && text.includes(HIERARCHY_RULES_END);
}

/**
 * Native MCP Prompts (`prompts/list` & `prompts/get`) — universal skills usable
 * directly from ANY MCP-compatible client (Antigravity, Claude Code, Codex, Cursor).
 */
export const MCP_PROMPTS = Object.freeze([
  {
    name: 'hierarchy_delegate',
    description:
      'Build a Zero-Quality-Loss 6-field handoff packet and execute a bounded 1-2 file subtask via Hierarchy (DeepSeek or Ember) with deterministic verification.',
    arguments: [
      { name: 'task', description: 'What needs to be implemented, fixed, tested, or explored', required: true },
      { name: 'files', description: 'Comma-separated target file paths (1-2 files max for writes)', required: false },
      { name: 'verifyCommand', description: 'Exact pass/fail shell command (e.g. node --test ...)', required: false },
    ],
  },
  {
    name: 'hierarchy_swarm_plan',
    description:
      'Decompose a multi-part goal into a strictly disjoint-file Hierarchy swarm DAG (writeFiles[] + dependsOn[]) keeping architecture & shared files on the frontier model.',
    arguments: [
      { name: 'goal', description: 'High-level feature or refactor goal to plan and split safely', required: true },
      { name: 'projectId', description: 'Optional Hierarchy project ID', required: false },
    ],
  },
  {
    name: 'hierarchy_review_diff',
    description:
      'Run a clean-context senior-engineer PR review on worker edits (checking for test tampering, swallowed errors, scope drift, and fast-rollback criteria).',
    arguments: [
      { name: 'files', description: 'Optional comma-separated files changed by the worker(s)', required: false },
      { name: 'verifyCommand', description: 'Optional verification command to re-run independently', required: false },
    ],
  },
]);

export function renderMcpPrompt(name, args = {}) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  if (name === 'hierarchy_delegate') {
    const task = String(safeArgs.task || '<describe bounded task>').trim();
    const files = String(safeArgs.files || '').trim();
    const verifyCommand = String(safeArgs.verifyCommand || '').trim();
    return {
      description: 'Zero-Quality-Loss Hierarchy delegation workflow for a bounded subtask',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              'Evaluate and delegate the following subtask using Hierarchy with **ZERO QUALITY LOSS**:',
              '',
              `- **Requested task:** ${task}`,
              ...(files ? [`- **Candidate files:** ${files}`] : []),
              ...(verifyCommand ? [`- **Verification command:** \`${verifyCommand}\``] : []),
              '',
              'Follow this exact protocol:',
              '1. **Pre-Flight Check:** If this touches >2 tightly coupled files, architecture, security/auth/data-loss, flagship UI taste, or shared configs (`package.json`, `contracts.js`), keep it on the frontier model instead of delegating.',
              '2. **Memory-First:** Call `hierarchy_memory_lookup` first and `hierarchy_symbol_read` on target symbols so you write an exact, zero-ambiguity spec.',
              '3. **Choose Tier:** Use `hierarchy_delegate_deepseek` for bounded logic/bugfix/tests (`reasoningEffort: "medium"` default) or `hierarchy_delegate_ember` for strictly mechanical edits or read-only exploration.',
              '4. **6-Field Handoff + Guardrails:** Include all 6 fields (Verb, Exact Scope, Objective/Contract, Forbidden Files + "Do NOT modify/delete existing tests", Verification Command, Required Return Format) AND pass `writeFiles` + `verifyCommand`.',
              '5. **Senior Review Gate:** After the worker finishes, inspect `verification` + `git diff`, verify tests pass independently, and fast-rollback on any drift or test tampering.',
            ].join('\n'),
          },
        },
      ],
    };
  }

  if (name === 'hierarchy_swarm_plan') {
    const goal = String(safeArgs.goal || '<describe goal>').trim();
    const projectId = String(safeArgs.projectId || '').trim();
    return {
      description: 'Disjoint-file Hierarchy swarm DAG planner (Architect + Bounded Workers)',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Plan a **Zero-Quality-Loss** Hierarchy swarm for this goal: ${goal}`,
              ...(projectId ? [`Project ID: ${projectId}`] : []),
              '',
              'Follow the Architect + Bounded Workers pattern:',
              '1. Call `hierarchy_memory_lookup` first to orient on `CODEBASE_MAP.md` and project conventions.',
              '2. **Keep on Frontier Model:** Identify shared interfaces, contracts, routers, architecture, and any >2-file coupled logic that you will author first.',
              '3. **Decompose Leaf Tasks:** Split the remaining independent leaf tasks so every write task has **strictly disjoint `writeFiles[]`** (1–2 files each), an explicit `verifyCommand`, and `dependsOn` where ordered.',
              '4. **Dry-Run Preview:** Call `hierarchy_run_swarm` with `dryRun: true` and `isolatedWorktrees: true` to inspect routing before executing.',
              '5. **Execute & Grade:** Run the approved swarm, then inspect the full `git diff` and run the full test suite before declaring complete.',
            ].join('\n'),
          },
        },
      ],
    };
  }

  if (name === 'hierarchy_review_diff') {
    const files = String(safeArgs.files || 'all modified files').trim();
    const verifyCommand = String(safeArgs.verifyCommand || '').trim();
    return {
      description: 'Clean-context senior PR review checklist for Hierarchy worker output',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Perform a strict clean-context PR review on Hierarchy worker changes (${files}):`,
              '',
              '1. Run `git status` and `git diff` on disk.',
              '2. Scan explicitly for junior-worker failure modes:',
              '   - Weakened, skipped (`.skip`/`.only`), or deleted test assertions',
              '   - Swallowed errors (`catch {}` returning `{ ok: true }`) or disabled lint/typechecks',
              '   - Out-of-scope edits to unrelated files, shared configs, or adjacent function signatures',
              '   - Truncated rewrites, hallucinated imports, or `TODO`/placeholder stubs',
              verifyCommand
                ? `3. Run \`${verifyCommand}\` yourself and confirm verbatim pass output.`
                : '3. Run the relevant project test/typecheck suite yourself and confirm verbatim pass output.',
              '4. **Fast-Rollback Rule:** If you find drift, test tampering, or low-quality code, revert cleanly (`git checkout -- <file>`) and implement cleanly on the frontier model instead of patching over broken worker output.',
            ].join('\n'),
          },
        },
      ],
    };
  }

  return null;
}
