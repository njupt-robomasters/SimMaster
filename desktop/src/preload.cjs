'use strict';

const { contextBridge, ipcRenderer } = require('electron');

let directShmReader = null;
let lastDirectShmFrame = null;

try {
  const { NativeSharedFramebufferReader } = require('./shm-bridge.cjs');
  directShmReader = new NativeSharedFramebufferReader();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', () => {
      lastDirectShmFrame = null;
      try {
        directShmReader?.close();
      } catch {
        // Ignore cleanup errors on unload
      }
    });
  }
} catch {
  directShmReader = null;
}

function openDirectSimRenderShm(shmName, width, height, slotBytes, options = {}) {
  if (!directShmReader) {
    return { ok: false, direct: false, error: 'Direct renderer SHM reader is unavailable.' };
  }
  const reqWidth = Number(width);
  const reqHeight = Number(height);
  const reqSlotBytes = Number(slotBytes);
  const resolvedOptions = { convertToRgba: false, ...(options || {}) };

  if (
    directShmReader.isOpen &&
    directShmReader.name === shmName &&
    directShmReader.width === reqWidth &&
    directShmReader.height === reqHeight &&
    directShmReader.slotBytes === reqSlotBytes
  ) {
    return {
      ok: true,
      direct: true,
      reused: true,
      error: null,
      status: directShmReader.getStatus(),
    };
  }

  lastDirectShmFrame = null;
  const ok = directShmReader.open(shmName, reqWidth, reqHeight, reqSlotBytes, resolvedOptions);
  return {
    ok,
    direct: true,
    error: ok ? null : directShmReader.lastError,
    status: directShmReader.getStatus(),
  };
}

function closeDirectSimRenderShm() {
  lastDirectShmFrame = null;
  if (directShmReader) {
    try {
      directShmReader.close();
    } catch {
      // Ignore close cleanup errors
    }
  }
  return { ok: true };
}

function pollSimRenderFrame(options = {}) {
  if (!directShmReader || !directShmReader.isOpen) return null;
  const frame = directShmReader.tryReadLatestFrame();
  if (frame) {
    lastDirectShmFrame = frame;
    return frame;
  }
  if (options && options.replayIfNoNew && lastDirectShmFrame) {
    return lastDirectShmFrame;
  }
  return null;
}

function subscribe(channel, callback) {
  if (typeof callback !== 'function') {
    return () => {};
  }
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

function resolvePreloadSystemUsername() {
  try {
    const fromEnv = (process.env && (process.env.USERNAME || process.env.USER || process.env.LOGNAME)) || '';
    if (typeof fromEnv === 'string' && fromEnv.trim()) {
      return fromEnv.trim();
    }
  } catch {
    // Ignore restricted env access
  }
  try {
    const fromIpc = ipcRenderer.sendSync('simmaster:getSystemUsernameSync');
    if (typeof fromIpc === 'string' && fromIpc.trim()) {
      return fromIpc.trim();
    }
  } catch {
    // Ignore IPC fallback errors
  }
  return '';
}

contextBridge.exposeInMainWorld('simmasterDesktop', {
  isElectron: true,
  platform: process.platform,
  systemUsername: resolvePreloadSystemUsername(),

  getSystemUsername: () => ipcRenderer.invoke('simmaster:getSystemUsername'),

  getGpuList: () => ipcRenderer.invoke('simmaster:get-gpu-list'),

  saveGpuPreference: (pref, adapterId = null) =>
    ipcRenderer.invoke('simmaster:set-gpu-preference', {
      gpuPreference: pref,
      selectedAdapterId: adapterId,
      relaunch: false,
    }),

  setGpuPreferenceAndRestart: (pref, adapterId = null) =>
    ipcRenderer.invoke('simmaster:set-gpu-preference', {
      gpuPreference: pref,
      selectedAdapterId: adapterId,
      relaunch: true,
    }),

  hasDirectSimRenderShm: Boolean(directShmReader),

  isDirectSimRenderShmOpen: () => Boolean(directShmReader && directShmReader.isOpen),

  openDirectSimRenderShm,

  closeDirectSimRenderShm,

  pollSimRenderFrame,

  openSimRenderShm: (shmName, width, height, slotBytes, options = {}) =>
    ipcRenderer.invoke('simmaster:open-shm', {
      shmName,
      width,
      height,
      slotBytes,
      options,
    }),

  closeSimRenderShm: () => ipcRenderer.invoke('simmaster:close-shm'),

  getSimRenderShmStatus: () => ipcRenderer.invoke('simmaster:shm-status'),

  onSimRenderFrame: (cb) => subscribe('simmaster:shm-frame', cb),

  ackSimRenderFrame: () => {
    ipcRenderer.send('simmaster:shm-frame-ack');
  },

  requestSimRenderFrameReplay: () => {
    ipcRenderer.send('simmaster:shm-frame-replay');
  },

  sendSimRenderFrameState: (frame) => {
    ipcRenderer.send('simmaster:simrender-frame-state', frame);
  },

  configureSimRender: (cfg) => ipcRenderer.invoke('simmaster:simrender-configure', cfg),

  onSimRenderRayFallback: (cb) => subscribe('simmaster:simrender-ray-fallback', cb),

  notifySimRenderRayFallback: (event) => {
    ipcRenderer.send('simmaster:simrender-ray-fallback-notify', event);
  },

  toggleFullscreen: () => ipcRenderer.invoke('simmaster:toggle-fullscreen'),

  registerProtocolStatus: () => ipcRenderer.invoke('simmaster:protocol-status'),

  onDeepLink: (cb) => subscribe('simmaster:deep-link', cb),

  onKeyIntercept: (cb) => subscribe('simmaster:key-intercept', cb),

  getEngineEndpoint: () => ipcRenderer.invoke('simmaster:get-engine-endpoint'),

  onEngineEndpoint: (cb) => subscribe('simmaster:engine-endpoint', cb),

  getUpdateState: () => ipcRenderer.invoke('simmaster:get-update-state'),

  checkForUpdates: () => ipcRenderer.invoke('simmaster:check-for-updates'),

  downloadAndInstallUpdate: () => ipcRenderer.invoke('simmaster:download-and-install-update'),

  openManualDownload: (url) => ipcRenderer.invoke('simmaster:open-manual-download', url),

  onUpdateState: (cb) => subscribe('simmaster:update-state', cb),

  sendHandoffAck: (handoffId) => ipcRenderer.send('simmaster:handoff-ack', handoffId),

  onIncomingHandoff: (cb) => subscribe('simmaster:incoming-handoff', cb),

  notifyRendererReady: () => ipcRenderer.send('simmaster:renderer-ready'),
});
