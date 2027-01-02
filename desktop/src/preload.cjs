'use strict';

const os = require('node:os');
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const { McuPoseReader } = require('./pose-shm-bridge.cjs');
const poseReader = new McuPoseReader();
if (typeof window !== 'undefined') window.addEventListener('beforeunload', () => poseReader.close());

const { NativeSharedFramebufferReader } = require('./shm-bridge.cjs');

// A second canvas may be warming while the first one still presents frames.
// The surface name is unique to each v2 session and resize, including rollback.
const surfaces = new Map();

function closeDirectRenderShm(name) {
  surfaces.get(name)?.reader.close();
  surfaces.delete(name);
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    for (const name of surfaces.keys()) closeDirectRenderShm(name);
  });
}

function openDirectRenderShm(name, width, height, slotBytes) {
  if (typeof name !== 'string' || !/^simmaster_fb_[0-9a-f]{16}$/.test(name)) {
    return { ok: false, error: 'Invalid render surface name.' };
  }
  const previous = surfaces.get(name);
  if (previous) {
    const { reader } = previous;
    return { ok: reader.width === width && reader.height === height && reader.slotBytes === slotBytes };
  }
  if (surfaces.size >= 2) return { ok: false, error: 'Both render surfaces are in use.' };
  const reader = new NativeSharedFramebufferReader();
  if (!reader.open(name, width, height, slotBytes, { convertToRgba: false, requireCameraStamp: true })) {
    return { ok: false, error: reader.lastError };
  }
  surfaces.set(name, { reader, last: null });
  return { ok: true };
}

function readRenderFrame(name, options) {
  const surface = surfaces.get(name);
  if (!surface || !options || typeof options !== 'object') return null;
  const frame = surface.reader.tryReadLatestFrame(!options.replayIfNoNew) ??
    (options.replayIfNoNew ? surface.last : null);
  if (!frame) return null;
  // Reject stale readbacks before they can overwrite a live texture.
  const stamp = BigInt(frame.timestampNs);
  const seq = Number(stamp & 0xffffffffn);
  if (Number(stamp >> 32n) !== options.switchEpoch ||
      seq < options.minCameraSeq || seq > options.maxCameraSeq) {
    // A rejected read still advances the reader's ping-pong buffers. Do not
    // replay a stamp whose pixels may later be reused by a different sequence.
    surface.last = null;
    return null;
  }
  surface.last = frame;
  return frame;
}

// contextBridge clones typed arrays. The canvas is a shared DOM object so its
// bound WebGL2 texture can consume the verified staging buffer in this world.
// Keep the raw bytes here except when the renderer needs the Canvas2D path.
function pollRenderFrame(name, options, canvas) {
  const frame = readRenderFrame(name, options);
  if (!frame || !canvas || !(canvas instanceof HTMLCanvasElement)) return frame;
  // Resolve the DOM method in this isolated world, never via a page-supplied override.
  const gl = HTMLCanvasElement.prototype.getContext.call(canvas, 'webgl2');
  if (!gl) return frame;
  const { width, height, pixels, format } = frame;
  if (width !== options?.textureWidth || height !== options?.textureHeight) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  } else {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  }
  return { width, height, format, timestampNs: frame.timestampNs, textureUploaded: true };
}

function getPathForFile(file) {
  if (!file || typeof webUtils?.getPathForFile !== 'function') return '';
  try {
    const resolved = webUtils.getPathForFile(file);
    return typeof resolved === 'string' ? resolved : '';
  } catch {
    return '';
  }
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
  // Match main.cjs priority: OS account username (via main IPC / os.userInfo) before env vars.
  try {
    const fromIpc = ipcRenderer.sendSync('simmaster:getSystemUsernameSync');
    if (typeof fromIpc === 'string' && fromIpc.trim()) {
      return fromIpc.trim();
    }
  } catch {
    // Ignore IPC fallback errors in isolated tests
  }
  try {
    const fromOs = os.userInfo().username;
    if (typeof fromOs === 'string' && fromOs.trim()) {
      return fromOs.trim();
    }
  } catch {
    // Ignore restricted userInfo errors
  }
  try {
    const fromEnv = (process.env && (process.env.USERNAME || process.env.USER || process.env.LOGNAME)) || '';
    if (typeof fromEnv === 'string' && fromEnv.trim()) {
      return fromEnv.trim();
    }
  } catch {
    // Ignore restricted env access
  }
  return '';
}

function queryWebGpuRecovery() {
  try {
    return ipcRenderer.sendSync('simmaster:webgpu-state')?.recovery ?? null;
  } catch {
    return null;
  }
}

// The first device may be created before the asynchronous preference query resolves.
let currentWebGpuRecovery = queryWebGpuRecovery();

function webGpuAttempt(action, id) {
  const ok = Boolean(ipcRenderer.sendSync('simmaster:webgpu-attempt', action, id));
  if (action === 'retry' && id === 0 && ok) {
    currentWebGpuRecovery = null;
  }
  return ok;
}

function getWebGpuRecovery() {
  currentWebGpuRecovery = queryWebGpuRecovery();
  return currentWebGpuRecovery;
}

contextBridge.exposeInMainWorld('simmasterDesktop', {
  isElectron: true,
  openMcuPoseShm: descriptor => poseReader.open(descriptor),
  pollMcuPoseShm: () => poseReader.poll(),
  closeMcuPoseShm: () => poseReader.close(),
  platform: process.platform,
  systemUsername: resolvePreloadSystemUsername(),

  getSystemUsername: () => ipcRenderer.invoke('simmaster:getSystemUsername'),

  getPathForFile,

  get webGpuRecovery() {
    return currentWebGpuRecovery;
  },
  getWebGpuRecovery,
  webGpuAttempt,

  hasDirectRenderShm: true,
  openDirectRenderShm,
  closeDirectRenderShm,
  pollRenderFrame,

  toggleFullscreen: () => ipcRenderer.invoke('simmaster:toggle-fullscreen'),

  registerProtocolStatus: () => ipcRenderer.invoke('simmaster:protocol-status'),

  onDeepLink: (cb) => subscribe('simmaster:deep-link', cb),

  setRoomActive: (active) => ipcRenderer.send('simmaster:room-active', active),

  onRoomExitRequest: (cb) => subscribe('simmaster:room-exit-request', cb),

  replyRoomExit: (id, stage) => ipcRenderer.send('simmaster:room-exit-reply', id, stage),

  getEngineEndpoint: () => ipcRenderer.invoke('simmaster:get-engine-endpoint'),

  clearCache: () => ipcRenderer.invoke('simmaster:clear-cache'),

  onEngineEndpoint: (cb) => subscribe('simmaster:engine-endpoint', cb),

  getUpdateState: () => ipcRenderer.invoke('simmaster:get-update-state'),

  checkForUpdates: () => ipcRenderer.invoke('simmaster:check-for-updates'),

  downloadAndInstallUpdate: () => ipcRenderer.invoke('simmaster:download-and-install-update'),

  openManualDownload: (url) => ipcRenderer.invoke('simmaster:open-manual-download', url),

  onUpdateState: (cb) => subscribe('simmaster:update-state', cb),

  notifyRendererReady: () => ipcRenderer.send('simmaster:renderer-ready'),
});
