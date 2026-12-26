/**
 * Setup & Diagnostics API routes:
 * - GET  /api/v1/setup/diagnostics  -> dependency checks + Antigravity config + bridge status
 * - POST /api/v1/setup/install-mcp  -> safely merges `hierarchy` into Antigravity mcp_config.json
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HOST, DEFAULT_PORT, ERROR_CODES, resolveHierarchyHome } from '../contracts.js';
import { HttpError } from '../http_router.js';
import {
  buildDelegationRuleMarkdown,
  buildDelegationSkillMarkdown,
  hasHierarchyRulesBlock,
  mergeSentinelMarkdownBlock,
} from '../mcp/delegation_rules.js';
import { getBridgeProcessStatus } from './settings.js';

const MCP_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../mcp/hierarchy_mcp.js');

function assertSafePathString(raw, label = 'Path') {
  const s = String(raw ?? '');
  if (s.includes('\0')) {
    throw new HttpError(400, ERROR_CODES.BAD_REQUEST, `${label} contains invalid null bytes.`);
  }
  return s;
}

function resolveWritableTarget(rawTarget) {
  const target = path.resolve(assertSafePathString(rawTarget, 'Config path'));
  let stat = null;
  try {
    stat = fs.lstatSync(target);
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  if (stat && stat.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(target);
    } catch {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, `Broken symlink at ${target}.`);
    }
    const realStat = fs.statSync(realTarget);
    if (!realStat.isFile()) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, `Target symlink does not point to a regular file: ${target}.`);
    }
    return { target: realTarget, existed: true, mode: realStat.mode & 0o777 };
  }
  if (stat) {
    if (!stat.isFile()) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, `Target path is not a regular file: ${target}.`);
    }
    return { target, existed: true, mode: stat.mode & 0o777 };
  }
  return { target, existed: false, mode: null };
}

function writeTextAtomicallyWithBackup(rawTarget, nextContent, { backup = true } = {}) {
  const { target, existed, mode } = resolveWritableTarget(rawTarget);
  let backupPath = null;
  if (existed && backup) {
    backupPath = `${target}.bak.${Date.now()}.${crypto.randomBytes(2).toString('hex')}`;
    fs.copyFileSync(target, backupPath);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmpPath = `${target}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, nextContent, 'utf8');
    if (mode !== null) {
      try { fs.chmodSync(tmpPath, mode); } catch { /* ignore on win32 */ }
    }
    fs.renameSync(tmpPath, target);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  return { existed, backupPath, realTarget: target };
}

export function resolveAntigravityConfigPath(customPath = null) {
  if (typeof customPath === 'string' && customPath.trim()) {
    return path.resolve(customPath.trim());
  }
  const candidates = [
    path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function checkCommand(bin, args = ['--version']) {
  const isWin = process.platform === 'win32';
  const lookup = isWin ? 'where' : 'which';
  let binPath = null;
  try {
    binPath = execFileSync(lookup, [bin], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split(/\r?\n/)[0]
      ?.trim() || null;
  } catch {
    // Check common macOS/Linux user-local locations
    const fallbacks = isWin
      ? []
      : [
          path.join(os.homedir(), '.local', 'bin', bin),
          path.join(os.homedir(), '.opencode', 'bin', bin),
          `/opt/homebrew/bin/${bin}`,
          `/usr/local/bin/${bin}`,
        ];
    for (const candidate of fallbacks) {
      try {
        if (fs.existsSync(candidate)) {
          binPath = candidate;
          break;
        }
      } catch {
        // ignore
      }
    }
  }
  if (!binPath) {
    return { ok: false, name: bin, path: null, version: null };
  }
  let version = null;
  try {
    const isWinCmdShim = isWin && /\.(cmd|bat)$/i.test(binPath);
    const out = execFileSync(binPath, args, {
      encoding: 'utf8',
      timeout: 1500,
      shell: isWinCmdShim,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    version = out.split(/\r?\n/)[0]?.slice(0, 64) || null;
  } catch {
    version = null;
  }
  return { ok: true, name: bin, path: binPath, version };
}

export function buildHierarchyMcpEntry(home) {
  const uiUrl =
    process.env.HIERARCHY_UI_URL ||
    `http://${process.env.HIERARCHY_HOST || DEFAULT_HOST}:${process.env.HIERARCHY_PORT || DEFAULT_PORT}`;
  return {
    command: process.execPath,
    args: [MCP_ENTRY],
    env: {
      HIERARCHY_HOME: resolveHierarchyHome(home),
      HIERARCHY_UI_URL: uiUrl,
    },
  };
}

export function resolveAntigravityRulesPath(customPath = null) {
  if (typeof customPath === 'string' && customPath.trim()) {
    return path.resolve(customPath.trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'rules', 'hierarchy-delegation.md');
}

export function resolveAntigravitySkillPath(customPath = null) {
  if (typeof customPath === 'string' && customPath.trim()) {
    return path.resolve(customPath.trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'skills', 'hierarchy-delegation', 'SKILL.md');
}

function inspectRulesFile(filePath, { requireSentinel = false } = {}) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false, installed: false, path: filePath };
    const text = fs.readFileSync(filePath, 'utf8');
    const hasSentinel = hasHierarchyRulesBlock(text);
    const hasHeading = /hierarchy/i.test(text) && /delegat/i.test(text);
    const installed = requireSentinel ? hasSentinel : hasSentinel || hasHeading;
    return { exists: true, installed, managed: hasSentinel, path: filePath };
  } catch {
    return { exists: false, installed: false, path: filePath };
  }
}

function installManagedMarkdownFile({ targetPath, content, preserveCustomWithoutSentinel = false }) {
  const { target: realTarget, existed } = resolveWritableTarget(targetPath);
  if (existed) {
    const existingText = fs.readFileSync(realTarget, 'utf8');
    if (preserveCustomWithoutSentinel && !hasHierarchyRulesBlock(existingText)) {
      return {
        path: targetPath,
        action: 'preserved_custom',
        existed: true,
        backupPath: null,
      };
    }
    const merged = mergeSentinelMarkdownBlock(existingText, content);
    const writeRes = writeTextAtomicallyWithBackup(targetPath, merged.content);
    return {
      path: targetPath,
      action: merged.action,
      existed: writeRes.existed,
      backupPath: writeRes.backupPath,
    };
  }
  const writeRes = writeTextAtomicallyWithBackup(targetPath, content, { backup: false });
  return {
    path: targetPath,
    action: 'installed',
    existed: writeRes.existed,
    backupPath: writeRes.backupPath,
  };
}

export function inspectAntigravityInstall(configPath, { rulesPath = null, skillPath = null } = {}) {
  const target = resolveAntigravityConfigPath(configPath);
  const rulesInfo = inspectRulesFile(resolveAntigravityRulesPath(rulesPath), { requireSentinel: false });
  const skillInfo = inspectRulesFile(resolveAntigravitySkillPath(skillPath), { requireSentinel: false });
  if (!fs.existsSync(target)) {
    return {
      exists: false,
      installed: false,
      configPath: target,
      serverCount: 0,
      entry: null,
      rulesInstalled: rulesInfo.installed,
      rulesPath: rulesInfo.path,
      skillInstalled: skillInfo.installed,
      skillPath: skillInfo.path,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    const servers = parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers ? parsed.mcpServers : {};
    const entry = servers.hierarchy && typeof servers.hierarchy === 'object' ? servers.hierarchy : null;
    return {
      exists: true,
      installed: Boolean(entry),
      configPath: target,
      serverCount: Object.keys(servers).length,
      entry,
      rulesInstalled: rulesInfo.installed,
      rulesPath: rulesInfo.path,
      skillInstalled: skillInfo.installed,
      skillPath: skillInfo.path,
    };
  } catch (error) {
    return {
      exists: true,
      installed: false,
      configPath: target,
      serverCount: 0,
      entry: null,
      rulesInstalled: rulesInfo.installed,
      rulesPath: rulesInfo.path,
      skillInstalled: skillInfo.installed,
      skillPath: skillInfo.path,
      error: `Invalid JSON: ${error.message}`,
    };
  }
}

export function installHierarchyIntoAntigravity({
  home,
  configPath = null,
  rulesPath = null,
  skillPath = null,
  installRules = undefined,
} = {}) {
  const target = resolveAntigravityConfigPath(configPath);
  const entry = buildHierarchyMcpEntry(home);
  const res = writeJsonWithBackup(target, (doc) => {
    if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
      doc.mcpServers = {};
    }
    const alreadyInstalled = Boolean(doc.mcpServers.hierarchy);
    doc.mcpServers.hierarchy = entry;
    return {
      action: alreadyInstalled ? 'updated' : 'installed',
      preservedServers: Object.keys(doc.mcpServers).filter((k) => k !== 'hierarchy'),
    };
  });

  // Auto-install delegation rules & skill by default on canonical installs
  // (or whenever explicitly requested / given custom paths in tests).
  const shouldInstallRules =
    installRules !== undefined
      ? Boolean(installRules)
      : !configPath || Boolean(rulesPath || skillPath);
  let rules = null;
  let skill = null;
  if (shouldInstallRules) {
    rules = installManagedMarkdownFile({
      targetPath: resolveAntigravityRulesPath(rulesPath),
      content: buildDelegationRuleMarkdown({ harness: 'antigravity' }),
      preserveCustomWithoutSentinel: true,
    });
    skill = installManagedMarkdownFile({
      targetPath: resolveAntigravitySkillPath(skillPath),
      content: buildDelegationSkillMarkdown({ includeFrontmatter: true }),
      preserveCustomWithoutSentinel: true,
    });
  }

  return {
    ok: true,
    action: res.action,
    existed: res.existed,
    configPath: target,
    backupPath: res.backupPath,
    preservedServers: res.preservedServers,
    ...(rules ? { rules } : {}),
    ...(skill ? { skill } : {}),
    entry,
  };
}

function inspectJsonHierarchy(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false, configured: false };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const configured = Boolean(
      parsed?.mcpServers?.hierarchy && typeof parsed.mcpServers.hierarchy === 'object',
    );
    return { exists: true, configured };
  } catch {
    return { exists: true, configured: false };
  }
}

function inspectTomlHierarchy(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false, configured: false };
    const text = fs.readFileSync(filePath, 'utf8');
    return { exists: true, configured: /^[ \t]*\[mcp_servers\.hierarchy\][ \t]*(?:#.*)?$/im.test(text) };
  } catch {
    return { exists: true, configured: false };
  }
}

export function detectHarnesses({ home, antigravity, bridge, opencodeCheck } = {}) {
  const homeDir = os.homedir();
  const resolvedHome = resolveHierarchyHome(home);

  // 1. Antigravity
  const agRunning = Boolean(antigravity?.installed && bridge?.running && !bridge?.stale);
  const agStale = Boolean(antigravity?.installed && bridge?.running && bridge?.stale);
  const agRulesSynced = Boolean(antigravity?.rulesInstalled && antigravity?.skillInstalled);
  const agRulesSuffix = antigravity?.installed
    ? agRulesSynced
      ? ' · Rules & Skill synced'
      : ' · Rules pending (Re-sync)'
    : '';
  const agStatus = agRunning
    ? 'connected'
    : agStale
      ? 'stale'
      : antigravity?.installed
        ? 'configured'
        : 'missing';
  const agDetail = agRunning
    ? `Live · PID ${bridge.pids.join(', ')}${agRulesSynced ? '' : ' · Sync rules'}`
    : agStale
      ? `Stale · PID ${bridge.pids.join(', ')}`
      : antigravity?.installed
        ? `Configured (idle)${agRulesSuffix}`
        : 'Not installed';

  // 2. Claude Code
  const claudeCli = checkCommand('claude');
  const claudeJson = inspectJsonHierarchy(path.join(homeDir, '.claude.json'));
  const claudeRules = inspectRulesFile(path.join(homeDir, '.claude', 'CLAUDE.md'), { requireSentinel: true });
  const claudeCmd = inspectRulesFile(path.join(homeDir, '.claude', 'commands', 'hierarchy-delegate.md'), { requireSentinel: false });
  const claudeDesktop = inspectJsonHierarchy(
    process.platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
        : path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'),
  );
  const claudeConfigured = claudeJson.configured || claudeDesktop.configured;
  const claudeInstalled = claudeCli.ok || claudeJson.exists || claudeDesktop.exists || fs.existsSync(path.join(homeDir, '.claude'));
  const claudeStatus = claudeConfigured ? (bridge?.running ? 'connected' : 'configured') : claudeInstalled ? 'available' : 'missing';
  const claudeDetail = claudeConfigured
    ? `${bridge?.running ? 'Configured · bridge live' : 'Configured (idle)'}${claudeRules.installed && claudeCmd.installed ? ' · Rules synced' : ''}`
    : claudeInstalled ? 'Installed · not wired' : 'Not detected';

  // 3. Codex CLI
  const codexCli = checkCommand('codex');
  const codexToml = inspectTomlHierarchy(path.join(homeDir, '.codex', 'config.toml'));
  const codexRules = inspectRulesFile(path.join(homeDir, '.codex', 'AGENTS.md'), { requireSentinel: true });
  const codexInstalled = codexCli.ok || codexToml.exists || fs.existsSync(path.join(homeDir, '.codex'));
  const codexStatus = codexToml.configured ? (bridge?.running ? 'connected' : 'configured') : codexInstalled ? 'available' : 'missing';
  const codexDetail = codexToml.configured
    ? `${bridge?.running ? 'Configured · bridge live' : 'Configured (idle)'}${codexRules.installed ? ' · AGENTS.md synced' : ''}`
    : codexInstalled ? 'Installed · not wired' : 'Not detected';

  // 4. OpenCode (worker engine)
  const oc = opencodeCheck || checkCommand('opencode');
  const ocAuthExists =
    fs.existsSync(path.join(homeDir, '.local', 'share', 'opencode', 'auth.json')) ||
    fs.existsSync(path.join(homeDir, '.config', 'opencode')) ||
    fs.existsSync(path.join(resolvedHome, 'opencode'));
  let ocKeyInSettings = Boolean(process.env.OPENCODE_API_KEY || process.env.OPENCODE_GO_API_KEY);
  if (!ocKeyInSettings) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(resolvedHome, 'settings.json'), 'utf8'));
      ocKeyInSettings = Boolean(s?.keys?.opencodeGo);
    } catch {
      // ignore
    }
  }
  const ocStatus = oc.ok && (ocKeyInSettings || ocAuthExists) ? 'connected' : oc.ok ? 'configured' : 'missing';
  const ocDetail = oc.ok
    ? ocKeyInSettings || ocAuthExists
      ? `Ready · ${oc.version || 'CLI'}`
      : 'CLI found · check login'
    : 'CLI missing';

  // 5. Generic MCP Bridge
  const bridgeStatus = bridge?.running ? (bridge.stale ? 'stale' : 'connected') : 'idle';
  const bridgeDetail = bridge?.platformUnsupported
    ? 'Windows (no scan)'
    : bridge?.running
      ? bridge.stale
        ? `Stale · PID ${bridge.pids.join(', ')}`
        : `Live · PID ${bridge.pids.join(', ')}`
      : 'Idle · waiting for call';

  return [
    { id: 'antigravity', label: 'Antigravity', role: 'Frontier Harness', status: agStatus, detail: agDetail, hint: 'Click "Install into Antigravity" below' },
    { id: 'opencode', label: 'OpenCode', role: 'Worker Engine', status: ocStatus, detail: ocDetail, hint: 'Runs DeepSeek V4.1 & Ember 1.1' },
    { id: 'bridge', label: 'MCP Bridge', role: 'stdio Transport', status: bridgeStatus, detail: bridgeDetail, hint: 'Starts when any harness invokes a Hierarchy tool' },
    { id: 'claudeCode', label: 'Claude Code', role: 'Frontier Harness', status: claudeStatus, detail: claudeDetail, hint: `claude mcp add hierarchy -- "${process.execPath}" "${MCP_ENTRY}"` },
    { id: 'codex', label: 'Codex', role: 'Frontier Harness', status: codexStatus, detail: codexDetail, hint: `[mcp_servers.hierarchy]\ncommand = "${process.execPath}"\nargs = ["${MCP_ENTRY}"]` },
  ];
}

export function collectDiagnostics({ home, configPath = null } = {}) {
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]) || 0;
  const opencodeCheck = checkCommand('opencode');
  const checks = [
    {
      name: 'node',
      label: 'Node.js >= 22',
      required: true,
      ok: nodeMajor >= 22,
      path: process.execPath,
      version: `v${process.versions.node}`,
    },
    { ...checkCommand('git'), label: 'Git', required: true },
    { ...opencodeCheck, label: 'OpenCode CLI', required: true },
    { ...checkCommand('luau-lsp', ['--version']), label: 'luau-lsp (Roblox)', required: false },
    { ...checkCommand('selene', ['--version']), label: 'selene (Roblox)', required: false },
    { ...checkCommand('ffmpeg', ['-version']), label: 'FFmpeg (Video clips)', required: false },
    { ...checkCommand('yt-dlp', ['--version']), label: 'yt-dlp (VFX study)', required: false },
  ];

  const antigravity = inspectAntigravityInstall(configPath);
  const bridge = getBridgeProcessStatus();
  const harnesses = detectHarnesses({ home, antigravity, bridge, opencodeCheck });
  const requiredOk = checks.filter((c) => c.required).every((c) => c.ok);

  return {
    ok: true,
    ready: requiredOk && antigravity.installed,
    platform: process.platform,
    arch: process.arch,
    home: resolveHierarchyHome(home),
    mcpEntry: MCP_ENTRY,
    openRouterRequired: false,
    autoDream: {
      engine: 'local-git-zero-llm',
      semanticCleanupOwner: 'antigravity',
    },
    checks,
    harnesses,
    antigravity,
    bridge,
    snippet: { mcpServers: { hierarchy: buildHierarchyMcpEntry(home) } },
  };
}

const PROJECT_MARKERS = ['.git', 'package.json', 'default.project.json', 'README.md', 'Cargo.toml', 'pyproject.toml'];

function expandUserPath(raw) {
  const s = assertSafePathString(raw, 'Folder path').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return path.resolve(s);
}

function looksLikeProjectDir(dirPath) {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return false;
  } catch {
    return false;
  }
  return PROJECT_MARKERS.some((marker) => fs.existsSync(path.join(dirPath, marker)));
}

export async function importProjectsFromFolder({ folderPath, orchestrator }) {
  const root = expandUserPath(folderPath);
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new HttpError(400, ERROR_CODES.BAD_REQUEST, `Folder not found: ${folderPath}`);
  }
  const existing = await orchestrator.projectManager.listProjects();
  const existingPaths = new Set(existing.map((p) => {
    try { return fs.realpathSync(p.path); } catch { return path.resolve(p.path || ''); }
  }));

  const candidates = [];
  if (looksLikeProjectDir(root)) {
    candidates.push(root);
  }
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const child = path.join(root, entry.name);
    if (looksLikeProjectDir(child)) candidates.push(child);
  }

  const imported = [];
  const skipped = [];
  for (const dir of candidates) {
    const resolved = (() => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } })();
    if (existingPaths.has(resolved)) {
      skipped.push({ path: dir, reason: 'already_linked' });
      continue;
    }
    try {
      const project = await orchestrator.projectManager.linkProject({ path: dir, name: path.basename(dir) });
      try { orchestrator.ensureProjectMemory(project); } catch { /* best effort */ }
      existingPaths.add(resolved);
      imported.push({ id: project.id, name: project.name, path: project.path });
    } catch (error) {
      skipped.push({ path: dir, reason: error?.message || 'failed' });
    }
  }

  const projects = await orchestrator.projectManager.listProjects();
  const activeProject = await orchestrator.projectManager.getActiveProject();
  return {
    ok: true,
    root,
    imported,
    skipped,
    projects,
    activeProjectId: activeProject?.id ?? null,
  };
}

function copyDirRecursiveMissingOnly(src, dest, maxDepth = 16) {
  let copied = 0;
  if (maxDepth <= 0 || !fs.existsSync(src)) return copied;
  let srcStat;
  try {
    srcStat = fs.lstatSync(src);
  } catch {
    return copied;
  }
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) return copied;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copied += copyDirRecursiveMissingOnly(s, d, maxDepth - 1);
    } else if (entry.isFile() && !fs.existsSync(d)) {
      fs.copyFileSync(s, d);
      copied += 1;
    }
  }
  return copied;
}

function isRegularNonSymlinkFile(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export async function importHierarchyHomeBackup({ sourcePath, home, orchestrator }) {
  const src = expandUserPath(sourcePath);
  const targetHome = resolveHierarchyHome(home);
  if (!src || !fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
    throw new HttpError(400, ERROR_CODES.BAD_REQUEST, `Source folder not found: ${sourcePath}`);
  }
  const srcReal = (() => { try { return fs.realpathSync(src); } catch { return src; } })();
  const dstReal = (() => { try { return fs.realpathSync(targetHome); } catch { return targetHome; } })();
  const srcWithSep = srcReal.endsWith(path.sep) ? srcReal : `${srcReal}${path.sep}`;
  const dstWithSep = dstReal.endsWith(path.sep) ? dstReal : `${dstReal}${path.sep}`;
  if (srcReal === dstReal || dstReal.startsWith(srcWithSep) || srcReal.startsWith(dstWithSep)) {
    throw new HttpError(400, ERROR_CODES.BAD_REQUEST, 'Source folder overlaps with the active Hierarchy home.');
  }

  fs.mkdirSync(targetHome, { recursive: true });
  const summary = {
    projectsImported: 0,
    projectsSkipped: 0,
    memoryFilesCopied: 0,
    telemetryRowsAdded: 0,
    settingsCopied: false,
  };

  // 1. Merge projects.json (preserving existing projects and skipping duplicate paths)
  const srcProjectsPath = path.join(src, 'projects.json');
  if (isRegularNonSymlinkFile(srcProjectsPath)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(srcProjectsPath, 'utf8'));
    } catch (error) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, `Invalid projects.json in backup: ${error.message}`);
    }
    const list = Array.isArray(parsed?.projects) ? parsed.projects : [];
    const existing = await orchestrator.projectManager.listProjects();
    const existingPaths = new Set(existing.map((p) => {
      try { return fs.realpathSync(p.path); } catch { return path.resolve(p.path || ''); }
    }));
    for (const p of list) {
      if (!p || typeof p.path !== 'string' || p.path.includes('\0') || !fs.existsSync(p.path)) {
        summary.projectsSkipped += 1;
        continue;
      }
      const rp = (() => { try { return fs.realpathSync(p.path); } catch { return path.resolve(p.path); } })();
      if (existingPaths.has(rp)) {
        summary.projectsSkipped += 1;
        continue;
      }
      try {
        const linked = await orchestrator.projectManager.linkProject({ path: p.path, name: p.name });
        try { orchestrator.ensureProjectMemory(linked); } catch { /* best effort */ }
        existingPaths.add(rp);
        summary.projectsImported += 1;
      } catch {
        summary.projectsSkipped += 1;
      }
    }
  }

  // 2. Copy missing memory files (symlinks skipped for safety)
  const srcMemory = path.join(src, 'memory');
  if (fs.existsSync(srcMemory)) {
    summary.memoryFilesCopied = copyDirRecursiveMissingOnly(srcMemory, path.join(targetHome, 'memory'));
  }

  // 3. Append missing swarm_telemetry.jsonl lines (deduped by exact line)
  const srcTelem = path.join(src, 'swarm_telemetry.jsonl');
  const dstTelem = path.join(targetHome, 'swarm_telemetry.jsonl');
  if (isRegularNonSymlinkFile(srcTelem)) {
    const existingLines = new Set(
      fs.existsSync(dstTelem) ? fs.readFileSync(dstTelem, 'utf8').split(/\r?\n/).filter(Boolean) : [],
    );
    const toAdd = [];
    for (const line of fs.readFileSync(srcTelem, 'utf8').split(/\r?\n/).filter(Boolean)) {
      if (!existingLines.has(line)) {
        existingLines.add(line);
        toAdd.push(line);
      }
    }
    if (toAdd.length) {
      fs.appendFileSync(dstTelem, `${toAdd.join('\n')}\n`, 'utf8');
      summary.telemetryRowsAdded = toAdd.length;
    }
  }

  // 4. Copy settings.json only if target doesn't already have one
  const srcSettings = path.join(src, 'settings.json');
  const dstSettings = path.join(targetHome, 'settings.json');
  if (isRegularNonSymlinkFile(srcSettings) && !fs.existsSync(dstSettings)) {
    fs.copyFileSync(srcSettings, dstSettings);
    try { fs.chmodSync(dstSettings, 0o600); } catch { /* ignore on win32 */ }
    summary.settingsCopied = true;
  }

  const projects = await orchestrator.projectManager.listProjects();
  const activeProject = await orchestrator.projectManager.getActiveProject();
  return { ok: true, sourcePath: src, targetHome, summary, projects, activeProjectId: activeProject?.id ?? null };
}

function tomlEscape(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function writeJsonWithBackup(target, mutateFn) {
  const { target: realTarget, existed } = resolveWritableTarget(target);
  let doc = {};
  if (existed) {
    const raw = fs.readFileSync(realTarget, 'utf8');
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Root JSON value must be an object.');
      }
      doc = parsed;
    } catch (error) {
      throw new HttpError(400, ERROR_CODES.BAD_REQUEST, `Cannot parse ${target}: ${error.message}`);
    }
  }
  const meta = mutateFn(doc) || {};
  const writeRes = writeTextAtomicallyWithBackup(target, `${JSON.stringify(doc, null, 2)}\n`);
  return { existed: writeRes.existed, backupPath: writeRes.backupPath, ...meta };
}

export function installHierarchyIntoClaudeCode({
  home,
  configPath = null,
  rulesPath = null,
  commandPath = null,
  installRules = undefined,
} = {}) {
  const target = configPath ? path.resolve(configPath) : path.join(os.homedir(), '.claude.json');
  const entry = buildHierarchyMcpEntry(home);
  const res = writeJsonWithBackup(target, (doc) => {
    if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
      doc.mcpServers = {};
    }
    const already = Boolean(doc.mcpServers.hierarchy);
    doc.mcpServers.hierarchy = entry;
    return {
      action: already ? 'updated' : 'installed',
      preservedServers: Object.keys(doc.mcpServers).filter((k) => k !== 'hierarchy'),
    };
  });

  const shouldInstallRules =
    installRules !== undefined
      ? Boolean(installRules)
      : !configPath || Boolean(rulesPath || commandPath);
  let rules = null;
  let command = null;
  if (shouldInstallRules) {
    const claudeMdPath = rulesPath ? path.resolve(rulesPath) : path.join(os.homedir(), '.claude', 'CLAUDE.md');
    const slashCmdPath = commandPath
      ? path.resolve(commandPath)
      : path.join(os.homedir(), '.claude', 'commands', 'hierarchy-delegate.md');
    rules = installManagedMarkdownFile({
      targetPath: claudeMdPath,
      content: buildDelegationRuleMarkdown({ harness: 'claudeCode' }),
      preserveCustomWithoutSentinel: false,
    });
    command = installManagedMarkdownFile({
      targetPath: slashCmdPath,
      content: buildDelegationSkillMarkdown({ includeFrontmatter: false }),
      preserveCustomWithoutSentinel: true,
    });
  }

  return {
    ok: true,
    harness: 'claudeCode',
    configPath: target,
    entry,
    ...(rules ? { rules } : {}),
    ...(command ? { command } : {}),
    ...res,
  };
}

export function mergeCodexTomlConfig(content, blockLines) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content ? content.split(/\r?\n/) : [];
  const tableHeaderRe = /^[ \t]*\[([^\[\]]+)\][ \t]*(?:#.*)?$/;
  const isHierarchyHeader = (header) => {
    const norm = header.trim().toLowerCase();
    return norm === 'mcp_servers.hierarchy' || norm.startsWith('mcp_servers.hierarchy.');
  };

  let found = false;
  let inserted = false;
  let skipping = false;
  const out = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = tableHeaderRe.exec(line);
    if (match) {
      if (isHierarchyHeader(match[1])) {
        found = true;
        if (!inserted) {
          out.push(...blockLines);
          inserted = true;
        }
        skipping = true;
        continue;
      }
      if (skipping) {
        skipping = false;
        if (out.length && out[out.length - 1] !== '') out.push('');
      }
    }
    if (!skipping) {
      out.push(line);
    }
  }

  if (!found) {
    while (out.length && out[out.length - 1] === '') out.pop();
    if (out.length) out.push('');
    out.push(...blockLines);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return {
    action: found ? 'updated' : 'installed',
    content: `${out.join(eol)}${eol}`,
  };
}

export function installHierarchyIntoCodex({
  home,
  configPath = null,
  rulesPath = null,
  installRules = undefined,
} = {}) {
  const target = configPath ? path.resolve(configPath) : path.join(os.homedir(), '.codex', 'config.toml');
  const entry = buildHierarchyMcpEntry(home);
  const envPairs = Object.entries(entry.env || {})
    .map(([k, v]) => `${k} = "${tomlEscape(v)}"`)
    .join(', ');
  const blockLines = [
    '[mcp_servers.hierarchy]',
    `command = "${tomlEscape(entry.command)}"`,
    `args = [${entry.args.map((a) => `"${tomlEscape(a)}"`).join(', ')}]`,
    ...(envPairs ? [`env = { ${envPairs} }`] : []),
  ];

  const { target: realTarget, existed } = resolveWritableTarget(target);
  const content = existed ? fs.readFileSync(realTarget, 'utf8') : '';
  const merged = mergeCodexTomlConfig(content, blockLines);
  const writeRes = writeTextAtomicallyWithBackup(target, merged.content);

  const shouldInstallRules =
    installRules !== undefined
      ? Boolean(installRules)
      : !configPath || Boolean(rulesPath);
  let rules = null;
  if (shouldInstallRules) {
    const agentsMdPath = rulesPath ? path.resolve(rulesPath) : path.join(os.homedir(), '.codex', 'AGENTS.md');
    rules = installManagedMarkdownFile({
      targetPath: agentsMdPath,
      content: buildDelegationRuleMarkdown({ harness: 'codex' }),
      preserveCustomWithoutSentinel: false,
    });
  }

  return {
    ok: true,
    harness: 'codex',
    action: merged.action,
    existed: writeRes.existed,
    configPath: target,
    backupPath: writeRes.backupPath,
    ...(rules ? { rules } : {}),
    entry,
  };
}

export function connectHarness({ harness, home, configPath = null } = {}) {
  const key = String(harness || '').trim();
  if (key === 'antigravity') {
    return { ...installHierarchyIntoAntigravity({ home, configPath }), harness: 'antigravity' };
  }
  if (key === 'claudeCode' || key === 'claude') {
    return installHierarchyIntoClaudeCode({ home, configPath });
  }
  if (key === 'codex') {
    return installHierarchyIntoCodex({ home, configPath });
  }
  if (key === 'all') {
    const diag = collectDiagnostics({ home });
    const results = [];
    for (const h of diag.harnesses) {
      if (h.id === 'antigravity') {
        results.push({ ...installHierarchyIntoAntigravity({ home }), harness: 'antigravity' });
      } else if (h.id === 'claudeCode' && h.status !== 'missing') {
        results.push(installHierarchyIntoClaudeCode({ home }));
      } else if (h.id === 'codex' && h.status !== 'missing') {
        results.push(installHierarchyIntoCodex({ home }));
      }
    }
    return { ok: true, harness: 'all', results, count: results.length };
  }
  throw new HttpError(400, ERROR_CODES.BAD_REQUEST, `Unknown harness: ${key}. Expected antigravity, claudeCode, codex, or all.`);
}

export function registerSetupRoutes(router, orchestrator, options = {}) {
  const home = resolveHierarchyHome(options.home ?? orchestrator?.home);
  router.get('/api/v1/setup/diagnostics', () =>
    collectDiagnostics({ home }),
  );
  router.post('/api/v1/setup/install-mcp', () =>
    installHierarchyIntoAntigravity({ home }),
  );
  router.post('/api/v1/setup/connect-harness', ({ body }) =>
    connectHarness({
      harness: body && typeof body.harness === 'string' ? body.harness : '',
      home,
    }),
  );
  router.post('/api/v1/projects/import-folder', ({ body }) =>
    importProjectsFromFolder({
      folderPath: body && typeof body.folderPath === 'string' ? body.folderPath : '',
      orchestrator,
    }),
  );
  router.post('/api/v1/setup/import-home', ({ body }) =>
    importHierarchyHomeBackup({
      sourcePath: body && typeof body.sourcePath === 'string' ? body.sourcePath : '',
      home,
      orchestrator,
    }),
  );
}
