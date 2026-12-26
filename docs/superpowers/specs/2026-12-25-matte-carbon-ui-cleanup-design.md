# Hierarchy Monitor — Matte Carbon UI Cleanup & Consolidation Design

**Date:** 2026-12-25
**Status:** Draft — awaiting approval before implementation
**Scope:** Frontend (`web/`) redesign, modal consolidation, live bug fixes, accurate telemetry display, dark/light Matte Carbon theme. Zero backend API contract changes.

---

## 1. Intent & Why

Hierarchy is a lightweight MCP companion that pairs **OpenCode** (`DeepSeek` and `Ember`) with an orchestrating harness (**Antigravity**, Claude Code, or Codex). Bounded tasks run on OpenCode workers; Antigravity acts as the **hard grader / reviewer** so quality never drops while stretching user quota.

The user keeps the app hidden most of the time and opens it when configuring settings, pairing harnesses, managing MCPs, checking memory, or inspecting accurate worker activity. The live audit on `http://127.0.0.1:4317/` found unstyled browser-default HTML in the `MCP` and `Keys` modals and Mina wiki links, overlapping modal controls, a broken project-switcher callback/arg mismatch, translucent popover bleed-through, and misleading headline metrics (`$29.47 Saved`, `100% Offloaded`).

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Apply a **Matte Carbon** high-contrast dark mode (default) with a persisted **Dark / Light toggle**.
- Consolidate **`Setup` + `MCP` + `Keys`** into **one unified `Settings` modal** with 3 clean tabs (`Harnesses`, `MCPs & Bridge`, `Engine & Data`).
- Remove inaccurate/misleading headline numbers (`$ Saved` estimates and `100% Offloaded`). Show only verifiable, plain-English stats behind a **`Show detailed stats`** toggle (**ON by default**).
- Fix every live UI/CSS/wiring bug surfaced in the audit.
- Use a single canonical glossary everywhere (`DeepSeek`, `Ember`, `Antigravity`, `OpenCode`, `Mina`).

### Non-Goals
- No backend API redesign or changes to the 13 MCP tools or routing/verification logic.
- No heavy animations, 2D/3D canvas loops, WebGL, or external UI frameworks.
- No changes to `~/.hierarchy/` user data or existing user backups.

### Anti-Goals
- Never display invented or unverified percentages/dollar savings (`100% Offloaded`, `$0.80/$0.40` fallback estimates framed as real savings).
- Never regress idle battery/CPU/GPU usage (no continuous `requestAnimationFrame` loops; pause animations on `document.hidden`; respect `prefers-reduced-motion`).
- Never use raw HTML injection (`innerHTML`) — keep strict `createElement`/`createElementNS` + `textContent`.

---

## 3. Constraints
- Plain ES modules + vanilla HTML/CSS/SVG in `web/`.
- Works cleanly across `1440×900` desktop and `900×800` narrow companion widths, and both **Dark** and **Light** themes.
- Compatible with macOS `Hierarchy.app` WKWebView (`window.webkit.messageHandlers.hierarchyApp` for native folder picker and `restartServer`).

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **A. Patch & Restyle In Place** | Keep 4 separate modals and current topbar; add missing CSS, apply Matte Carbon tokens, fix live bugs. | Smaller diff, but keeps duplicate Bridge/Restart controls, 3 topbar settings buttons, and double `Antigravity`/`MCP Bridge` card clutter. | Rejected |
| **B. Clean Consolidation + Matte Carbon Theme** | Restyle everything in Matte Carbon (dark/light), merge `Setup`/`MCP`/`Keys` into one tabbed `Settings` modal, simplify topbar, replace fake metrics with accurate opt-out stats, fix all live bugs. | Touches `index.html`, `app.js`, modal wiring, and affected E2E selectors; zero backend changes; far cleaner app to use and ship. | **Chosen** |

---

## 5. Design Specification

### 5.1 Theme Tokens (`web/styles/ui_tokens.css`)
- Remove all dead standalone-app tokens (`--bubble-*`, `--prompt-*`, `--clarify-*`, `--escalation-*`, `--msg-*`, `--command-menu-selected-bg`, `Heavenly Astral` comments).
- **Dark (default, `:root` / `[data-theme="dark"]`):**
  - Canvas `#0B0C0E`, chrome/sidebar `#101215`, surface `#14161A`, elevated/popover `#1A1D23`, hover `#20242C`
  - Hairlines `rgba(255, 255, 255, 0.08)` / strong `rgba(255, 255, 255, 0.14)`
  - Text primary `#F2F4F8`, secondary `#B8C0CC`, muted `#7E8796`
  - Disciplined semantic accents only: Cobalt Blue (DeepSeek), Warm Coral (Ember), Soft Lavender (Mina), Emerald (connected/clean), Amber (stale/warning), Red (error/stop)
- **Light (`[data-theme="light"]`):**
  - Canvas `#F6F7F9`, chrome/sidebar `#FFFFFF`, surface `#FFFFFF`, recessed `#F0F2F5`, popover `#FFFFFF`
  - Hairlines `rgba(15, 23, 42, 0.10)` / strong `rgba(15, 23, 42, 0.18)`
  - Text primary `#111827`, secondary `#374151`, muted `#6B7280`
- **Typography & Geometry:** SF Pro / system sans + tabular monospace numerals (`font-variant-numeric: tabular-nums`); disciplined `6–8px` radii (no pill-everything soup except small status badges).
- **Theme toggle:** Persisted in `localStorage` under `hierarchy.theme` (`'dark'` default). Placed cleanly in the topbar as a compact `☾` / `☀` icon button.

### 5.2 Topbar (`web/index.html`, `web/styles/frame.css`)
Trimmed from 11+ controls to a clean single row:
- **Left:** `Hierarchy` brand · Project switcher pill (`Project: <name>`) · Git branch pill (`main`, hidden when no project is selected).
- **Center:** Single canonical status pill (`Idle` / `Running (N)` / `MCP Offline` / `Error`). Removes the redundant `0 Blue · 0 Red · 0 Swarm` ticker.
- **Right:** `Stop` button (Shift-click = emergency kill) · Theme toggle (`☾`/`☀`) · `Settings` button (dot reflects MCP/bridge health) · compact SSE health dot.
- Move `+ Link Folder…` solely inside the Project Switcher popover (no duplicate button in topbar).
- Move sound chime (`♪`) and `Restart Server` cleanly into `Settings → Engine & Data` (and `Restart Bridge` next to Bridge status in `Settings → MCPs & Bridge`).

### 5.3 Connections Strip & Main Monitor Stage (`web/app.js`, `web/components/monitor_graph.js`)
- Collapse duplicate `Antigravity` + `MCP Bridge` cards (both previously showed `Live · PID 18957`) into **1 Antigravity card** showing live bridge PID / status. Keep `OpenCode`, `Claude Code`, `Codex` (4 crisp compact cards max, clicking any opens `Settings → Harnesses`).
- Monitor stage node graph uses Matte Carbon surfaces with crisp `1px` connectors:
  - Top node: `Antigravity` — subtitle reflects role clearly (`Grader · Ready` / `Grader · Reviewing` / `Error`).
  - Middle rail: `DeepSeek` and `Ember` worker cards when active; quiet, clean idle hint when none are running.
  - Bottom node: `Mina · Memory & Auto-Dream` (`Local Git · 0 LLM · Antigravity cleanup`). Clicking it opens the Mina modal (keeps one clear entry point).

### 5.4 Right Inspector Panel (`web/components/hud_panel.js`, `web/components/usage_panel.js`)
- **Single tab owner:** Move `Usage` tab state management into `hud_panel.js` (remove the duplicate listener hack in `app.js`).
- **Hero card (no fake math):** Replace `$29.47 Saved · 100% Offloaded to OpenCode` with honest live activity:
  - Headline: `0 Active Workers` (or `N Active` when running, `Paused / Error` on failure).
  - Counts: `DeepSeek` count + `Ember` count for the current live run.
- **`Live` tab:** Active worker checklist with properly styled checkmarks/dots/badges.
- **`Diffs` tab:** Hide the empty `[data-slot="diff-viewer"]` container when `!hasDiffContent` (removes the stray bordered strip above `"No file diffs captured yet."`).
- **`Usage` tab (controlled by `Show detailed stats` toggle, ON by default):**
  - Persisted in `localStorage` under `hierarchy.showDetailedStats` (`'true'` default). When `false`, hides the `Usage` tab and falls back to `Live` if active.
  - Shows **only accurate, plain-English stats** from `swarm_telemetry.jsonl`:
    - **Worker Runs:** total completed runs (`DeepSeek` + `Ember` breakdown).
    - **Clean Passes:** `%` passing checks without error, stall, or spec conflict (tooltip/subtext explains clearly).
    - **Cache Reuse:** `%` of OpenCode prompt tokens served from cache (subtext: `cuts OpenCode cost & wait`).
    - **OpenCode Spend:** actual measured token spend in USD (`$0.41` across `N` token-tracked runs) — **no `$ Saved` fallback headline**.
  - **Worker Reliability table:** `DeepSeek` vs `Ember` (Runs, Clean, Stalls, Avg time, Spend).
  - **Recent Runs list:** `white-space: nowrap` on duration + cost so 3-digit durations (`334.4s`) never wrap onto 2 lines.

### 5.5 Unified `Settings` Modal (`web/components/settings_modal.js` orchestrating existing panel modules)
Replaces the 3 separate modals (`Setup`, `MCP`, `Keys`) with one consistent, fully styled modal with 3 tabs:
1. **`Harnesses`:**
   - Antigravity MCP hero + `Install / Re-sync`.
   - `Pair All Detected` + per-harness rows (`Antigravity`, `OpenCode`, `Claude Code`, `Codex`) with `Connect` / `Re-sync`.
   - Fix `break-all` wrapping on CLI/TOML command hints (`overflow-wrap: anywhere` / clean horizontal scroll code block) and snippet formatting.
2. **`MCPs & Bridge`:**
   - **MCP Bridge** card (`hierarchy_mcp.js`, PID, up-to-date/stale status) + clearly labeled `Restart Bridge` button.
   - **OpenCode MCP Servers** (Roblox Studio, Blender, Context7, Custom) — properly styled cards, spaced badges, `Enable/Disable`, `Remove`.
   - **Quick Connect (1-Click)** presets grid.
   - **Add Custom MCP** form + **Paste MCP JSON** (large monospace textarea).
3. **`Engine & Data`:**
   - **Preferences:** `Dark / Light` theme selector (mirrored with topbar toggle), **`Show detailed stats`** toggle (default ON), **Sound chimes** toggle.
   - **OpenCode Go:** status, masked key badge, `OpenCode Go API Key` input + `Clear key`, **Swarm Concurrency** slider (`1–24`). **Remove** the misleading `Antigravity MCP API Key` input completely.
   - **Active Models:** cleanly styled list with colored dots (`DeepSeek V4.1 Flash`, `Ember 1.1`, `Antigravity` guard models).
   - **Import Projects & Backup** (native macOS `Browse…` picker when in `Hierarchy.app`).
   - **Diagnostics** checklist + **Restart Server** button + **Manual Config Snippet** (horizontal scroll, no column-0 break).

### 5.6 Mina Memory Modal (`web/components/hud_panel.js`)
- Style `.wiki-link-btn` as clean lavender-tinted pill chips with proper spacing below the file path label.
- Style `.dream-entry`, `.dream-summary`, `.dream-meta`, `.dream-diff`, and `.dream-empty` cleanly.

### 5.7 Live Bug Fixes
- Fix `populateProjects(ctx, ...)` → `populateProjects(res.projects, ...)` in `web/app.js`.
- Implement `ctx.reloadBootstrap()` in `web/app.js` so project switch/link/remove refreshes state cleanly.
- Hide git branch pill when no project is active (or show only when `activeProject` has a valid git repo).
- Make Project Switcher popover **opaque** (`--popover-bg` with high opacity, zero bleed-through).
- Show `Project name` input in Project Switcher **only** when `Create new` is selected; center button labels.
- Add `class="modal-body"` where missing and full CSS rules for all modal components, project rows, checklist checkmarks, timeline entries, wiki links, and dream cards.
- At `<= 960px`, give the bottom stacked inspector a comfortable `min-height` / balanced `grid-template-rows` so tabs aren't squeezed into `320px`.

---

## 6. Left to Implementation & Verification
- Update any DOM slot selectors touched in `tests/e2e_integration.test.js` (preserve all functional assertions).
- Verify with full `node --test tests/*.test.js`.
- Run a **fresh live browser verification** covering Dark mode, Light mode, `1440×900`, `900×800`, Project Switcher, all 3 `Settings` tabs, `Usage` tab + toggle OFF/ON, `Diffs` empty state, and `Mina` modal (zero console/network errors).
- Once verified in `Hierarchy Release`, sync to any working copy and rebuild `Hierarchy.app` when requested.
