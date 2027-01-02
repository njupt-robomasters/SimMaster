'use strict';

const { buildRelaunchArgs } = require('./config.cjs');
const releaseUpdater = require('./updater.cjs');

const DEFAULT_RELEASES_URL = `https://github.com/${releaseUpdater.DEFAULT_GITHUB_REPO}/releases`;
const TRUSTED_GITHUB_ASSET_HOSTS = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

function isTrustedManualDownloadUrl(rawUrl, repo) {
  if (typeof rawUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host === 'github.com') {
    const expectedPrefix = `/${String(repo || releaseUpdater.DEFAULT_GITHUB_REPO).toLowerCase()}/releases`;
    const pathLower = parsed.pathname.toLowerCase();
    return pathLower === expectedPrefix || pathLower.startsWith(`${expectedPrefix}/`);
  }
  return TRUSTED_GITHUB_ASSET_HOSTS.has(host);
}

function getCurrentAppVersion(app) {
  try {
    const v = typeof app.getVersion === 'function' ? app.getVersion() : '';
    if (typeof v === 'string' && v.trim()) return v.trim();
  } catch {
    // Fall back to package.json
  }
  try {
    const pkg = require('../package.json');
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back to default version
  }
  return '0.1.0';
}

function stripUpdatedFromArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg.startsWith('--updated-from=')) continue;
    if (arg === '--updated-from') {
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

// Only the desktop controller coordinates update progress, room exit and restart.
// The updater modules have no dependency on Electron or a live window.
function createDesktopUpdates({
  app, argv, installDir, headless, roomExit, publish, onRestart, openExternal, log,
  updater = releaseUpdater,
}) {
  const updatedFromVersion = updater.parseUpdatedFromArg(argv);
  const resolvedRepo = typeof updater.resolveUpdateRepo === 'function'
    ? updater.resolveUpdateRepo()
    : releaseUpdater.resolveUpdateRepo();
  const defaultReleasesUrl = `https://github.com/${resolvedRepo}/releases`;
  let startupUpdateCheckStarted = false;
  let updateInstallInFlight = false;
  let checkInFlight = null;

  let desktopUpdateState = {
    mode: 'desktop-release',
    status: 'idle',
    currentVersion: getCurrentAppVersion(app),
    stage: 'idle',
    releaseUrl: defaultReleasesUrl,
    updatedFromVersion,
  };

  function broadcastUpdateState(nextState) {
    desktopUpdateState = {
      ...desktopUpdateState,
      ...nextState,
      mode: 'desktop-release',
      currentVersion: nextState.currentVersion || getCurrentAppVersion(app),
      updatedFromVersion,
    };
    publish(desktopUpdateState);
    return desktopUpdateState;
  }

  async function runCheckForUpdates() {
    if (updateInstallInFlight) {
      return desktopUpdateState;
    }
    if (checkInFlight) {
      return checkInFlight;
    }
    const task = (async () => {
      const currentVersion = getCurrentAppVersion(app);
      broadcastUpdateState({
        status: 'checking',
        currentVersion,
        stage: 'idle',
        errorMessage: null,
      });
      try {
        const result = await updater.checkForReleaseUpdate({
          currentVersion,
          platform: process.platform,
          arch: process.arch,
        });
        return broadcastUpdateState({
          status: result.status,
          currentVersion: result.currentVersion || currentVersion,
          latestVersion: result.latestVersion,
          tagName: result.tagName,
          releaseUrl: result.releaseUrl || defaultReleasesUrl,
          releaseNotes: result.releaseNotes,
          assetName: result.assetName ?? null,
          assetUrl: result.assetUrl ?? null,
          assetSizeBytes: result.assetSizeBytes ?? null,
          sha256Url: result.sha256Url ?? null,
          stage: 'idle',
          downloadedBytes: 0,
          totalBytes: result.assetSizeBytes ?? null,
          percent: null,
          bytesPerSec: null,
          errorMessage: null,
          fallbackManualPath: null,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log('WARN', `Release update check failed safely: ${msg}`);
        return broadcastUpdateState({
          status: 'offline',
          currentVersion,
          stage: 'idle',
          errorMessage: null,
        });
      }
    })();
    checkInFlight = task;
    try {
      return await task;
    } finally {
      if (checkInFlight === task) checkInFlight = null;
    }
  }

  function triggerStartupUpdateCheckOnce() {
    if (startupUpdateCheckStarted || headless) return;
    startupUpdateCheckStarted = true;
    return runCheckForUpdates().catch(err => log('WARN', 'Startup update check failed: ' + err.message));
  }

  function stageDownload() {
    let lastEmitMs = 0;
    let lastPhase = '';

    broadcastUpdateState({
      stage: 'downloading',
      downloadedBytes: 0,
      totalBytes: desktopUpdateState.assetSizeBytes ?? null,
      percent: 0,
      bytesPerSec: 0,
      errorMessage: null,
      fallbackManualPath: null,
    });

    return updater.downloadAndStageUpdate({
      assetUrl: desktopUpdateState.assetUrl,
      sha256Url: desktopUpdateState.sha256Url,
      assetName: desktopUpdateState.assetName,
      releaseUrl: desktopUpdateState.releaseUrl,
      installDir,
      platform: process.platform,
      onProgress: (ev) => {
        const now = Date.now();
        const phase = ev.phase || 'downloading';
        const phaseChanged = phase !== lastPhase;
        const completed = ev.percent === 100;
        if (!phaseChanged && !completed && now - lastEmitMs < 80) {
          return;
        }
        lastEmitMs = now;
        lastPhase = phase;
        broadcastUpdateState({
          stage: phase,
          downloadedBytes: ev.downloadedBytes,
          totalBytes: ev.totalBytes,
          percent: ev.percent,
          bytesPerSec: ev.bytesPerSec,
        });
      },
    });
  }

  function reportInstallFailure(staged) {
    updateInstallInFlight = false;
    if (!staged.writable) {
      const state = broadcastUpdateState({
        stage: 'readonly-fallback',
        fallbackManualPath: staged.fallbackManualPath || null,
        releaseUrl:
          staged.manualDownloadUrl || desktopUpdateState.releaseUrl || DEFAULT_RELEASES_URL,
        errorMessage: staged.error || 'Install directory is not writable.',
      });
      return {
        ok: false,
        writable: false,
        fallbackManualPath: staged.fallbackManualPath || null,
        state,
      };
    }
    const fallbackUrl =
      staged.fallbackManualUrl ||
      staged.manualDownloadUrl ||
      desktopUpdateState.releaseUrl ||
      DEFAULT_RELEASES_URL;
    const errMsg = staged.error || 'Update verification failed; please download manually.';
    log('WARN', `Auto-update refused (fail-closed): ${errMsg}`);
    const state = broadcastUpdateState({
      stage: 'error',
      releaseUrl: fallbackUrl,
      errorMessage: errMsg,
    });
    return {
      ok: false,
      sha256Verified: Boolean(staged.sha256Verified),
      fallbackManualUrl: fallbackUrl,
      error: errMsg,
      state,
    };
  }

  async function restart(staged, currentVersion) {
    broadcastUpdateState({
      stage: 'restarting',
      percent: 100,
      bytesPerSec: 0,
      errorMessage: null,
    });

    const relaunchArgs = stripUpdatedFromArgs(buildRelaunchArgs(argv));
    const swap = await updater.launchDetachedSwapUpdater({
      installDir: staged.installDir,
      stagedDir: staged.stagedDir,
      exePath: process.execPath,
      parentPid: process.pid,
      platform: process.platform,
      currentVersion,
      relaunchArgs,
    });
    log(
      'INFO',
      `Spawned detached swap updater (pid=${swap.pid ?? 'unknown'}): ${swap.scriptPath}`,
    );

    onRestart();

    return {
      ok: true,
      restarting: true,
      swapPid: swap.pid,
      state: desktopUpdateState,
    };
  }

  async function runDownloadAndInstallUpdate() {
    if (updateInstallInFlight) {
      return { ok: false, error: 'Update already in progress', state: desktopUpdateState };
    }
    if (desktopUpdateState.status !== 'update-available' || !desktopUpdateState.assetUrl) {
      return {
        ok: false,
        error: 'No downloadable release archive available for this platform.',
        state: desktopUpdateState,
      };
    }

    updateInstallInFlight = true;
    try {
      const currentVersion = getCurrentAppVersion(app);
      const staged = await stageDownload();
      if (!staged.ok) return reportInstallFailure(staged);
      if (!(await roomExit.request('update'))) {
        updateInstallInFlight = false;
        const state = broadcastUpdateState({ stage: 'idle', percent: 0 });
        return { ok: false, cancelled: true, state };
      }
      return await restart(staged, currentVersion);
    } catch (err) {
      roomExit.abortRestart('update');
      updateInstallInFlight = false;
      const msg = err instanceof Error ? err.message : String(err);
      log('ERROR', `Auto-update failed: ${msg}`);
      const state = broadcastUpdateState({
        stage: 'error',
        errorMessage: msg,
      });
      return { ok: false, error: msg, state };
    }
  }

  async function openManualDownload(rawUrl) {
    const candidate =
      typeof rawUrl === 'string' && rawUrl.trim()
        ? rawUrl.trim()
        : desktopUpdateState.releaseUrl || defaultReleasesUrl;
    const safeUrl = isTrustedManualDownloadUrl(candidate, resolvedRepo)
      ? candidate
      : isTrustedManualDownloadUrl(desktopUpdateState.releaseUrl, resolvedRepo)
        ? desktopUpdateState.releaseUrl
        : defaultReleasesUrl;
    try {
      await openExternal(safeUrl);
      return { ok: true, url: safeUrl };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log('WARN', `Failed to open manual download URL (${safeUrl}): ${msg}`);
      return { ok: false, url: safeUrl, error: msg };
    }
  }

  async function cleanup() {
    if (headless) return;
    try {
      const res = await updater.cleanupUpdateBackup(installDir, { platform: process.platform });
      if (updatedFromVersion || res.cleanedBackup || res.cleanedStaging) {
        log(
          'INFO',
          `Startup update cleanup (updatedFrom=${updatedFromVersion || 'none'}): backup=${res.cleanedBackup}, staging=${res.cleanedStaging}`,
        );
      }
      if (res.errors.length > 0) {
        log('WARN', `Startup update cleanup warnings: ${res.errors.join('; ')}`);
      }
    } catch (err) {
      log('WARN', 'Startup update cleanup failed: ' + err.message);
    }
  }

  return {
    get state() { return desktopUpdateState; },
    check: runCheckForUpdates,
    checkAtStartup: triggerStartupUpdateCheckOnce,
    install: runDownloadAndInstallUpdate,
    openManualDownload,
    cleanup,
  };
}

module.exports = { createDesktopUpdates };
