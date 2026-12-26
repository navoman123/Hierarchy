import { SSE_EVENTS } from '/components/state.js';

function slot(name) {
  return document.querySelector(`[data-slot="${name}"]`);
}

function updateConnectionSlot(ctx, nextState) {
  if (typeof ctx?.onState === 'function') {
    ctx.onState(nextState);
  }
  if (typeof ctx?.setConnectionState === 'function') {
    ctx.setConnectionState(nextState);
    return;
  }
  const el = slot('connection-state');
  if (!el) return;
  const labels = {
    connecting: 'Connecting to Hierarchy',
    connected: 'Live event stream connected',
    reconnecting: 'Reconnecting to Hierarchy…',
    closed: 'Event stream disconnected',
  };
  el.dataset.state = nextState;
  const label = labels[nextState] || String(nextState);
  el.title = label;
  el.setAttribute('aria-label', label);
}

export function initSSE(ctx) {
  if (typeof EventSource === 'undefined') {
    updateConnectionSlot(ctx, 'closed');
    return { close() {} };
  }
  updateConnectionSlot(ctx, 'connecting');

  let source = null;
  let reconnectTimer = null;
  let closed = false;

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed) connect();
    }, 2000);
  };

  const handle = (type) => (event) => {
    if (closed) return;
    let envelope = {};
    try {
      envelope = event && event.data ? JSON.parse(event.data) : {};
    } catch {
      return;
    }

    if (type === 'hello' || type === 'heartbeat') {
      updateConnectionSlot(ctx, 'connected');
    }

    if (typeof ctx?.onEvent === 'function') {
      ctx.onEvent({ ...envelope, type: envelope.type || type });
    }
  };

  function connect() {
    if (closed) return;
    try {
      source = new EventSource('/api/v1/events');
    } catch {
      updateConnectionSlot(ctx, 'closed');
      scheduleReconnect();
      return;
    }
    for (const type of SSE_EVENTS) {
      source.addEventListener(type, handle(type));
    }
    source.onopen = () => updateConnectionSlot(ctx, 'connected');
    source.onerror = () => {
      if (closed) return;
      if (source && source.readyState === EventSource.CLOSED) {
        updateConnectionSlot(ctx, 'closed');
        scheduleReconnect();
      } else {
        updateConnectionSlot(ctx, 'reconnecting');
      }
    };
  }

  connect();
  return {
    close() {
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      source?.close();
      source = null;
    },
  };
}
