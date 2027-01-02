'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: flush } = require('node:timers/promises');
const { createRoomExitGate } = require('../src/room-exit.cjs');

function setup(leaveTimeoutMs) {
  const ipcMain = new EventEmitter();
  const sent = [];
  const logs = [];
  const webContents = {
    mainFrame: {},
    isCrashed: () => false,
    send: (channel, message) => {
      assert.equal(channel, 'simmaster:room-exit-request');
      sent.push(message);
    },
  };
  const win = { isDestroyed: () => false, webContents };
  const gate = createRoomExitGate({
    getWindow: () => win, ipcMain, log: (...args) => logs.push(args), leaveTimeoutMs,
  });
  const source = { sender: webContents, senderFrame: webContents.mainFrame };
  const event = { prevented: 0, preventDefault() { this.prevented++; } };
  return {
    event, sent, logs, gate,
    active: (flag, from = source) => ipcMain.emit('simmaster:room-active', from, flag),
    reply: (id, stage, from = source) => ipcMain.emit('simmaster:room-exit-reply', from, id, stage),
    subframe: { ...source, senderFrame: {} },
  };
}

test('the desktop shell only intercepts active rooms and only accepts main-frame presence', () => {
  const { gate, event, active, subframe } = setup();
  active(true, subframe);
  assert.equal(gate.intercept(event, 'close'), false);
  active(true);
  active(false);
  assert.equal(gate.intercept(event, 'quit'), false);
  assert.equal(event.prevented, 0);
});

test('close and before-quit share one prompt, cancellation leaves cleanup untouched', async () => {
  const { gate, event, active, sent, reply } = setup();
  let resumed = 0;
  active(true);
  for (const reason of ['close', 'quit', 'close']) {
    assert.equal(gate.intercept(event, reason, () => resumed++), true);
  }
  assert.equal(event.prevented, 3);
  assert.deepEqual(sent, [{ id: 1, reason: 'close' }]);
  assert.equal(await gate.request('restart'), false);
  assert.equal(await gate.request('update'), false);
  reply(1, 'cancel');
  await flush();
  assert.equal(resumed, 0);
  assert.equal(gate.intercept(event, 'quit', () => resumed++), true);
  assert.deepEqual(sent.at(-1), { id: 2, reason: 'quit' });
  reply(1, 'leaving');
  reply(1, 'left');
  await flush();
  assert.equal(resumed, 0);
  reply(2, 'leaving');
  active(false);
  assert.equal(gate.intercept(event, 'close', () => resumed++), true);
  await flush();
  assert.equal(resumed, 0, 'room cleared before the handoff finished');
  reply(2, 'left');
  reply(2, 'left');
  await flush();
  assert.equal(resumed, 1);
  assert.equal(gate.intercept(event, 'quit'), false);
  assert.equal(gate.intercept(event, 'close'), false);
});

for (const reason of ['restart', 'update']) {
  test(reason + ' waits for the confirmed renderer leave and owns the continuation', async () => {
    const { gate, event, active, reply, subframe, sent } = setup();
    active(true);
    const pending = gate.request(reason);
    reply(1, 'leaving', subframe);
    reply(1, 'left');
    assert.equal(gate.intercept(event, 'quit'), true);
    assert.deepEqual(sent, [{ id: 1, reason }]);
    reply(1, 'leaving');
    reply(1, 'cancel');
    reply(1, 'left');
    assert.equal(await pending, true);
    assert.equal(gate.intercept(event, 'quit'), true);
    gate.abortRestart(reason);
    active(false);
    assert.equal(gate.intercept(event, 'close'), false);
  });
}

test('only an explicit confirmation starts the ACK deadline', async () => {
  const { gate, active, reply, logs } = setup(1);
  active(true);
  const cancelled = gate.request('close');
  await new Promise((resolve) => setTimeout(resolve, 10));
  reply(1, 'cancel');
  assert.equal(await cancelled, false);
  assert.deepEqual(logs, []);
  const confirmed = gate.request('close');
  reply(2, 'leaving');
  assert.equal(await confirmed, true);
  assert.equal(logs[0][0], 'WARN');
});

test('navigation or renderer loss cancels the pending request and stale replies', async () => {
  const { gate, active, reply } = setup();
  active(true);
  const pending = gate.request('close');
  gate.reset();
  assert.equal(await pending, false);
  active(true);
  const next = gate.request('restart');
  reply(1, 'leaving');
  reply(1, 'left');
  reply(2, 'leaving');
  reply(2, 'failed');
  assert.equal(await next, true);
});

test('renderer failure before confirmation, send error, and unresponsive state escape room-exit cleanly', async () => {
  const { gate, active, reply, logs } = setup();
  active(true);
  const earlyFail = gate.request('close');
  reply(1, 'failed');
  assert.equal(await earlyFail, true);
  assert.equal(logs.at(-1)[0], 'WARN');

  gate.reset();
  active(true);
  const hung = gate.request('quit');
  gate.onUnresponsive();
  assert.equal(await hung, true);

  // Delivery throw escapes immediately instead of hanging forever.
  const ipcMain = new EventEmitter();
  const brokenGate = createRoomExitGate({
    getWindow: () => ({
      isDestroyed: () => false,
      webContents: {
        mainFrame: {},
        isCrashed: () => false,
        send() { throw new Error('webContents detached'); },
      },
    }),
    ipcMain,
    log: () => {},
  });
  ipcMain.emit('simmaster:room-active', {
    sender: null, senderFrame: null,
  }, true);
  assert.equal(await brokenGate.request('close'), true);
});
