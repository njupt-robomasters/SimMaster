'use strict';

const { saveDesktopConfig } = require('./config.cjs');

const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|lavapipe|microsoft basic render|\bwarp\b/i;

/**
 * A pending first frame must survive loss of the whole Electron process. Keep live
 * contexts in memory after that point, so a GPU crash during play is actionable but
 * closing the application after a successful frame never poisons the next launch.
 */
function createGpuHealth({ configDir, config, app, log, reload }) {
  const attempts = new Map();
  let blocked = config.webGpuRecovery;
  let reading = false;
  let renderer = null;
  let lastProbe = '';
  let lastSnapshot = '';

  function persist(marker) {
    if (config.webGpuRecovery === marker) return true;
    try {
      saveDesktopConfig(configDir, { ...config, webGpuRecovery: marker });
      config.webGpuRecovery = marker;
      return true;
    } catch (err) {
      log('ERROR', 'Cannot persist WebGPU recovery state: ' + err.message);
      return false;
    }
  }

  function attempt(action, id) {
    if (action === 'retry' && id === 0) {
      if (!blocked || !persist(null)) return false;
      blocked = null;
      log('INFO', 'WebGPU retry requested.');
      return true;
    }
    if (blocked || !Number.isSafeInteger(id) || id <= 0) return false;
    if (action === 'begin') {
      if (attempts.has(id) || !persist('interrupted')) return false;
      attempts.set(id, 'pending');
      return true;
    }
    if (!attempts.has(id)) return false;
    if (action === 'ready') attempts.set(id, 'ready');
    else if (action === 'dispose') attempts.delete(id);
    else return false;
    if (![...attempts.values()].includes('pending')) return persist(null);
    return true;
  }

  function closeDocument() {
    attempts.clear();
    if (!blocked) persist(null);
  }

  function featureStatus() {
    try {
      return app.getGPUFeatureStatus();
    } catch (err) {
      return { error: err.message };
    }
  }

  async function snapshot(source) {
    if (reading || !app.isReady()) return;
    reading = true;
    try {
      // A complete query emits gpu-info-update even after its promise resolves.
      // The cached device list omits GL_RENDERER, so only use it to detect changes.
      const basic = await app.getGPUInfo('basic');
      const probe = JSON.stringify([basic.gpuDevice, featureStatus()]);
      if (probe === lastProbe) return;
      const { auxAttributes: aux = {}, gpuDevice = [] } = await app.getGPUInfo('complete');
      lastProbe = probe;
      renderer = aux.glRenderer || null;
      const software = aux.softwareRendering === true || (renderer ? SOFTWARE_RENDERER.test(renderer) : null);
      const status = JSON.stringify({
        GL_RENDERER: renderer, software, features: featureStatus(),
        devices: gpuDevice.map(({ active, vendorId, deviceId, deviceString, driverVersion }) =>
          ({ active, vendorId, deviceId, deviceString, driverVersion })),
      });
      if (status !== lastSnapshot) log(software ? 'WARN' : 'INFO', 'GPU ' + source + ' ' + status);
      lastSnapshot = status;
    } catch (err) {
      log('WARN', 'GPU ' + source + ' getGPUInfo failed: ' + err.message +
        ' features=' + JSON.stringify(featureStatus()));
    } finally {
      reading = false;
    }
  }

  function processGone(event, details, shuttingDown) {
    const type = event === 'render-process-gone' ? 'Renderer' : details.type;
    if (type === 'GPU') lastProbe = '';
    const failed = details.reason !== 'clean-exit';
    log(failed ? 'ERROR' : 'INFO', event + ' ' + JSON.stringify({
      ...details, type, GL_RENDERER: renderer, features: featureStatus(), webGpuContexts: attempts.size,
    }));
    if (!failed || shuttingDown || blocked || !attempts.size) return;
    if (type !== 'GPU' && type !== 'Renderer') return;
    blocked = type === 'GPU' ? 'gpu-crash' : 'renderer-crash';
    attempts.clear();
    persist(blocked);
    log('WARN', 'WebGPU ' + blocked + ', reloading once with WebGL2.');
    reload();
  }

  return { attempt, closeDocument, snapshot, processGone, recovery: () => blocked };
}

module.exports = { createGpuHealth };
