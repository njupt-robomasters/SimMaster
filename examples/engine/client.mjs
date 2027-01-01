// A standalone loopback client. Never send the session token or render ticket in a URL.
import { once } from 'node:events';

export async function session(port, pid) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid loopback port');
  async function request(path, init) {
    const response = await fetch('http://127.0.0.1:' + port + path, {
      ...init, redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error(path + ' HTTP ' + response.status);
    try { return await response.json(); }
    catch { throw Error('Invalid JSON from ' + path); }
  }

  const health = await request('/health');
  if (!health.ok || health.protocolVersion !== 1 || health.pid !== pid || health.port !== port)
    throw Error('Unexpected engine instance');
  const { token, engineApiVersion } = await request('/v1/session', {
    method: 'POST', headers: { 'X-SimMaster-Client': '1' },
  });
  if (engineApiVersion !== 2 || !/^[0-9a-f]{64}$/i.test(token)) throw Error('Unexpected session response');
  return { port, token };
}

export async function socket(port, path, protocols) {
  let ws;
  try {
    ws = new WebSocket('ws://127.0.0.1:' + port + path, protocols);
    ws.binaryType = 'arraybuffer';
    await once(ws, 'open', { signal: AbortSignal.timeout(8000) });
    if (ws.protocol !== protocols[0]) throw Error('Unexpected WebSocket subprotocol');
    return ws;
  } catch {
    ws?.close();
    throw Error('Could not open ' + path);
  }
}

// One outstanding request per socket. Install the listener before sending, even for broadcasts.
export function receive(ws, label, send, inspect, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const stop = new AbortController();
    const options = { signal: stop.signal };
    const timer = setTimeout(() => finish(Error('Timeout waiting for ' + label)), timeout);
    function finish(error, value) {
      clearTimeout(timer);
      stop.abort();
      if (error) reject(error);
      else resolve(value);
    }
    ws.addEventListener('close', () => finish(Error('Socket closed during ' + label)), options);
    ws.addEventListener('error', () => finish(Error('Socket error during ' + label)), options);
    ws.addEventListener('message', ({ data }) => {
      try {
        let msg;
        try { msg = typeof data === 'string' ? JSON.parse(data) : Buffer.from(data); }
        catch { throw Error('Invalid message during ' + label); }
        if (msg.type === 'control.rejected' || msg.type === 'engine.error') {
          const code = msg.payload?.code;
          throw Error(label + ': ' + (/^[A-Z_]{2,48}$/.test(code) ? code : msg.type));
        }
        if (msg.method === 'session.error' || msg.error) throw Error('Render failed, see the engine log');
        const result = inspect(msg);
        if (result !== undefined) finish(null, result);
      } catch (error) {
        finish(error);
      }
    }, options);
    try {
      if (ws.readyState !== WebSocket.OPEN) throw Error('Socket closed before ' + label);
      send();
    } catch (error) {
      finish(error);
    }
  });
}

export async function connect({ port, token }, clientId, controller = true) {
  const ws = await socket(port, '/ws', ['simmaster', 'auth.' + token]);
  const send = (type, payload, id) => ws.send(JSON.stringify({ type, payload, id }));
  let sequence = 0;
  function call(type, payload, expected, timeout) {
    const id = String(++sequence);
    return receive(ws, type, () => send(type, payload, id), msg => {
      if (msg.id !== id) return;
      if (msg.type !== expected) throw Error('Unexpected reply to ' + type);
      return msg.payload;
    }, timeout);
  }
  try {
    const welcome = await call('engine.hello', {
      token, clientId, clientKind: 'browser', clientLabel: clientId, protocolVersion: 1,
      appVersion: 'node-example-' + process.versions.node,
    }, 'engine.welcome');
    if (welcome.hostMode !== 'standalone' || welcome.engineApiVersion !== 2 || welcome.protocolVersion !== 1)
      throw Error('Expected standalone Engine API v2 and wire protocol v1');
    if (welcome.lease?.isSelfActiveController !== controller) throw Error('Unexpected control lease');
    return { ws, port, welcome, send, call };
  } catch (error) {
    ws.close();
    throw error;
  }
}
