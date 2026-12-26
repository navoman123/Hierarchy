#!/usr/bin/env node
/**
 * CLI utility: verify local .lua/.luau files with luau-lsp + selene + Roblox
 * invariant lint and push them directly into the active Roblox Studio place
 * via StudioMCP (0 LLM tokens).
 *
 * Usage:
 *   node scripts/push_luau_to_studio.js [--studio <id>] [--skip-verify] <file1> [file2 ...]
 */

import { pushLuauFilesToStudio } from '../server/studio/studio_sync.js';

const args = process.argv.slice(2);
let studioId = null;
let skipVerify = false;
const files = [];

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--studio' && args[i + 1]) {
    studioId = args[++i];
  } else if (arg === '--skip-verify') {
    skipVerify = true;
  } else if (!arg.startsWith('--')) {
    files.push(arg);
  }
}

if (files.length === 0) {
  console.error('Usage: node scripts/push_luau_to_studio.js [--studio <id>] [--skip-verify] <file1> [file2 ...]');
  process.exit(2);
}

const result = await pushLuauFilesToStudio({ files, studioId, skipVerify });
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exit(1);
