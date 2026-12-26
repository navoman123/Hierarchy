/**
 * Zero-LLM Roblox Luau compiler + linter + invariant checker for Hierarchy.
 *
 * Uses locally installed `luau-lsp` (with official Roblox globalTypes.d.luau)
 * and `selene` (with Roblox std), plus fast deterministic Roblox semantic rules,
 * to catch Luau syntax errors and hallucinated Roblox API properties in <200ms
 * at 0 LLM tokens.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LUAU_FILE_RE = /\.luau?$/i;
const LUAU_TIMEOUT_MS = 12000;
const MAX_LUAU_FILES = 25;

export const ROBLOX_LUAU_GUARDRAILS = [
  '## Roblox Luau Guardrails (Mandatory)',
  '- Start every module/script with `--!strict`.',
  '- NEVER use numeric literal union types (`1 | 2 | 3`) — Luau only supports string/boolean singleton unions; use `number` with a comment instead.',
  '- NEVER pass a union type directly to `Instance.new(className)` — branch explicitly (`if className == "RemoteEvent" then Instance.new("RemoteEvent") else ... end`).',
  '- Standardize on colon methods (`function Service:Method(...)`) for Services and Controllers unless dot-functions are explicitly specified.',
  '- Never shadow Roblox globals (`task`, `table`, `string`, `math`, `workspace`, `game`). Use `task.wait`/`task.spawn`/`task.delay` and `LinearVelocity` (NEVER `wait`/`spawn`/`delay`/`BodyVelocity`/`BodyPosition`/`BodyGyro`).',
  '- Roblox Audio invariants: `PitchShiftSoundEffect.Octave` valid range is `0.5..2.0` (`1.0` = neutral, NEVER `0` or `-1`). `ReverbSoundEffect` has NO writable `PreDelay` property. Parent 3D spatial audio `Attachment`s directly to a `BasePart` (e.g. `Workspace.Terrain`), NEVER inside a `Folder`.',
  '- Remote lookup invariant: `Contracts.Remotes.<Name>` maps remote name -> CLASS NAME (`"RemoteEvent"` / `"RemoteFunction"`). NEVER pass `Contracts.Remotes.<Name>` to `WaitForChild`/`FindFirstChild` — always pass the string literal name (`remotes:WaitForChild("RequestScriptCast")`).',
  '- Sequence tween invariant: `TweenService:Create` CANNOT tween `NumberSequence` or `ColorSequence` properties (e.g. `Beam.Transparency`, `Trail.Transparency`, `ParticleEmitter.Transparency`). Drive them via a `NumberValue.Changed` tween or `RunService` step instead.',
  '- Afterimage clone invariant: When cloning character `BasePart`s for VFX afterimages, destroy all `JointInstance`, `WeldConstraint`, `LuaSourceContainer`, `Humanoid`, `Sound`, `ParticleEmitter`, `Trail`, and `Light` descendants before setting `Anchored = true` and `CanCollide = false`.',
  '- Do NOT guess Controller method names (e.g. `AudioController` uses `:Play(cueKey, options?)`, NOT `:PlayStem(...)`). Match the exact API given in the prompt.',
  '- Do NOT auto-call `Init()` at module bottom when a Bootstrap script owns initialization.',
  '- Keep modules clean and concise — avoid redundant wrapper layers; prefer <450 lines per file unless explicitly required.',
].join('\n');

const ROBLOX_TASK_CUE_RE =
  /\.(?:luau?)\b|\b(?:roblox|luau|replicatedstorage|serverscriptservice|starterplayerscripts|starterplayer|startergui|humanoidrootpart|remoteevent|remotefunction|module\s*script|local\s*script)\b/i;

export function isLuauFile(filePath) {
  return LUAU_FILE_RE.test(String(filePath ?? '').trim());
}

export function isRobloxLuauTask(prompt, title = '', writeFiles = []) {
  if (Array.isArray(writeFiles) && writeFiles.some((f) => isLuauFile(f))) return true;
  const combined = `${String(title ?? '')}\n${String(prompt ?? '')}`;
  return ROBLOX_TASK_CUE_RE.test(combined);
}

/**
 * Extract explicit absolute or relative .lua/.luau file paths referenced in a
 * prompt so Luau verification works even when files are written to an external
 * scratch folder outside the project's git worktree.
 */
export function extractPromptLuauPaths(prompt, projectPath = null) {
  const raw = String(prompt ?? '');
  const found = new Set();
  const pathRe = /(?:^|[\s`'"(,])((?:\/|\.{1,2}\/)?[^\s`'"(),;:]+\.luau?)(?=$|[\s`'"(),;:])/gi;
  let match;
  while ((match = pathRe.exec(raw)) !== null) {
    const candidate = match[1].trim();
    if (!candidate) continue;
    const resolved = path.isAbsolute(candidate)
      ? candidate
      : projectPath
        ? path.resolve(projectPath, candidate)
        : null;
    if (resolved && fs.existsSync(resolved)) {
      try {
        if (fs.statSync(resolved).isFile()) found.add(resolved);
      } catch {
        // ignore stat failure
      }
    }
  }
  return [...found];
}

function resolveBinary(name) {
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', name),
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    name,
  ];
  for (const candidate of candidates) {
    if (candidate === name) {
      try {
        execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
        return name;
      } catch {
        continue;
      }
    }
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveLuauConfigDir(home = null) {
  const base = home ? path.resolve(home) : path.join(os.homedir(), '.hierarchy');
  return path.join(base, 'luau');
}

function hasNearbySourcemap(absPath) {
  let dir = path.dirname(absPath);
  for (let depth = 0; depth < 6; depth += 1) {
    if (fs.existsSync(path.join(dir, 'sourcemap.json'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

function stripLuauCommentsAndStrings(source) {
  return String(source ?? '')
    .replace(/--\[(=*)\[[\s\S]*?\]\1\]/g, '')
    .replace(/--[^\n]*/g, '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

/**
 * Fast deterministic Roblox semantic checks that catch domain bugs even if
 * external linters are unavailable.
 */
export function checkRobloxInvariants(absPath, source = null) {
  const issues = [];
  const raw = source !== null ? source : fs.readFileSync(absPath, 'utf8');
  const code = stripLuauCommentsAndStrings(raw);
  const lines = code.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;

    // 1. Numeric literal union type (invalid Luau syntax)
    if (/\b(?:export\s+)?type\s+[A-Za-z_]\w*\s*=\s*\d+\s*\|/.test(line)) {
      issues.push({
        file: absPath,
        line: lineNo,
        tool: 'roblox-lint',
        message: `Line ${lineNo}: Numeric literal union type is invalid in Luau (use \`number\` instead).`,
      });
    }

    // 2. ReverbSoundEffect.PreDelay (read-only / invalid write)
    if (/\.PreDelay\s*=/.test(line) && /ReverbSoundEffect/i.test(raw)) {
      issues.push({
        file: absPath,
        line: lineNo,
        tool: 'roblox-lint',
        message: `Line ${lineNo}: ReverbSoundEffect.PreDelay is not writable in Roblox.`,
      });
    }

    // 3. PitchShiftSoundEffect.Octave outside valid [0.5, 2.0] range
    const octaveMatch = /\bOctave\s*=\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (octaveMatch && /PitchShiftSoundEffect/i.test(raw)) {
      const val = Number(octaveMatch[1]);
      if (Number.isFinite(val) && (val < 0.5 || val > 2.0)) {
        issues.push({
          file: absPath,
          line: lineNo,
          tool: 'roblox-lint',
          message: `Line ${lineNo}: PitchShiftSoundEffect.Octave=${val} is out of valid Roblox range [0.5, 2.0] (1.0 is neutral).`,
        });
      }
    }

    // 4. Deprecated Roblox APIs (excluding task.wait/spawn/delay)
    const noTask = line.replace(/\btask\.(?:wait|spawn|delay)\b/g, 'task_ok');
    const depMatch = /\b(wait|spawn|delay)\s*\(|\b(BodyVelocity|BodyPosition|BodyGyro|LoadLibrary)\b/.exec(noTask);
    if (depMatch) {
      const symbol = depMatch[1] || depMatch[2];
      issues.push({
        file: absPath,
        line: lineNo,
        tool: 'roblox-lint',
        message: `Line ${lineNo}: Deprecated Roblox API \`${symbol}\` used; replace with modern task.* / LinearVelocity equivalent.`,
      });
    }

    // 5. Attachment parented to a Folder (Roblox requires BasePart/Terrain parent for Attachment.WorldPosition)
    if (
      /Instance\.new\s*\(\s*["']Attachment["']\s*\)/.test(raw) &&
      /\b(?:att|attachment)\w*\.Parent\s*=\s*\w*folder\w*\b/i.test(line)
    ) {
      issues.push({
        file: absPath,
        line: lineNo,
        tool: 'roblox-lint',
        message: `Line ${lineNo}: Attachment appears to be parented to a Folder; Roblox requires Attachments to be direct children of a BasePart (e.g. Workspace.Terrain).`,
      });
    }

    // 6. WaitForChild/FindFirstChild given Contracts.Remotes.<Name> (which is the class name "RemoteEvent"/"RemoteFunction")
    if (/(?:WaitForChild|FindFirstChild)\s*\(\s*Contracts\.Remotes\.\w+/.test(line)) {
      issues.push({
        file: absPath,
        line: lineNo,
        tool: 'roblox-lint',
        message: `Line ${lineNo}: Contracts.Remotes.<Name> holds the class name ("RemoteEvent"/"RemoteFunction"), not the remote's Name. Pass the string literal name to WaitForChild/FindFirstChild.`,
      });
    }

    // 7. TweenService:Create given NumberSequence.new(...) or ColorSequence.new(...)
    if (/TweenService:Create\s*\([^)]*(?:NumberSequence|ColorSequence)\.new\s*\(/.test(line)) {
      issues.push({
        file: absPath,
        line: lineNo,
        tool: 'roblox-lint',
        message: `Line ${lineNo}: TweenService:Create cannot tween NumberSequence/ColorSequence properties (e.g. Beam.Transparency). Drive via NumberValue.Changed or RunService.`,
      });
    }
  }

  return issues;
}

function runLuauLspAnalyze(absPath, { home = null } = {}) {
  const bin = resolveBinary('luau-lsp');
  if (!bin) return { available: false, errors: [] };

  const configDir = resolveLuauConfigDir(home);
  const globalTypes = path.join(configDir, 'globalTypes.d.luau');
  const args = ['analyze'];
  if (fs.existsSync(globalTypes)) {
    args.push(`--defs=${globalTypes}`);
  }
  args.push(absPath);

  let combined = '';
  try {
    execFileSync(bin, args, {
      encoding: 'utf8',
      timeout: LUAU_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { available: true, errors: [] };
  } catch (err) {
    combined = `${String(err?.stdout || '')}\n${String(err?.stderr || '')}`;
  }

  const hasSourcemap = hasNearbySourcemap(absPath);
  const errors = [];
  const diagRe = /\((\d+),(\d+)\):\s*(SyntaxError|TypeError|ParseError|[A-Za-z]+Error):\s*(.+)/;

  for (const rawLine of combined.split(/\r?\n/)) {
    const match = diagRe.exec(rawLine);
    if (!match) continue;
    const lineNo = Number(match[1]);
    const kind = match[3];
    const msg = match[4].trim();

    // When analyzing standalone files without a Rojo sourcemap.json, filter out
    // cross-module require resolution noise while keeping ALL syntax errors and
    // ALL Roblox API / property / type errors.
    if (!hasSourcemap && kind === 'TypeError') {
      if (
        /^Unknown require:/i.test(msg) ||
        /^Unknown type '[A-Za-z_]\w*\.[A-Za-z_]\w*'/.test(msg)
      ) {
        continue;
      }
      // Keep Roblox API / property / read-only / call / member errors; ignore
      // secondary cascading errors caused by unresolved `any` cross-module requires
      const isHighSignal =
        /SyntaxError|ParseError|of type '[A-Z][A-Za-z0-9_]+' is read-only|not found in class|does not have property|Cannot call non-function|Unknown global|Type '.+' could not be converted into 'Instance'|Expected \d+ arguments/i.test(
          msg,
        );
      if (!isHighSignal) continue;
    }

    errors.push({
      file: absPath,
      line: lineNo,
      tool: 'luau-lsp',
      message: `Line ${lineNo}: ${kind}: ${msg}`.slice(0, 260),
    });
  }

  return { available: true, errors };
}

function runSelene(absPath, { home = null } = {}) {
  const bin = resolveBinary('selene');
  if (!bin) return { available: false, errors: [] };

  const configDir = resolveLuauConfigDir(home);
  const configFile = path.join(configDir, 'selene.toml');
  const args = ['--display-style=Json2'];
  if (fs.existsSync(configFile)) {
    args.push('--config', configFile);
  }
  args.push(absPath);

  let stdout = '';
  try {
    stdout = execFileSync(bin, args, {
      cwd: fs.existsSync(configDir) ? configDir : path.dirname(absPath),
      encoding: 'utf8',
      timeout: LUAU_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    stdout = String(err?.stdout || '');
  }

  const errors = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{')) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed?.type !== 'Diagnostic') continue;
    const severity = String(parsed.severity || '').toLowerCase();
    const code = String(parsed.code || '');
    // Report all hard errors + high-signal Roblox/shadowing warnings
    const isHardWarning =
      code === 'shadowing_function' ||
      code === 'deprecated' ||
      code === 'global_usage' ||
      code === 'incorrect_standard_library_use';
    if (severity !== 'error' && !isHardWarning) continue;

    const lineNo = parsed?.primary_label?.span?.start_line ?? null;
    const msg = String(parsed.message || code || 'Selene error').trim();
    errors.push({
      file: absPath,
      ...(lineNo ? { line: lineNo } : {}),
      tool: 'selene',
      message: `${lineNo ? `Line ${lineNo}: ` : ''}[${code}] ${msg}`.slice(0, 260),
    });
  }

  return { available: true, errors };
}

export function checkLuauFile(absPath, options = {}) {
  if (!absPath || !fs.existsSync(absPath)) {
    return {
      ok: false,
      file: absPath,
      tools: { luauLsp: false, selene: false, robloxLint: true },
      errors: [{ file: absPath, tool: 'fs', message: `File not found: ${absPath}` }],
    };
  }
  const source = fs.readFileSync(absPath, 'utf8');
  const invariantErrors = checkRobloxInvariants(absPath, source);
  const lsp = runLuauLspAnalyze(absPath, options);
  const sel = runSelene(absPath, options);

  // Deduplicate overlapping line messages
  const seen = new Set();
  const combined = [];
  for (const err of [...lsp.errors, ...sel.errors, ...invariantErrors]) {
    const key = `${err.line || 0}:${err.message.toLowerCase().slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(err);
  }

  return {
    ok: combined.length === 0,
    file: absPath,
    tools: {
      luauLsp: lsp.available,
      selene: sel.available,
      robloxLint: true,
    },
    errors: combined.slice(0, 15),
  };
}

export function checkLuauFiles(filePaths, options = {}) {
  const unique = [];
  const seen = new Set();
  for (const p of Array.isArray(filePaths) ? filePaths : []) {
    if (!p || !isLuauFile(p)) continue;
    const abs = path.resolve(String(p));
    if (seen.has(abs) || !fs.existsSync(abs)) continue;
    seen.add(abs);
    unique.push(abs);
    if (unique.length >= MAX_LUAU_FILES) break;
  }

  const allErrors = [];
  const checkedFiles = [];
  let tools = { luauLsp: false, selene: false, robloxLint: true };

  for (const absPath of unique) {
    const res = checkLuauFile(absPath, options);
    checkedFiles.push(absPath);
    tools = {
      luauLsp: tools.luauLsp || res.tools.luauLsp,
      selene: tools.selene || res.tools.selene,
      robloxLint: true,
    };
    for (const err of res.errors) {
      allErrors.push({
        file: absPath,
        message: `[${err.tool}] ${err.message}`,
      });
    }
  }

  return {
    ok: allErrors.length === 0,
    checkedFiles,
    tools,
    errors: allErrors.slice(0, 20),
  };
}
