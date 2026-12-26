#!/usr/bin/env node
/**
 * Hierarchy Doctor — cross-platform readiness check for Node, Git, OpenCode CLI,
 * optional Roblox tools, Antigravity mcp_config.json, and MCP bridge health.
 */

import { collectDiagnostics } from '../server/routes/setup.js';
import { resolveHierarchyHome } from '../server/contracts.js';

const home = resolveHierarchyHome(process.env.HIERARCHY_HOME);
const diag = collectDiagnostics({ home });

const pad = (s, n) => String(s).padEnd(n, ' ');
console.log(`\nHierarchy Doctor (${diag.platform}/${diag.arch})`);
console.log(`Home: ${diag.home}`);
console.log(`Dreaming: ${diag.autoDream.engine} (semantic cleanup: ${diag.autoDream.semanticCleanupOwner}, OpenRouter required: no)\n`);

let requiredFailed = false;
for (const check of diag.checks) {
  const icon = check.ok ? '✓' : check.required ? '✗' : '·';
  const detail = check.ok ? (check.version || check.path) : check.required ? 'MISSING (required)' : 'missing (optional)';
  console.log(`  ${icon} ${pad(check.label, 24)} ${detail}`);
  if (check.required && !check.ok) requiredFailed = true;
}

console.log('');
const agIcon = diag.antigravity.installed ? '✓' : '✗';
console.log(`  ${agIcon} ${pad('Antigravity MCP config', 24)} ${diag.antigravity.installed ? diag.antigravity.configPath : `NOT INSTALLED (${diag.antigravity.configPath})`}`);
const rulesOk = Boolean(diag.antigravity.rulesInstalled && diag.antigravity.skillInstalled);
console.log(`  ${rulesOk ? '✓' : '·'} ${pad('Delegation rules/skill', 24)} ${rulesOk ? 'synced (rules + SKILL.md)' : 'run Settings -> Harnesses -> Install/Re-sync to install'}`);

if (diag.bridge?.platformUnsupported) {
  console.log(`  · ${pad('MCP bridge process', 24)} process scan skipped on Windows`);
} else if (diag.bridge?.running) {
  const staleNote = diag.bridge.stale ? ' (STALE — restart Antigravity MCP)' : '';
  console.log(`  ✓ ${pad('MCP bridge process', 24)} running PID ${diag.bridge.pids.join(', ')}${staleNote}`);
} else {
  console.log(`  · ${pad('MCP bridge process', 24)} idle (starts when Antigravity calls a tool)`);
}

console.log('');
if (requiredFailed) {
  console.log('Result: Missing required dependencies above.\n');
  process.exit(1);
}
if (!diag.antigravity.installed) {
  console.log('Result: Dependencies OK. Run Hierarchy and click Settings -> Harnesses -> "Install into Antigravity" to connect.\n');
  process.exit(0);
}
console.log('Result: Ready.\n');
