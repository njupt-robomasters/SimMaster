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
    } else if (stage === 'failed') {
      log('WARN', 'Room exit failed in renderer; proceeding with exit.');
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
      try {
        window.webContents.send('simmaster:room-exit-request', { id, reason });
      } catch (err) {
        log('WARN', `Room exit prompt delivery failed: ${err instanceof Error ? err.message : String(err)}`);
        finish(true);
      }
    });
  }

  function intercept(event, reason, resume) {
    // Re-enter the original close/quit route exactly once. A pending restart owns its
    // own continuation and must not race a second close or before-quit event.
    if (approved === 'close' || approved === 'quit') return false;
    if (!active && !pending && !approved) return false;
    const window = getWindow();
    if (pending && (!window || window.isDestroyed() || window.webContents.isCrashed())) {
      log('WARN', 'Renderer unavailable during pending room exit; allowing exit.');
      finish(true);
      return false;
    }
    event.preventDefault();
    if (!pending && !approved) {
      void request(reason).then((allow) => {
        if (allow) resume();
      });
    }
    return true;
  }

  function onUnresponsive() {
    if (!pending) return;
    log('WARN', 'Renderer became unresponsive during room exit prompt; allowing exit.');
    finish(true);
  }

  function reset() {
    active = false;
    finish(false);
    approved = null;
  }

  return {
    request,
    intercept,
    onUnresponsive,
    reset,
    abortRestart(reason) {
      if (approved === reason) approved = null;
    },
  };
}

module.exports = { createRoomExitGate };
