/**
 * Zero-Waste Atomic Roblox Studio Playtest Video Capture + FFmpeg Auto-Trim
 *
 * Eliminates the 15-25s "recording nothing" bug caused by splitting
 * `video_capture(is_start=true)` -> trigger -> `video_capture(is_start=false)`
 * across separate LLM turns. Runs the entire sequence inside ONE persistent
 * StudioMCP stdio session (<50ms between calls), then trims idle padding and
 * renders a compact labeled contact sheet JPEG via ffmpeg.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { callStudioMcp, DEFAULT_STUDIO_MCP_BIN } from './studio_sync.js';

const execFileAsync = promisify(execFile);

function findFfmpegInDir(baseDir) {
  try {
    if (!fs.existsSync(baseDir)) return null;
    for (const entry of fs.readdirSync(baseDir)) {
      if (!entry.toLowerCase().startsWith('ffmpeg')) continue;
      const candidate = path.join(baseDir, entry, 'ffmpeg');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // ignore
  }
  return null;
}

export function resolveFfmpegBin() {
  const candidates = [
    process.env.FFMPEG_BIN,
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    findFfmpegInDir(path.join(os.homedir(), '.hermes', 'tools')),
    'ffmpeg',
  ].filter(Boolean);

  for (const bin of candidates) {
    if (bin === 'ffmpeg') return bin;
    try {
      if (fs.existsSync(bin)) return bin;
    } catch {
      // ignore
    }
  }
  return 'ffmpeg';
}

async function runFfmpeg(bin, args, timeoutMs = 45000) {
  return execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function probeDurationSec(ffmpegBin, videoPath) {
  try {
    await runFfmpeg(ffmpegBin, ['-hide_banner', '-i', videoPath, '-f', 'null', '-'], 15000);
  } catch (err) {
    const stderr = String(err?.stderr || '');
    const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (m) {
      return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    }
  }
  return null;
}

async function detectActiveMotionWindow(ffmpegBin, videoPath, threshold = 0.008) {
  try {
    const { stderr } = await runFfmpeg(
      ffmpegBin,
      [
        '-hide_banner',
        '-i',
        videoPath,
        '-vf',
        `select='gt(scene,${threshold})',showinfo`,
        '-f',
        'null',
        '-',
      ],
      25000,
    );
    const times = [];
    const regex = /pts_time:(\d+(?:\.\d+)?)/g;
    let match;
    while ((match = regex.exec(stderr)) !== null) {
      const t = Number(match[1]);
      if (Number.isFinite(t)) times.push(t);
    }
    if (times.length === 0) return null;
    return {
      firstSec: times[0],
      lastSec: times[times.length - 1],
      changeFrames: times.length,
    };
  } catch {
    return null;
  }
}

function parseListStudios(rawText) {
  const parsed = JSON.parse(rawText);
  return Array.isArray(parsed?.studios) ? parsed.studios : [];
}

function clampNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function buildWaitLuau(seconds) {
  const s = clampNum(seconds, 4.0, 0.1, 25.0);
  return `local RunService = game:GetService("RunService")
local dts = {}
local c = RunService.RenderStepped:Connect(function(dt) table.insert(dts, dt) end)
task.wait(${s.toFixed(3)})
c:Disconnect()
table.sort(dts)
local sum = 0
for _, dt in ipairs(dts) do sum += dt end
local avgFps = if #dts > 0 and sum > 0 then (#dts / sum) else 0
local p95Dt = if #dts > 0 then dts[math.max(1, math.floor(#dts * 0.95))] else 0
local p95Fps = if p95Dt > 0 then (1 / p95Dt) else 0
return string.format("frames=%d avgFPS=%.1f p95FPS=%.1f", #dts, avgFps, p95Fps)`;
}

/**
 * Atomically capture a tight Roblox Studio Client video clip with zero LLM
 * round-trip dead air, then trim idle frames and build a contact sheet JPEG.
 */
export async function captureStudioClip({
  studioId = null,
  setupLuau = null,
  triggerLuau = null,
  keyCode = null,
  durationSec = 4.2,
  preWaitSec = 0.2,
  postWaitSec = 0.35,
  contactSheetFps = null,
  tileCols = 4,
  tileRows = 3,
  tileWidth = 640,
  outDir = null,
  binary = DEFAULT_STUDIO_MCP_BIN,
  rpcRunner = null,
} = {}) {
  const runRpc =
    typeof rpcRunner === 'function'
      ? rpcRunner
      : (calls, opts) => callStudioMcp(calls, { binary, timeoutMs: 90000, ...opts });

  const dur = clampNum(durationSec, 4.2, 0.3, 24.0);
  const pre = clampNum(preWaitSec, 0.2, 0.0, 2.0);
  const post = clampNum(postWaitSec, 0.35, 0.0, 3.0);
  const cols = Math.round(clampNum(tileCols, 4, 2, 6));
  const rows = Math.round(clampNum(tileRows, 3, 1, 6));
  const width = Math.round(clampNum(tileWidth, 640, 240, 1280));
  const totalWait = dur + post;

  // 1. Discover active Studio and verify Play mode BEFORE recording
  let resolvedStudioId = studioId ? String(studioId).trim() : null;
  const [listRaw] = await runRpc([{ name: 'list_roblox_studios', arguments: {} }]);
  const studios = parseListStudios(listRaw);
  const targetStudio = resolvedStudioId
    ? studios.find((s) => s.id === resolvedStudioId)
    : studios.find((s) => s.mode === 'Play') || studios[0];

  if (!targetStudio) {
    return { ok: false, error: 'No connected Roblox Studio instance found.' };
  }
  resolvedStudioId = targetStudio.id;
  if (targetStudio.mode !== 'Play') {
    return {
      ok: false,
      studioId: resolvedStudioId,
      error: `Studio is in "${targetStudio.mode}" mode; start Play Solo before calling captureStudioClip.`,
    };
  }

  // 2. Run optional setupLuau while recording is OFF (zero wasted frames)
  let setupOutput = null;
  if (typeof setupLuau === 'string' && setupLuau.trim()) {
    const [out] = await runRpc([
      {
        name: 'execute_luau',
        arguments: {
          studio_id: resolvedStudioId,
          datamodel_type: 'Client',
          code: setupLuau,
        },
      },
    ]);
    setupOutput = out;
  }

  // 3. Atomic single-session recording: start -> trigger -> tight wait -> stop
  const captureCalls = [
    {
      name: 'video_capture',
      arguments: {
        studio_id: resolvedStudioId,
        datamodel_type: 'Client',
        is_start: true,
      },
    },
  ];

  let triggerResultIndex = -1;
  if (typeof keyCode === 'string' && keyCode.trim()) {
    const actions = [];
    if (pre > 0) {
      actions.push({ action: 'wait', wait_time_ms: Math.round(pre * 1000) });
    }
    actions.push({ action: 'keyPress', key_code: keyCode.trim() });
    captureCalls.push({
      name: 'user_keyboard_input',
      arguments: {
        studio_id: resolvedStudioId,
        datamodel_type: 'Client',
        actions,
      },
    });
    const waitCode =
      typeof triggerLuau === 'string' && triggerLuau.trim()
        ? triggerLuau
        : buildWaitLuau(totalWait);
    triggerResultIndex = captureCalls.length;
    captureCalls.push({
      name: 'execute_luau',
      arguments: {
        studio_id: resolvedStudioId,
        datamodel_type: 'Client',
        code: waitCode,
      },
    });
  } else if (typeof triggerLuau === 'string' && triggerLuau.trim()) {
    const wrapped = pre > 0 ? `task.wait(${pre.toFixed(3)})\n${triggerLuau}` : triggerLuau;
    triggerResultIndex = captureCalls.length;
    captureCalls.push({
      name: 'execute_luau',
      arguments: {
        studio_id: resolvedStudioId,
        datamodel_type: 'Client',
        code: wrapped,
      },
    });
  } else {
    triggerResultIndex = captureCalls.length;
    captureCalls.push({
      name: 'execute_luau',
      arguments: {
        studio_id: resolvedStudioId,
        datamodel_type: 'Client',
        code: buildWaitLuau(pre + totalWait),
      },
    });
  }

  captureCalls.push({
    name: 'video_capture',
    arguments: {
      studio_id: resolvedStudioId,
      datamodel_type: 'Client',
      is_start: false,
    },
  });

  const wallStart = Date.now();
  const outputs = await runRpc(captureCalls);
  const wallElapsedSec = (Date.now() - wallStart) / 1000;

  const stopRaw = outputs[outputs.length - 1];
  let stopPayload;
  try {
    stopPayload = JSON.parse(stopRaw);
  } catch {
    return { ok: false, studioId: resolvedStudioId, error: `Unexpected video_capture stop output: ${stopRaw}` };
  }

  const rawVideoPath = stopPayload?.artifacts?.video || null;
  const manifestPath = stopPayload?.artifacts?.manifest || null;
  if (!rawVideoPath || !fs.existsSync(rawVideoPath)) {
    return {
      ok: false,
      studioId: resolvedStudioId,
      error: 'video_capture completed but output video file was not found.',
      stopPayload,
    };
  }

  let rawDurationSec = null;
  let manifest = null;
  if (manifestPath && fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (Number.isFinite(Number(manifest?.video?.duration_seconds))) {
        rawDurationSec = Number(manifest.video.duration_seconds);
      }
    } catch {
      // ignore
    }
  }

  const ffmpegBin = resolveFfmpegBin();
  if (rawDurationSec === null) {
    rawDurationSec = await probeDurationSec(ffmpegBin, rawVideoPath);
  }

  const targetDir = outDir ? path.resolve(outDir) : path.dirname(rawVideoPath);
  fs.mkdirSync(targetDir, { recursive: true });
  const baseName = path.basename(rawVideoPath, path.extname(rawVideoPath));
  const trimmedVideoPath = path.join(targetDir, `${baseName}_trimmed.mp4`);
  const contactSheetPath = path.join(targetDir, `${baseName}_sheet.jpg`);

  // 4. Trim idle leading/trailing frames cleanly if raw recording exceeds expected window
  const expectedWindow = pre + totalWait + 0.5;
  let trimStartSec = 0;
  let trimDurationSec = rawDurationSec ?? expectedWindow;
  let motionWindow = null;

  if (rawDurationSec !== null && rawDurationSec > expectedWindow + 1.2) {
    motionWindow = await detectActiveMotionWindow(ffmpegBin, rawVideoPath, 0.008);
    if (motionWindow) {
      trimStartSec = Math.max(0, motionWindow.firstSec - 0.25);
      const activeSpan = Math.max(dur + 0.5, motionWindow.lastSec - motionWindow.firstSec + 0.65);
      trimDurationSec = Math.min(rawDurationSec - trimStartSec, activeSpan);
    } else {
      trimDurationSec = Math.min(rawDurationSec, expectedWindow);
    }
  }

  let trimmedOk = false;
  let sheetOk = false;
  const warnings = Array.isArray(stopPayload?.warnings) ? [...stopPayload.warnings] : [];

  try {
    await runFfmpeg(ffmpegBin, [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      trimStartSec.toFixed(3),
      '-i',
      rawVideoPath,
      '-t',
      trimDurationSec.toFixed(3),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '22',
      '-an',
      trimmedVideoPath,
    ]);
    trimmedOk = fs.existsSync(trimmedVideoPath);
  } catch (err) {
    warnings.push(`ffmpeg trim failed: ${err?.message || String(err)}`);
  }

  const sheetSource = trimmedOk ? trimmedVideoPath : rawVideoPath;
  const effectiveDur = Math.max(0.5, trimmedOk ? trimDurationSec : rawDurationSec || dur);
  const maxTiles = cols * rows;
  const resolvedFps = contactSheetFps
    ? clampNum(contactSheetFps, 2.5, 0.5, 12.0)
    : clampNum((maxTiles - 0.5) / effectiveDur, 2.5, 0.8, 8.0);

  try {
    await runFfmpeg(ffmpegBin, [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      sheetSource,
      '-vf',
      `fps=${resolvedFps.toFixed(3)},scale=${width}:-1,tile=${cols}x${rows}`,
      '-frames:v',
      '1',
      '-q:v',
      '3',
      contactSheetPath,
    ]);
    sheetOk = fs.existsSync(contactSheetPath);
  } catch (err) {
    warnings.push(`ffmpeg contact sheet failed: ${err?.message || String(err)}`);
  }

  return {
    ok: true,
    studioId: resolvedStudioId,
    recordingId: stopPayload?.recording_id ?? null,
    wallElapsedSec: Number(wallElapsedSec.toFixed(2)),
    rawDurationSec: rawDurationSec !== null ? Number(rawDurationSec.toFixed(2)) : null,
    trimmedStartSec: Number(trimStartSec.toFixed(2)),
    trimmedDurationSec: Number(trimDurationSec.toFixed(2)),
    contactSheetFps: Number(resolvedFps.toFixed(2)),
    tileLayout: `${cols}x${rows}`,
    rawVideoPath,
    trimmedVideoPath: trimmedOk ? trimmedVideoPath : rawVideoPath,
    contactSheetPath: sheetOk ? contactSheetPath : null,
    ...(motionWindow ? { motionWindow } : {}),
    ...(setupOutput !== null ? { setupOutput } : {}),
    ...(triggerResultIndex >= 0 ? { luauOutput: outputs[triggerResultIndex] } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
