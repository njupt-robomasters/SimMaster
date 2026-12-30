'use strict';

// Keep user confirmation and the room's leave/transfer ACK independent of engine teardown.
// Only a confirmed exit has a deadline. A slow decision never implies consent.
function createRoomExitGate({ getWindow, ipcMain, log, leaveTimeoutMs = 5000 }) {
  let active = false;
  let sequence = 0;
  let pending = null;
  let approved = null;

  function fromMainFrame(event) {
    const window = getWindow();
    return window && !window.isDestroyed() && event.sender === window.webContents &&
      event.senderFrame === event.sender.mainFrame;
  }

  function finish(allow) {
    const request = pending;
    if (!request) return;
    clearTimeout(request.deadline);
    pending = null;
    if (allow) approved = request.reason;
    request.resolve(allow);
  }

  ipcMain.on('simmaster:room-active', (event, value) => {
    if (fromMainFrame(event)) active = value === true;
  });

  ipcMain.on('simmaster:room-exit-reply', (event, id, stage) => {
    if (!fromMainFrame(event) || !pending || pending.id !== id) return;
    if (stage === 'cancel' && !pending.deadline) {
      finish(false);
    } else if (stage === 'leaving' && !pending.deadline) {
      pending.deadline = setTimeout(() => {
        log('WARN', 'Room exit acknowledgement timed out after confirmation.');
        finish(true);
      }, leaveTimeoutMs);
    } else if (stage === 'left' && (pending.deadline || !active)) {
      finish(true);
    } else if (stage === 'failed' && pending.deadline) {
      log('WARN', 'Room leave failed after confirmation.');
      finish(true);
    }
  });

  async function request(reason) {
    if (pending || approved) return false;
    const window = getWindow();
    if (!active || !window || window.isDestroyed() || window.webContents.isCrashed()) {
      approved = reason;
      return true;
    }
    return new Promise((resolve) => {
      const id = ++sequence;
      pending = { id, reason, resolve, deadline: null };
      window.webContents.send('simmaster:room-exit-request', { id, reason });
    });
  }

  function intercept(event, reason, resume) {
    // Re-enter the original close/quit route exactly once. A pending restart owns its
    // own continuation and must not race a second close or before-quit event.
    if (approved === 'close' || approved === 'quit') return false;
    if (!active && !pending && !approved) return false;
    event.preventDefault();
    if (!pending && !approved) {
      void request(reason).then((allow) => {
        if (allow) resume();
      });
    }
    return true;
  }

  function reset() {
    active = false;
    finish(false);
    approved = null;
  }

  return {
    request,
    intercept,
    reset,
    abortRestart(reason) {
      if (approved === reason) approved = null;
    },
  };
}

module.exports = { createRoomExitGate };
