import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_ROUTES,
  ERROR_CODES,
  MODELS,
  hierarchyPaths,
  resolveHierarchyHome,
} from '../contracts.js';
import { HttpError } from '../http_router.js';
import { DEFAULT_SWARM_MAX_CONCURRENCY } from '../swarm/swarm_runner.js';

const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 24;
const MAX_KEY_LENGTH = 8192;

const PROVIDER_KEY_ENV = Object.freeze({
  opencodeGo: Object.freeze(['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY']),
  antigravityMcp: Object.freeze(['ANTIGRAVITY_MCP_API_KEY', 'ANTIGRAVITY_API_KEY']),
});

const PROVIDER_NAMES = Object.freeze(['opencodeGo', 'antigravityMcp']);

const MCP_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../mcp/hierarchy_mcp.js');
const BRIDGE_WATCH_FILES = Object.freeze([
  MCP_ENTRY,
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../contracts.js'),
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../swarm/luau_checker.js'),
]);

function getLatestBridgeCodeMtimeMs() {
  let maxMtime = 0;
  for (const file of BRIDGE_WATCH_FILES) {
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (Number.isFinite(mtime) && mtime > maxMtime) maxMtime = mtime;
    } catch {
      // Ignore optional missing files.
    }
  }
  return maxMtime;
}

const BRIDGE_CACHE_TTL_MS = 5000;
let bridgeStatusCache = { value: null, expiresAt: 0, refreshing: false };

function parseUnixBridgePs(raw, latestMtimeMs, latestCodeMtime) {
  const processes = [];
  for (const line of String(raw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const isMatch =
      trimmed.includes(MCP_ENTRY) ||
      trimmed.includes('server/mcp/hierarchy_mcp.js') ||
      trimmed.includes('server\\mcp\\hierarchy_mcp.js');
    if (!isMatch) continue;
    const match = trimmed.match(/^(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    const startedMs = Date.parse(match[2]);
    processes.push({
      pid,
      startedAtMs: Number.isFinite(startedMs) ? startedMs : 0,
      startedAt: Number.isFinite(startedMs) ? new Date(startedMs).toISOString() : null,
      command: match[3],
    });
  }
  processes.sort((a, b) => a.startedAtMs - b.startedAtMs);
  const oldest = processes[0] || null;
  const stale = Boolean(
    oldest && oldest.startedAtMs > 0 && latestMtimeMs > 0 && oldest.startedAtMs < latestMtimeMs - 1000,
  );
  return {
    running: processes.length > 0,
    pids: processes.map((p) => p.pid),
    startedAt: oldest ? oldest.startedAt : null,
    latestCodeMtime,
    stale,
  };
}

function refreshBridgeStatusAsync() {
  if (bridgeStatusCache.refreshing) return;
  const latestMtimeMs = getLatestBridgeCodeMtimeMs();
  const latestCodeMtime = latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : null;
  if (process.platform === 'win32') {
    bridgeStatusCache.value = {
      running: false,
      pids: [],
      startedAt: null,
      latestCodeMtime,
      stale: false,
      platformUnsupported: true,
    };
    bridgeStatusCache.expiresAt = Date.now() + BRIDGE_CACHE_TTL_MS;
    return;
  }
  bridgeStatusCache.refreshing = true;
  execFile('ps', ['-axo', 'pid=,lstart=,command='], { encoding: 'utf8', timeout: 2000 }, (err, stdout) => {
    bridgeStatusCache.refreshing = false;
    if (err) {
      bridgeStatusCache.value = {
        running: false,
        pids: [],
        startedAt: null,
        latestCodeMtime,
        stale: false,
        error: 'Unable to inspect running bridge processes.',
      };
    } else {
      bridgeStatusCache.value = parseUnixBridgePs(stdout, latestMtimeMs, latestCodeMtime);
    }
    bridgeStatusCache.expiresAt = Date.now() + BRIDGE_CACHE_TTL_MS;
  });
}

export function getBridgeProcessStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && bridgeStatusCache.value && now < bridgeStatusCache.expiresAt) {
    return bridgeStatusCache.value;
  }
  if (!force && bridgeStatusCache.value) {
    refreshBridgeStatusAsync();
    return bridgeStatusCache.value;
  }
  const latestMtimeMs = getLatestBridgeCodeMtimeMs();
  const latestCodeMtime = latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : null;
  if (process.platform === 'win32') {
    const status = {
      running: false,
      pids: [],
      startedAt: null,
      latestCodeMtime,
      stale: false,
      platformUnsupported: true,
    };
    bridgeStatusCache = { value: status, expiresAt: now + BRIDGE_CACHE_TTL_MS, refreshing: false };
    return status;
  }
  try {
    const raw = execFileSync('ps', ['-axo', 'pid=,lstart=,command='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const status = parseUnixBridgePs(raw, latestMtimeMs, latestCodeMtime);
    bridgeStatusCache = { value: status, expiresAt: now + BRIDGE_CACHE_TTL_MS, refreshing: false };
    return status;
  } catch {
    const status = {
      running: false,
      pids: [],
      startedAt: null,
      latestCodeMtime,
      stale: false,
      error: 'Unable to inspect running bridge processes.',
    };
    bridgeStatusCache = { value: status, expiresAt: now + BRIDGE_CACHE_TTL_MS, refreshing: false };
    return status;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function badRequest(message) {
  return new HttpError(400, ERROR_CODES.BAD_REQUEST, message);
}

function normalizeConcurrency(value) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < MIN_CONCURRENCY || num > MAX_CONCURRENCY) return null;
  return num;
}

function normalizeSettings(raw) {
  const settings = { version: 1, updatedAt: null, keys: {}, preferences: {} };
  if (!isPlainObject(raw)) return settings;
  if (typeof raw.updatedAt === 'string' && raw.updatedAt) settings.updatedAt = raw.updatedAt;
  if (isPlainObject(raw.keys)) {
    for (const name of PROVIDER_NAMES) {
      const value = raw.keys[name];
      if (typeof value === 'string') settings.keys[name] = value.trim();
    }
  }
  if (isPlainObject(raw.preferences)) {
    const concurrency = normalizeConcurrency(raw.preferences.defaultSwarmConcurrency);
    if (concurrency !== null) settings.preferences.defaultSwarmConcurrency = concurrency;
    for (const [key, value] of Object.entries(raw.preferences)) {
      if (key === 'defaultSwarmConcurrency') continue;
      if (!/^[A-Za-z0-9_-]{1,48}$/.test(key)) continue;
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
        settings.preferences[key] = value;
      }
    }
  }
  return settings;
}

function loadLegacyKeys(home = resolveHierarchyHome()) {
  const file = path.join(resolveHierarchyHome(home), 'keys.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isPlainObject(raw)) return {};
    const out = {};
    if (Array.isArray(raw.keys)) {
      for (const entry of raw.keys) {
        if (!isPlainObject(entry) || entry.enabled === false) continue;
        const provider = providerForName(entry.provider ?? entry.id);
        const rawKey = typeof entry.key === 'string' ? entry.key.trim() : '';
        if (provider && rawKey && !out[provider]) {
          out[provider] = rawKey;
        }
      }
    }
    const sources = [];
    if (isPlainObject(raw.keys)) sources.push(raw.keys);
    sources.push(raw);
    for (const source of sources) {
      for (const [rawName, rawValue] of Object.entries(source)) {
        if (source === raw && rawName === 'keys') continue;
        const provider = providerForName(rawName);
        if (!provider || out[provider]) continue;
        if (typeof rawValue === 'string' && rawValue.trim()) {
          out[provider] = rawValue.trim();
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function loadSettings(home = resolveHierarchyHome()) {
  const file = hierarchyPaths.settingsFile(home);
  let settings;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    settings = normalizeSettings(JSON.parse(raw));
  } catch {
    settings = normalizeSettings(null);
  }
  const legacyKeys = loadLegacyKeys(home);
  for (const name of PROVIDER_NAMES) {
    if (!settings.keys[name] && legacyKeys[name]) {
      settings.keys[name] = legacyKeys[name];
    }
  }
  return settings;
}

async function saveSettings(home, settings) {
  const file = hierarchyPaths.settingsFile(home);
  const dir = path.dirname(file);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { await fsp.chmod(tmp, 0o600); } catch { /* ignore on win32 */ }
    await fsp.rename(tmp, file);
    try { await fsp.chmod(file, 0o600); } catch { /* ignore on win32 */ }
  } catch {
    try {
      await fsp.rm(tmp, { force: true });
    } catch {
      // ignore temp cleanup failures
    }
    throw new HttpError(500, ERROR_CODES.INTERNAL, 'Could not save settings.');
  }
}

function providerForName(rawName) {
  const clean = String(rawName ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (
    [
      'opencodego',
      'opencode',
      'opencodekey',
      'opencodeapi',
      'opencodeapikey',
      'opencodegokey',
      'opencodegoapi',
      'opencodegoapikey',
    ].includes(clean)
  ) {
    return 'opencodeGo';
  }
  if (
    [
      'antigravitymcp',
      'antigravity',
      'antigravitykey',
      'antigravityapi',
      'antigravityapikey',
      'antigravitymcpkey',
      'antigravitymcpapi',
      'antigravitymcpapikey',
    ].includes(clean)
  ) {
    return 'antigravityMcp';
  }
  return null;
}

function readStoredKey(settings, name) {
  const value = settings?.keys?.[name];
  return typeof value === 'string' ? value.trim() : '';
}

function readEnvKey(name) {
  for (const envName of PROVIDER_KEY_ENV[name] || []) {
    const value = process.env[envName];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function effectiveKey(settings, name) {
  return readStoredKey(settings, name) || readEnvKey(name);
}

function applyKeysToEnv(settings) {
  for (const name of PROVIDER_NAMES) {
    const stored = readStoredKey(settings, name);
    if (!stored) continue;
    for (const envName of PROVIDER_KEY_ENV[name] || []) {
      process.env[envName] = stored;
    }
  }
}

function applyRuntimeSettings(settings, { orchestrator, options } = {}) {
  applyKeysToEnv(settings);
  const concurrency = normalizeConcurrency(settings?.preferences?.defaultSwarmConcurrency);
  if (concurrency === null) return;
  const runner = orchestrator?.swarmRunner ?? options?.swarmRunner;
  if (runner && typeof runner === 'object') runner.maxConcurrency = concurrency;
}

function maskKey(key) {
  if (!key) return { hasKey: false, last4: null };
  return { hasKey: true, last4: String(key).slice(-4) };
}

function parseSettingsPatch(body) {
  if (!isPlainObject(body)) throw badRequest('Request body must be a JSON object.');
  const keyPatch = {};
  const sources = [];
  if (body.keys !== undefined) {
    if (!isPlainObject(body.keys)) throw badRequest('keys must be an object.');
    sources.push(body.keys);
  }
  if (body.apiKeys !== undefined) {
    if (!isPlainObject(body.apiKeys)) throw badRequest('apiKeys must be an object.');
    sources.push(body.apiKeys);
  }
  sources.push(body);

  for (const source of sources) {
    for (const [rawName, rawValue] of Object.entries(source)) {
      if (source === body && (rawName === 'keys' || rawName === 'apiKeys')) continue;
      const provider = providerForName(rawName);
      if (!provider) continue;
      if (rawValue === undefined) continue;
      if (rawValue !== null && typeof rawValue !== 'string') {
        throw badRequest(`API key for ${provider} must be a string.`);
      }
      const value = rawValue === null ? '' : rawValue.trim();
      if (value.length > MAX_KEY_LENGTH) {
        throw badRequest(`API key for ${provider} is too long.`);
      }
      if (/[\r\n\0]/.test(value)) {
        throw badRequest(`API key for ${provider} contains invalid characters.`);
      }
      keyPatch[provider] = value;
    }
  }

  const preferencePatch = {};
  const applyPreferenceValue = (key, value) => {
    if (key === 'defaultSwarmConcurrency' || key === 'swarmConcurrency' || key === 'maxConcurrency') {
      if (value === undefined || value === null || value === '') return;
      const concurrency = normalizeConcurrency(value);
      if (concurrency === null) {
        throw badRequest(`defaultSwarmConcurrency must be an integer between ${MIN_CONCURRENCY} and ${MAX_CONCURRENCY}.`);
      }
      preferencePatch.defaultSwarmConcurrency = concurrency;
      return;
    }
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(key)) return;
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
      preferencePatch[key] = value;
    }
  };

  if (body.preferences !== undefined) {
    if (!isPlainObject(body.preferences)) throw badRequest('preferences must be an object.');
    for (const [key, value] of Object.entries(body.preferences)) applyPreferenceValue(key, value);
  }
  for (const key of ['defaultSwarmConcurrency', 'swarmConcurrency', 'maxConcurrency']) {
    if (body[key] !== undefined) applyPreferenceValue('defaultSwarmConcurrency', body[key]);
  }

  if (!Object.keys(keyPatch).length && !Object.keys(preferencePatch).length) {
    throw badRequest('No supported settings were provided.');
  }
  return { keyPatch, preferencePatch };
}

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise).then(
      (value) => finish(value),
      () => finish(null),
    );
  });
}

async function collectProviderHealth({ home, settings, keys, orchestrator, options }) {
  const checkedAt = new Date().toISOString();

  let engine = null;
  try {
    engine = await withTimeout(
      orchestrator && typeof orchestrator.getEngineHealth === 'function'
        ? orchestrator.getEngineHealth()
        : null,
      700,
    );
  } catch {
    engine = null;
  }
  const opencodeKeyPresent = Boolean(keys.opencodeGo);
  const opencodeHealthy = opencodeKeyPresent || engine?.ok === true;
  const opencodeGo = {
    ok: opencodeHealthy,
    healthy: opencodeHealthy,
    configured: opencodeKeyPresent || engine?.ok === true,
    status: opencodeHealthy ? 'ok' : 'unavailable',
    mode: typeof engine?.mode === 'string' ? engine.mode : null,
    hasKey: opencodeKeyPresent,
    last4: keys.opencodeGo ? String(keys.opencodeGo).slice(-4) : null,
    checkedAt,
  };

  const antigravityDetected =
    fs.existsSync(path.join(os.homedir(), '.gemini', 'antigravity')) ||
    fs.existsSync(path.join(os.homedir(), '.gemini', 'antigravity-cli')) ||
    fs.existsSync(path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'));
  const antigravityKeyPresent = Boolean(keys.antigravityMcp);
  const mcpReady = fs.existsSync(MCP_ENTRY) && fs.existsSync(process.execPath);
  const antigravityMcp = {
    ok: mcpReady,
    healthy: mcpReady,
    configured: antigravityKeyPresent || antigravityDetected,
    status: mcpReady ? (antigravityKeyPresent || antigravityDetected ? 'ok' : 'available') : 'unavailable',
    command: process.execPath,
    hasKey: antigravityKeyPresent,
    last4: keys.antigravityMcp ? String(keys.antigravityMcp).slice(-4) : null,
    checkedAt,
  };

  void home;
  void settings;
  void options;
  return { opencodeGo, antigravityMcp };
}

function modelPayload() {
  return {
    deepseek: MODELS.DEEPSEEK,
    deepseekV41Flash: MODELS.DEEPSEEK,
    ember: MODELS.EMBER,
    ember11: MODELS.EMBER,
    antigravityNeon: MODELS.ANTIGRAVITY_GEMINI_NEON,
    antigravityHeliumHigh: MODELS.ANTIGRAVITY_HELIUM_HIGH,
    neon: MODELS.ANTIGRAVITY_GEMINI_NEON,
    heliumHigh: MODELS.ANTIGRAVITY_HELIUM_HIGH,
  };
}

function modelDetails() {
  return {
    deepseek: { id: MODELS.DEEPSEEK, label: 'DeepSeek V4.1 Flash', provider: 'opencodeGo', color: 'blue' },
    ember: { id: MODELS.EMBER, label: 'Ember 1.1', provider: 'opencodeGo', color: 'red' },
    antigravityNeon: {
      id: MODELS.ANTIGRAVITY_GEMINI_NEON,
      label: 'Antigravity Gemini 4 Neon',
      provider: 'antigravityMcp',
    },
    antigravityHeliumHigh: {
      id: MODELS.ANTIGRAVITY_HELIUM_HIGH,
      label: 'Antigravity Helium High',
      provider: 'antigravityMcp',
    },
  };
}

async function buildPayload({ home, settings, orchestrator, options }) {
  const keys = {};
  const masked = {};
  for (const name of PROVIDER_NAMES) {
    const key = effectiveKey(settings, name);
    keys[name] = key;
    masked[name] = maskKey(key);
  }
  const providers = await collectProviderHealth({ home, settings, keys, orchestrator, options });
  const runner = orchestrator?.swarmRunner ?? options?.swarmRunner;
  const storedConcurrency = normalizeConcurrency(settings?.preferences?.defaultSwarmConcurrency);
  const runnerConcurrency = normalizeConcurrency(runner?.maxConcurrency);
  const defaultSwarmConcurrency =
    storedConcurrency ?? runnerConcurrency ?? DEFAULT_SWARM_MAX_CONCURRENCY;
  return {
    ok: true,
    providers,
    models: modelPayload(),
    modelDetails: modelDetails(),
    defaultSwarmConcurrency,
    keys: masked,
    apiKeys: masked,
  };
}

const MCP_PROBE_TIMEOUT_MS = 900;
const MCP_SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ROBLOX_STUDIO_MCP_BIN = '/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP';

export function resolveOpencodeConfigPath(options = {}) {
  const explicit = options?.opencodeConfigPath || process.env.HIERARCHY_OPENCODE_CONFIG;
  if (typeof explicit === 'string' && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  return path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
}

function findExecutableOnPath(bin) {
  if (typeof bin !== 'string' || !bin.trim()) return null;
  const trimmed = bin.trim();
  const isWin = process.platform === 'win32';
  const winExts = isWin
    ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
        .split(';')
        .map((e) => e.trim())
        .filter(Boolean)
    : [''];

  const probeCandidate = (candidate) => {
    if (fs.existsSync(candidate)) return candidate;
    if (isWin && !path.extname(candidate)) {
      for (const ext of winExts) {
        const withExt = `${candidate}${ext.toLowerCase()}`;
        if (fs.existsSync(withExt)) return withExt;
        const withUpper = `${candidate}${ext.toUpperCase()}`;
        if (fs.existsSync(withUpper)) return withUpper;
      }
    }
    return null;
  };

  if (path.isAbsolute(trimmed)) {
    return probeCandidate(trimmed);
  }
  const extraDirs = isWin
    ? []
    : [
        path.join(os.homedir(), '.local', 'bin'),
        path.join(os.homedir(), '.opencode', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
      ];
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const searchDirs = [...new Set([...pathDirs, ...extraDirs])];
  for (const dir of searchDirs) {
    const found = probeCandidate(path.join(dir, trimmed));
    if (found) return found;
  }
  return null;
}

function normalizeStringMap(raw, label) {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) throw badRequest(`${label} must be an object of string key/value pairs.`);
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!key.trim()) continue;
    if (val === undefined || val === null) continue;
    out[key.trim()] = String(val);
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalizeMcpServerConfig(raw) {
  if (!isPlainObject(raw)) {
    throw badRequest('MCP server configuration must be a JSON object.');
  }

  const enabled =
    raw.enabled !== undefined
      ? Boolean(raw.enabled)
      : raw.disabled !== undefined
        ? !Boolean(raw.disabled)
        : true;

  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
  const urlCandidate =
    typeof raw.url === 'string'
      ? raw.url.trim()
      : typeof raw.serverUrl === 'string'
        ? raw.serverUrl.trim()
        : '';

  const isRemote = rawType === 'remote' || rawType === 'http' || rawType === 'sse' || (!rawType && Boolean(urlCandidate));

  if (isRemote) {
    if (!urlCandidate) {
      throw badRequest('Remote MCP server requires a valid URL.');
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(urlCandidate);
    } catch {
      throw badRequest(`Invalid MCP server URL: ${urlCandidate}`);
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw badRequest('Remote MCP server URL must start with http:// or https://.');
    }
    const headers = normalizeStringMap(raw.headers, 'headers');
    const out = { type: 'remote', url: parsedUrl.toString() };
    if (headers) out.headers = headers;
    if (!enabled) out.enabled = false;
    if (Number.isFinite(Number(raw.timeout)) && Number(raw.timeout) > 0) {
      out.timeout = Math.round(Number(raw.timeout));
    }
    return out;
  }

  let command = [];
  if (Array.isArray(raw.command)) {
    command = raw.command.map((part) => String(part ?? '').trim()).filter(Boolean);
  } else if (typeof raw.command === 'string' && raw.command.trim()) {
    const cmdText = raw.command.trim();
    if (Array.isArray(raw.args)) {
      command = [cmdText, ...raw.args.map((part) => String(part ?? '').trim()).filter(Boolean)];
    } else {
      command = cmdText.split(/\s+/).filter(Boolean);
    }
  }
  if (!command.length) {
    throw badRequest('Local MCP server requires a command (e.g. ["uvx", "blender-mcp"]).');
  }

  const environment = normalizeStringMap(raw.environment ?? raw.env, 'environment');
  const out = { type: 'local', command };
  if (environment) out.environment = environment;
  if (!enabled) out.enabled = false;
  if (Number.isFinite(Number(raw.timeout)) && Number(raw.timeout) > 0) {
    out.timeout = Math.round(Number(raw.timeout));
  }
  return out;
}

export function parseMcpJsonImport(input) {
  let parsed = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) throw badRequest('Paste a JSON snippet to import MCP servers.');
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw badRequest(`Invalid JSON: ${err.message}`);
    }
  }
  if (!isPlainObject(parsed)) {
    throw badRequest('MCP JSON must be a JSON object.');
  }

  let serverMap = null;
  if (isPlainObject(parsed.mcp) && isPlainObject(parsed.mcp.servers)) {
    serverMap = parsed.mcp.servers;
  } else if (isPlainObject(parsed.mcpServers)) {
    serverMap = parsed.mcpServers;
  } else if (isPlainObject(parsed.servers)) {
    serverMap = parsed.servers;
  } else {
    serverMap = parsed;
  }

  const normalized = {};
  for (const [rawName, rawCfg] of Object.entries(serverMap)) {
    const name = String(rawName ?? '').trim();
    if (!MCP_SERVER_NAME_RE.test(name)) {
      throw badRequest(`Invalid MCP server name "${name}". Use letters, numbers, dots, underscores, or hyphens.`);
    }
    normalized[name] = normalizeMcpServerConfig(rawCfg);
  }

  if (!Object.keys(normalized).length) {
    throw badRequest('No MCP servers were found in the pasted JSON.');
  }
  return normalized;
}

export function loadOpencodeConfig(configPath) {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw new HttpError(500, ERROR_CODES.INTERNAL, `Could not parse OpenCode config at ${configPath}.`);
  }
}

async function saveOpencodeConfig(configPath, config) {
  const dir = path.dirname(configPath);
  const tmp = `${configPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    await fsp.rename(tmp, configPath);
  } catch {
    try {
      await fsp.rm(tmp, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw new HttpError(500, ERROR_CODES.INTERNAL, 'Could not write OpenCode MCP configuration.');
  }
}

export async function probeMcpServer(name, config, { probeRemote = true } = {}) {
  const enabled = config?.enabled !== false;
  const type = config?.type === 'remote' || (typeof config?.url === 'string' && !Array.isArray(config?.command))
    ? 'remote'
    : 'local';

  const base = {
    name,
    type,
    enabled,
    command: Array.isArray(config?.command) ? config.command : null,
    url: typeof config?.url === 'string' ? config.url : null,
    environmentKeys: isPlainObject(config?.environment) ? Object.keys(config.environment) : [],
    headerKeys: isPlainObject(config?.headers) ? Object.keys(config.headers) : [],
    raw: config,
  };

  if (!enabled) {
    return { ...base, status: 'disabled', connected: false, detail: 'Disabled in OpenCode config' };
  }

  if (type === 'remote') {
    if (!base.url) {
      return { ...base, status: 'missing', connected: false, detail: 'Missing remote URL' };
    }
    if (!probeRemote) {
      return { ...base, status: 'connected', connected: true, detail: 'Remote MCP configured' };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MCP_PROBE_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const response = await fetch(base.url, {
        method: 'GET',
        headers: { Accept: 'application/json, text/event-stream' },
        signal: controller.signal,
      });
      if (response.status >= 200 && response.status < 500) {
        return { ...base, status: 'connected', connected: true, detail: `Reachable (${response.status})` };
      }
      return { ...base, status: 'unreachable', connected: false, detail: `Server error (${response.status})` };
    } catch {
      return { ...base, status: 'unreachable', connected: false, detail: 'Endpoint unreachable' };
    } finally {
      clearTimeout(timer);
    }
  }

  const cmd = base.command || [];
  if (!cmd.length) {
    return { ...base, status: 'missing', connected: false, detail: 'Missing launch command' };
  }

  const resolvedBin = findExecutableOnPath(cmd[0]);
  if (!resolvedBin) {
    return {
      ...base,
      status: 'missing',
      connected: false,
      detail: `Command not found: ${cmd[0]}`,
    };
  }

  for (const arg of cmd.slice(1)) {
    const isAbsFileArg = process.platform === 'win32'
      ? /^[A-Za-z]:[\\/]/.test(arg)
      : arg.startsWith('/');
    if (isAbsFileArg && !fs.existsSync(arg)) {
      return {
        ...base,
        status: 'missing',
        connected: false,
        detail: `File not found: ${path.basename(arg)}`,
      };
    }
  }

  const lowerName = name.toLowerCase();
  const joinedCmd = cmd.join(' ').toLowerCase();
  if (lowerName.includes('roblox') || joinedCmd.includes('studio_mcp_proxy') || joinedCmd.includes('studiomcp')) {
    if (process.platform === 'darwin' && !fs.existsSync(ROBLOX_STUDIO_MCP_BIN)) {
      return {
        ...base,
        status: 'missing',
        connected: false,
        detail: 'Roblox Studio app not found in /Applications',
      };
    }
    return {
      ...base,
      status: 'connected',
      connected: true,
      detail: 'Roblox Studio bridge ready',
    };
  }

  if (lowerName.includes('blender') || joinedCmd.includes('blender-mcp')) {
    return {
      ...base,
      status: 'connected',
      connected: true,
      detail: 'Blender bridge ready (enable Blender addon)',
    };
  }

  return {
    ...base,
    status: 'connected',
    connected: true,
    detail: `Ready (${path.basename(resolvedBin)})`,
  };
}

export async function buildMcpPayload(options = {}) {
  const configPath = resolveOpencodeConfigPath(options);
  const config = loadOpencodeConfig(configPath);
  const rawServers = isPlainObject(config?.mcp?.servers) ? config.mcp.servers : {};
  const entries = Object.entries(rawServers);

  const servers = await Promise.all(
    entries.map(([name, cfg]) =>
      probeMcpServer(name, isPlainObject(cfg) ? cfg : {}, {
        probeRemote: options?.probeRemote !== false,
      }),
    ),
  );

  const enabled = servers.filter((s) => s.enabled).length;
  const connected = servers.filter((s) => s.connected).length;
  const issues = servers.filter((s) => s.enabled && !s.connected).length;
  const bridge = getBridgeProcessStatus();

  return {
    ok: true,
    configPath,
    summary: {
      total: servers.length,
      enabled,
      connected,
      issues,
    },
    bridge,
    servers,
  };
}

export function registerSettingsRoutes(router, orchestrator, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const home = resolveHierarchyHome(opts.home ?? orchestrator?.home);
  let settings = loadSettings(home);
  applyRuntimeSettings(settings, { orchestrator, options: opts });

  router.get(API_ROUTES.SETTINGS_MODELS, () =>
    buildPayload({ home, settings, orchestrator, options: opts }),
  );

  router.post(API_ROUTES.SETTINGS_MODELS, async ({ body }) => {
    const { keyPatch, preferencePatch } = parseSettingsPatch(body);
    const next = {
      version: 1,
      updatedAt: new Date().toISOString(),
      keys: { ...settings.keys },
      preferences: { ...settings.preferences },
    };
    for (const [name, value] of Object.entries(keyPatch)) {
      next.keys[name] = value;
      if (!value) {
        for (const envName of PROVIDER_KEY_ENV[name] || []) delete process.env[envName];
      }
    }
    Object.assign(next.preferences, preferencePatch);
    await saveSettings(home, next);
    settings = next;
    applyRuntimeSettings(settings, { orchestrator, options: opts });
    if (
      Object.keys(keyPatch).length > 0 &&
      orchestrator?.host?.initialized === true &&
      typeof orchestrator.host.emergencyKill === 'function'
    ) {
      try {
        await orchestrator.host.emergencyKill();
      } catch {
        // Host will reinitialize cleanly on the next run.
      }
    }
    return buildPayload({ home, settings, orchestrator, options: opts });
  });

  router.get(API_ROUTES.SETTINGS_MCP, () => buildMcpPayload(opts));

  router.post(API_ROUTES.SETTINGS_MCP, async ({ body }) => {
    if (!isPlainObject(body)) throw badRequest('Request body must be a JSON object.');
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    const configPath = resolveOpencodeConfigPath(opts);
    const current = loadOpencodeConfig(configPath);
    const next = {
      ...current,
      mcp: {
        ...(isPlainObject(current.mcp) ? current.mcp : {}),
        servers: {
          ...(isPlainObject(current.mcp?.servers) ? current.mcp.servers : {}),
        },
      },
    };

    let changed = false;
    const affected = [];

    if (action === 'upsert') {
      const name = String(body.name ?? '').trim();
      if (!MCP_SERVER_NAME_RE.test(name)) {
        throw badRequest('Server name must be 1–64 characters (letters, numbers, dots, underscores, or hyphens).');
      }
      next.mcp.servers[name] = normalizeMcpServerConfig(body.server ?? body.config);
      changed = true;
      affected.push(name);
    } else if (action === 'toggle') {
      const name = String(body.name ?? '').trim();
      if (!name || !isPlainObject(next.mcp.servers[name])) {
        throw new HttpError(404, ERROR_CODES.NOT_FOUND, `MCP server "${name}" not found.`);
      }
      const enabled = Boolean(body.enabled);
      const updated = { ...next.mcp.servers[name] };
      if (enabled) {
        delete updated.enabled;
      } else {
        updated.enabled = false;
      }
      next.mcp.servers[name] = updated;
      changed = true;
      affected.push(name);
    } else if (action === 'remove') {
      const name = String(body.name ?? '').trim();
      if (!name || !isPlainObject(next.mcp.servers[name])) {
        throw new HttpError(404, ERROR_CODES.NOT_FOUND, `MCP server "${name}" not found.`);
      }
      delete next.mcp.servers[name];
      changed = true;
      affected.push(name);
    } else if (action === 'importJson') {
      const imported = parseMcpJsonImport(body.json ?? body.raw ?? body.servers);
      for (const [name, cfg] of Object.entries(imported)) {
        next.mcp.servers[name] = cfg;
        affected.push(name);
      }
      changed = true;
    } else if (action === 'restartBridge') {
      const before = getBridgeProcessStatus({ force: true });
      const killedPids = [];
      for (const pid of before.pids) {
        try {
          process.kill(pid, 'SIGTERM');
          killedPids.push(pid);
        } catch (err) {
          if (err?.code !== 'ESRCH') {
            throw err;
          }
        }
      }
      let hostReset = false;
      if (
        orchestrator?.host?.initialized === true &&
        typeof orchestrator.host.emergencyKill === 'function'
      ) {
        try {
          await orchestrator.host.emergencyKill();
          hostReset = true;
        } catch {
          // OpenCode host will reinitialize cleanly on the next run.
        }
      }
      if (killedPids.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const payload = await buildMcpPayload(opts);
      return {
        ...payload,
        affected: killedPids.map((pid) => `pid:${pid}`),
        restarted: {
          killedPids,
          hostReset,
        },
      };
    } else {
      throw badRequest('Unsupported MCP action. Expected upsert, toggle, remove, importJson, or restartBridge.');
    }

    if (changed) {
      await saveOpencodeConfig(configPath, next);
      if (
        orchestrator?.host?.initialized === true &&
        typeof orchestrator.host.emergencyKill === 'function'
      ) {
        try {
          await orchestrator.host.emergencyKill();
        } catch {
          // OpenCode host will pick up the updated config on next run.
        }
      }
    }

    const payload = await buildMcpPayload(opts);
    return { ...payload, affected };
  });
}
