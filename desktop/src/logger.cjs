'use strict';

const fs = require('node:fs');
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
    return path.join(logDir, `desktop_${stamp}_${Date.now()}.log`);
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

  // Startup housekeeping: expire stale logs, roll an oversized leftover active file, and enforce size cap.
  try {
    prune(0, { pruneExpiredActive: true });
    if (fs.existsSync(activeFilePath)) {
      const stat = fs.statSync(activeFilePath);
      if (stat.size >= effectiveMaxFileBytes) {
        rollActiveFileUnlocked(getNowMs());
        prune(0);
      }
    }
  } catch {
    // Ignore read-only directory errors on startup.
  }

  function append(level, message) {
    const nowMs = getNowMs();
    const line = formatDesktopLogLine(level, message, nowMs);
    try {
      fs.mkdirSync(logDir, { recursive: true });
      const incomingBytes = Buffer.byteLength(line, 'utf8');
      if (fs.existsSync(activeFilePath)) {
        const currentSize = fs.statSync(activeFilePath).size;
        if (currentSize > 0 && currentSize + incomingBytes > effectiveMaxFileBytes) {
          rollActiveFileUnlocked(nowMs);
          prune(incomingBytes);
        }
      }
      fs.appendFileSync(activeFilePath, line, 'utf8');
      if (hasCustomClock) {
        try {
          const ts = new Date(nowMs);
          fs.utimesSync(activeFilePath, ts, ts);
        } catch {
          // Ignore utimes errors.
        }
      }
    } catch {
      // Ignore file logging failures in read-only locations.
    }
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
