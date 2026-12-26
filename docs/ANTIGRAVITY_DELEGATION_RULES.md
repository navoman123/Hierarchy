# Antigravity → Hierarchy Junior-Dev Delegation Rules

Evidence-backed operating rules for delegating software engineering work from a frontier orchestrator (**Antigravity**) to cheaper OpenCode worker tiers (**DeepSeek V4.1 Flash** = Tier 1b / blue, **Muse Ember 1.1** = Tier 1a / red) via the Hierarchy MCP server with **zero quality loss**.

**ZERO QUALITY LOSS RULE (NON-NEGOTIABLE):** Antigravity is the default writer for maximum quality. **Never** trade code quality for token savings, and **never** force delegation to Ember or DeepSeek if there is any chance it yields worse results. Only offload work when quality will be **100% equivalent** — strictly bounded, unambiguous, and verified by an automated pass/fail test oracle or read-only exploration.

---

## 1. Core Principle: Single-Writer Architect + Bounded Junior Workers

Empirical multi-agent coding studies show that unconstrained parallel-writer swarms degrade code quality through conflicting implicit assumptions ("Franken-outputs"), merge conflicts, and silent regressions—even when aggregate benchmarks look flat, unverified delegation flips outcomes on **14%–15%** of multi-file tasks ([Does Training-Free Delegation Improve Cost Efficiency?, Dec 2026](https://arxiv.org/html/2612.02273v1); [Cognition: Multi-Agents: What's Actually Working, Apr 2026](https://cognition.com/blog/multi-agents-working)).

The highest-ROI, zero-quality-loss pattern is **Architect + Bounded Editor/Viewer**:
- **Antigravity** is the default writer for maximum quality: it owns architecture, cross-file invariants, ambiguous design decisions, subtle state/concurrency/security logic, final `git diff` review, and recovery whenever a worker slips.
- **DeepSeek V4.1 Flash** handles strictly bounded 1–2 file implementation, backend logic, debugging with a repro, and unit tests against an explicit spec and deterministic test oracle ([Requesty Benchmark, Dec 2026](https://www.requesty.ai/blog/deepseek-v4-1-flash-1214-coding-benchmark); [SWE-Edit, May 2026](https://arxiv.org/html/2604.26102v2)).
- **Muse Ember 1.1** handles strictly mechanical edits, isolated boilerplate/scaffolding, and read-only exploration that would otherwise dump 200+ lines of raw logs into Antigravity's context ([AI Coding Daily, Dec 2026](https://aicodingdaily.com/model/muse-ember-1-1); [arXiv:2612.02273v1](https://arxiv.org/html/2612.02273v1)).

---

## 2. Tiered Keep-vs-Delegate Decision Matrix

| Tier | Always Route Here | Never Route Here | Verified Evidence & Guardrails |
| :--- | :--- | :--- | :--- |
| **Keep on Antigravity** (Frontier Orchestrator — Default Writer) | Architecture & dependency graphs; cross-component features spanning >2 coupled files; ambiguous specs requiring design taste; flagship visual/UI design & complex state management; security, auth, billing, or data-loss-critical logic; shared config/router edits (`package.json`, `contracts.js`, route tables); final diff review, merge conflicts, recovery after junior failure, and **any task where delegating to a cheaper worker could reduce quality**. | High-volume mechanical edits, repetitive boilerplate, or raw grep/test-log exploration producing 200+ lines of throwaway output. | Single-threaded frontier writes outperform parallel swarms whenever implicit taste or cross-component coupling is involved ([Cognition, Apr 2026](https://cognition.com/blog/multi-agents-working)). Across 14 cross-component feature tasks, no cheap configuration (Flash 1214 or Ember 1.1) produced >1 clean patch ([Stet Eval Review, Dec 2026](https://www.reddit.com/r/DeepSeek/comments/1ylktu8/deepseek_v41_flash_1214_review_how_it_compares/)). |
| **Delegate to DeepSeek V4.1 Flash** (`hierarchy_delegate_deepseek`, Tier 1b / Blue) | Strictly bounded 1–2 file backend/logic implementation with an explicit spec; execution-driven bug fixes with a reproducible failing command; unit/integration test authoring from explicit I/O contracts; localized refactoring with a typechecker/test oracle. | Open-ended architecture; cross-component features; sessions exceeding ~200k context tokens; flagship UI aesthetics or complex React state; security/concurrency invariants; tasks without an automated pass/fail check. | Scores **87.6%** on 129 real Go backend tasks at **$0.132/solved task** vs. $1.01 for Opus 5.5 ([Requesty, Dec 2026](https://www.requesty.ai/blog/deepseek-v4-1-flash-1214-coding-benchmark)) and **84.88/100** in OpenCode ([AI Coding Daily, Dec 2026](https://aicodingdaily.com/model/deepseek-v4-1-flash-1214)). **Watch for:** context rot above 200k–300k tokens ([r/opencode, Dec 2026](https://www.reddit.com/r/opencode/comments/1ypnqql/deepseek_v41_flash_1214_is_just_rubbish_at/)), deleting its own tests / editing adjacent signatures ([Stet Eval, Dec 2026](https://www.reddit.com/r/DeepSeek/comments/1ylktu8/deepseek_v41_flash_1214_review_how_it_compares/)), and low factual grounding (35.8%–40.3% AA-Omniscience) when external docs aren't provided ([OpenRouter / AA](https://openrouter.ai/deepseek/deepseek-v4.1-flash-1214:batch)). |
| **Delegate to Muse Ember 1.1** (`hierarchy_delegate_ember`, Tier 1a / Red) | Strictly mechanical single-step edits (renames, typos, formatting, lint fixes, comments, README/changelog updates); isolated boilerplate or simple React-TS/CSS scaffolding; **read-only** exploration (`Locate`, `ReadSummarize`, `trace`, `RunTests`) to shield Antigravity's context from 200+ line outputs. | Multi-file state coupling; subtle edge-case logic; multi-step tool chains without explicit verification; anything where unverified "looks done" claims are dangerous. | Scores **83.04/100** in OpenCode (React-TS **9.0/10**, Bug Fixing **19.24/20**) at **$0.0039/session** ([AI Coding Daily, Dec 2026](https://aicodingdaily.com/model/muse-ember-1-1); [OpenCode Data](https://opencode.ai/data/meta/muse-ember-1-1)). **Watch for:** severe tool-calling stalls where Ember narrates *"I will do X"* and ends the turn without running a tool (reported up to **57%** in tool-heavy trials) ([r/opencode, Dec 2026](https://www.reddit.com/r/opencode/comments/1yge3wn/major_issue_with_muse_ember_11/)) and claiming completion without verifying ("writes receipts without checking them") ([Stet Eval, Dec 2026](https://www.reddit.com/r/DeepSeek/comments/1ylktu8/deepseek_v41_flash_1214_review_how_it_compares/)). |

---

## 3. Quantitative Delegation Thresholds & Anti-False-Savings Gate

Before calling any Hierarchy execution tool, run these 5 checks:

1. **File-Scope Cap:** Keep each delegated write task to **1–2 explicit files** (median scope of effective delegation in [arXiv:2612.02273v1](https://arxiv.org/html/2612.02273v1)). If a change requires coordinated edits across >2 tightly coupled files or shared interfaces, keep the design and interface edits on Antigravity and only delegate isolated leaf implementations afterward.
2. **Disjoint File Ownership (Swarm Rule):** Never assign two parallel workers in `hierarchy_run_swarm` to modify the same file or shared config (`package.json`, `contracts.js`, routers). OpenCode subagents do not guarantee isolated Git worktrees by default ([Paradev, Dec 2026](https://paradev.com/compare/multiple-opencode-agents-parallel)), and overlapping writers cause silent state overwrites (**75.17%** of multi-agent failures in MAESTRO are silent gray errors; [Augment Code, Apr 2026](https://www.augmentcode.com/guides/debug-parallel-ai-agents)). Edit shared files first on Antigravity, then fan out strictly disjoint tasks.
3. **Deterministic Oracle Gate:** Only delegate write tasks when there is an objective pass/fail verification command (unit test, typecheck, linter, or reproducible CLI check). Without a deterministic oracle, keep the edit on Antigravity ([Cognition, Apr 2026](https://cognition.com/blog/multi-agents-working); [Cursor Best Practices, Jan 2026](https://cursor.com/blog/agent-best-practices)).
4. **Context & Offload Thresholds:**
   - **Offload read-only work** when grep, file reads, or test logs would dump **200+ lines** (or ~20,000+ chars) of raw output into Antigravity's context ([arXiv:2612.02273v1](https://arxiv.org/html/2612.02273v1)).
   - **Keep worker context small:** Never feed bloated logs or giant files to DeepSeek; its reliability degrades past **200k–300k tokens** ([r/opencode, Dec 2026](https://www.reddit.com/r/opencode/comments/1ypnqql/deepseek_v41_flash_1214_is_just_rubbish_at/)).
5. **The False-Savings Check:** Do **not** delegate if:
   - The edit is a tiny <15-line tweak in a file Antigravity already has open (delegation overhead increases cost on **30%–39%** of simple tasks; [arXiv:2612.02273v1](https://arxiv.org/html/2612.02273v1)), OR
   - The task is ambiguous/coupled enough that reviewing and repairing a verbose junior diff will spend **more** Antigravity tokens than writing it cleanly once ([Price Reversal, arXiv:2603.23971v1](https://arxiv.org/html/2603.23971v1); [r/DeepSeek, Dec 2026](https://www.reddit.com/r/DeepSeek/comments/1yrb3ny/i_got_deepseek_v41_flash_to_match_opus_55_on_real/)).

---

## 4. Mandatory 6-Field Handoff Packet Spec

Every `prompt` Antigravity sends to `hierarchy_delegate_deepseek`, `hierarchy_delegate_ember`, `hierarchy_route_and_run`, or each entry of `hierarchy_run_swarm.tasks` MUST include all 6 fields so junior workers cannot drift or guess ([arXiv:2612.02273v1](https://arxiv.org/html/2612.02273v1); [Anthropic Multi-Agent System, Jun 2025](https://www.anthropic.com/research/multi-agent-research-system); [SWE-Edit, May 2026](https://arxiv.org/html/2604.26102v2)):

1. **Task Type (1 atomic verb):** `Locate`, `ReadSummarize`, `RunTests`, `Implement`, `Refactor`, or `FixBug`.
2. **Exact Scope:** Explicit file path(s), function/class names, and line ranges (no vague "fix the frontend").
3. **Objective & Interface Contract:** Exact expected behavior, function signatures/JSON shapes, and edge cases.
4. **Forbidden / Non-Goals:** Explicit guardrails—e.g. *"Do NOT modify or delete existing tests, do NOT change unrelated function signatures, do NOT touch `contracts.js`."*
5. **Verification Command:** Exact command to run (e.g. `node --test tests/unit_swarm_mcp.test.js`) and required pass criterion.
6. **Required Return Format:** Ask the worker to report: (a) files modified, (b) exact verification command + pass/fail output, and (c) any blockers. Never accept a vague "Done!" without proof.

---

## 5. Mandatory Post-Delegation Review & Anti-Reward-Hacking Gate

Antigravity MUST treat every junior worker response as an **untrusted junior PR**. Before reporting completion to the user:

1. **Read Every Worker's Returned Summary:** Check that each worker actually executed tools and returned concrete file/test details (not an Ember narration stall like *"Next I will edit X"*).
2. **Inspect `git diff` Clean-Context:** Review the actual diff on disk—Cognition's clean-context diff review catches an average of **2 bugs/PR (~58% severe)** ([Cognition, Apr 2026](https://cognition.com/blog/multi-agents-working)).
3. **Scan for Silent Quality-Loss / Reward Hacking:**
   - Deleted, skipped, or weakened test assertions (`test.skip`, loosened checks, or DeepSeek deleting its own tests) ([BenchShield, arXiv:2609.11028v1](https://arxiv.org/html/2609.11028v1); [r/cicd, Oct 2026](https://www.reddit.com/r/cicd/comments/1xgk1cg/ai_coding_agents_keep_fixing_failing_tests_by/)).
   - Swallowed errors (`catch {}` returning `{ ok: true }`) or disabled linters/typechecks.
   - Out-of-scope edits to nearby signatures, telemetry fields, or shared configs.
   - Partial/truncated file rewrites or hallucinated imports.
4. **Verify Deterministically:** Run the relevant test/build command yourself if the worker didn't show clean verbatim pass output (or after merging multiple worker edits).
5. **Rollback Fast on Drift:** If a worker mangled a file, revert it cleanly (`git checkout -- <file>` or the **Diffs** rollback button in `Hierarchy.app`) rather than patching on top of broken code.

---

## 6. Retry & Escalation Circuit Breakers

Prevent Coherence Collapse (where agents break their own progress in later turns—**39.7%** of edit-quality failures in [arXiv:2603.24631](https://arxiv.org/pdf/2603.24631)) and runaway token burn:

- **Max 2 retries per subtask** on a junior worker before pulling the task back to Antigravity ([arXiv:2612.02273v1](https://arxiv.org/html/2612.02273v1)).
- **Escalate immediately** (0 further retries on the same tier) if:
  - **Ember stalls on narration** (describes what it will do without editing/running tools) → escalate to **DeepSeek** or **Antigravity**.
  - **Same error repeats 2–3 times** or the worker edits the same file 3+ times without passing tests → pull back to **Antigravity**.
  - **Test tampering or scope violation** is detected in `git diff` → revert and finish on **Antigravity**.
- **Preview risky swarms first:** When unsure how Hierarchy will split or route a multi-task request, call `hierarchy_run_swarm` with `dryRun: true` first to inspect the worker assignments before executing.

---

## 7. Drop-In Rules Block for Antigravity System / Project Rules

If you also want to reinforce these rules directly inside Antigravity's custom rules (in addition to Hierarchy's built-in MCP server instructions), paste this block:

```markdown
## Hierarchy Zero-Quality-Loss Delegation Rules
- ZERO QUALITY LOSS (NON-NEGOTIABLE): Antigravity is the default writer for maximum quality. Never trade code quality for token savings and never force delegation to Ember or DeepSeek if there is any risk of worse results. Only delegate work that is 100% bounded, unambiguous, and verified by an automated pass/fail test oracle or read-only exploration.
- Keep on Antigravity: architecture, cross-component features (>2 coupled files), ambiguous design/UI taste, complex state, security/auth/data-loss logic, shared config/router edits, final `git diff` review, recovery after junior failure, and any task where a weaker worker could lower quality.
- Delegate to DeepSeek (`hierarchy_delegate_deepseek`): strictly bounded 1–2 file backend/logic implementation, data/registry tables, individual ability modules (<400 lines), bug fixes with a deterministic repro, unit tests from explicit I/O specs, and localized refactors with an automated test/typecheck oracle. Defaults to `reasoningEffort: "medium"` (~30–60s turns; use `"high"` only for hard algorithms) and auto-runs `luau-lsp` (official Roblox `globalTypes.d.luau`) + `selene` + Roblox lint + 1 zero-AG-quota self-heal pass on `.lua`/`.luau` files.
- Async Job Safety (No 3-Minute Timeouts): All execution tools enforce a 140s soft deadline and return `{ status: "running", jobId }` without aborting the worker; collect results via `hierarchy_job_status({ jobId, waitSeconds })` (or pass `background: true`).
- Direct Disk-to-Studio Sync (`hierarchy_studio_push_luau`): Never waste Antigravity output tokens re-pasting 20–40 KB Luau files into `execute_luau`. Call `hierarchy_studio_push_luau({ files: [...] })` (or `node scripts/push_luau_to_studio.js ...`) to verify and upsert files straight from disk into Roblox Studio's `Edit` DataModel in 1 batched call. Use `hierarchy_luau_check({ files })` for standalone zero-LLM Luau verification.
- Roblox Routing Split: Delegate pure server logic, registries, individual `Scripts/*.lua` modules (<350 lines), and wave/economy/DataStore tables to DeepSeek. Keep Camera springs, Audio/SoundEffect tuning, VFX, flagship UI, Motor6D animation, and >450-line coupled systems directly on Antigravity.
- Delegate to Ember (`hierarchy_delegate_ember`): strictly mechanical single-step edits (renames, typos, formatting, docs, simple boilerplate/CSS) and read-only exploration (`Locate`, `ReadSummarize`, `RunTests`) that would dump 200+ lines of raw output into context.
- Parallel Swarms (`hierarchy_run_swarm`): ONLY fan out tasks with strictly disjoint file ownership. Never let two parallel workers edit the same file. Pass `dryRun: true` first if routing is uncertain.
- Every delegated prompt MUST specify: (1) atomic task type, (2) exact file path(s) & symbol names, (3) explicit objective/contract, (4) forbidden files / "do NOT modify or delete existing tests", (5) exact verification command, and (6) required summary format.
- Mandatory Review & Fast-Rollback Gate: Never trust junior worker replies blindly. After every write delegation, read the returned per-worker summaries, inspect `git diff` for weakened tests, swallowed errors, out-of-scope edits, messy code, or Ember narration-only stalls, and run verification before signing off. Revert immediately on drift, test tampering, or narration stalls (max 1–2 retries total) and finish cleanly on Antigravity — never patch on top of low-quality worker output.
```

---

## 8. Recurring DeepSeek Roblox Bugs (Auto-Blocked in `server/swarm/luau_checker.js`)

Added to both `ROBLOX_LUAU_GUARDRAILS` and deterministic `roblox-lint` regex checks:
1. **Confusing `Contracts.Remotes.<Name>` values with remote names:** `Contracts.Remotes.<Name>` stores the class name (`"RemoteEvent"` / `"RemoteFunction"`), NOT the remote's `Name`. Always pass literal strings to `WaitForChild("RequestScriptCast")`.
2. **Tweening `NumberSequence` / `ColorSequence`:** `TweenService:Create` cannot tween sequence properties (`Beam.Transparency`, `Trail.Transparency`). Drive them via `NumberValue.Changed` or `RunService`.
3. **Dirty VFX character clones:** Cloning `BasePart`s for afterimages without destroying `JointInstance`, `WeldConstraint`, `LuaSourceContainer`, `Humanoid`, `Sound`, `ParticleEmitter`, `Trail`, and `Light` descendants.
4. **Guessing Controller method names & audio properties:** e.g. `:PlayStem(...)` instead of `:Play(...)`, `ReverbSoundEffect.PreDelay`, `PitchShiftSoundEffect.Octave = 0/-1`, and `Attachment` parented inside a `Folder`.
5. **Dot-vs-colon drift & numeric literal unions (`1 | 2 | 3`):** Standardize Services/Controllers on colon methods and use `number` instead of numeric literal unions.
