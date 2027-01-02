import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';

/**
 * Persistent OpenOCD FastTcl client.
 * Applies timeouts ONLY while a command is in-flight so long idle periods during
 * GDB stepping/breakpoints never prematurely kill the Tcl socket.
 */
export async function connectOpenOcdTcl(port, { connectTimeoutMs = 15000, commandTimeoutMs = 15000 } = {}) {
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid OpenOCD Tcl port: ' + port);
  const socket = net.createConnection({ host: '127.0.0.1', port });
  socket.setNoDelay(true);
  socket.setEncoding('utf8');

  let pending = null;
  let response = '';

  const failPending = (err) => {
    if (!pending) return;
    const current = pending;
    pending = null;
    clearTimeout(current.timer);
    current.reject(err);
  };

  socket.on('error', (err) => failPending(err));
  socket.on('close', () => failPending(new Error('OpenOCD closed the Tcl socket')));
  socket.on('data', (data) => {
    response += data;
    let end;
    while ((end = response.indexOf('\x1a')) !== -1) {
      const text = response.slice(0, end).trim();
      response = response.slice(end + 1);
      if (!pending) continue;
      const current = pending;
      pending = null;
      clearTimeout(current.timer);
      if (/^(EP_ERR:|Error:)/.test(text)) current.reject(new Error(text));
      else current.resolve(text);
    }
  });

  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(connectTimeoutMs) });
  } catch (err) {
    socket.destroy();
    throw err;
  }

  function command(script, timeoutMs = commandTimeoutMs) {
    assert.ok(!pending && !socket.destroyed, 'OpenOCD Tcl socket busy or closed');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const timeoutErr = new Error('OpenOCD Tcl command timed out after ' + timeoutMs + ' ms');
        failPending(timeoutErr);
        socket.destroy(timeoutErr);
      }, timeoutMs);
      pending = { resolve, reject, timer };
      socket.write(script + '\x1a');
    });
  }

  async function scatter(regions, timeoutMs = commandTimeoutMs) {
    // Match EmberProbe's no-echo form so tests exercise the fast path.
    const text = await command(
      'set _ep_rc [catch {emberprobe_read_scatter ' + regions +
      '} _ep_msg]; if {$_ep_rc} {set _ep_out "EP_ERR:${_ep_msg}"} else {set _ep_out "EP_OK:${_ep_msg}"}; return -code exit $_ep_out',
      timeoutMs,
    );
    assert.ok(text.startsWith('EP_OK:'), text);
    return text.slice(6);
  }

  function close() {
    failPending(new Error('OpenOCD Tcl client closed'));
    socket.destroy();
  }

  return { command, scatter, close };
}

export async function queryOpenOcdTcl(port, script, timeoutMs = 5000) {
  const client = await connectOpenOcdTcl(port, { connectTimeoutMs: timeoutMs, commandTimeoutMs: timeoutMs });
  try {
    return await client.command(script, timeoutMs);
  } finally {
    client.close();
  }
}
