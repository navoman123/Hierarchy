/**
 * Minimal zero-dependency HTTP router for the Hierarchy v4 Frame server.
 * Pattern routes, JSON body parsing with limits, static frame assets and
 * structured error responses matching server/contracts.js.
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES } from './contracts.js';

const DEFAULT_WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');
const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;
const DEFAULT_LARGE_BODY_LIMIT = 50 * 1024 * 1024;

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
});

export class HttpError extends Error {
  constructor(statusCode, code, message, details) {
    super(message || 'Request failed');
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code || ERROR_CODES.INTERNAL;
    if (details !== undefined) this.details = details;
  }
}

export function jsonResponse(status, body, headers = {}) {
  return { __httpResponse: true, status, body, headers };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function parseHostHeader(rawHost) {
  if (typeof rawHost !== 'string') return { hostname: '', port: '' };
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return { hostname: '', port: '' };
  try {
    const parsed = new URL(`http://${trimmed}`);
    return {
      hostname: parsed.hostname.toLowerCase(),
      port: parsed.port || '',
    };
  } catch {
    return { hostname: null, port: '' };
  }
}

export function isLoopbackHostHeader(rawHost) {
  if (rawHost === undefined || rawHost === null || String(rawHost).trim() === '') return true;
  const { hostname } = parseHostHeader(String(rawHost));
  if (!hostname) return false;
  return LOOPBACK_HOSTS.has(hostname);
}

export function isAllowedLoopbackOrigin(rawOrigin, rawHost) {
  if (typeof rawOrigin !== 'string') return false;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const originHost = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(originHost)) return false;
  if (rawHost) {
    const reqHost = parseHostHeader(String(rawHost));
    if (reqHost.port && parsed.port && reqHost.port !== parsed.port) return false;
    if (reqHost.port && !parsed.port) return false;
  }
  return true;
}

function isJsonContentType(rawContentType) {
  if (rawContentType === undefined || rawContentType === null || String(rawContentType).trim() === '') {
    return true;
  }
  const mediaType = String(rawContentType).split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
});

export function sendJson(res, status, payload, { head = false, headers = {} } = {}) {
  if (!res || res.writableEnded) return;
  let bodyText;
  try {
    bodyText = JSON.stringify(payload === undefined ? null : payload);
  } catch {
    bodyText = JSON.stringify({ ok: false, error: { code: ERROR_CODES.INTERNAL, message: 'Response serialization failed' } });
    status = 500;
  }
  const buffer = Buffer.from(bodyText, 'utf8');
  const outHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buffer.length),
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...headers,
  };
  try {
    res.writeHead(status, outHeaders);
    if (head) res.end();
    else res.end(buffer);
  } catch {
    try {
      res.end();
    } catch {
      // ignore
    }
  }
}

export function sendPlain(res, status, text, { head = false, headers = {} } = {}) {
  if (!res || res.writableEnded) return;
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  try {
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(buffer.length),
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...headers,
    });
    if (head) res.end();
    else res.end(buffer);
  } catch {
    try {
      res.end();
    } catch {
      // ignore
    }
  }
}

export function readJsonBody(req, { limit = DEFAULT_BODY_LIMIT } = {}) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > limit) {
      try {
        req.resume();
      } catch {
        // ignore
      }
      reject(new HttpError(413, ERROR_CODES.BAD_REQUEST, 'Request body too large'));
      return;
    }
    let settled = false;
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        finish(reject, new HttpError(413, ERROR_CODES.BAD_REQUEST, 'Request body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      if (tooLarge) {
        finish(reject, new HttpError(413, ERROR_CODES.BAD_REQUEST, 'Request body too large'));
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        finish(resolve, {});
        return;
      }
      try {
        finish(resolve, JSON.parse(text));
      } catch {
        finish(reject, new HttpError(400, ERROR_CODES.BAD_REQUEST, 'Invalid JSON body'));
      }
    });
    req.on('error', (error) => {
      finish(reject, new HttpError(400, ERROR_CODES.BAD_REQUEST, `Could not read request body: ${error?.message || error}`));
    });
    req.on('aborted', () => {
      finish(reject, new HttpError(400, ERROR_CODES.BAD_REQUEST, 'Request aborted'));
    });
  });
}

function splitPath(pathname) {
  return String(pathname || '/')
    .split('/')
    .filter((segment) => segment.length > 0);
}

function matchPattern(patternSegments, pathSegments) {
  if (patternSegments.length !== pathSegments.length) return null;
  const params = {};
  for (let i = 0; i < patternSegments.length; i += 1) {
    const patternPart = patternSegments[i];
    const pathPart = pathSegments[i];
    if (patternPart.startsWith(':')) {
      const key = patternPart.slice(1);
      try {
        params[key] = decodeURIComponent(pathPart);
      } catch {
        params[key] = pathPart;
      }
    } else if (patternPart !== pathPart) {
      return null;
    }
  }
  return params;
}

export function mapErrorToHttp(error) {
  if (error instanceof HttpError) {
    return {
      status: error.statusCode,
      code: error.code || ERROR_CODES.INTERNAL,
      message: error.message,
      details: error.details,
      unexpected: false,
    };
  }
  const code = typeof error?.code === 'string' ? error.code : '';
  let status = Number(error?.statusCode || error?.status);
  if (!Number.isFinite(status) || status < 400 || status > 599) status = undefined;
  const message = error?.message ? String(error.message) : 'Internal server error';

  if (code === ERROR_CODES.BAD_REQUEST) {
    return { status: status ?? 400, code: ERROR_CODES.BAD_REQUEST, message, details: error?.details, unexpected: false };
  }
  if (code === ERROR_CODES.NOT_FOUND || code === 'ENOENT') {
    return { status: status ?? 404, code: ERROR_CODES.NOT_FOUND, message, details: error?.details, unexpected: false };
  }
  if (code === ERROR_CODES.CONFLICT) {
    return { status: status ?? 409, code: ERROR_CODES.CONFLICT, message, details: error?.details, unexpected: false };
  }
  if (code === ERROR_CODES.QUOTA_GUARD || error?.name === 'QuotaGuardError') {
    return {
      status: status ?? (code === ERROR_CODES.QUOTA_GUARD ? 429 : 400),
      code: ERROR_CODES.QUOTA_GUARD,
      message,
      details: error?.details,
      unexpected: false,
    };
  }
  if (code === ERROR_CODES.NO_ACTIVE_PROJECT) {
    return { status: status ?? 404, code: ERROR_CODES.NO_ACTIVE_PROJECT, message, details: error?.details, unexpected: false };
  }
  if (code === ERROR_CODES.ENGINE_ERROR && status) {
    return { status, code: ERROR_CODES.ENGINE_ERROR, message, details: error?.details, unexpected: false };
  }
  if (status && status < 500) {
    return {
      status,
      code: code || ERROR_CODES.BAD_REQUEST,
      message,
      details: error?.details,
      unexpected: false,
    };
  }
  // Unexpected errors never leak stacks or internal details to clients.
  return { status: 500, code: ERROR_CODES.INTERNAL, message: 'Internal server error', unexpected: true };
}

export class HttpRouter {
  constructor({
    webRoot = DEFAULT_WEB_ROOT,
    bodyLimit = DEFAULT_BODY_LIMIT,
    largeBodyLimit = DEFAULT_LARGE_BODY_LIMIT,
    largeBodyPaths = ['/api/v1/chat/message'],
    context = {},
  } = {}) {
    this.webRoot = path.resolve(webRoot);
    this.bodyLimit = Number.isFinite(bodyLimit) && bodyLimit > 0 ? bodyLimit : DEFAULT_BODY_LIMIT;
    this.largeBodyLimit = Number.isFinite(largeBodyLimit) && largeBodyLimit > 0 ? largeBodyLimit : DEFAULT_LARGE_BODY_LIMIT;
    this.largeBodyPaths = new Set(Array.isArray(largeBodyPaths) ? largeBodyPaths : []);
    this.context = context && typeof context === 'object' ? context : {};
    this.routes = [];
  }

  add(method, pattern, handler, options = {}) {
    this.routes.push({
      method: String(method).toUpperCase(),
      pattern,
      segments: splitPath(pattern),
      handler,
      options,
    });
    return this;
  }

  get(pattern, handler, options) {
    return this.add('GET', pattern, handler, options);
  }

  post(pattern, handler, options) {
    return this.add('POST', pattern, handler, options);
  }

  put(pattern, handler, options) {
    return this.add('PUT', pattern, handler, options);
  }

  delete(pattern, handler, options) {
    return this.add('DELETE', pattern, handler, options);
  }

  _limitFor(pathname) {
    for (const largePath of this.largeBodyPaths) {
      if (pathname === largePath) return this.largeBodyLimit;
    }
    return this.bodyLimit;
  }

  async _serveStatic(req, res, pathname, { head = false } = {}) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendPlain(res, 400, 'Bad request', { head });
      return;
    }
    if (decoded.includes('\0') || decoded.includes('\\')) {
      sendPlain(res, 400, 'Bad request', { head });
      return;
    }
    const segments = decoded.split('/').filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      sendPlain(res, 400, 'Bad request', { head });
      return;
    }

    let relPath = null;
    if (segments.length === 0 || (segments.length === 1 && segments[0] === 'index.html')) {
      relPath = 'index.html';
    } else if (segments.length === 1 && segments[0] === 'app.js') {
      relPath = 'app.js';
    } else if (segments.length >= 2 && (segments[0] === 'styles' || segments[0] === 'components')) {
      relPath = segments.join('/');
    }
    if (!relPath) {
      sendPlain(res, 404, 'Not found', { head });
      return;
    }

    const filePath = path.resolve(this.webRoot, ...relPath.split('/'));
    const rootWithSep = this.webRoot.endsWith(path.sep) ? this.webRoot : `${this.webRoot}${path.sep}`;
    if (filePath !== this.webRoot && !filePath.startsWith(rootWithSep)) {
      sendPlain(res, 400, 'Bad request', { head });
      return;
    }

    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        sendPlain(res, 404, 'Not found', { head });
      } else {
        sendPlain(res, 500, 'Internal server error', { head });
      }
      return;
    }
    if (!stat.isFile()) {
      sendPlain(res, 404, 'Not found', { head });
      return;
    }
    let content;
    try {
      content = await fs.readFile(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT') sendPlain(res, 404, 'Not found', { head });
      else sendPlain(res, 500, 'Internal server error', { head });
      return;
    }
    const mime = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    if (res.writableEnded) return;
    try {
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': String(content.length),
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        ...SECURITY_HEADERS,
      });
      if (head) res.end();
      else res.end(content);
    } catch {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }

  async handle(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { ok: false, error: { code: ERROR_CODES.BAD_REQUEST, message: 'Invalid request URL' } });
      return;
    }
    const pathname = url.pathname;
    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    const head = method === 'HEAD';
    const lookupMethod = head ? 'GET' : method;

    try {
      const hostHeader = req.headers?.host;
      if (!isLoopbackHostHeader(hostHeader)) {
        const msg = 'Forbidden: non-loopback Host header rejected.';
        if (isApi) sendJson(res, 403, { ok: false, error: { code: ERROR_CODES.BAD_REQUEST, message: msg } }, { head });
        else sendPlain(res, 403, msg, { head });
        return;
      }

      const originHeader = req.headers?.origin;
      if (originHeader !== undefined && !isAllowedLoopbackOrigin(String(originHeader), hostHeader)) {
        const msg = 'Forbidden: cross-origin request rejected.';
        if (isApi) sendJson(res, 403, { ok: false, error: { code: ERROR_CODES.BAD_REQUEST, message: msg } }, { head });
        else sendPlain(res, 403, msg, { head });
        return;
      }

      const secFetchSite = typeof req.headers?.['sec-fetch-site'] === 'string'
        ? req.headers['sec-fetch-site'].trim().toLowerCase()
        : '';
      const isMutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      if (secFetchSite && (isApi || isMutating)) {
        if (secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
          const msg = 'Forbidden: cross-site browser request rejected.';
          if (isApi) sendJson(res, 403, { ok: false, error: { code: ERROR_CODES.BAD_REQUEST, message: msg } }, { head });
          else sendPlain(res, 403, msg, { head });
          return;
        }
      }

      if (isMutating && isApi) {
        const refererHeader = req.headers?.referer;
        if (originHeader === undefined && refererHeader !== undefined) {
          if (!isAllowedLoopbackOrigin(String(refererHeader), hostHeader)) {
            sendJson(res, 403, { ok: false, error: { code: ERROR_CODES.BAD_REQUEST, message: 'Forbidden: cross-origin referer rejected.' } }, { head });
            return;
          }
        }
        if (!isJsonContentType(req.headers?.['content-type'])) {
          sendJson(res, 415, { ok: false, error: { code: ERROR_CODES.BAD_REQUEST, message: 'Unsupported Content-Type: application/json required.' } }, { head });
          return;
        }
      }

      if (method === 'OPTIONS') {
        try {
          const optHeaders = {
            ...SECURITY_HEADERS,
            'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Cache-Control': 'no-store',
            Vary: 'Origin',
          };
          if (originHeader && isAllowedLoopbackOrigin(String(originHeader), hostHeader)) {
            optHeaders['Access-Control-Allow-Origin'] = String(originHeader);
          }
          res.writeHead(204, optHeaders);
        } catch {
          // ignore
        }
        res.end();
        return;
      }

      if (!isApi) {
        if (method === 'GET' || head) {
          await this._serveStatic(req, res, pathname, { head });
          return;
        }
        sendPlain(res, 404, 'Not found', { head });
        return;
      }

      const pathSegments = splitPath(pathname);
      let matched = null;
      for (const route of this.routes) {
        if (route.method !== lookupMethod) continue;
        const params = matchPattern(route.segments, pathSegments);
        if (params) {
          matched = { route, params };
          break;
        }
      }
      if (!matched) {
        sendJson(res, 404, { ok: false, error: { code: ERROR_CODES.NOT_FOUND, message: 'Not found' } }, { head });
        return;
      }

      const query = {};
      for (const [key, value] of url.searchParams.entries()) query[key] = value;

      let body = {};
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        const limit = this._limitFor(pathname);
        body = await readJsonBody(req, { limit });
      }

      const response = await matched.route.handler({
        req,
        res,
        url,
        method,
        head,
        params: matched.params,
        query,
        body,
        context: this.context,
        route: matched.route,
      });

      if (res.writableEnded || res.headersSent) return;
      if (response && response.__httpResponse) {
        sendJson(res, response.status, response.body, { head, headers: response.headers || {} });
        return;
      }
      if (response === undefined) {
        res.writeHead(204, { 'X-Content-Type-Options': 'nosniff' });
        res.end();
        return;
      }
      sendJson(res, 200, response, { head });
    } catch (error) {
      if (res.writableEnded || res.headersSent) {
        try {
          res.end();
        } catch {
          // ignore
        }
        return;
      }
      const mapped = mapErrorToHttp(error);
      if (mapped.unexpected) {
        try {
          console.error('[hierarchy] request error:', error?.message || error);
        } catch {
          // ignore
        }
      }
      const payload = {
        ok: false,
        error: {
          code: mapped.code,
          message: mapped.message,
          ...(mapped.details !== undefined ? { details: mapped.details } : {}),
        },
      };
      if (isApi) sendJson(res, mapped.status, payload, { head });
      else sendPlain(res, mapped.status, mapped.message, { head });
    }
  }

  createServer() {
    return http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        try {
          if (!res.headersSent) {
            sendJson(res, 500, { ok: false, error: { code: ERROR_CODES.INTERNAL, message: 'Internal server error' } });
          } else {
            res.end();
          }
        } catch {
          // ignore
        }
        try {
          console.error('[hierarchy] unhandled request error:', error?.message || error);
        } catch {
          // ignore
        }
      });
    });
  }
}

export function createHttpRouter(options = {}) {
  return new HttpRouter(options);
}

export { DEFAULT_WEB_ROOT };
