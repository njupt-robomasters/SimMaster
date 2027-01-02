import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export function waitForWebSocketOpen(ws, timeoutMs = 10000) {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
    return Promise.reject(new Error('WebSocket closed before opening'));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('WebSocket handshake failed before opening'));
    };
    const onClose = (event) => {
      cleanup();
      reject(new Error(`WebSocket closed before opening (${event?.code ?? 0}) ${event?.reason || ''}`.trim()));
    };
    const timer = setTimeout(() => {
      cleanup();
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`WebSocket open timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    ws.addEventListener('open', onOpen);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);
  });
}

export async function fetchEngineHealth(base, { expectedPid, expectedPort, timeoutMs = 8000 } = {}) {
  const response = await fetch(base + '/health', { signal: AbortSignal.timeout(timeoutMs) });
  assert.equal(response.status, 200, 'Engine /health HTTP ' + response.status);
  const health = await response.json();
  assert.equal(health.ok, true);
  assert.equal(health.protocolVersion, 1);
  if (expectedPid !== undefined) assert.equal(health.pid, expectedPid);
  if (expectedPort !== undefined) assert.equal(health.port, expectedPort);
  return health;
}

export async function createEngineSession(base, { requireUnregistered = false, timeoutMs = 8000 } = {}) {
  const response = await fetch(base + '/v1/session', {
    method: 'POST',
    headers: { 'X-SimMaster-Client': '1' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  assert.equal(response.status, 200, 'Engine /v1/session HTTP ' + response.status);
  const data = await response.json();
  assert.ok(/^[a-f0-9]{64}$/i.test(data.token), 'Invalid Engine session token');
  assert.equal(data.engineApiVersion, 2);
  if (requireUnregistered) {
    assert.equal(data.protocolRegistered, false, 'Headless tests must ignore desktop registration');
  }
  return data.token;
}

export async function connectEngineWs({
  endpoint,
  token,
  clientId,
  clientKind = 'browser',
  clientLabel = clientId,
  appVersion,
  protocolVersion = 1,
  openTimeoutMs = 6000,
  onMessage = null,
  sockets = null,
}) {
  assert.equal(typeof endpoint, 'string', 'connectEngineWs requires an endpoint URL string');
  assert.ok(typeof token === 'string' && token.length > 0, 'connectEngineWs requires a non-empty session token');
  const ws = new WebSocket(endpoint.replace(/^http:/, 'ws:') + '/ws', ['simmaster', 'auth.' + token]);
  sockets?.add(ws);
  const inbox = [];
  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    const msg = JSON.parse(event.data);
    inbox.push(msg);
    onMessage?.(msg);
  });
  await waitForWebSocketOpen(ws, openTimeoutMs);
  assert.equal(ws.protocol, 'simmaster');

  const take = async (predicate, label, timeout = 8000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const index = inbox.findIndex(predicate);
      if (index !== -1) return inbox.splice(index, 1)[0];
      if (ws.readyState !== WebSocket.OPEN) throw Error('Closed while waiting for ' + label);
      await delay(10);
    }
    throw Error('Timeout waiting for ' + label + ': ' + inbox.slice(-8).map((m) => m.type).join(' '));
  };

  let sequence = 0;
  const send = (type, payload = {}, id) => ws.send(JSON.stringify({ type, payload, id }));
  const call = async (type, payload, response, timeout) => {
    const id = String(++sequence);
    send(type, payload, id);
    const reply = await take((m) => m.id === id, type, timeout);
    assert.equal(reply.type, response, type + ' returned ' + (reply.payload?.message ?? reply.type));
    return reply.payload;
  };

  const hello = { token, clientId, clientKind, clientLabel, protocolVersion, appVersion };
  return { ws, inbox, take, send, call, hello };
}
