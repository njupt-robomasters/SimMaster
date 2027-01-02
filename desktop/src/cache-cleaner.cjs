'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ELECTRON_SAFE_CLEAR_STORAGES = Object.freeze([
  'cachestorage',
  'shadercache',
  'serviceworkers',
]);

function normalizePathKey(dirPath, platform) {
  const resolved = path.resolve(dirPath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isDerivedCacheRootFile(fileName) {
  if (!fileName || typeof fileName !== 'string') return false;
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith('.tmp') ||
    lower.endsWith('.mjb') ||
    lower.endsWith('.dxil') ||
    lower.endsWith('.dxbc') ||
    lower.endsWith('.spv') ||
    lower.endsWith('.air') ||
    (lower.startsWith('pso_') && lower.endsWith('.bin'))
  );
}

/**
 * Resolves the canonical desktop derived-cache root
 * plus any case-variant or portable fallback directories that may hold render shader caches
 * or MuJoCo compiled model caches.
 */
function resolveDesktopCachePaths({
  configDir,
  cacheDir = null,
  userDataDir = null,
  installDir = null,
  extraCacheDirs = [],
  platform = process.platform,
}) {
  if (!configDir || typeof configDir !== 'string') {
    throw new Error('configDir is required to resolve desktop cache paths.');
  }
  const resolvedConfigDir = path.resolve(configDir);
  const primaryCacheDir =
    typeof cacheDir === 'string' && cacheDir.trim()
      ? path.resolve(cacheDir.trim())
      : path.join(resolvedConfigDir, 'cache');

  const seen = new Set();
  const candidates = [];
  const addCandidate = (dirPath, requireDerivedEntries = false) => {
    if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return;
    const resolved = path.resolve(dirPath.trim());
    const key = normalizePathKey(resolved, platform);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ dir: resolved, requireDerivedEntries });
  };

  addCandidate(primaryCacheDir, false);
  // On case-sensitive filesystems (Linux/macOS), check uppercase Cache/ as well as lowercase cache/
  addCandidate(path.join(resolvedConfigDir, 'Cache'), true);

  if (typeof userDataDir === 'string' && userDataDir.trim()) {
    const resolvedUserData = path.resolve(userDataDir.trim());
    addCandidate(path.join(resolvedUserData, 'cache'), true);
    addCandidate(path.join(resolvedUserData, 'Cache'), true);
  }

  if (Array.isArray(extraCacheDirs)) {
    for (const extra of extraCacheDirs) {
      addCandidate(extra, false);
    }
  }

  if (typeof installDir === 'string' && installDir.trim()) {
    const resolvedInstall = path.resolve(installDir.trim());
    // Never scan inside a signed macOS .app bundle; portable data sits beside the .app directory.
    const portableRoot =
      platform === 'darwin' && path.basename(resolvedInstall).toLowerCase().endsWith('.app')
        ? path.dirname(resolvedInstall)
        : resolvedInstall;
    addCandidate(path.join(portableRoot, 'cache'), true);
  }

  return {
    primaryCacheDir,
    shaderCachePath: path.join(primaryCacheDir, 'shaders'),
    physicsCachePath: path.join(primaryCacheDir, 'physics'),
    candidates,
  };
}

function safeLstat(targetPath, fsModule) {
  try {
    return fsModule.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function directoryHasRemainingFiles(dirPath, fsModule) {
  const st = safeLstat(dirPath, fsModule);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return false;
  let entries;
  try {
    entries = fsModule.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of entries) {
    const childPath = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (directoryHasRemainingFiles(childPath, fsModule)) return true;
    } else if (entry.isFile()) {
      return true;
    }
  }
  return false;
}

function deleteFileSafely(filePath, fsModule) {
  const st = safeLstat(filePath, fsModule);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return { clearedBytes: 0, deletedFiles: 0, lockedFilesCount: 0 };
  }
  const size = Number.isFinite(st.size) && st.size > 0 ? st.size : 0;
  try {
    fsModule.unlinkSync(filePath);
    return { clearedBytes: size, deletedFiles: 1, lockedFilesCount: 0 };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { clearedBytes: 0, deletedFiles: 0, lockedFilesCount: 0 };
    }
    return { clearedBytes: 0, deletedFiles: 0, lockedFilesCount: 1 };
  }
}

function deleteDirectoryContentsSafely(dirPath, fsModule) {
  const st = safeLstat(dirPath, fsModule);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    return { clearedBytes: 0, deletedFiles: 0, lockedFilesCount: 0 };
  }

  let clearedBytes = 0;
  let deletedFiles = 0;
  let lockedFilesCount = 0;

  let entries;
  try {
    entries = fsModule.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { clearedBytes: 0, deletedFiles: 0, lockedFilesCount: 1 };
  }

  for (const entry of entries) {
    const childPath = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const sub = deleteDirectoryContentsSafely(childPath, fsModule);
      clearedBytes += sub.clearedBytes;
      deletedFiles += sub.deletedFiles;
      lockedFilesCount += sub.lockedFilesCount;
    } else if (entry.isFile()) {
      const res = deleteFileSafely(childPath, fsModule);
      clearedBytes += res.clearedBytes;
      deletedFiles += res.deletedFiles;
      lockedFilesCount += res.lockedFilesCount;
    }
  }

  if (lockedFilesCount === 0) {
    try {
      fsModule.rmdirSync(dirPath);
    } catch {
      // Ignore if directory is non-empty or already gone
    }
  }

  return { clearedBytes, deletedFiles, lockedFilesCount };
}

/**
 * Deletes SimMaster derived caches inside `cacheRootDir` (`shaders/`, `physics/`, `manifest.json`,
 * `.manifest.lock`, and stray `*.tmp`/`*.mjb`/`pso_*.bin` files) while strictly preserving
 * Chromium's `Cache_Data/`, `settings.json`, `desktop-config.json`, and `logs/`.
 */
function clearDerivedCacheDirectory(
  cacheRootDir,
  { fsModule = fs, requireDerivedEntries = false } = {},
) {
  const rootStat = safeLstat(cacheRootDir, fsModule);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      clearedBytes: 0,
      deletedFiles: 0,
      lockedFilesCount: 0,
      shaderLockedFilesCount: 0,
      physicsLockedFilesCount: 0,
      shaderCacheCleared: true,
      physicsCacheCleared: true,
    };
  }

  const shadersDir = path.join(cacheRootDir, 'shaders');
  const physicsDir = path.join(cacheRootDir, 'physics');
  const manifestPath = path.join(cacheRootDir, 'manifest.json');
  const lockPath = path.join(cacheRootDir, '.manifest.lock');

  if (requireDerivedEntries) {
    const hasDerived =
      Boolean(safeLstat(shadersDir, fsModule)) ||
      Boolean(safeLstat(physicsDir, fsModule)) ||
      Boolean(safeLstat(manifestPath, fsModule));
    if (!hasDerived) {
      return {
        clearedBytes: 0,
        deletedFiles: 0,
        lockedFilesCount: 0,
        shaderLockedFilesCount: 0,
        physicsLockedFilesCount: 0,
        shaderCacheCleared: true,
        physicsCacheCleared: true,
      };
    }
  }

  let clearedBytes = 0;
  let deletedFiles = 0;
  let lockedFilesCount = 0;

  const shaderRes = deleteDirectoryContentsSafely(shadersDir, fsModule);
  clearedBytes += shaderRes.clearedBytes;
  deletedFiles += shaderRes.deletedFiles;
  lockedFilesCount += shaderRes.lockedFilesCount;

  const physicsRes = deleteDirectoryContentsSafely(physicsDir, fsModule);
  clearedBytes += physicsRes.clearedBytes;
  deletedFiles += physicsRes.deletedFiles;
  lockedFilesCount += physicsRes.lockedFilesCount;

  const manifestRes = deleteFileSafely(manifestPath, fsModule);
  clearedBytes += manifestRes.clearedBytes;
  deletedFiles += manifestRes.deletedFiles;
  lockedFilesCount += manifestRes.lockedFilesCount;

  // Remove cross-process manifest lock if unlocked (do not fail if held transiently)
  if (safeLstat(lockPath, fsModule)?.isFile()) {
    try {
      fsModule.unlinkSync(lockPath);
    } catch {
      // Ignore transient lock
    }
  }

  try {
    const entries = fsModule.readdirSync(cacheRootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (!isDerivedCacheRootFile(entry.name)) continue;
      const res = deleteFileSafely(path.join(cacheRootDir, entry.name), fsModule);
      clearedBytes += res.clearedBytes;
      deletedFiles += res.deletedFiles;
      lockedFilesCount += res.lockedFilesCount;
    }
  } catch {
    // Ignore root enumeration error
  }

  const shaderCacheCleared =
    shaderRes.lockedFilesCount === 0 && !directoryHasRemainingFiles(shadersDir, fsModule);
  const physicsCacheCleared =
    physicsRes.lockedFilesCount === 0 && !directoryHasRemainingFiles(physicsDir, fsModule);

  return {
    clearedBytes,
    deletedFiles,
    lockedFilesCount,
    shaderLockedFilesCount: shaderRes.lockedFilesCount,
    physicsLockedFilesCount: physicsRes.lockedFilesCount,
    shaderCacheCleared,
    physicsCacheCleared,
  };
}

/**
 * Orchestrates full Desktop cache clearing:
 * 1. Requests SimMaster.Engine to stop native render & clear its derived cache
 * 2. Clears Electron browser HTTP/code/GPU shader/CacheStorage/ServiceWorker caches
 *    (strictly preserving localStorage & IndexedDB so Ed25519 identity is never touched)
 * 3. Sweeps all resolved desktop derived cache directories directly on disk
 *    (guaranteeing shaders/ & physics/ are cleared even when Engine is offline)
 */
async function clearDesktopCaches(options = {}) {
  const {
    configDir,
    cacheDir = null,
    userDataDir = null,
    installDir = null,
    platform = process.platform,
    fsModule = fs,
    requestEngineCacheClear = null,
    clearSessionCaches = null,
    logger = null,
  } = options;

  const log = typeof logger === 'function' ? logger : () => {};

  let engineResult = null;
  let clearedBytes = 0;
  let deletedFiles = 0;
  let renderStopped = false;
  let browserCacheCleared = false;
  let errorMessage = null;
  let engineLockedFiles = 0;
  let engineReportedFailure = false;
  let engineRestartRequired = false;

  if (typeof requestEngineCacheClear === 'function') {
    try {
      engineResult = await requestEngineCacheClear();
      if (engineResult && typeof engineResult === 'object') {
        clearedBytes += Number(engineResult.clearedBytes) || 0;
        deletedFiles += Number(engineResult.deletedFiles) || 0;
        renderStopped = Boolean(engineResult.renderStopped);
        const reportedLocked = Number(engineResult.lockedFilesCount);
        if (Number.isFinite(reportedLocked) && reportedLocked > 0) {
          engineLockedFiles = Math.trunc(reportedLocked);
        }
        if (engineResult.restartRequired === true) {
          engineRestartRequired = true;
        }
        if (engineResult.ok === false) {
          engineReportedFailure = true;
          const engineErr = typeof engineResult.error === 'string' && engineResult.error.trim()
            ? engineResult.error.trim()
            : 'Engine cache clear failed';
          errorMessage = errorMessage ? `${errorMessage}; ${engineErr}` : engineErr;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log('WARN', `Engine cache clear request failed; falling back to direct disk sweep: ${msg}`);
    }
  }

  if (typeof clearSessionCaches === 'function') {
    try {
      await clearSessionCaches(ELECTRON_SAFE_CLEAR_STORAGES);
      browserCacheCleared = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = errorMessage ? `${errorMessage}; ${msg}` : msg;
      log('WARN', `Electron session cache clear failed: ${msg}`);
    }
  }

  const extraCacheDirs = [];
  if (engineResult && typeof engineResult.cacheDir === 'string' && engineResult.cacheDir.trim()) {
    extraCacheDirs.push(engineResult.cacheDir.trim());
  }

  const resolved = resolveDesktopCachePaths({
    configDir,
    cacheDir,
    userDataDir,
    installDir,
    extraCacheDirs,
    platform,
  });

  let sweepLockedFiles = 0;
  let allShadersCleared = true;
  let allPhysicsCleared = true;

  for (const candidate of resolved.candidates) {
    const res = clearDerivedCacheDirectory(candidate.dir, {
      fsModule,
      requireDerivedEntries: candidate.requireDerivedEntries,
    });
    clearedBytes += res.clearedBytes;
    deletedFiles += res.deletedFiles;
    sweepLockedFiles += res.lockedFilesCount;
    if (!res.shaderCacheCleared) allShadersCleared = false;
    if (!res.physicsCacheCleared) allPhysicsCleared = false;
  }

  const shaderCachePath =
    (engineResult && typeof engineResult.shaderCachePath === 'string' && engineResult.shaderCachePath.trim()) ||
    resolved.shaderCachePath;

  // Avoid double-counting files locked in a directory swept by both Engine and Desktop,
  // while never discarding locked files or failures reported solely by Engine.
  const lockedFilesCount = Math.max(sweepLockedFiles, engineLockedFiles);
  const shaderCacheCleared =
    allShadersCleared &&
    !(engineReportedFailure && engineResult && engineResult.renderShaderCacheCleared === false) &&
    !(engineReportedFailure && engineResult && engineResult.shaderCacheCleared === false);
  const physicsCacheCleared =
    allPhysicsCleared &&
    !(engineReportedFailure && engineResult && engineResult.physicsCacheCleared === false);
  const restartRequired = lockedFilesCount > 0 || engineRestartRequired;
  const ok = !errorMessage && !engineReportedFailure && lockedFilesCount === 0;

  log(
    'INFO',
    `Desktop cache clear finished: ok=${ok}, deletedFiles=${deletedFiles}, clearedBytes=${clearedBytes}, ` +
      `shaderCacheCleared=${shaderCacheCleared}, physicsCacheCleared=${physicsCacheCleared}, ` +
      `browserCacheCleared=${browserCacheCleared}, renderStopped=${renderStopped}, lockedFiles=${lockedFilesCount}`,
  );

  return {
    ok,
    clearedBytes,
    deletedFiles,
    shaderCacheCleared,
    shaderCachePath,
    physicsCacheCleared,
    browserCacheCleared,
    renderStopped,
    lockedFilesCount,
    restartRequired,
    ...(errorMessage ? { error: errorMessage } : {}),
  };
}

module.exports = {
  ELECTRON_SAFE_CLEAR_STORAGES,
  resolveDesktopCachePaths,
  clearDerivedCacheDirectory,
  clearDesktopCaches,
};
