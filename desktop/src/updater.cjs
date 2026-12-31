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
  DEFAULT_USER_AGENT,
  fetchWithTimeout,
  parseSha256Sums,
  computeFileSha256,
  verifyFileSha256,
  verifyReleaseArchive,
  streamResponseToFile,
} = require('./update-transfer.cjs');
const {
  UPDATE_STAGING_DIRNAME,
  UPDATE_BACKUP_DIRNAME,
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
 * Downloads the portable ZIP asset into `<installDir>/.update/<assetName>`,
 * strictly verifies SHA-256 against `SHA256SUMS.txt` (failing closed when
 * `SHA256SUMS.txt` is absent unless `allowUnverifiedForTest: true` is passed),
 * and extracts into `<installDir>/.update/staged/` (flattening single root dir if present).
 *
 * Returns `{ ok: false, writable: false, fallbackManualPath }` without throwing
 * when `installDir` is read-only, and `{ ok: false, sha256Verified: false, fallbackManualUrl, error }`
 * when `SHA256SUMS.txt` is absent.
 */
async function downloadAndStageUpdate({
  assetUrl,
  sha256Url = null,
  assetName,
  installDir,
  releaseUrl = null,
  fallbackDir = null,
  onProgress = null,
  fetchImpl = globalThis.fetch,
  accessImpl = null,
  timeoutMs = 120000,
  allowUnverifiedForTest = false,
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

  const resolvedInstallDir = path.resolve(installDir);
  const safeAssetName = path.basename(
    String(assetName || new URL(assetUrl).pathname.split('/').pop() || 'SimMaster-update.zip'),
  );

  const manualDownloadUrl = releaseUrl || assetUrl;
  const writeCheck = await checkInstallDirWritable(resolvedInstallDir, { accessImpl });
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
  if (!hasSha256Url && allowUnverifiedForTest !== true) {
    return missingChecksums('Release is missing SHA256SUMS.txt');
  }

  const updateDir = path.join(resolvedInstallDir, UPDATE_STAGING_DIRNAME);
  const zipPath = path.join(updateDir, safeAssetName);
  const partPath = `${zipPath}.part`;
  const stagedDir = path.join(updateDir, STAGED_SUBDIR_NAME);

  async function discardDownload() {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    await fsp.rm(zipPath, { force: true }).catch(() => {});
    await fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
  }

  function getAsset(url, timeout) {
    return fetchWithTimeout(fetchImpl, url, {
      method: 'GET',
      headers: { 'User-Agent': DEFAULT_USER_AGENT },
    }, timeout);
  }

  await fsp.mkdir(updateDir, { recursive: true });
  await fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(partPath, { force: true }).catch(() => {});

  try {
    const assetRes = await getAsset(assetUrl, timeoutMs);
    if (!assetRes || !assetRes.ok) {
      throw new Error(`Failed to download update archive (HTTP ${assetRes ? assetRes.status : 'unknown'})`);
    }

    const dlStats = await streamResponseToFile(assetRes, partPath, onProgress);
    await fsp.rm(zipPath, { force: true }).catch(() => {});
    await fsp.rename(partPath, zipPath);

    function reportStage(phase) {
      if (typeof onProgress === 'function') {
        onProgress({ phase, ...dlStats, percent: 100, bytesPerSec: 0 });
      }
    }

    let sha256Hex = null;
    if (hasSha256Url) {
      reportStage('verifying');
      const sumRes = await getAsset(sha256Url.trim(), DEFAULT_REQUEST_TIMEOUT_MS);
      if (!sumRes || !sumRes.ok) {
        if (sumRes && sumRes.status === 404) {
          await discardDownload();
          return missingChecksums('SHA256SUMS.txt not found on release (HTTP 404)');
        }
        throw new Error(`Failed to download SHA256SUMS.txt (HTTP ${sumRes ? sumRes.status : 'unknown'})`);
      }
      sha256Hex = await verifyReleaseArchive(zipPath, safeAssetName, await sumRes.text());
    }

    reportStage('extracting');
    const extractStats = await extractZipArchive(zipPath, stagedDir, { flattenSingleRoot: true });
    if (extractStats.extractedFiles <= 0) {
      throw new Error(`Update archive ${safeAssetName} extracted zero files`);
    }

    return {
      ok: true,
      writable: true,
      installDir: resolvedInstallDir,
      updateDir,
      zipPath,
      stagedDir,
      downloadedBytes: dlStats.downloadedBytes,
      sha256Verified: sha256Hex !== null,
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
async function cleanupUpdateBackup(installDir) {
  const result = {
    cleanedBackup: false,
    cleanedStaging: false,
    errors: [],
  };
  if (!installDir || typeof installDir !== 'string') {
    return result;
  }

  const resolvedInstall = path.resolve(installDir);
  const backupDir = path.join(resolvedInstall, UPDATE_BACKUP_DIRNAME);
  const stagingDir = path.join(resolvedInstall, UPDATE_STAGING_DIRNAME);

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
  DEFAULT_USER_AGENT,
  UPDATE_STAGING_DIRNAME,
  UPDATE_BACKUP_DIRNAME,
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
