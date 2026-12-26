'use strict';

const { contextBridge, ipcRenderer } = require('electron');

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
