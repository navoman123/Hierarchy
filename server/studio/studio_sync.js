/**
 * Direct Disk-to-Roblox-Studio Luau Sync via local StudioMCP binary.
 *
 * Eliminates the Antigravity quota leak of re-emitting 20-40KB Luau files as
 * inline strings inside `execute_luau` calls. Reads local .lua/.luau files
 * directly from disk, runs zero-LLM `luau-lsp` + `selene` + Roblox invariant
 * verification first, and pushes all files in a single batched StudioMCP call.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkLuauFiles } from '../swarm/luau_checker.js';

export const DEFAULT_STUDIO_MCP_BIN =
  process.env.ROBLOX_STUDIO_MCP_BIN || '/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP';
const STUDIO_RPC_TIMEOUT_MS = 45000;

const KNOWN_ROOT_SERVICES = new Map([
  ['replicatedstorage', ['ReplicatedStorage']],
  ['serverscriptservice', ['ServerScriptService']],
  ['serverstorage', ['ServerStorage']],
  ['startergui', ['StarterGui']],
  ['starterpack', ['StarterPack']],
  ['starterplayer', ['StarterPlayer']],
  ['starterplayerscripts', ['StarterPlayer', 'StarterPlayerScripts']],
  ['startercharacterscripts', ['StarterPlayer', 'StarterCharacterScripts']],
  ['workspace', ['Workspace']],
  ['lighting', ['Lighting']],
  ['replicatedfirst', ['ReplicatedFirst']],
]);

export function inferScriptClassName(filePath, explicitClassName = null) {
  if (explicitClassName) {
    const clean = String(explicitClassName).trim();
    if (clean === 'Script' || clean === 'LocalScript' || clean === 'ModuleScript') {
      return clean;
    }
    throw new Error(`Invalid Roblox script className: ${clean}`);
  }
  const base = path.basename(String(filePath ?? ''));
  if (/\.server\.luau?$/i.test(base)) return 'Script';
  if (/\.client\.luau?$/i.test(base)) return 'LocalScript';
  return 'ModuleScript';
}

export function stripLuauExtensions(fileName) {
  return String(fileName ?? '')
    .replace(/\.(?:server|client)\.luau?$/i, '')
    .replace(/\.luau?$/i, '');
}

/**
 * Infer Roblox DataModel path segments (e.g. ['ServerScriptService', 'Services', 'RAMService'])
 * either from an explicit target string or from standard root folder names in the local path.
 */
export function resolveStudioTargetSegments(filePath, explicitTarget = null) {
  if (explicitTarget && typeof explicitTarget === 'string' && explicitTarget.trim()) {
    const rawSegs = explicitTarget
      .trim()
      .replace(/^game[./]/i, '')
      .split(/[/.]+/)
      .filter(Boolean);
    if (rawSegs.length < 2) {
      throw new Error(`Studio target must include root service and script name: ${explicitTarget}`);
    }
    const rootMapped = KNOWN_ROOT_SERVICES.get(rawSegs[0].toLowerCase());
    if (!rootMapped) {
      throw new Error(`Unknown Roblox root service in target: ${rawSegs[0]}`);
    }
    const rest = rawSegs.slice(1);
    rest[rest.length - 1] = stripLuauExtensions(rest[rest.length - 1]);
    return [...rootMapped, ...rest];
  }

  const normalized = path.resolve(String(filePath)).replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    const mapped = KNOWN_ROOT_SERVICES.get(parts[i].toLowerCase());
    if (mapped) {
      const rest = parts.slice(i + 1);
      rest[rest.length - 1] = stripLuauExtensions(rest[rest.length - 1]);
      return [...mapped, ...rest];
    }
  }
  throw new Error(
    `Cannot infer Roblox Studio target path from "${filePath}". Provide an explicit "target" (e.g. "ServerScriptService/Services/RAMService").`,
  );
}

/**
 * Encode a string as a safe Luau long-bracket literal (`[==[...]==]`) that can
 * never collide with brackets inside the source code.
 */
export function encodeLuauLongString(source) {
  const text = String(source ?? '');
  let level = 2;
  while (
    text.includes(`]${'='.repeat(level)}]`) ||
    text.includes(`[${'='.repeat(level)}[`) ||
    (text.endsWith(']') && level === 0)
  ) {
    level += 1;
  }
  const eq = '='.repeat(level);
  // Luau strips an immediate leading newline after `[==[`, so prepend one if source starts with \n
  const body = text.startsWith('\n') ? `\n${text}` : text;
  return `[${eq}[${body}]${eq}]`;
}

/**
 * Build a single batched Luau upsert script that creates missing parent Folders
 * and writes every script's Source cleanly in Studio's Edit DataModel.
 */
export function buildBatchUpsertLuau(entries) {
  const lines = [
    'local function ensurePath(segments)',
    '\tlocal current = game:GetService(segments[1])',
    '\tfor i = 2, #segments - 1 do',
    '\t\tlocal name = segments[i]',
    '\t\tlocal child = current:FindFirstChild(name)',
    '\t\tif not child then',
    '\t\t\tchild = Instance.new("Folder")',
    '\t\t\tchild.Name = name',
    '\t\t\tchild.Parent = current',
    '\t\tend',
    '\t\tcurrent = child',
    '\tend',
    '\treturn current, segments[#segments]',
    'end',
    '',
    'local function upsertScript(segments, className, source)',
    '\tlocal parent, name = ensurePath(segments)',
    '\tlocal inst = parent:FindFirstChild(name)',
    '\tif inst and inst.ClassName ~= className then',
    '\t\tinst:Destroy()',
    '\t\tinst = nil',
    '\tend',
    '\tif not inst then',
    '\t\tinst = Instance.new(className)',
    '\t\tinst.Name = name',
    '\t\tinst.Parent = parent',
    '\tend',
    '\tlocal writable: any = inst',
    '\twritable.Source = source',
    '\treturn inst:GetFullName()',
    'end',
    '',
    'local results = {}',
  ];

  for (const entry of entries) {
    const segLiterals = entry.segments.map((s) => JSON.stringify(s)).join(', ');
    const srcLiteral = encodeLuauLongString(entry.source);
    lines.push(
      `table.insert(results, upsertScript({ ${segLiterals} }, ${JSON.stringify(entry.className)}, ${srcLiteral}))`,
    );
  }

  lines.push('return table.concat(results, "\\n")');
  return lines.join('\n');
}

/**
 * Minimal serialized JSON-RPC 2.0 client over stdio to local StudioMCP binary.
 */
export async function callStudioMcp(calls, { binary = DEFAULT_STUDIO_MCP_BIN, timeoutMs = STUDIO_RPC_TIMEOUT_MS } = {}) {
  if (!fs.existsSync(binary)) {
    throw new Error(`StudioMCP binary not found at ${binary}`);
  }

  return new Promise((resolve, reject) => {
    const proc = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    let settled = false;
    const pending = new Map();
    let nextId = 1;

    const cleanup = () => {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    };

    const failAll = (err) => {
      if (settled) return;
      settled = true;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
      cleanup();
      reject(err);
    };

    proc.on('error', (err) => failAll(err));
    proc.on('exit', (code) => {
      if (!settled && pending.size > 0) {
        failAll(new Error(`StudioMCP exited unexpectedly with code ${code}`));
      }
    });

    proc.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg && msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });

    const sendRpc = (method, params) =>
      new Promise((res, rej) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`StudioMCP RPC "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, { resolve: res, reject: rej, timer });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    const sendNotify = (method, params = {}) => {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    };

    (async () => {
      try {
        await sendRpc('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'hierarchy-studio-sync', version: '1.0.0' },
        });
        sendNotify('notifications/initialized', {});

        const outputs = [];
        for (const call of calls) {
          const result = await sendRpc('tools/call', {
            name: call.name,
            arguments: call.arguments || {},
          });
          if (result?.isError) {
            const errText = result?.content?.[0]?.text || 'StudioMCP tool call failed';
            throw new Error(errText);
          }
          const text = result?.content?.[0]?.text ?? '';
          outputs.push(text);
        }
        settled = true;
        cleanup();
        resolve(outputs);
      } catch (err) {
        failAll(err);
      }
    })();
  });
}

/**
 * Verify and push an array of local Luau files straight into Roblox Studio.
 * Each item in `files` can be a file path string or `{ path, target?, className? }`.
 */
export async function pushLuauFilesToStudio({
  files,
  studioId = null,
  skipVerify = false,
  home = null,
  binary = DEFAULT_STUDIO_MCP_BIN,
  rpcRunner = null,
} = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, error: 'files must be a non-empty array of local .lua/.luau paths' };
  }

  const entries = [];
  for (const item of files) {
    const filePath = typeof item === 'string' ? item : item?.path;
    if (!filePath || typeof filePath !== 'string') {
      return { ok: false, error: 'Each file entry must have a string path' };
    }
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) {
      return { ok: false, error: `File not found: ${absPath}` };
    }
    const source = fs.readFileSync(absPath, 'utf8');
    const segments = resolveStudioTargetSegments(absPath, typeof item === 'object' ? item.target : null);
    const className = inferScriptClassName(absPath, typeof item === 'object' ? item.className : null);
    entries.push({
      path: absPath,
      segments,
      target: segments.join('/'),
      className,
      source,
      lines: source.split(/\r?\n/).length,
    });
  }

  let verification = { ok: true, skipped: true, errors: [] };
  if (!skipVerify) {
    const luauRes = checkLuauFiles(
      entries.map((e) => e.path),
      { home },
    );
    verification = {
      ok: luauRes.ok,
      skipped: false,
      tools: luauRes.tools,
      errors: luauRes.errors,
    };
    if (!luauRes.ok) {
      return {
        ok: false,
        error: `Luau verification failed with ${luauRes.errors.length} error(s); Studio push aborted.`,
        verification,
      };
    }
  }

  const runRpc = rpcRunner || ((calls) => callStudioMcp(calls, { binary }));

  let resolvedStudioId = typeof studioId === 'string' && studioId.trim() ? studioId.trim() : null;
  if (!resolvedStudioId) {
    const [listText] = await runRpc([{ name: 'list_roblox_studios', arguments: {} }]);
    let parsed;
    try {
      parsed = JSON.parse(listText);
    } catch {
      return { ok: false, error: `Failed to parse list_roblox_studios output: ${String(listText).slice(0, 160)}` };
    }
    const studios = Array.isArray(parsed?.studios) ? parsed.studios : [];
    if (studios.length === 0) {
      return { ok: false, error: 'No connected Roblox Studio instances found.' };
    }
    resolvedStudioId = studios[0].id;
  }

  const luauCode = buildBatchUpsertLuau(entries);
  const [execText] = await runRpc([
    {
      name: 'execute_luau',
      arguments: {
        studio_id: resolvedStudioId,
        datamodel_type: 'Edit',
        code: luauCode,
      },
    },
  ]);

  return {
    ok: true,
    studioId: resolvedStudioId,
    pushedCount: entries.length,
    pushed: entries.map((e) => ({
      target: e.target,
      className: e.className,
      lines: e.lines,
    })),
    studioOutput: String(execText || '').trim().slice(0, 400),
    verification,
  };
}
