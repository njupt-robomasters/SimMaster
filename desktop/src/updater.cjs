'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { extractZipArchive } = require('./update-archive.cjs');
const {
  DEFAULT_GITHUB_REPO,
  resolveUpdateRepo,
  parseSemver,
  compareSemver,
  resolvePlatformAssetTokens,
  matchPlatformZipAsset,
  matchSha256SumsAsset,
  checkForReleaseUpdate,
} = require('./update-release.cjs');
const {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  fetchWithTimeout,
  fetchWithIdleTimeout,
  parseSha256Sums,
  computeFileSha256,
  verifyFileSha256,
  verifyReleaseArchive,
  streamResponseToFile,
} = require('./update-transfer.cjs');
const {
  UPDATE_STAGING_DIRNAME,
  UPDATE_BACKUP_DIRNAME,
  isMacAppBundleDir,
  resolveUpdateWorkPaths,
  resolvePowerShellExecutable,
  quoteWindowsArg,
  buildSwapScript,
  launchDetachedSwapUpdater,
  parseUpdatedFromArg,
} = require('./update-swap.cjs');

const STAGED_SUBDIR_NAME = 'staged';

function resolveManualFallbackPath(assetName, fallbackDir) {
  const safeName = path.basename(String(assetName || 'SimMaster-update.zip'));
  if (fallbackDir) {
    return path.join(path.resolve(fallbackDir), safeName);
  }
  const downloadsDir = path.join(os.homedir(), 'Downloads');
  try {
    if (fs.existsSync(downloadsDir) && fs.statSync(downloadsDir).isDirectory()) {
      return path.join(downloadsDir, safeName);
    }
  } catch {
    // Fall back to os.tmpdir()
  }
  return path.join(os.tmpdir(), safeName);
}

/**
 * Checks whether `installDir` is writable using `fs.access(..., W_OK)` and (when using
 * the default filesystem check) a harmless probe file to accurately catch Windows ACLs
 * such as read-only `Program Files`.
 */
async function checkInstallDirWritable(installDir, { accessImpl = null } = {}) {
  const resolved = path.resolve(installDir);
  const accessFn = accessImpl || ((p, mode) => fsp.access(p, mode));
  try {
    await accessFn(resolved, fs.constants.W_OK);
  } catch (err) {
    return { writable: false, error: err ? String(err.message || err) : 'not writable' };
  }

  if (accessImpl) {
    return { writable: true, error: null };
  }

  // On Windows, fs.access(dir, W_OK) does not evaluate full NTFS ACLs on Program Files;
  // verify with an atomic probe file that is immediately deleted.
  const probeFile = path.join(resolved, `.simmaster-write-probe-${process.pid}-${Date.now()}`);
  try {
    const handle = await fsp.open(probeFile, 'wx');
    await handle.close();
    await fsp.unlink(probeFile);
    return { writable: true, error: null };
  } catch (err) {
    await fsp.unlink(probeFile).catch(() => {});
    return { writable: false, error: err ? String(err.message || err) : 'probe write failed' };
  }
}

/**
 * Downloads the portable ZIP asset into the update staging directory, strictly
 * verifies SHA-256 against `SHA256SUMS.txt` (always failing closed when absent),
 * and extracts into `staged/` (preserving macOS `.app` bundle roots).
 *
 * Returns `{ ok: false, writable: false, fallbackManualPath }` without throwing
 * when the installation target is read-only, and `{ ok: false, sha256Verified: false, fallbackManualUrl, error }`
 * when `SHA256SUMS.txt` is absent.
 */
async function downloadAndStageUpdate({
  assetUrl,
  sha256Url = null,
  assetName,
  installDir,
  platform = process.platform,
  releaseUrl = null,
  fallbackDir = null,
  onProgress = null,
  fetchImpl = globalThis.fetch,
  accessImpl = null,
  timeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
} = {}) {
  if (!assetUrl || typeof assetUrl !== 'string') {
    throw new Error('downloadAndStageUpdate requires a valid assetUrl');
  }
  if (!installDir || typeof installDir !== 'string') {
    throw new Error('downloadAndStageUpdate requires a valid installDir');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('downloadAndStageUpdate requires a fetch implementation');
  }

  const workPaths = resolveUpdateWorkPaths(installDir, platform);
  const resolvedInstallDir = workPaths.installDir;
  const safeAssetName = path.basename(
    String(assetName || new URL(assetUrl).pathname.split('/').pop() || 'SimMaster-update.zip'),
  );

  const manualDownloadUrl = releaseUrl || assetUrl;
  const writeCheck = await checkInstallDirWritable(workPaths.writableCheckDir, { accessImpl });
  if (!writeCheck.writable) {
    return {
      ok: false,
      writable: false,
      installDir: resolvedInstallDir,
      fallbackManualPath: resolveManualFallbackPath(safeAssetName, fallbackDir),
      manualDownloadUrl,
      reason: 'install-dir-not-writable',
      error: writeCheck.error,
    };
  }

  function missingChecksums(reason) {
    return {
      ok: false,
      writable: true,
      sha256Verified: false,
      installDir: resolvedInstallDir,
      fallbackManualUrl: manualDownloadUrl,
      manualDownloadUrl,
      reason: 'missing-sha256sums',
      error: `${reason}; refusing unverified automatic update for ${safeAssetName}.`,
    };
  }
  const hasSha256Url = typeof sha256Url === 'string' && sha256Url.trim().length > 0;
  if (!hasSha256Url) {
    return missingChecksums('Release is missing SHA256SUMS.txt');
  }

  const updateDir = workPaths.updateDir;
  const zipPath = path.join(updateDir, safeAssetName);
  const partPath = `${zipPath}.part`;
  const stagedDir = path.join(updateDir, STAGED_SUBDIR_NAME);

  async function discardDownload() {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    await fsp.rm(zipPath, { force: true }).catch(() => {});
    await fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
  }

  const effectiveIdleTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_IDLE_TIMEOUT_MS;

  function getMetadata(url, consume) {
    return fetchWithTimeout(fetchImpl, url, {
      method: 'GET',
      headers: { 'User-Agent': DEFAULT_USER_AGENT },
    }, DEFAULT_REQUEST_TIMEOUT_MS, consume);
  }

  await fsp.mkdir(updateDir, { recursive: true });
  await fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(partPath, { force: true }).catch(() => {});

  try {
    const dlStats = await fetchWithIdleTimeout(
      fetchImpl,
      assetUrl,
      { method: 'GET', headers: { 'User-Agent': DEFAULT_USER_AGENT } },
      { connectTimeoutMs: effectiveIdleTimeoutMs, idleTimeoutMs: effectiveIdleTimeoutMs },
      (res, resetIdle) => {
        if (!res?.ok) {
          throw new Error(`Failed to download update archive (HTTP ${res?.status ?? 'unknown'})`);
        }
        return streamResponseToFile(res, partPath, onProgress, { onActivity: resetIdle });
      },
    );
    await fsp.rm(zipPath, { force: true }).catch(() => {});
    await fsp.rename(partPath, zipPath);

    function reportStage(phase) {
      if (typeof onProgress === 'function') {
        onProgress({ phase, ...dlStats, percent: 100, bytesPerSec: 0 });
      }
    }

    reportStage('verifying');
    const sums = await getMetadata(sha256Url.trim(), res => {
      if (res?.ok) return res.text();
      if (res?.status === 404) return null;
      throw new Error(`Failed to download SHA256SUMS.txt (HTTP ${res?.status ?? 'unknown'})`);
    });
    if (sums === null) {
      await discardDownload();
      return missingChecksums('SHA256SUMS.txt not found on release (HTTP 404)');
    }
    const sha256Hex = await verifyReleaseArchive(zipPath, safeAssetName, sums);

    reportStage('extracting');
    const extractStats = await extractZipArchive(zipPath, stagedDir, { flattenSingleRoot: true });
    if (extractStats.extractedFiles <= 0) {
      throw new Error(`Update archive ${safeAssetName} extracted zero files`);
    }

    let finalStagedDir = stagedDir;
    if (workPaths.isAppBundle) {
      const expectedBundle = path.join(stagedDir, workPaths.bundleName);
      let candidateBundle = fs.existsSync(expectedBundle) ? expectedBundle : null;
      if (!candidateBundle) {
        const entries = await fsp.readdir(stagedDir, { withFileTypes: true });
        const appBundles = entries.filter(e => e.isDirectory() && e.name.toLowerCase().endsWith('.app'));
        if (appBundles.length === 1) {
          candidateBundle = path.join(stagedDir, appBundles[0].name);
        }
      }
      if (!candidateBundle || !fs.existsSync(path.join(candidateBundle, 'Contents', 'MacOS'))) {
        throw new Error(`macOS update archive ${safeAssetName} does not contain a valid .app bundle`);
      }
      finalStagedDir = candidateBundle;
    }

    return {
      ok: true,
      writable: true,
      installDir: resolvedInstallDir,
      updateDir,
      zipPath,
      stagedDir: finalStagedDir,
      downloadedBytes: dlStats.downloadedBytes,
      sha256Verified: true,
      sha256Hex,
      extractedFiles: extractStats.extractedFiles,
      flattenedRoot: extractStats.flattenedRoot,
    };
  } catch (err) {
    // Clean up corrupted / partial download & staged directory on any error
    await discardDownload();
    throw err;
  }
}

/**
 * Called on healthy Desktop startup to clean up `.prev-backup` and stale `.update`.
 * Never throws on missing or temporarily locked files.
 */
async function cleanupUpdateBackup(installDir, { platform = process.platform } = {}) {
  const result = {
    cleanedBackup: false,
    cleanedStaging: false,
    errors: [],
  };
  if (!installDir || typeof installDir !== 'string') {
    return result;
  }

  const { backupDir, updateDir: stagingDir } = resolveUpdateWorkPaths(installDir, platform);

  if (fs.existsSync(backupDir)) {
    try {
      await fsp.rm(backupDir, { recursive: true, force: true });
      result.cleanedBackup = true;
    } catch (err) {
      result.errors.push(`backup: ${err ? String(err.message || err) : 'remove failed'}`);
    }
  }

  if (fs.existsSync(stagingDir)) {
    try {
      await fsp.rm(stagingDir, { recursive: true, force: true });
      result.cleanedStaging = true;
    } catch (err) {
      result.errors.push(`staging: ${err ? String(err.message || err) : 'remove failed'}`);
    }
  }

  return result;
}

module.exports = {
  DEFAULT_GITHUB_REPO,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  UPDATE_STAGING_DIRNAME,
  UPDATE_BACKUP_DIRNAME,
  isMacAppBundleDir,
  resolveUpdateWorkPaths,
  resolvePowerShellExecutable,
  resolveUpdateRepo,
  parseSemver,
  compareSemver,
  resolvePlatformAssetTokens,
  matchPlatformZipAsset,
  matchSha256SumsAsset,
  checkForReleaseUpdate,
  parseSha256Sums,
  computeFileSha256,
  verifyFileSha256,
  extractZipArchive,
  checkInstallDirWritable,
  downloadAndStageUpdate,
  quoteWindowsArg,
  buildSwapScript,
  launchDetachedSwapUpdater,
  parseUpdatedFromArg,
  cleanupUpdateBackup,
};
