'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const DEFAULT_RETENTION_DAYS = 7;
const MS_PER_DAY = 86_400_000;
const ACTIVE_LOG_FILENAME = 'desktop.log';
const DESKTOP_LOG_FILE_RE = /^desktop(?:[._-].*)?\.log$/i;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function pad3(n) {
  return String(n).padStart(3, '0');
}

function formatDesktopTimestamp(nowMs = Date.now()) {
  const safeMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const d = new Date(safeMs);
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`
  );
}

function formatArchiveStamp(nowMs = Date.now()) {
  const safeMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const d = new Date(safeMs);
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-` +
    `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  );
}

function formatDesktopLevel(level) {
  switch (String(level || 'INFO').trim().toUpperCase()) {
    case 'ERROR':
      return 'ERROR';
    case 'WARN':
    case 'WARNING':
      return 'WARN ';
    case 'DEBUG':
      return 'DEBUG';
    default:
      return 'INFO ';
  }
}

function formatDesktopLogLine(level, message, nowMs = Date.now()) {
  return `${formatDesktopTimestamp(nowMs)} ${formatDesktopLevel(level)} [DESKTOP] ${String(message ?? '')}\n`;
}

function isDesktopLogFilename(name) {
  return typeof name === 'string' && DESKTOP_LOG_FILE_RE.test(name);
}

function createDesktopLogger({
  logDir,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  retentionDays = DEFAULT_RETENTION_DAYS,
  now = null,
} = {}) {
  const hasCustomClock = typeof now === 'function';
  const getNowMs = hasCustomClock ? now : () => Date.now();
  const resolvedMaxTotalBytes =
    Number.isFinite(maxTotalBytes) && maxTotalBytes > 0 ? Math.floor(maxTotalBytes) : 0;
  const rawMaxFileBytes =
    Number.isFinite(maxFileBytes) && maxFileBytes > 0 ? Math.floor(maxFileBytes) : DEFAULT_MAX_FILE_BYTES;
  const effectiveMaxFileBytes =
    resolvedMaxTotalBytes > 0 ? Math.min(rawMaxFileBytes, resolvedMaxTotalBytes) : rawMaxFileBytes;
  const resolvedRetentionDays =
    Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 0;
  const activeFilePath = path.join(logDir, ACTIVE_LOG_FILENAME);

  function listDesktopLogFiles() {
    if (!logDir || !fs.existsSync(logDir)) return [];
    const entries = fs.readdirSync(logDir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || !isDesktopLogFilename(entry.name)) continue;
      const fullPath = path.join(logDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        files.push({
          name: entry.name,
          fullPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          isActive: entry.name.toLowerCase() === ACTIVE_LOG_FILENAME,
        });
      } catch {
        // Ignore transient or unreadable files.
      }
    }
    return files;
  }

  function allocateArchivePath(nowMs) {
    const stamp = formatArchiveStamp(nowMs);
    for (let seq = 1; seq < 1000; seq += 1) {
      const suffix = seq === 1 ? '' : `_${pad2(seq)}`;
      const candidate = path.join(logDir, `desktop_${stamp}${suffix}.log`);
      if (!fs.existsSync(candidate)) return candidate;
    }
    return path.join(logDir, `desktop_${stamp}_${Math.trunc(nowMs)}.log`);
  }

  function rollActiveFileUnlocked(nowMs) {
    if (!fs.existsSync(activeFilePath)) return null;
    const archivePath = allocateArchivePath(nowMs);
    fs.renameSync(activeFilePath, archivePath);
    if (hasCustomClock) {
      try {
        const ts = new Date(nowMs);
        fs.utimesSync(archivePath, ts, ts);
      } catch {
        // Ignore utimes failure on restricted filesystems.
      }
    }
    return archivePath;
  }

  function prune(reserveBytes = 0, { pruneExpiredActive = false } = {}) {
    let deleted = 0;
    try {
      const nowMs = getNowMs();
      let files = listDesktopLogFiles();
      if (files.length === 0) return 0;

      // 1. Time-based retention pruning (default 7 days)
      if (resolvedRetentionDays > 0) {
        const cutoffMs = nowMs - resolvedRetentionDays * MS_PER_DAY;
        const surviving = [];
        for (const file of files) {
          if (file.mtimeMs < cutoffMs && (!file.isActive || pruneExpiredActive)) {
            try {
              fs.unlinkSync(file.fullPath);
              deleted += 1;
              continue;
            } catch {
              // Keep in list if locked.
            }
          }
          surviving.push(file);
        }
        files = surviving;
      }

      // 2. Total size cap pruning across desktop*.log (default 10 MB)
      if (resolvedMaxTotalBytes > 0) {
        let totalBytes = files.reduce((sum, f) => sum + f.size, 0);
        const safeReserve = Math.max(0, Number.isFinite(reserveBytes) ? reserveBytes : 0);
        if (totalBytes + safeReserve > resolvedMaxTotalBytes) {
          const archived = files
            .filter((f) => !f.isActive)
            .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
          for (const file of archived) {
            if (totalBytes + safeReserve <= resolvedMaxTotalBytes) break;
            try {
              fs.unlinkSync(file.fullPath);
              totalBytes = Math.max(0, totalBytes - file.size);
              deleted += 1;
            } catch {
              // Skip locked archive and continue to next oldest.
            }
          }
        }
      }
    } catch {
      // Never throw from log housekeeping.
    }
    return deleted;
  }

  let dirEnsured = false;
  let currentSize = 0;

  // Startup housekeeping: expire stale logs, roll an oversized leftover active file, and enforce size cap.
  try {
    prune(0, { pruneExpiredActive: true });
    if (fs.existsSync(activeFilePath)) {
      const stat = fs.statSync(activeFilePath);
      if (stat.size >= effectiveMaxFileBytes) {
        rollActiveFileUnlocked(getNowMs());
        prune(0);
        currentSize = 0;
      } else {
        currentSize = stat.size;
      }
      dirEnsured = true;
    }
  } catch {
    // Ignore read-only directory errors on startup.
  }

  const pendingQueue = [];
  let flushScheduled = false;
  let flushingAsync = false;
  let flushWaiters = [];

  function resolveWaiters() {
    if (flushingAsync || flushScheduled || pendingQueue.length > 0) return;
    const waiters = flushWaiters;
    flushWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function nextBatch() {
    if (pendingQueue.length === 0) return null;
    const first = pendingQueue[0];
    if (currentSize > 0 && currentSize + first.bytes > effectiveMaxFileBytes) {
      return { rotateNowMs: first.nowMs, reserveBytes: first.bytes, chunk: '', bytes: 0, lastNowMs: first.nowMs };
    }
    let chunk = '';
    let bytes = 0;
    let lastNowMs = first.nowMs;
    while (pendingQueue.length > 0) {
      const item = pendingQueue[0];
      if (bytes > 0 && currentSize + bytes + item.bytes > effectiveMaxFileBytes) break;
      pendingQueue.shift();
      chunk += item.line;
      bytes += item.bytes;
      lastNowMs = item.nowMs;
      if (currentSize + bytes >= effectiveMaxFileBytes) break;
    }
    return { rotateNowMs: null, reserveBytes: 0, chunk, bytes, lastNowMs };
  }

  async function drainAsync() {
    if (flushingAsync) return;
    flushingAsync = true;
    try {
      while (pendingQueue.length > 0) {
        try {
          if (!dirEnsured) {
            await fsp.mkdir(logDir, { recursive: true });
            dirEnsured = true;
          }
          const batch = nextBatch();
          if (!batch) break;
          if (batch.rotateNowMs !== null) {
            rollActiveFileUnlocked(batch.rotateNowMs);
            prune(batch.reserveBytes);
            currentSize = 0;
            continue;
          }
          await fsp.appendFile(activeFilePath, batch.chunk, 'utf8');
          currentSize += batch.bytes;
          if (hasCustomClock) {
            const ts = new Date(batch.lastNowMs);
            await fsp.utimes(activeFilePath, ts, ts).catch(() => {});
          }
        } catch {
          // Drop failed batch in read-only locations without crashing or looping forever.
          dirEnsured = false;
          pendingQueue.length = 0;
          break;
        }
      }
    } finally {
      flushingAsync = false;
      if (pendingQueue.length > 0) {
        scheduleFlush();
      } else {
        resolveWaiters();
      }
    }
  }

  function scheduleFlush() {
    if (flushScheduled || flushingAsync) return;
    flushScheduled = true;
    setImmediate(() => {
      flushScheduled = false;
      void drainAsync();
    });
  }

  function flushSync() {
    while (pendingQueue.length > 0) {
      try {
        if (!dirEnsured) {
          fs.mkdirSync(logDir, { recursive: true });
          dirEnsured = true;
        }
        const batch = nextBatch();
        if (!batch) break;
        if (batch.rotateNowMs !== null) {
          rollActiveFileUnlocked(batch.rotateNowMs);
          prune(batch.reserveBytes);
          currentSize = 0;
          continue;
        }
        fs.appendFileSync(activeFilePath, batch.chunk, 'utf8');
        currentSize += batch.bytes;
        if (hasCustomClock) {
          try {
            const ts = new Date(batch.lastNowMs);
            fs.utimesSync(activeFilePath, ts, ts);
          } catch {
            // Ignore utimes errors.
          }
        }
      } catch {
        dirEnsured = false;
        pendingQueue.length = 0;
        break;
      }
    }
    resolveWaiters();
  }

  function flush() {
    if (!flushingAsync && !flushScheduled && pendingQueue.length === 0) {
      return Promise.resolve();
    }
    if (!flushingAsync && !flushScheduled) {
      scheduleFlush();
    }
    return new Promise((resolve) => {
      flushWaiters.push(resolve);
    });
  }

  function append(level, message) {
    const nowMs = getNowMs();
    const line = formatDesktopLogLine(level, message, nowMs);
    pendingQueue.push({
      line,
      bytes: Buffer.byteLength(line, 'utf8'),
      nowMs,
    });
    scheduleFlush();
    return line;
  }

  return {
    logDir,
    activeFilePath,
    maxFileBytes: effectiveMaxFileBytes,
    maxTotalBytes: resolvedMaxTotalBytes,
    retentionDays: resolvedRetentionDays,
    formatLine: (level, message) => formatDesktopLogLine(level, message, getNowMs()),
    append,
    flush,
    flushSync,
    prune,
  };
}

module.exports = {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_RETENTION_DAYS,
  ACTIVE_LOG_FILENAME,
  formatDesktopTimestamp,
  formatDesktopLevel,
  formatDesktopLogLine,
  isDesktopLogFilename,
  createDesktopLogger,
};
