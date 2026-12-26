/**
 * SSE hub: manages `/api/v1/events` clients and broadcasts contract envelopes.
 * One monotonic sequence counter per hub; writes are best-effort and never throw.
 */

import {
  SSE_EVENTS,
  createSseEnvelope,
  formatSseFrame,
} from './contracts.js';

function nowIso(now) {
  try {
    const value = typeof now === 'function' ? now() : new Date();
    if (value instanceof Date) return value.toISOString();
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  } catch {
    return new Date().toISOString();
  }
}

export class SseHub {
  constructor({ heartbeatMs = 15000, now = () => new Date() } = {}) {
    const ms = Number(heartbeatMs);
    this.heartbeatMs = Number.isFinite(ms) && ms >= 0 ? ms : 15000;
    this.now = typeof now === 'function' ? now : () => new Date();
    this._clients = new Set();
    this._seq = 0;
    this._closed = false;
    this._heartbeatTimer = null;
    if (this.heartbeatMs > 0) {
      this._heartbeatTimer = setInterval(() => {
        this.broadcast(SSE_EVENTS.HEARTBEAT, { ts: nowIso(this.now) });
      }, this.heartbeatMs);
      if (typeof this._heartbeatTimer.unref === 'function') this._heartbeatTimer.unref();
    }
  }

  get clientCount() {
    return this._clients.size;
  }

  _nextEnvelope(type, data, { runId = null, meta = {} } = {}) {
    this._seq += 1;
    const metaObj = meta && typeof meta === 'object' ? meta : {};
    const effectiveRunId = runId ?? metaObj.runId ?? null;
    return createSseEnvelope(type, data ?? {}, {
      ...metaObj,
      seq: this._seq,
      ts: metaObj.ts ?? nowIso(this.now),
      ...(effectiveRunId !== null && effectiveRunId !== undefined ? { runId: effectiveRunId } : { runId: null }),
    });
  }

  _removeClient(client) {
    if (!client) return;
    this._clients.delete(client);
  }

  _write(client, envelope) {
    if (!client || !client.res) return false;
    const { res } = client;
    if (res.writableEnded || res.destroyed) {
      this._removeClient(client);
      return false;
    }
    try {
      res.write(formatSseFrame(envelope));
      return true;
    } catch {
      this._removeClient(client);
      try {
        res.end();
      } catch {
        // ignore
      }
      return false;
    }
  }

  addClient(req, res, { runId = null } = {}) {
    const filterRunId = typeof runId === 'string' && runId.trim() ? runId.trim() : null;
    try {
      if (req?.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);
    } catch {
      // ignore socket tuning failures
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    if (typeof res.flushHeaders === 'function') {
      try {
        res.flushHeaders();
      } catch {
        // ignore
      }
    }

    const client = {
      id: `sse_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`,
      req: req ?? null,
      res,
      runId: filterRunId,
      connectedAt: nowIso(this.now),
    };
    this._clients.add(client);
    this._closed = false;

    const cleanup = () => this._removeClient(client);
    if (req && typeof req.on === 'function') {
      req.on('close', cleanup);
      req.on('error', cleanup);
      req.on('aborted', cleanup);
    }
    if (res && typeof res.on === 'function') {
      res.on('close', cleanup);
      res.on('error', cleanup);
      res.on('finish', cleanup);
    }

    const hello = this._nextEnvelope(SSE_EVENTS.HELLO, { message: 'connected' }, { runId: null });
    this._write(client, hello);
    return client;
  }

  _matches(client, envelope) {
    if (!client) return false;
    if (!client.runId) return true;
    if (envelope.type === SSE_EVENTS.HELLO || envelope.type === SSE_EVENTS.HEARTBEAT) return true;
    return envelope.runId === client.runId;
  }

  send(client, type, data = {}, options = {}) {
    const envelope = this._nextEnvelope(type, data, options);
    if (client && client.res) {
      if (this._matches(client, envelope)) this._write(client, envelope);
      return envelope;
    }
    this._deliver(envelope);
    return envelope;
  }

  broadcast(type, data = {}, { runId = null, meta = {} } = {}) {
    let envelope;
    try {
      envelope = this._nextEnvelope(type, data, { runId, meta });
    } catch {
      return null;
    }
    this._deliver(envelope);
    return envelope;
  }

  _deliver(envelope) {
    for (const client of [...this._clients]) {
      if (!this._matches(client, envelope)) continue;
      this._write(client, envelope);
    }
  }

  close() {
    this._closed = true;
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    for (const client of [...this._clients]) {
      this._removeClient(client);
      try {
        if (client.res && !client.res.writableEnded) client.res.end();
      } catch {
        // ignore
      }
    }
    this._clients.clear();
  }
}

export function createSseHub(options = {}) {
  return new SseHub(options);
}
