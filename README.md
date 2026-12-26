# Hierarchy

**Stretch your frontier AI quota 3–5× — without losing a single ounce of quality.**

A lightweight, local-first **MCP Swarm Engine, Live Monitor, and 0-Token Git Memory** built for **Antigravity**, **Claude Code**, and **Codex**, powered locally by **OpenCode Go**.

> **macOS Launch Live Now** · **Windows & Linux native releases coming soon** · **MIT Open Source** · Built by **Navo** ([@HierarchyByNavo](https://x.com/HierarchyByNavo))

---

## TL;DR

Hierarchy is a lightweight, local-first MCP swarm engine, live monitor, and Git-backed memory system built for Antigravity, Claude Code, and Codex. Instead of burning expensive frontier quota on boilerplate, bounded edits, tests, or codebase searches, your main AI delegates those subtasks—solo or in parallel—to fast OpenCode Go workers (**DeepSeek V4.1 Flash** and **Muse Ember 1.1**) while keeping architecture, complex logic, and final code review on your frontier model. Every delegated edit passes through a deterministic, zero-LLM verification gate that enforces file-scope boundaries, checks syntax and tests, blocks test tampering, and runs a free self-heal retry before your frontier AI double-checks the diff and patches any gaps. Built into the app is **Mina**—a 0-token local Git memory engine that maintains a live `CODEBASE_MAP.md` and project gotchas so agents stop wasting quota re-reading the repo. One-click pairing installs both the MCP server and the Zero-Quality-Loss delegation rules automatically, all wrapped in a battery-friendly Matte Carbon native macOS app with live graphs, syntax-highlighted diffs, and one-click rollback.

---

## Download (macOS)

1. Grab **`Hierarchy-macOS.dmg`** from the **[Latest Release](https://github.com/navoman123/Hierarchy/releases/latest)** *(the launch video `Hierarchy-Launch.mp4` is also available in the release assets)*.
2. Drag **`Hierarchy.app`** into `/Applications`.
3. **First-launch Gatekeeper note (unsigned/ad-hoc `.dmg`):** If macOS warns *"Apple could not verify 'Hierarchy.app'"*, run once in Terminal:
   ```bash
   xattr -cr /Applications/Hierarchy.app
   ```
   *(or open **System Settings → Privacy & Security → Open Anyway**).*
4. Open **Hierarchy**, click **Settings → Harnesses**, and click **Pair All Detected** (or **Install into Antigravity** / **Connect Claude Code** / **Connect Codex**).

### Requirements
- **macOS** (Apple Silicon & Intel supported via Node.js 22+)
- **Node.js 22+**, **Git**, and **OpenCode CLI** (authenticated with OpenCode Go)

### Platform Roadmap

| Platform | Status | Notes |
|---|---|---|
| **macOS** | **Available Now** | Native `Hierarchy.app` + `.dmg`, menu bar icon, native folder pickers, window autosave |
| **Windows** | **Coming Soon** | Native installer & full Windows release up next *(early preview `scripts/install.ps1` in repo)* |
| **Linux** | **Coming Soon** | Native packaging up next *(source setup via `scripts/install.sh` in repo)* |

---

## How Everything Works

Hierarchy sits locally between your main AI coding harness (**Antigravity**, **Claude Code**, or **Codex**) and **OpenCode Go** over standard stdio MCP—no cloud relay, no OpenRouter API key, and zero quality trade-off.

1. **You code normally in your IDE.** One-click pairing writes both the MCP server config and the **Zero-Quality-Loss Delegation Playbook** into your harness (rules, skills, slash commands, plus native MCP Prompts & Resources). Your frontier AI immediately knows what to keep (architecture, multi-file coupling, UI taste, security, final review) and what to offload.
2. **Memory-first lookup (`Mina`).** Before grepping your repo, your agent queries Mina's local Git-backed memory (`CODEBASE_MAP.md` + wiki-linked `[[notes/gotchas]]`) at **0 LLM tokens** to jump straight to the right files.
3. **Solo or parallel delegation via OpenCode Go.** Swarming isn't required—your frontier model can delegate a single bounded task or fan out across strictly disjoint files in parallel:
   - **DeepSeek V4.1 Flash** (`tier1b`, Blue) — bounded backend/logic edits, deterministic bug fixes, unit tests, localized refactors.
   - **Muse Ember 1.1** (`tier1a`, Red) — mechanical edits, typos, formatting, docs, and read-only repo exploration.
4. **Zero-LLM Verification Gate + Free Self-Heal + Frontier Audit.** Before a worker's output reaches your frontier AI, Hierarchy deterministically checks `writeFiles[]` scope locks, zero-LLM syntax/lint (JS, JSON, Python, Luau via `luau-lsp`/`selene`), test-tampering guards, and your exact `verifyCommand`. If Ember stalls with a 0-diff, Hierarchy auto-retries on DeepSeek; if syntax or a test fails within scope, the worker gets **1 free self-heal retry** (0 frontier tokens). Your main frontier AI then inspects the verified diff and patches any subtle edge cases or holes—with **1-click Rollback** always available.
5. **Live Matte Carbon Dashboard (`0%` Idle CPU).** Active workers, animated SVG delegation beams, syntax-highlighted diffs, telemetry, and Mina idle dreaming (~5 min auto-refresh) stream live over localhost SSE with zero `requestAnimationFrame` canvas loops.

---

## What's Included

- **13 Local MCP Tools + Native Prompts & Resources:** Routing, DeepSeek/Ember delegation, parallel swarms, async job tracking, Mina memory (`lookup`, `record`, `dream`), symbol reading, and Luau/Studio helpers—plus `hierarchy_delegate`, `hierarchy_swarm_plan`, `hierarchy_review_diff` prompts and `hierarchy://` resources.
- **1-Click Harness Pairing & Auto-Rule Transfer:** Non-destructive atomic installs with automatic backups for **Antigravity** (`mcp_config.json` + rules + `SKILL.md`), **Claude Code** (`~/.claude.json` + `CLAUDE.md` sentinel + slash command), and **Codex** (`~/.codex/config.toml` + `AGENTS.md` sentinel).
- **Matte Carbon UI (Dark Default & Light Mode):** Zero-idle-CPU SVG delegation graph, live worker cards, syntax-highlighted **Diffs** with 1-click Rollback, and an honest **Usage** tab (runs, clean pass rate, cache reuse %, real OpenCode spend).
- **Mina Local Git Memory:** 0-token repo mapping, wiki-linked notes/gotchas, idle Auto-Dreaming, and built-in Memory Explorer modal.
- **Hardened Localhost Security:** Loopback-only `Host`, `Origin`, `Referer`, `Sec-Fetch-Site`, and `application/json` `Content-Type` CSRF/DNS-rebinding guards plus `X-Frame-Options: DENY` / `frame-ancestors 'none'`, `0600` local key storage, and automatic secret scrubbing.

---

## Run or Build from Source (macOS)

```bash
git clone https://github.com/navoman123/Hierarchy.git
cd Hierarchy
bash scripts/install.sh
node server/index.js
```

Open `http://127.0.0.1:4317`, click **Settings → Harnesses**, and click **Pair All Detected**.

### Build Portable macOS App / `.dmg`
```bash
npm run build:app   # builds & installs self-contained ~/Applications/Hierarchy.app
npm run build:dmg   # creates dist/Hierarchy-4.0.0.dmg
```

### Diagnostics & Tests
```bash
npm run doctor      # verify Node, Git, OpenCode, optional Roblox tools, MCP config & bridge
npm test            # run full Node test suite (271 tests)
```

---

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `HIERARCHY_HOME` | `~/.hierarchy` | Data root for projects, memory repos, telemetry, settings |
| `HIERARCHY_HOST` | `127.0.0.1` | HTTP bind host |
| `HIERARCHY_PORT` | `4317` | HTTP bind port |
| `HIERARCHY_UI_URL` | `http://127.0.0.1:4317` | Target URL for circuit-broken MCP SSE mirroring |
| `HIERARCHY_DISABLE_AUTO_DREAM=1` | unset | Disable Mina's automatic ~5m idle Dreaming timer |
| `HIERARCHY_DREAM_IDLE_MS` | `300000` | Idle time before automatic Dreaming runs |
| `HIERARCHY_PROJECT_DIR` | unset | Optional dev override for `Hierarchy.app` server path |
| `HIERARCHY_NODE` | unset | Optional explicit Node binary path for `Hierarchy.app` |

---

## License

[MIT](LICENSE) — Built by **Navo** ([@HierarchyByNavo](https://x.com/HierarchyByNavo)).
