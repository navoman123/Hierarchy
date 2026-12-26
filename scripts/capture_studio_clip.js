#!/usr/bin/env node
/**
 * CLI utility: atomically capture a tight Roblox Studio Play Solo video clip
 * with ZERO LLM round-trip dead air, auto-trim idle frames, and render a
 * compact contact sheet JPEG via ffmpeg.
 *
 * Usage:
 *   node scripts/capture_studio_clip.js [--studio <id>] [--key <KeyCode>]
 *     [--duration <sec>] [--pre <sec>] [--post <sec>]
 *     [--setup <luau>] [--trigger <luau>] [--out <dir>]
 *     [--fps <n>] [--cols <n>] [--rows <n>] [--width <px>]
 */

import { captureStudioClip } from '../server/studio/studio_capture.js';

const args = process.argv.slice(2);
const opts = {};

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  const next = args[i + 1];
  if (a === '--studio' && next) { opts.studioId = next; i += 1; }
  else if (a === '--key' && next) { opts.keyCode = next; i += 1; }
  else if (a === '--duration' && next) { opts.durationSec = Number(next); i += 1; }
  else if (a === '--pre' && next) { opts.preWaitSec = Number(next); i += 1; }
  else if (a === '--post' && next) { opts.postWaitSec = Number(next); i += 1; }
  else if (a === '--setup' && next) { opts.setupLuau = next; i += 1; }
  else if (a === '--trigger' && next) { opts.triggerLuau = next; i += 1; }
  else if (a === '--out' && next) { opts.outDir = next; i += 1; }
  else if (a === '--fps' && next) { opts.contactSheetFps = Number(next); i += 1; }
  else if (a === '--cols' && next) { opts.tileCols = Number(next); i += 1; }
  else if (a === '--rows' && next) { opts.tileRows = Number(next); i += 1; }
  else if (a === '--width' && next) { opts.tileWidth = Number(next); i += 1; }
}

const result = await captureStudioClip(opts);
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exit(1);
