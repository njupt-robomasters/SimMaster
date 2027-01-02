import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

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
  const ws = new WebSocket(endpoint.replace(/^http:/, 'ws:') + '/ws', ['simmaster', 'auth.' + token]);
  sockets?.add(ws);
  const inbox = [];
  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    const msg = JSON.parse(event.data);
    inbox.push(msg);
    onMessage?.(msg);
  });
  await once(ws, 'open', { signal: AbortSignal.timeout(openTimeoutMs) });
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
