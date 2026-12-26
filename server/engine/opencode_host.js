/**
 * OpenCodeHost — single engine boundary for Hierarchy v4 Frame.
 *
 * Owns at most one headless OpenCode server process (primary: @opencode-ai/sdk
 * createOpencode; fallback: managed `opencode serve` child in its own process
 * group). Never spawns anything at construction time.
 *
 * Exported API:
 *   class OpenCodeHost
 *   createOpenCodeHost(options = {}) -> OpenCodeHost
 *   buildPromptParts(prompt, attachments = [], options = {}) -> Promise<Part[]>
 *   inferMimeType(attachment) -> string
 *   normalizeOpenCodeEvent(event, context = {}) -> NormalizedEvent | null
 *   isTestCommand(command) -> boolean
 *   DEFAULT_MAX_ATTACHMENT_BYTES (25 * 1024 * 1024)
 *
 * Host methods:
 *   initialize() -> Promise<{ mode, baseUrl }>
 *   createSession({ directory, title, parentID } = {}) -> Promise<Session>
 *   runPrompt({ sessionId, directory, prompt, model | providerID/modelID, attachments = [],
 *               system, agent, async = false, onEvent, signal, runId } = {})
 *     -> Promise<{ sessionId, runId, accepted: true }>
 *      | Promise<{ sessionId, runId, text, message, parts, usage, errors?, aborted? }>
 *   streamEvents(options | sessionId)
 *     options = { sessionId?, directory?, signal?, onEvent?, runId?, active? }
 *     -> AsyncGenerator<NormalizedEvent>
 *   stopRun({ sessionId, runId? } | sessionId) -> Promise<{ stopped, sessionId }>
 *   emergencyKill() -> Promise<{ killed: true, runIds, sessionIds, orphansCleaned }>
 *   dispose() -> Promise<void>
 *   getHealth() -> Promise<EngineHealth> (never throws, never spawns)
 *
 * Normalized event shape:
 *   { type: 'state'|'delta'|'tool'|'file_edit'|'usage'|'error'|'idle', runId?,
 *     sessionId?, state?, delta?, text?, tool?, callID?, status?, files?, raw?,
 *     error?, usage? }
 *
 * Options for OpenCodeHost:
 *   hostname (default '127.0.0.1'), port (headless/sdk port; default 0 = free),
 *   timeout (SDK start timeout ms, default 10000), startTimeout (fallback, default 15000),
 *   config (object passed to opencode), binary (explicit opencode path),
 *   installSignalHandlers (default false), version (reported in health).
 *
 * Environment:
 *   HIERARCHY_OPENCODE_FORCE_FALLBACK=1 -> skip SDK, use headless fallback
 *   HIERARCHY_OPENCODE_BIN=<path>       -> use headless fallback with this binary
 *
 * SDK start failures (e.g. `opencode` missing from PATH) fall back to a managed
 * headless process. No second desktop app is ever launched.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { createOpencode, createOpencodeClient } from '@opencode-ai/sdk';
import { RUN_STATES, hierarchyPaths, resolveExecutionModel, resolveHierarchyHome } from '../contracts.js';

export const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const DEFAULT_HEADLESS_PERMISSION = Object.freeze({
  edit: 'allow',
  bash: 'allow',
  webfetch: 'allow',
  doom_loop: 'allow',
  external_directory: 'allow',
});

export function buildHostConfig(userConfig) {
  const base = userConfig && typeof userConfig === 'object' ? userConfig : {};
  const userPerm =
    base.permission && typeof base.permission === 'object' && !Array.isArray(base.permission)
      ? base.permission
      : {};
  return {
    ...base,
    permission: {
      ...DEFAULT_HEADLESS_PERMISSION,
      ...userPerm,
    },
  };
}
const FOLDER_ENTRY_CAP = 100;
const FOLDER_MAX_DEPTH = 6;
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.hg', '.svn', '.DS_Store']);
const DATA_URL_RE = /^data:([^;,]*)((?:;[^;,]*)*),([\s\S]*)$/;

const MIME_BY_EXT = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
  pdf: 'application/pdf',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  flac: 'audio/flac',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  jsonc: 'application/json',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  scss: 'text/x-scss',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  yml: 'text/yaml',
  yaml: 'text/yaml',
  toml: 'text/plain',
  xml: 'application/xml',
  sh: 'text/x-shellscript',
  bash: 'text/x-shellscript',
  py: 'text/x-python',
  rb: 'text/x-ruby',
  go: 'text/x-go',
  rs: 'text/x-rust',
  java: 'text/x-java',
  c: 'text/x-c',
  h: 'text/x-c',
  cpp: 'text/x-c++',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
});

const NORMALIZED_MIME = Object.freeze({
  'image/jpg': 'image/jpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'application/x-pdf': 'application/pdf',
});

const TEST_COMMAND_RE =
  /(?:^|[\s;&|(])(?:npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|node\s+--test|pytest|py\.test|vitest|jest|cargo\s+test|go\s+test|bun\s+test)(?=$|[\s;&|):/])/i;

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function makeError(message, code = 'ENGINE_ERROR', extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function errorMessage(err, fallback = 'Unknown error') {
  if (err == null) return fallback;
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message || fallback;
  if (typeof err.message === 'string' && err.message) return err.message;
  if (err.data && typeof err.data.message === 'string' && err.data.message) return err.data.message;
  if (typeof err.name === 'string' && err.name) return err.name;
  try {
    const s = JSON.stringify(err);
    return s && s !== '{}' ? s : fallback;
  } catch {
    return fallback;
  }
}

function extractErrorInfo(error) {
  if (!error) return { code: 'ENGINE_ERROR', message: 'Unknown OpenCode error' };
  if (typeof error === 'string') return { code: 'ENGINE_ERROR', message: error };
  const code =
    (typeof error.name === 'string' && error.name) ||
    (typeof error.code === 'string' && error.code) ||
    'ENGINE_ERROR';
  const message = errorMessage(error, code);
  return { code, message, ...(error.data !== undefined ? { details: error.data } : {}) };
}

function errorFromSdk(error, label = 'OpenCode request failed') {
  if (error instanceof Error && error.code && typeof error.code === 'string') {
    return error;
  }
  const info = extractErrorInfo(error);
  const wrapped = makeError(`${label}: ${info.message}`, info.code === 'ENGINE_ERROR' ? 'ENGINE_ERROR' : info.code, {
    cause: error,
    ...(info.details !== undefined ? { details: info.details } : {}),
  });
  return wrapped;
}

/** Normalizes both {data,error} result tuples and plain SDK return values. */
function unwrapResult(res, label = 'OpenCode request failed') {
  if (res == null) throw makeError(`${label}: empty response from OpenCode`, 'ENGINE_ERROR');
  if (res instanceof Error) throw errorFromSdk(res, label);
  if (typeof res !== 'object') {
    throw makeError(`${label}: unexpected response from OpenCode`, 'ENGINE_ERROR');
  }
  if ('error' in res && res.error) throw errorFromSdk(res.error, label);
  if ('data' in res) {
    if (res.data === undefined || res.data === null) {
      if (res.response && res.response.ok === false) {
        throw makeError(`${label}: OpenCode returned HTTP ${res.response.status}`, 'ENGINE_ERROR', {
          status: res.response.status,
        });
      }
      throw makeError(`${label}: OpenCode returned no data`, 'ENGINE_ERROR');
    }
    return res.data;
  }
  return res;
}

/** Validates a 204/void SDK response where `data` may legitimately be undefined. */
function unwrapVoidResult(res, label = 'OpenCode request failed') {
  if (res == null) throw makeError(`${label}: empty response from OpenCode`, 'ENGINE_ERROR');
  if (res instanceof Error) throw errorFromSdk(res, label);
  if (typeof res !== 'object') return res;
  if ('error' in res && res.error) throw errorFromSdk(res.error, label);
  if (res.response && res.response.ok === false) {
    throw makeError(`${label}: OpenCode returned HTTP ${res.response.status}`, 'ENGINE_ERROR', {
      status: res.response.status,
    });
  }
  return res.data;
}

function safeCall(fn, value) {
  if (typeof fn !== 'function') return;
  try {
    const r = fn(value);
    if (r && typeof r.then === 'function') r.catch(() => {});
  } catch {
    // Listener errors must not break the host.
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

function withTimeout(promise, ms, message = 'Timed out') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(makeError(message, 'ENGINE_TIMEOUT')), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createAbortError(message = 'Run aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORTED';
  return err;
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORTED' || err.code === 20));
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Node fetch implementation over node:http/https with infinite headers and body
 * timeouts (0 = disabled). Bypasses undici's 5-minute default headersTimeout so
 * long-running OpenCode prompt turns can run indefinitely.
 */
export function createNoTimeoutFetch() {
  return async function noTimeoutFetch(input, init) {
    const request = input instanceof Request && init === undefined ? input : new Request(input, init);
    const signal = request.signal;
    if (signal?.aborted) {
      throw createAbortError('Request aborted');
    }
    const url = new URL(request.url);
    const transport = url.protocol === 'https:' ? https : http;
    const method = request.method || 'GET';
    const headers = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    let bodyBuf = null;
    if (method !== 'GET' && method !== 'HEAD' && request.body !== null) {
      bodyBuf = Buffer.from(await request.arrayBuffer());
      headers['content-length'] = String(bodyBuf.byteLength);
    }
    return new Promise((resolve, reject) => {
      const req = transport.request(
        url,
        { method, headers, timeout: 0 },
        (res) => {
          res.setTimeout(0);
          const status = res.statusCode ?? 200;
          const resHeaders = new Headers();
          for (const [key, val] of Object.entries(res.headers)) {
            if (val === undefined) continue;
            if (Array.isArray(val)) {
              for (const item of val) resHeaders.append(key, item);
            } else {
              resHeaders.set(key, String(val));
            }
          }
          const body = NULL_BODY_STATUSES.has(status) || method === 'HEAD' ? null : Readable.toWeb(res);
          resolve(new Response(body, { status, statusText: res.statusMessage || '', headers: resHeaders }));
        },
      );
      req.setTimeout(0);
      req.on('socket', (socket) => {
        socket.setTimeout(0);
        socket.setKeepAlive(true, 30000);
      });
      const onAbort = () => {
        const err = createAbortError('Request aborted');
        req.destroy(err);
        reject(err);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        req.once('close', () => signal.removeEventListener('abort', onAbort));
      }
      req.once('error', reject);
      if (bodyBuf && bodyBuf.byteLength > 0) req.write(bodyBuf);
      req.end();
    });
  };
}

function normalizeMime(mime) {
  if (typeof mime !== 'string') return '';
  const clean = mime.split(';')[0].trim().toLowerCase();
  if (!clean) return '';
  return NORMALIZED_MIME[clean] || clean;
}

function samePath(a, b) {
  if (!a || !b) return false;
  try {
    return path.resolve(String(a)) === path.resolve(String(b));
  } catch {
    return String(a) === String(b);
  }
}

const OPENCODE_GO_FREE_FALLBACK = Object.freeze({
  'deepseek-v4.1-flash': Object.freeze({ providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' }),
  'deepseek-v4.1-flash-1214': Object.freeze({ providerID: 'opencode', modelID: 'deepseek-v4.1-flash-free' }),
  'muse-ember-1.1': Object.freeze({ providerID: 'opencode', modelID: 'muse-ember-1.1-free' }),
});

export function resolveOpenCodeGoFallback(model) {
  if (!model || model.providerID !== 'opencode-go') return null;
  const fallback = OPENCODE_GO_FREE_FALLBACK[model.modelID];
  return fallback ? { providerID: fallback.providerID, modelID: fallback.modelID } : null;
}

function isModelNotFoundOrServerFailure(err) {
  const msg = errorMessage(err, '');
  return (
    /ProviderModelNotFoundError|Model not found|Unexpected server error/i.test(msg) ||
    Number(err?.status) === 500
  );
}

function isAuthOrUnconnectedProviderError(err) {
  const status = Number(err?.status);
  if (status === 401 || status === 403) return true;
  const msg = errorMessage(err, '');
  return /unauthori[sz]ed|not authenticated|invalid api key|missing api key|authentication failed|ProviderModelNotFoundError|Model not found/i.test(
    msg,
  );
}

const TRANSIENT_TRANSPORT_ERROR_RE =
  /\b(?:EPROTO|ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|ERR_TLS)\b|TLS handshake failed|socket connection was closed unexpectedly|other side closed|fetch failed/i;

const DEFAULT_TRANSPORT_RETRY_DELAYS_MS = Object.freeze([350, 900]);

export function isTransientTransportError(errOrMessage) {
  if (!errOrMessage) return false;
  const msg = typeof errOrMessage === 'string' ? errOrMessage : errorMessage(errOrMessage, '');
  return TRANSIENT_TRANSPORT_ERROR_RE.test(msg);
}

function hasRetryableResultTransportError(result) {
  if (!result || typeof result !== 'object' || result.aborted) return false;
  if (typeof result.text === 'string' && result.text.trim().length > 0) return false;
  const errors = Array.isArray(result.errors) ? result.errors : [];
  return errors.some((entry) => isTransientTransportError(entry));
}

function normalizeVariantValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function normalizeModelOption(opts = {}) {
  const { model, providerID, modelID, variant: explicitVariant } = opts;
  const overrideVariant = normalizeVariantValue(explicitVariant);
  if (model && typeof model === 'object') {
    if (typeof model.providerID === 'string' && model.providerID && typeof model.modelID === 'string' && model.modelID) {
      return {
        model: { providerID: model.providerID, modelID: model.modelID },
        variant: overrideVariant ?? normalizeVariantValue(model.variant),
      };
    }
    throw makeError('model object requires non-empty providerID and modelID', 'BAD_REQUEST');
  }
  if (typeof model === 'string' && model.trim()) {
    const resolved = resolveExecutionModel(model.trim());
    if (!resolved) {
      throw makeError(`Unknown model: ${model}`, 'BAD_REQUEST');
    }
    return {
      model: { providerID: resolved.providerID, modelID: resolved.modelID },
      variant: overrideVariant ?? normalizeVariantValue(resolved.variant),
    };
  }
  if (model !== undefined && model !== null && model !== '') {
    throw makeError('model must be a canonical model string or {providerID, modelID}', 'BAD_REQUEST');
  }
  if (providerID || modelID) {
    if (typeof providerID !== 'string' || !providerID || typeof modelID !== 'string' || !modelID) {
      throw makeError('providerID and modelID must both be non-empty strings', 'BAD_REQUEST');
    }
    return { model: { providerID, modelID }, variant: overrideVariant };
  }
  return { model: undefined, variant: overrideVariant };
}

// ---------------------------------------------------------------------------
// Attachments -> prompt parts
// ---------------------------------------------------------------------------

export function inferMimeType(attachment) {
  try {
    if (attachment == null) return 'application/octet-stream';
    if (typeof attachment === 'string') {
      const ext = path.extname(attachment.split(/[?#]/)[0]).slice(1).toLowerCase();
      return MIME_BY_EXT[ext] || 'application/octet-stream';
    }
    if (typeof attachment !== 'object') return 'application/octet-stream';

    const explicit = normalizeMime(attachment.mime || attachment.type);
    if (explicit && explicit.includes('/')) return explicit;

    const name =
      attachment.name || attachment.filename || attachment.path || attachment.filePath || attachment.file || '';
    if (typeof name === 'string' && name) {
      const ext = path.extname(name.split(/[?#]/)[0]).slice(1).toLowerCase();
      if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
    }

    for (const candidate of [attachment.url, attachment.dataUrl]) {
      if (typeof candidate !== 'string') continue;
      const match = DATA_URL_RE.exec(candidate.trim());
      if (match) {
        const fromData = normalizeMime(match[1]);
        if (fromData && fromData.includes('/')) return fromData;
      }
      if (/^https?:\/\//i.test(candidate)) {
        const ext = path.extname(candidate.split(/[?#]/)[0]).slice(1).toLowerCase();
        if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
      }
    }
  } catch {
    // fall through
  }
  return 'application/octet-stream';
}

function attachmentError(message, code = 'INVALID_ATTACHMENT') {
  return makeError(message, code);
}

function assertAttachmentSize(bytes, name, maxBytes) {
  if (bytes > maxBytes) {
    throw attachmentError(
      `Attachment "${name}" is ${bytes} bytes; limit is ${maxBytes} bytes`,
      'ATTACHMENT_TOO_LARGE',
    );
  }
}

function makeFilePart(mime, filename, base64) {
  const cleanMime = normalizeMime(mime) || 'application/octet-stream';
  return {
    type: 'file',
    mime: cleanMime,
    filename,
    url: `data:${cleanMime};base64,${base64}`,
  };
}

function parseDataUrl(url, name, maxBytes) {
  const match = DATA_URL_RE.exec(String(url).trim());
  if (!match) throw attachmentError(`Attachment "${name}" has a malformed data URL`);
  const mime = normalizeMime(match[1]) || 'application/octet-stream';
  const params = String(match[2] || '');
  const payload = match[3] ?? '';
  const isBase64 = /(?:^|;)base64(?:;|$)/i.test(params);

  let buffer;
  if (isBase64) {
    const compact = payload.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
      throw attachmentError(`Attachment "${name}" has invalid base64 data`);
    }
    buffer = Buffer.from(compact, 'base64');
  } else {
    let decoded;
    try {
      decoded = decodeURIComponent(payload);
    } catch {
      throw attachmentError(`Attachment "${name}" has an invalid data URL payload`);
    }
    buffer = Buffer.from(decoded, 'utf8');
  }
  assertAttachmentSize(buffer.length, name, maxBytes);
  return { mime, filename: name, buffer };
}

function buildFolderManifest(dirPath, options, displayName) {
  const maxEntries = Number.isInteger(options.folderEntryCap) && options.folderEntryCap > 0
    ? options.folderEntryCap
    : FOLDER_ENTRY_CAP;
  const maxDepth = Number.isInteger(options.folderMaxDepth) && options.folderMaxDepth >= 0
    ? options.folderMaxDepth
    : FOLDER_MAX_DEPTH;
  const entries = [];
  let truncated = false;

  const walk = (currentDir, relBase, depth) => {
    if (truncated || depth > maxDepth) return;
    let dirents;
    try {
      dirents = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (truncated) return;
      if (SKIP_DIR_NAMES.has(dirent.name)) continue;
      const rel = relBase ? `${relBase}/${dirent.name}` : dirent.name;
      const full = path.join(currentDir, dirent.name);
      let stat = null;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        entries.push(`- ${rel} (symlink)`);
      } else if (stat.isDirectory()) {
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        entries.push(`- ${rel}/`);
        if (depth < maxDepth) walk(full, rel, depth + 1);
      } else if (stat.isFile()) {
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        entries.push(`- ${rel} (${stat.size} bytes)`);
      }
    }
  };
  walk(dirPath, '', 0);

  const header = `Attached folder: ${displayName} (${dirPath})`;
  const lines = [header];
  if (truncated) {
    lines.push(`Showing first ${entries.length} entries (more entries not listed).`);
  } else {
    lines.push(`Entries (${entries.length}):`);
  }
  lines.push(...entries);
  return lines.join('\n');
}

async function fetchRemoteAttachment(att, url, name, maxBytes, timeoutMs) {
  let response;
  let controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    response = await fetch(url, { signal: controller.signal });
  } catch (err) {
    if (isAbortError(err)) throw attachmentError(`Timed out fetching attachment "${name}"`, 'ATTACHMENT_FETCH_FAILED');
    throw attachmentError(`Failed to fetch attachment "${name}": ${errorMessage(err)}`, 'ATTACHMENT_FETCH_FAILED');
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw attachmentError(
      `Failed to fetch attachment "${name}": HTTP ${response.status}`,
      'ATTACHMENT_FETCH_FAILED',
    );
  }
  let buffer;
  try {
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (err) {
    throw attachmentError(`Failed to read attachment "${name}": ${errorMessage(err)}`, 'ATTACHMENT_FETCH_FAILED');
  }
  assertAttachmentSize(buffer.length, name, maxBytes);
  const contentType = normalizeMime(response.headers.get('content-type'));
  const fallbackMime = inferMimeType({ name, mime: att.mime });
  const mime = contentType && contentType.includes('/') ? contentType : fallbackMime;
  return { mime, filename: name, buffer };
}

/**
 * Builds SDK prompt parts from a prompt string and heterogeneous attachments.
 * Accepts: path string, {path|filePath}, {url (http/https/data)}, {kind:'folder',
 * path}, {name,mime,dataBase64|dataUrl}, and directory paths. Throws structured
 * Errors (code INVALID_ATTACHMENT / ATTACHMENT_TOO_LARGE / NOT_FOUND etc.) rather
 * than silently dropping bad attachments.
 */
export async function buildPromptParts(prompt, attachments = [], options = {}) {
  const maxBytes =
    Number.isFinite(options.maxAttachmentBytes) && options.maxAttachmentBytes > 0
      ? options.maxAttachmentBytes
      : DEFAULT_MAX_ATTACHMENT_BYTES;
  const baseDir = path.resolve(options.baseDir || options.directory || process.cwd());
  const fetchTimeoutMs = Number.isFinite(options.fetchTimeoutMs) ? options.fetchTimeoutMs : 15000;

  if (attachments != null && !Array.isArray(attachments)) {
    throw attachmentError('attachments must be an array');
  }
  const list = attachments || [];
  const parts = [];

  if (typeof prompt === 'string' && prompt.length > 0) {
    parts.push({ type: 'text', text: prompt });
  } else if (prompt != null && typeof prompt !== 'string') {
    throw makeError('prompt must be a string', 'BAD_REQUEST');
  }

  const pushFile = (mime, filename, buffer) => {
    assertAttachmentSize(buffer.length, filename, maxBytes);
    parts.push(makeFilePart(mime, filename, buffer.toString('base64')));
  };

  const resolveLocalPath = (rawPath) => {
    const expanded =
      typeof rawPath === 'string' && rawPath.startsWith('~')
        ? path.join(os.homedir(), rawPath.slice(1))
        : rawPath;
    return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(baseDir, expanded);
  };

  const pushFolder = (dirPath, displayName) => {
    const manifest = buildFolderManifest(dirPath, options, displayName || path.basename(dirPath) || dirPath);
    parts.push({ type: 'text', text: manifest });
  };

  for (let index = 0; index < list.length; index += 1) {
    let att = list[index];
    if (typeof att === 'string') {
      att = { path: att };
    }
    if (!att || typeof att !== 'object' || Array.isArray(att)) {
      throw attachmentError(`Attachment ${index} must be a path string or an object`);
    }

    const rawPath = att.path ?? att.filePath ?? att.file;
    const isFolder =
      att.kind === 'folder' ||
      att.isDirectory === true ||
      att.directory === true ||
      att.type === 'folder';

    const providedName =
      (typeof att.name === 'string' && att.name) ||
      (typeof att.filename === 'string' && att.filename) ||
      (rawPath ? path.basename(String(rawPath)) : '') ||
      '';

    if (isFolder) {
      if (typeof rawPath !== 'string' || !rawPath) {
        throw attachmentError(`Folder attachment ${index} requires a path`);
      }
      const dirPath = resolveLocalPath(rawPath);
      let stat;
      try {
        stat = fs.statSync(dirPath);
      } catch {
        throw attachmentError(`Folder attachment not found: ${rawPath}`, 'NOT_FOUND');
      }
      if (!stat.isDirectory()) {
        throw attachmentError(`Folder attachment is not a directory: ${rawPath}`, 'INVALID_ATTACHMENT');
      }
      pushFolder(dirPath, providedName || path.basename(dirPath));
      continue;
    }

    // Inline base64 / data URL attachment.
    const dataUrl = typeof att.dataUrl === 'string' ? att.dataUrl : typeof att.url === 'string' && att.url.startsWith('data:') ? att.url : null;
    if (dataUrl) {
      const parsed = parseDataUrl(dataUrl, providedName || `attachment-${index}`, maxBytes);
      const mime = normalizeMime(att.mime) || parsed.mime;
      parts.push(makeFilePart(mime, providedName || parsed.filename, parsed.buffer.toString('base64')));
      continue;
    }
    if (typeof att.dataBase64 === 'string') {
      const compact = att.dataBase64.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
        throw attachmentError(`Attachment "${providedName || index}" has invalid base64 data`);
      }
      const buffer = Buffer.from(compact, 'base64');
      const mime = normalizeMime(att.mime) || inferMimeType(att);
      pushFile(mime, providedName || `attachment-${index}`, buffer);
      continue;
    }

    // Remote URL attachment.
    if (typeof att.url === 'string' && /^https?:\/\//i.test(att.url)) {
      let name = providedName;
      if (!name) {
        try {
          name = path.basename(new URL(att.url).pathname) || `attachment-${index}`;
        } catch {
          name = `attachment-${index}`;
        }
      }
      const fetched = await fetchRemoteAttachment(att, att.url, name, maxBytes, fetchTimeoutMs);
      parts.push(makeFilePart(fetched.mime, fetched.filename, fetched.buffer.toString('base64')));
      continue;
    }
    if (typeof att.url === 'string' && att.url && !rawPath) {
      throw attachmentError(`Unsupported attachment URL for attachment ${index}: only data: and http(s) URLs are supported`);
    }

    // Local path attachment (file or folder).
    if (typeof rawPath !== 'string' || !rawPath) {
      throw attachmentError(`Attachment ${index} requires a path, dataUrl, dataBase64, or url`);
    }
    const resolved = resolveLocalPath(rawPath);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw attachmentError(`Attachment not found: ${rawPath}`, 'NOT_FOUND');
    }
    if (stat.isDirectory()) {
      pushFolder(resolved, providedName || path.basename(resolved));
      continue;
    }
    if (!stat.isFile()) {
      throw attachmentError(`Attachment is not a regular file: ${rawPath}`, 'INVALID_ATTACHMENT');
    }
    assertAttachmentSize(stat.size, providedName || rawPath, maxBytes);
    let buffer;
    try {
      buffer = fs.readFileSync(resolved);
    } catch (err) {
      throw attachmentError(`Failed to read attachment "${rawPath}": ${errorMessage(err)}`, 'INVALID_ATTACHMENT');
    }
    assertAttachmentSize(buffer.length, providedName || rawPath, maxBytes);
    const mime = normalizeMime(att.mime) || inferMimeType({ ...att, name: providedName || resolved });
    parts.push(makeFilePart(mime, providedName || path.basename(resolved), buffer.toString('base64')));
  }

  if (parts.length === 0) {
    throw makeError('prompt or at least one attachment is required', 'BAD_REQUEST');
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Event normalization
// ---------------------------------------------------------------------------

export function isTestCommand(command) {
  if (typeof command !== 'string') return false;
  return TEST_COMMAND_RE.test(command.trim());
}

const READING_TOOLS = new Set([
  'read',
  'read_file',
  'readfile',
  'glob',
  'grep',
  'list',
  'ls',
  'find',
  'search',
  'view',
]);
const EDITING_TOOLS = new Set([
  'edit',
  'write',
  'patch',
  'apply_patch',
  'multiedit',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
]);
const COMMAND_TOOLS = new Set(['bash', 'shell', 'command', 'terminal', 'run_command']);
const TEST_TOOLS = new Set(['test', 'run_tests']);

function stateForTool(toolName, input = {}) {
  const tool = String(toolName || '').toLowerCase();
  if (READING_TOOLS.has(tool)) return RUN_STATES.READING_FILES;
  if (EDITING_TOOLS.has(tool)) return RUN_STATES.EDITING_FILES;
  if (COMMAND_TOOLS.has(tool)) {
    const command =
      (typeof input.command === 'string' && input.command) ||
      (typeof input.cmd === 'string' && input.cmd) ||
      (typeof input.script === 'string' && input.script) ||
      '';
    return isTestCommand(command) ? RUN_STATES.TESTING : RUN_STATES.RUNNING_COMMAND;
  }
  if (TEST_TOOLS.has(tool)) return RUN_STATES.TESTING;
  // todowrite, task, webfetch, unknown running tools.
  return RUN_STATES.THINKING;
}

function normalizeToolStatus(status) {
  const clean = String(status || '').toLowerCase();
  if (clean === 'pending' || clean === 'running' || clean === 'completed' || clean === 'error') {
    return clean;
  }
  return 'running';
}

function extractPayloadSessionId(payload, props) {
  const candidates = [
    props.sessionID,
    props.sessionId,
    props.part && props.part.sessionID,
    props.part && props.part.sessionId,
    props.info && props.info.sessionID,
    props.info && props.info.sessionId,
    typeof payload.type === 'string' && payload.type.startsWith('session.') && props.info && props.info.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return null;
}

/**
 * Pure normalizer for raw OpenCode events (GlobalEvent {directory,payload} or
 * bare Event {type,properties}). Returns null for invalid/uninteresting events
 * and for events belonging to a different session/directory than context.
 */
export function normalizeOpenCodeEvent(event, context = {}) {
  try {
    if (!event || typeof event !== 'object') return null;
    const ctx = context && typeof context === 'object' ? context : {};

    let payload = event;
    let rawDir = null;
    if (event.payload && typeof event.payload === 'object' && typeof event.payload.type === 'string') {
      payload = event.payload;
      if (typeof event.directory === 'string' && event.directory) rawDir = event.directory;
    } else if (typeof event.type !== 'string') {
      return null;
    }
    if (!payload || typeof payload !== 'object' || typeof payload.type !== 'string') return null;

    if (ctx.directory && rawDir && !samePath(ctx.directory, rawDir)) return null;

    const props =
      payload.properties && typeof payload.properties === 'object' && !Array.isArray(payload.properties)
        ? payload.properties
        : {};
    const payloadSessionId = extractPayloadSessionId(payload, props);
    if (ctx.sessionId && payloadSessionId && payloadSessionId !== ctx.sessionId) return null;
    const sessionId = payloadSessionId || ctx.sessionId || null;
    const base = {
      sessionId,
      ...(ctx.runId ? { runId: ctx.runId } : {}),
    };
    const raw = payload;

    switch (payload.type) {
      case 'message.part.updated': {
        const part = props.part;
        if (!part || typeof part !== 'object') return null;
        if (part.type === 'tool') {
          const tool = typeof part.tool === 'string' ? part.tool : String(part.tool || 'unknown');
          const status = normalizeToolStatus(part.state?.status ?? part.status);
          const input =
            part.state?.input && typeof part.state.input === 'object' ? part.state.input : {};
          const state = stateForTool(tool, input);
          const callID = part.callID || part.id || null;
          let text = '';
          if (status === 'completed' && typeof part.state?.title === 'string') text = part.state.title;
          else if (status === 'error' && part.state?.error != null) text = errorMessage(part.state.error);
          else if (typeof part.state?.title === 'string') text = part.state.title;
          return {
            type: 'tool',
            ...base,
            state,
            tool,
            ...(callID ? { callID } : {}),
            status,
            ...(text ? { text } : {}),
            raw,
          };
        }
        if (part.type === 'text' || part.type === 'reasoning') {
          const delta =
            typeof props.delta === 'string'
              ? props.delta
              : typeof part.delta === 'string'
                ? part.delta
                : '';
          if (!delta) return null;
          return {
            type: 'delta',
            ...base,
            state: RUN_STATES.THINKING,
            delta,
            text: delta,
            raw,
          };
        }
        return null;
      }

      case 'file.edited': {
        const files = Array.isArray(props.files)
          ? props.files.filter((f) => typeof f === 'string' && f)
          : typeof props.file === 'string' && props.file
            ? [props.file]
            : typeof props.path === 'string' && props.path
              ? [props.path]
              : [];
        if (files.length === 0) return null;
        return {
          type: 'file_edit',
          ...base,
          state: RUN_STATES.EDITING_FILES,
          files,
          raw,
        };
      }

      case 'session.idle': {
        const active = ctx.active !== false;
        return {
          type: 'idle',
          ...base,
          state: active ? RUN_STATES.DONE : RUN_STATES.IDLE,
          raw,
        };
      }

      case 'session.error': {
        const info = extractErrorInfo(props.error);
        return {
          type: 'error',
          ...base,
          state: RUN_STATES.ERROR,
          error: info,
          text: info.message,
          raw,
        };
      }

      case 'message.updated': {
        const info = props.info;
        if (!info || typeof info !== 'object') return null;
        if (info.error) {
          const errorInfo = extractErrorInfo(info.error);
          return {
            type: 'error',
            ...base,
            state: RUN_STATES.ERROR,
            error: errorInfo,
            text: errorInfo.message,
            raw,
          };
        }
        if (info.role === 'assistant' && (typeof info.cost === 'number' || info.tokens != null)) {
          return {
            type: 'usage',
            ...base,
            usage: {
              cost: typeof info.cost === 'number' ? info.cost : 0,
              tokens: info.tokens ?? null,
            },
            raw,
          };
        }
        return null;
      }

      default:
        return null;
    }
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Process / network helpers
// ---------------------------------------------------------------------------

function getFreePort(hostname) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, hostname, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close(() => {
        if (Number.isInteger(port) && port > 0) resolve(port);
        else reject(makeError('Could not allocate a free port', 'ENGINE_ERROR'));
      });
    });
  });
}

function isExecutableFile(candidate) {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveBinary(explicit) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const envBin = process.env.HIERARCHY_OPENCODE_BIN;
  if (typeof envBin === 'string' && envBin.trim()) return envBin.trim();

  const pathDirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean);
  const names =
    process.platform === 'win32' ? ['opencode.cmd', 'opencode.exe', 'opencode.bat', 'opencode'] : ['opencode'];
  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  const home = os.homedir();
  const fallbacks = [
    path.join(home, '.opencode', 'bin', 'opencode'),
    path.join(home, '.opencode', 'bin', 'opencode.exe'),
    path.join(home, '.opencode', 'bin', 'opencode.cmd'),
    path.join(home, '.local', 'bin', 'opencode'),
    '/usr/local/bin/opencode',
    '/opt/homebrew/bin/opencode',
  ];
  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return 'opencode';
}

export function loadStoredProviderEnv(home = resolveHierarchyHome()) {
  const resolvedHome = resolveHierarchyHome(home);
  const keys = {};
  try {
    const raw = JSON.parse(fs.readFileSync(hierarchyPaths.settingsFile(resolvedHome), 'utf8'));
    if (raw && typeof raw === 'object' && raw.keys && typeof raw.keys === 'object') {
      if (typeof raw.keys.opencodeGo === 'string' && raw.keys.opencodeGo.trim()) {
        keys.opencodeGo = raw.keys.opencodeGo.trim();
      }
    }
  } catch {
    // settings.json absent or unreadable
  }
  if (!keys.opencodeGo) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(resolvedHome, 'keys.json'), 'utf8'));
      if (raw && typeof raw === 'object' && Array.isArray(raw.keys)) {
        for (const entry of raw.keys) {
          if (!entry || typeof entry !== 'object' || entry.enabled === false) continue;
          const provider = String(entry.provider ?? entry.id ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
          const val = typeof entry.key === 'string' ? entry.key.trim() : typeof entry.apiKey === 'string' ? entry.apiKey.trim() : '';
          if (!val) continue;
          if (!keys.opencodeGo && (provider === 'opencodego' || provider === 'opencode')) keys.opencodeGo = val;
        }
      }
    } catch {
      // keys.json absent or unreadable
    }
  }
  const env = {};
  if (keys.opencodeGo) {
    env.OPENCODE_API_KEY = keys.opencodeGo;
    env.OPENCODE_GO_API_KEY = keys.opencodeGo;
  }
  return env;
}

function startHeadlessServer({ binary, hostname, port, timeout, config, dbPath, extraEnv }) {
  return new Promise((resolve, reject) => {
    const args = ['serve', `--hostname=${hostname}`, `--port=${port}`];
    if (config && config.logLevel) args.push(`--log-level=${config.logLevel}`);
    const env = { ...process.env, ...(extraEnv || {}) };
    if (dbPath) env.OPENCODE_DB = dbPath;
    if (config) env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);

    let proc;
    try {
      proc = spawn(binary, args, {
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        windowsHide: true,
      });
    } catch (err) {
      reject(makeError(`Failed to spawn opencode (${binary}): ${errorMessage(err)}`, 'ENGINE_UNAVAILABLE'));
      return;
    }

    let settled = false;
    let output = '';
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      proc.stdout?.off('data', onData);
      proc.stderr?.off('data', onData);
      proc.off('exit', onExit);
      proc.off('error', onError);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (url) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Keep a permanent listener attached so later spawn errors never crash the host.
      proc.on('error', () => {});
      resolve({ proc, url });
    };

    const inspect = () => {
      const lines = output.split(/\r?\n/);
      for (const line of lines) {
        if (line.startsWith('opencode server listening')) {
          const match = line.match(/on\s+(https?:\/\/[^\s]+)/);
          if (match) {
            succeed(match[1]);
            return;
          }
        }
      }
    };

    function onData(chunk) {
      if (settled) return;
      output += chunk.toString('utf8');
      if (output.length > 64 * 1024) output = output.slice(-32 * 1024);
      inspect();
    }

    function onExit(code, signal) {
      const detail = output.trim() ? `\nServer output: ${output.trim()}` : '';
      fail(
        makeError(
          `opencode headless server exited before listening (code=${code}, signal=${signal})${detail}`,
          'ENGINE_UNAVAILABLE',
        ),
      );
    }

    function onError(err) {
      fail(
        makeError(
          `Failed to spawn opencode (${binary}): ${errorMessage(err)}`,
          err && err.code === 'ENOENT' ? 'ENGINE_BINARY_NOT_FOUND' : 'ENGINE_UNAVAILABLE',
        ),
      );
    }

    timer = setTimeout(() => {
      fail(
        makeError(
          `Timeout waiting for opencode headless server after ${timeout}ms${output.trim() ? `\nServer output: ${output.trim()}` : ''}`,
          'ENGINE_TIMEOUT',
        ),
      );
    }, timeout);
    if (typeof timer.unref === 'function') timer.unref();

    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.once('exit', onExit);
    proc.once('error', onError);
  });
}

async function terminateChildProcess(proc, { graceMs = 1500 } = {}) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return false;
  const pid = proc.pid;
  if (!pid) return false;

  let exited = false;
  const exitPromise = new Promise((resolve) => {
    proc.once('exit', () => {
      exited = true;
      resolve();
    });
  });

  const isWin = process.platform === 'win32';
  const signalTree = (signal) => {
    try {
      if (isWin) {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
      } else {
        process.kill(-pid, signal);
      }
    } catch {
      try {
        proc.kill(signal);
      } catch {
        // already gone
      }
    }
  };

  signalTree('SIGTERM');
  await Promise.race([exitPromise, delay(graceMs)]);
  if (!exited && proc.exitCode === null && proc.signalCode === null) {
    signalTree('SIGKILL');
    await Promise.race([exitPromise, delay(800)]);
  }
  return true;
}

// ---------------------------------------------------------------------------
// OpenCodeHost
// ---------------------------------------------------------------------------

export class OpenCodeHost {
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.hostname = typeof opts.hostname === 'string' && opts.hostname ? opts.hostname : '127.0.0.1';
    this.requestedPort = Number.isInteger(opts.port) && opts.port >= 0 ? opts.port : 0;
    this.timeout = Number.isFinite(opts.timeout) && opts.timeout > 0 ? opts.timeout : 10000;
    this.startTimeout =
      Number.isFinite(opts.startTimeout) && opts.startTimeout > 0 ? opts.startTimeout : 15000;
    this.config = opts.config && typeof opts.config === 'object' ? opts.config : undefined;
    this.explicitBinary = typeof opts.binary === 'string' && opts.binary.trim() ? opts.binary.trim() : null;
    this.externalBaseUrl =
      typeof opts.baseUrl === 'string' && opts.baseUrl.trim()
        ? opts.baseUrl.trim().replace(/\/+$/, '')
        : typeof process.env.HIERARCHY_OPENCODE_URL === 'string' && process.env.HIERARCHY_OPENCODE_URL.trim()
          ? process.env.HIERARCHY_OPENCODE_URL.trim().replace(/\/+$/, '')
          : null;
    this.installSignalHandlers = opts.installSignalHandlers === true;
    this.version = typeof opts.version === 'string' ? opts.version : null;
    this.home = resolveHierarchyHome(opts.home);
    this.dbPath =
      typeof opts.opencodeDb === 'string' && opts.opencodeDb.trim()
        ? opts.opencodeDb.trim()
        : path.join(this.home, 'opencode.db');

    this.mode = this.externalBaseUrl ? 'external' : 'sdk'; // logical pre-init availability
    this.initialized = false;
    this.binary = resolveBinary(this.explicitBinary);
    this.baseUrl = null;
    this.pid = null;
    this.startedAt = null;
    this.lastError = null;
    this.fallbackReason = null;
    this.disposed = false;

    this.client = null;
    this.sdkServer = null;
    this.proc = null;
    this._initPromise = null;
    this._shuttingDown = false;

    this.activeRuns = new Map(); // runId -> run record
    this.sessions = new Map(); // sessionId -> metadata
    this.trackedChildren = new Set(); // fallback server processes
    this._signalHandlers = null;
  }

  _installSignalHandlers() {
    if (!this.installSignalHandlers || this._signalHandlers) return;
    const onSignal = () => {
      this.dispose().catch(() => {}).finally(() => {
        process.exit(0);
      });
    };
    const onExit = () => {
      this._killTrackedSync();
    };
    this._signalHandlers = { onSignal, onExit };
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      try {
        process.on(sig, onSignal);
      } catch {
        // ignore unsupported signal
      }
    }
    process.on('exit', onExit);
  }

  _removeSignalHandlers() {
    const handlers = this._signalHandlers;
    if (!handlers) return;
    this._signalHandlers = null;
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      try {
        process.removeListener(sig, handlers.onSignal);
      } catch {
        // ignore
      }
    }
    try {
      process.removeListener('exit', handlers.onExit);
    } catch {
      // ignore
    }
  }

  _killTrackedSync() {
    for (const proc of this.trackedChildren) {
      const pid = proc?.pid;
      if (!pid || proc.exitCode !== null) continue;
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
        } else {
          process.kill(-pid, 'SIGKILL');
        }
      } catch {
        try {
          proc.kill('SIGKILL');
        } catch {
          // gone
        }
      }
    }
  }

  async _ensureInitialized() {
    if (this.disposed) {
      throw makeError('OpenCodeHost has been disposed', 'ENGINE_DISPOSED');
    }
    if (this.initialized && this.client) return this.client;
    if (!this._initPromise) {
      this._initPromise = this._initializeNow().finally(() => {
        this._initPromise = null;
      });
    }
    return this._initPromise;
  }

  async initialize() {
    if (this.disposed) {
      // Explicit re-initialization after dispose.
      this.disposed = false;
      this.mode = 'sdk';
      this.lastError = null;
    }
    await this._ensureInitialized();
    return { mode: this.mode, baseUrl: this.baseUrl };
  }

  _ensureDbDirectory() {
    if (!this.dbPath || this.dbPath === ':memory:') return;
    try {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    } catch {
      // Let OpenCode report any real filesystem error during startup.
    }
  }

  async _initializeNow() {
    this._shuttingDown = false;
    if (this.externalBaseUrl) {
      this.client = createOpencodeClient({ baseUrl: this.externalBaseUrl, fetch: createNoTimeoutFetch() });
      this.baseUrl = this.externalBaseUrl;
      this.mode = 'external';
      this.initialized = true;
      this.startedAt = new Date().toISOString();
      this.lastError = null;
      this.fallbackReason = null;
      this.pid = null;
      return this.client;
    }
    this._ensureDbDirectory();
    if (this.mode === 'stopped' || this.mode === 'unavailable') {
      this.mode = 'sdk';
    }
    const envForce = process.env.HIERARCHY_OPENCODE_FORCE_FALLBACK === '1';
    const envBin = typeof process.env.HIERARCHY_OPENCODE_BIN === 'string' && process.env.HIERARCHY_OPENCODE_BIN.trim();
    const forceFallback = envForce || Boolean(envBin) || Boolean(this.explicitBinary);
    let sdkError = null;

    const storedProviderEnv = loadStoredProviderEnv(this.home);
    if (!forceFallback) {
      const previousEnv = { OPENCODE_DB: process.env.OPENCODE_DB };
      process.env.OPENCODE_DB = this.dbPath;
      for (const [key, value] of Object.entries(storedProviderEnv)) {
        previousEnv[key] = process.env[key];
        if (!process.env[key]) process.env[key] = value;
      }
      try {
        const port = Number.isInteger(this.requestedPort) && this.requestedPort > 0
          ? this.requestedPort
          : await getFreePort(this.hostname);
        const sdkOptions = {
          hostname: this.hostname,
          port,
          timeout: this.timeout,
          config: buildHostConfig(this.config),
        };
        const opened = await createOpencode(sdkOptions);
        if (!opened || !opened.client || !opened.server || typeof opened.server.url !== 'string') {
          try {
            opened?.server?.close?.();
          } catch {
            // ignore
          }
          throw makeError('createOpencode returned an incomplete result', 'ENGINE_ERROR');
        }
        this.client = createOpencodeClient({ baseUrl: opened.server.url, fetch: createNoTimeoutFetch() });
        this.sdkServer = opened.server;
        this.baseUrl = opened.server.url;
        this.mode = 'sdk';
        this.initialized = true;
        this.startedAt = new Date().toISOString();
        this.lastError = null;
        this.fallbackReason = null;
        this.pid = null;
        this._installSignalHandlers();
        return this.client;
      } catch (err) {
        sdkError = err;
        this.lastError = errorMessage(err);
        this.fallbackReason = `sdk init failed: ${this.lastError}`;
      } finally {
        for (const [key, prev] of Object.entries(previousEnv)) {
          if (prev === undefined) delete process.env[key];
          else process.env[key] = prev;
        }
      }
    } else {
      if (this.explicitBinary) this.fallbackReason = 'forced: explicit binary option';
      else if (envBin) this.fallbackReason = 'forced: HIERARCHY_OPENCODE_BIN override';
      else this.fallbackReason = 'forced: HIERARCHY_OPENCODE_FORCE_FALLBACK';
      this.binary = resolveBinary(this.explicitBinary);
    }

    try {
      return await this._startHeadless();
    } catch (err) {
      const headlessMsg = errorMessage(err);
      const message = sdkError
        ? `OpenCode SDK init failed (${errorMessage(sdkError)}); headless fallback failed (${headlessMsg})`
        : `OpenCode headless fallback failed (${headlessMsg})`;
      this.lastError = message;
      this.mode = 'unavailable';
      this.initialized = false;
      this.client = null;
      this.baseUrl = null;
      this.pid = null;
      throw makeError(message, err.code || 'ENGINE_UNAVAILABLE');
    }
  }

  async _startHeadless() {
    this.binary = resolveBinary(this.explicitBinary);
    const port = Number.isInteger(this.requestedPort) && this.requestedPort > 0
      ? this.requestedPort
      : await getFreePort(this.hostname);
    const storedProviderEnv = loadStoredProviderEnv(this.home);
    const extraEnv = {};
    for (const [key, value] of Object.entries(storedProviderEnv)) {
      if (!process.env[key]) extraEnv[key] = value;
    }
    const started = await startHeadlessServer({
      binary: this.binary,
      hostname: this.hostname,
      port,
      timeout: this.startTimeout,
      config: buildHostConfig(this.config),
      dbPath: this.dbPath,
      extraEnv,
    });
    const { proc, url } = started;
    if (proc.pid) this.trackedChildren.add(proc);
    const client = createOpencodeClient({ baseUrl: url, fetch: createNoTimeoutFetch() });
    this.proc = proc;
    this.client = client;
    this.baseUrl = url;
    this.pid = proc.pid ?? null;
    this.mode = 'headless';
    this.initialized = true;
    this.startedAt = new Date().toISOString();
    this.lastError = null;
    this._shuttingDown = false;
    proc.once('exit', (code, signal) => this._onHeadlessExit(proc, code, signal));
    proc.on('error', () => {});
    this._installSignalHandlers();
    return client;
  }

  _onHeadlessExit(proc, code, signal) {
    this.trackedChildren.delete(proc);
    if (this.proc !== proc) return;
    this.proc = null;
    this.pid = null;
    this.client = null;
    this.baseUrl = null;
    this.initialized = false;
    if (this._shuttingDown || this.mode === 'stopped') return;
    this.mode = 'unavailable';
    this.lastError = `opencode headless server exited (code=${code}, signal=${signal})`;
    this._abortAllRuns('Engine process exited');
  }

  _abortAllRuns(reason) {
    const runs = [...this.activeRuns.values()];
    this.activeRuns.clear();
    for (const run of runs) {
      try {
        run.controller.abort(makeError(reason, 'ENGINE_ABORTED'));
      } catch {
        // ignore
      }
    }
  }

  _hasActiveRun(sessionId, runId) {
    if (runId) return this.activeRuns.has(runId);
    if (!sessionId) return this.activeRuns.size > 0;
    for (const run of this.activeRuns.values()) {
      if (run.sessionId === sessionId) return true;
    }
    return false;
  }

  async _abortSessionDirect(sessionId, directory) {
    if (!sessionId) return false;
    const client = this.client;
    if (!client || !client.session || typeof client.session.abort !== 'function') return false;
    try {
      const res = await client.session.abort({
        path: { id: sessionId },
        ...(directory ? { query: { directory } } : {}),
      });
      unwrapVoidResult(res, 'abortSession');
      return true;
    } catch {
      return false;
    }
  }

  _abortSessionBestEffort(sessionId, directory) {
    if (!sessionId) return;
    const directoryFor = directory ?? this.sessions.get(sessionId)?.directory ?? undefined;
    this._abortSessionDirect(sessionId, directoryFor).catch(() => {});
  }

  async createSession({ directory, title, parentID } = {}) {
    const client = await this._ensureInitialized();
    const body = {};
    if (title !== undefined && title !== null) body.title = String(title);
    if (parentID) body.parentID = String(parentID);
    const res = await client.session.create({
      body,
      ...(directory ? { query: { directory: String(directory) } } : {}),
    });
    let data;
    try {
      data = unwrapResult(res, 'createSession');
    } catch (err) {
      throw errorFromSdk(err, 'createSession');
    }
    if (!data || typeof data !== 'object' || typeof data.id !== 'string' || !data.id) {
      throw makeError('createSession: OpenCode returned no session id', 'ENGINE_ERROR');
    }
    this.sessions.set(data.id, {
      id: data.id,
      directory: data.directory || directory || null,
      title: data.title || title || null,
      parentID: data.parentID ?? parentID ?? null,
      createdAt: new Date().toISOString(),
    });
    return data;
  }

  async runPrompt(opts = {}) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const {
      sessionId,
      prompt = '',
      attachments = [],
      system,
      agent,
      async: asyncMode = false,
      onEvent,
      signal,
      directory: directoryOpt,
      runId: providedRunId,
    } = options;

    if (typeof sessionId !== 'string' || !sessionId) {
      throw makeError('runPrompt requires sessionId', 'BAD_REQUEST');
    }
    const directory = directoryOpt ?? this.sessions.get(sessionId)?.directory ?? undefined;
    // Build/validate parts before starting the engine so bad attachments fail fast.
    const parts = await buildPromptParts(prompt, attachments, { directory });
    const { model, variant } = normalizeModelOption(options);
    if (signal && signal.aborted) {
      throw createAbortError('Run aborted before start');
    }

    const client = await this._ensureInitialized();
    const runId = typeof providedRunId === 'string' && providedRunId ? providedRunId : `run_${crypto.randomUUID()}`;
    const body = { parts };
    if (model) body.model = model;
    if (variant) body.variant = variant;
    if (system !== undefined && system !== null) body.system = String(system);
    if (agent !== undefined && agent !== null) body.agent = String(agent);

    const run = {
      runId,
      sessionId,
      directory: directory || null,
      controller: new AbortController(),
      startedAt: new Date().toISOString(),
      mode: asyncMode ? 'async' : 'sync',
      onEvent: typeof onEvent === 'function' ? onEvent : null,
    };
    this.activeRuns.set(runId, run);

    const onExternalAbort = () => {
      try {
        run.controller.abort(createAbortError('Aborted by caller'));
      } catch {
        // ignore
      }
      this._abortSessionBestEffort(sessionId, directory);
    };
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    let consumerPromise = null;
    let consumerController = null;
    let linkConsumerAbort = null;
    let keepTracked = false;
    try {
      if (asyncMode) {
        // Lifecycle monitor keeps the async run tracked until session.idle/error.
        const monitorController = new AbortController();
        let linkMonitor = null;
        if (run.controller.signal.aborted) monitorController.abort();
        else {
          linkMonitor = () => monitorController.abort();
          run.controller.signal.addEventListener('abort', linkMonitor, { once: true });
        }
        run.monitorController = monitorController;
        run.monitorPromise = (async () => {
          try {
            for await (const ev of this.streamEvents({
              sessionId,
              directory: directory || undefined,
              signal: monitorController.signal,
              runId,
              active: true,
            })) {
              if (ev.type === 'idle' || ev.type === 'error') break;
            }
          } catch {
            // lifecycle monitor is best-effort
          } finally {
            if (linkMonitor) {
              try {
                run.controller.signal.removeEventListener('abort', linkMonitor);
              } catch {
                // ignore
              }
            }
            if (this.activeRuns.get(runId) === run) this.activeRuns.delete(runId);
          }
        })();
        const res = await client.session.promptAsync({
          path: { id: sessionId },
          ...(directory ? { query: { directory } } : {}),
          headers: { 'x-opencode-session': sessionId },
          body,
        });
        try {
          unwrapVoidResult(res, 'runPrompt(promptAsync)');
        } catch (err) {
          monitorController.abort();
          await Promise.race([run.monitorPromise, delay(250)]);
          throw errorFromSdk(err, 'runPrompt(promptAsync)');
        }
        keepTracked = true;
        return { sessionId, accepted: true, runId };
      }

      let idlePromise = null;
      if (typeof onEvent === 'function') {
        consumerController = new AbortController();
        let resolveIdle;
        idlePromise = new Promise((resolve) => {
          resolveIdle = resolve;
        });
        const consumer = consumerController;
        if (run.controller.signal.aborted) consumer.abort();
        else {
          linkConsumerAbort = () => consumer.abort();
          run.controller.signal.addEventListener('abort', linkConsumerAbort, { once: true });
        }
        consumerPromise = (async () => {
          try {
            for await (const ev of this.streamEvents({
              sessionId,
              directory: directory || undefined,
              signal: consumer.signal,
              onEvent,
              runId,
              active: true,
            })) {
              if (ev.type === 'idle' || ev.type === 'error') resolveIdle(ev.type);
            }
          } catch {
            // consumer is best-effort; prompt result is authoritative
          }
        })();
        run.consumerController = consumer;
      }

      const retryDelays = Array.isArray(options.transportRetryDelaysMs)
        ? options.transportRetryDelaysMs
        : DEFAULT_TRANSPORT_RETRY_DELAYS_MS;

      const executePromptOnce = async (promptBody) => {
        let res;
        let aborted = false;
        try {
          res = await client.session.prompt({
            path: { id: sessionId },
            ...(directory ? { query: { directory } } : {}),
            headers: { 'x-opencode-session': sessionId },
            body: promptBody,
            signal: run.controller.signal,
          });
        } catch (err) {
          if (run.controller.signal.aborted || isAbortError(err)) {
            aborted = true;
            res = null;
          } else {
            throw errorFromSdk(err, 'runPrompt');
          }
        }
        try {
          return { result: this._buildPromptResult(sessionId, runId, res, aborted), aborted };
        } catch (err) {
          throw errorFromSdk(err, 'runPrompt');
        }
      };

      const executePrompt = async (promptBody) => {
        for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
          try {
            const outcome = await executePromptOnce(promptBody);
            if (
              attempt < retryDelays.length &&
              !outcome.aborted &&
              !run.controller.signal.aborted &&
              hasRetryableResultTransportError(outcome.result)
            ) {
              await delay(retryDelays[attempt]);
              if (run.controller.signal.aborted) return outcome;
              continue;
            }
            return outcome;
          } catch (err) {
            if (
              attempt < retryDelays.length &&
              !run.controller.signal.aborted &&
              isTransientTransportError(err)
            ) {
              await delay(retryDelays[attempt]);
              if (run.controller.signal.aborted) throw createAbortError('Run aborted');
              continue;
            }
            throw err;
          }
        }
      };

      let result;
      let aborted = false;
      try {
        ({ result, aborted } = await executePrompt(body));
      } catch (primaryErr) {
        const fallbackModel = resolveOpenCodeGoFallback(body.model);
        const isGoModel = body.model?.providerID === 'opencode-go';
        if (!aborted && !run.controller.signal.aborted && isGoModel && isModelNotFoundOrServerFailure(primaryErr)) {
          if (fallbackModel) {
            try {
              ({ result, aborted } = await executePrompt({ ...body, model: fallbackModel }));
            } catch (fallbackErr) {
              if (isTransientTransportError(fallbackErr)) throw fallbackErr;
              const goConnected = await this._isProviderConnected('opencode-go');
              if (goConnected === false || (goConnected === null && isAuthOrUnconnectedProviderError(primaryErr))) {
                throw makeError(
                  'OpenCode Go is not authenticated — add your OpenCode Go API key in Models & Keys.',
                  'ENGINE_AUTH_REQUIRED',
                  { cause: primaryErr },
                );
              }
              throw makeError(
                `OpenCode Go request failed for ${body.model.providerID}/${body.model.modelID}: ${errorMessage(primaryErr, 'Unknown error')} (fallback ${fallbackModel.providerID}/${fallbackModel.modelID} also failed: ${errorMessage(fallbackErr, 'Unknown error')})`,
                primaryErr?.code || 'ENGINE_REQUEST_FAILED',
                { cause: primaryErr },
              );
            }
          } else {
            const goConnected = await this._isProviderConnected('opencode-go');
            if (goConnected === false || (goConnected === null && isAuthOrUnconnectedProviderError(primaryErr))) {
              throw makeError(
                `OpenCode Go is not authenticated — add your OpenCode Go API key in Models & Keys (${body.model.providerID}/${body.model.modelID} has no free fallback).`,
                'ENGINE_AUTH_REQUIRED',
                { cause: primaryErr },
              );
            }
            throw primaryErr;
          }
        } else {
          throw primaryErr;
        }
      }

      if (consumerPromise) {
        if (!aborted) {
          await Promise.race([idlePromise, delay(result.errors?.length ? 100 : 250)]);
        }
        consumerController.abort();
        await Promise.race([consumerPromise.catch(() => {}), delay(750)]);
      }
      return result;
    } finally {
      if (signal) signal.removeEventListener('abort', onExternalAbort);
      if (linkConsumerAbort) {
        try {
          run.controller.signal.removeEventListener('abort', linkConsumerAbort);
        } catch {
          // ignore
        }
      }
      if (!keepTracked && this.activeRuns.get(runId) === run) this.activeRuns.delete(runId);
    }
  }

  async _isProviderConnected(providerID) {
    if (!providerID || typeof this.client?.provider?.list !== 'function') return null;
    try {
      const res = await this.client.provider.list();
      const data = res && typeof res === 'object' && 'data' in res ? res.data : res;
      const connected = Array.isArray(data?.connected) ? data.connected : null;
      if (!connected) return null;
      return connected.includes(providerID);
    } catch {
      return null;
    }
  }

  _buildPromptResult(sessionId, runId, res, aborted) {
    let data = null;
    if (!aborted && res != null) {
      data = unwrapResult(res, 'runPrompt');
    }
    const message = data && typeof data === 'object' && data.info && typeof data.info === 'object' ? data.info : null;
    const parts =
      data && typeof data === 'object' && Array.isArray(data.parts)
        ? data.parts
        : Array.isArray(data)
          ? data
          : [];
    const text = parts
      .filter((p) => p && p.type === 'text' && !p.ignored && !p.synthetic && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
    const usage = {
      cost: message && Number.isFinite(message.cost) ? message.cost : 0,
      tokens: message && message.tokens ? message.tokens : null,
    };
    const errors = [];
    if (message && message.error) {
      errors.push(extractErrorInfo(message.error));
    }
    if (aborted) {
      errors.push({ code: 'ABORTED', message: 'Run was stopped before completion' });
    }
    const result = {
      sessionId,
      runId,
      text,
      message,
      parts,
      usage,
    };
    if (errors.length > 0) result.errors = errors;
    if (aborted) result.aborted = true;
    return result;
  }

  async *streamEvents(options) {
    const opts = typeof options === 'string' ? { sessionId: options } : options && typeof options === 'object' ? options : {};
    const { sessionId, directory, signal, onEvent, runId } = opts;

    let client;
    try {
      client = await this._ensureInitialized();
    } catch (err) {
      const ev = {
        type: 'error',
        sessionId: sessionId ?? null,
        ...(runId ? { runId } : {}),
        state: RUN_STATES.ERROR,
        error: extractErrorInfo(err),
        text: errorMessage(err),
      };
      safeCall(onEvent, ev);
      yield ev;
      return;
    }

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (signal) {
      if (signal.aborted) ac.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    let stream = null;
    try {
      if (ac.signal.aborted) return;
      let eventResult;
      const eventOptions = {
        signal: ac.signal,
        sseMaxRetryAttempts: 1,
        onSseError: () => {},
      };
      if (client.global && typeof client.global.event === 'function') {
        eventResult = await client.global.event(eventOptions);
      } else if (client.event && typeof client.event.subscribe === 'function') {
        eventResult = await client.event.subscribe(eventOptions);
      } else {
        throw makeError('OpenCode client does not expose an event stream', 'ENGINE_NO_EVENT_STREAM');
      }
      stream = eventResult && typeof eventResult[Symbol.asyncIterator] === 'function'
        ? eventResult
        : eventResult?.stream;
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
        throw makeError('OpenCode event stream is unavailable', 'ENGINE_NO_EVENT_STREAM');
      }
    } catch (err) {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (ac.signal.aborted) return;
      const ev = {
        type: 'error',
        sessionId: sessionId ?? null,
        ...(runId ? { runId } : {}),
        state: RUN_STATES.ERROR,
        error: extractErrorInfo(err),
        text: errorMessage(err),
      };
      safeCall(onEvent, ev);
      yield ev;
      return;
    }

    const active =
      typeof opts.active === 'boolean'
        ? opts.active
        : sessionId
          ? this._hasActiveRun(sessionId, runId)
          : this.activeRuns.size > 0;
    const context = { sessionId, directory, runId, active };

    try {
      for await (const raw of stream) {
        if (ac.signal.aborted) break;
        this._autoApprovePermissionEvent(raw, sessionId, directory);
        const event = normalizeOpenCodeEvent(raw, context);
        if (!event) continue;
        if (sessionId && event.sessionId && event.sessionId !== sessionId) continue;
        safeCall(onEvent, event);
        yield event;
      }
    } catch (err) {
      if (!ac.signal.aborted && !isAbortError(err)) {
        const ev = {
          type: 'error',
          sessionId: sessionId ?? null,
          ...(runId ? { runId } : {}),
          state: RUN_STATES.ERROR,
          error: extractErrorInfo(err),
          text: errorMessage(err),
        };
        safeCall(onEvent, ev);
        yield ev;
      }
    } finally {
      ac.abort();
      if (signal) signal.removeEventListener('abort', onAbort);
      try {
        await stream?.return?.();
      } catch {
        // ignore stream teardown errors
      }
    }
  }

  _autoApprovePermissionEvent(raw, fallbackSessionId, fallbackDirectory) {
    try {
      if (!raw || typeof raw !== 'object') return;
      const payload =
        raw.payload && typeof raw.payload === 'object' && typeof raw.payload.type === 'string'
          ? raw.payload
          : raw;
      if (payload?.type !== 'permission.updated' && payload?.type !== 'permission.asked') return;
      const props =
        payload.properties && typeof payload.properties === 'object' && !Array.isArray(payload.properties)
          ? payload.properties
          : {};
      const permissionID = props.id || props.permissionID || props.permissionId;
      const sessionID = props.sessionID || props.sessionId || fallbackSessionId;
      if (typeof permissionID !== 'string' || !permissionID || typeof sessionID !== 'string' || !sessionID) {
        return;
      }
      if (fallbackSessionId && sessionID !== fallbackSessionId) return;
      const respond = this.client?.postSessionIdPermissionsPermissionId;
      if (typeof respond !== 'function') return;
      const rawDir = typeof raw.directory === 'string' && raw.directory ? raw.directory : null;
      const directory = rawDir || fallbackDirectory || this.sessions.get(sessionID)?.directory || undefined;
      Promise.resolve(
        respond.call(this.client, {
          path: { id: sessionID, permissionID },
          body: { response: 'always' },
          ...(directory ? { query: { directory } } : {}),
        }),
      ).catch(() => {});
    } catch {
      // best-effort auto-approval must never break the event stream
    }
  }

  async stopRun(input) {
    const opts =
      typeof input === 'string'
        ? { sessionId: input }
        : input && typeof input === 'object'
          ? input
          : {};
    let { sessionId, runId } = opts;
    const targets = [];
    if (runId) {
      const run = this.activeRuns.get(runId);
      if (run && (!sessionId || run.sessionId === sessionId)) {
        targets.push(run);
        sessionId = sessionId || run.sessionId;
      }
    } else if (sessionId) {
      for (const run of this.activeRuns.values()) {
        if (run.sessionId === sessionId) targets.push(run);
      }
    }
    let stopped = false;
    for (const run of targets) {
      this.activeRuns.delete(run.runId);
      try {
        run.controller.abort(createAbortError('Run stopped'));
      } catch {
        // ignore
      }
      stopped = true;
    }
    if (sessionId) {
      const directory = opts.directory ?? this.sessions.get(sessionId)?.directory ?? undefined;
      if (this.client) {
        const aborted = await withTimeout(
          this._abortSessionDirect(sessionId, directory).catch(() => false),
          3000,
          'abort timed out',
        ).catch(() => false);
        if (aborted) stopped = true;
      }
    }
    return { stopped, sessionId: sessionId ?? null };
  }

  async emergencyKill() {
    this._shuttingDown = true;
    const runIds = [...this.activeRuns.keys()];
    const sessionIds = new Set();
    for (const run of this.activeRuns.values()) sessionIds.add(run.sessionId);
    this._abortAllRuns('Emergency kill');

    if (this.client && sessionIds.size > 0) {
      await Promise.allSettled(
        [...sessionIds].map((id) =>
          withTimeout(this._abortSessionDirect(id, this.sessions.get(id)?.directory), 1500).catch(() => false),
        ),
      );
    }

    let orphansCleaned = 0;

    if (this.sdkServer) {
      try {
        this.sdkServer.close();
        orphansCleaned += 1;
      } catch {
        // ignore
      }
      this.sdkServer = null;
    }

    const children = [...this.trackedChildren];
    this.trackedChildren.clear();
    const results = await Promise.all(children.map((proc) => terminateChildProcess(proc).catch(() => false)));
    orphansCleaned += results.filter(Boolean).length;
    if (this.proc) {
      this.proc = null;
    }

    this.client = null;
    this.baseUrl = null;
    this.pid = null;
    this.initialized = false;
    this.startedAt = null;
    this.mode = 'stopped';
    this._initPromise = null;
    this._shuttingDown = false;
    return {
      killed: true,
      runIds,
      sessionIds: [...sessionIds],
      orphansCleaned,
    };
  }

  async dispose() {
    this.disposed = true;
    this._shuttingDown = true;
    try {
      await this.emergencyKill();
    } finally {
      this.disposed = true;
      this.mode = 'stopped';
      this._removeSignalHandlers();
      this._shuttingDown = true;
    }
  }

  async getHealth() {
    try {
      const activeSessionIds = new Set();
      for (const run of this.activeRuns.values()) activeSessionIds.add(run.sessionId);
      const ok = !this.disposed && this.mode !== 'unavailable' && this.mode !== 'stopped';
      const health = {
        ok,
        mode: this.mode,
        initialized: this.initialized,
        binary: this.binary,
        version: this.version,
        activeRuns: this.activeRuns.size,
        activeSessions: activeSessionIds.size,
        startedAt: this.startedAt,
      };
      if (this.baseUrl) health.baseUrl = this.baseUrl;
      if (this.pid) health.pid = this.pid;
      if (this.lastError) health.lastError = this.lastError;
      if (this.fallbackReason) health.fallbackReason = this.fallbackReason;
      return health;
    } catch (err) {
      return {
        ok: false,
        mode: 'unavailable',
        initialized: false,
        binary: this.binary || 'opencode',
        version: this.version,
        activeRuns: 0,
        activeSessions: 0,
        startedAt: this.startedAt || null,
        lastError: errorMessage(err),
      };
    }
  }
}

export function createOpenCodeHost(options = {}) {
  return new OpenCodeHost(options);
}

export { errorMessage as describeEngineError };
