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

  setGpuPreferenceAndRestart: (pref, adapterId = null) =>
    ipcRenderer.invoke('simmaster:set-gpu-preference', {
      gpuPreference: pref,
      selectedAdapterId: adapterId,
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

  toggleFullscreen: () => ipcRenderer.invoke('simmaster:toggle-fullscreen'),

  registerProtocolStatus: () => ipcRenderer.invoke('simmaster:protocol-status'),

  onDeepLink: (cb) => subscribe('simmaster:deep-link', cb),

  onKeyIntercept: (cb) => subscribe('simmaster:key-intercept', cb),

  getEngineEndpoint: () => ipcRenderer.invoke('simmaster:get-engine-endpoint'),

  onEngineEndpoint: (cb) => subscribe('simmaster:engine-endpoint', cb),

  notifyRendererReady: () => ipcRenderer.send('simmaster:renderer-ready'),
});
