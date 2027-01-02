'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_RETENTION_DAYS,
  formatDesktopLogLine,
  isDesktopLogFilename,
  createDesktopLogger,
} = require('../src/logger.cjs');

test('desktop logger exposes aligned 2MB/10MB/7d defaults and YYYY-MM-DD HH:mm:ss.SSS LEVEL [DESKTOP] format', () => {
  assert.equal(DEFAULT_MAX_FILE_BYTES, 2 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_TOTAL_BYTES, 10 * 1024 * 1024);
  assert.equal(DEFAULT_RETENTION_DAYS, 7);

  const sampleMs = new Date(2026, 11, 26, 9, 8, 7, 42).getTime();
  assert.equal(
    formatDesktopLogLine('INFO', 'Engine online', sampleMs),
    '2026-12-26 09:08:07.042 INFO  [DESKTOP] Engine online\n',
  );
  assert.equal(
    formatDesktopLogLine('WARN', 'GPU fallback', sampleMs),
    '2026-12-26 09:08:07.042 WARN  [DESKTOP] GPU fallback\n',
  );
  assert.equal(
    formatDesktopLogLine('ERROR', 'Spawn failed', sampleMs),
    '2026-12-26 09:08:07.042 ERROR [DESKTOP] Spawn failed\n',
  );
  assert.equal(
    formatDesktopLogLine('DEBUG', 'SHM tick', sampleMs),
    '2026-12-26 09:08:07.042 DEBUG [DESKTOP] SHM tick\n',
  );

  assert.equal(isDesktopLogFilename('desktop.log'), true);
  assert.equal(isDesktopLogFilename('desktop_20261226-090807.log'), true);
  assert.equal(isDesktopLogFilename('desktop.1.log'), true);
  assert.equal(isDesktopLogFilename('SimMasterEngine_2026-12-26.log'), false);
  assert.equal(isDesktopLogFilename('render_2026-12-26.log'), false);
});

test('desktop logger rolls active desktop.log asynchronously and enforces total size cap without touching engine/render logs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-desktop-log-'));
  try {
    // Unrelated logs must never be pruned by desktop logger
    const engineLog = path.join(tmpDir, 'SimMasterEngine_2026-12-26_09-00-00.log');
    fs.writeFileSync(engineLog, 'engine-keep\n', 'utf8');

    let clockMs = new Date(2026, 11, 26, 10, 0, 0, 0).getTime();
    const logger = createDesktopLogger({
      logDir: tmpDir,
      maxFileBytes: 420,
      maxTotalBytes: 1200,
      retentionDays: 7,
      now: () => (clockMs += 1000),
    });

    // Write enough lines to force multiple rolls and oldest-archive eviction
    for (let i = 1; i <= 25; i += 1) {
      logger.append('INFO', `line-${String(i).padStart(2, '0')}-${'x'.repeat(80)}`);
    }
    // Buffered asynchronously before flushing
    assert.equal(fs.existsSync(path.join(tmpDir, 'desktop.log')), false);
    await logger.flush();

    const desktopFiles = fs
      .readdirSync(tmpDir)
      .filter((name) => isDesktopLogFilename(name))
      .map((name) => ({
        name,
        size: fs.statSync(path.join(tmpDir, name)).size,
      }));

    assert.ok(desktopFiles.some((f) => f.name === 'desktop.log'), 'active desktop.log should exist');
    assert.ok(desktopFiles.length >= 2, 'should rotate into archive files');
    const totalBytes = desktopFiles.reduce((sum, f) => sum + f.size, 0);
    assert.ok(totalBytes <= 1200, `total desktop log bytes (${totalBytes}) must stay <= 1200`);
    for (const f of desktopFiles) {
      assert.ok(f.size <= 420, `each desktop log file (${f.name}: ${f.size}) must stay <= 420`);
    }

    // Newest line survives in desktop.log; oldest rolled archive was evicted
    const activeText = fs.readFileSync(path.join(tmpDir, 'desktop.log'), 'utf8');
    assert.match(activeText, /line-25-/);
    const allDesktopText = desktopFiles
      .map((f) => fs.readFileSync(path.join(tmpDir, f.name), 'utf8'))
      .join('\n');
    assert.doesNotMatch(allDesktopText, /line-01-/);

    // Unrelated engine log untouched
    assert.equal(fs.existsSync(engineLog), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('desktop logger prunes desktop*.log files older than 7 days on startup while preserving fresh logs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-desktop-age-'));
  try {
    const nowMs = new Date(2026, 11, 26, 12, 0, 0, 0).getTime();
    const dayMs = 86_400_000;

    const expiredArchive = path.join(tmpDir, 'desktop_20261210-100000.log');
    const expiredActive = path.join(tmpDir, 'desktop.log');
    const freshArchive = path.join(tmpDir, 'desktop_20261224-100000.log');
    const unrelatedOld = path.join(tmpDir, 'render_20261201.log');

    fs.writeFileSync(expiredArchive, 'stale-archive\n', 'utf8');
    fs.writeFileSync(expiredActive, 'stale-active\n', 'utf8');
    fs.writeFileSync(freshArchive, 'fresh-archive\n', 'utf8');
    fs.writeFileSync(unrelatedOld, 'render-keep\n', 'utf8');

    const oldDate = new Date(nowMs - 10 * dayMs);
    const freshDate = new Date(nowMs - 2 * dayMs);
    fs.utimesSync(expiredArchive, oldDate, oldDate);
    fs.utimesSync(expiredActive, oldDate, oldDate);
    fs.utimesSync(freshArchive, freshDate, freshDate);
    fs.utimesSync(unrelatedOld, oldDate, oldDate);

    const logger = createDesktopLogger({
      logDir: tmpDir,
      retentionDays: 7,
      now: () => nowMs,
    });

    assert.equal(fs.existsSync(expiredArchive), false, 'expired archive > 7d should be deleted');
    assert.equal(fs.existsSync(expiredActive), false, 'expired active desktop.log > 7d should be deleted on startup');
    assert.equal(fs.existsSync(freshArchive), true, 'fresh archive within 7d should survive');
    assert.equal(fs.existsSync(unrelatedOld), true, 'non-desktop logs should never be deleted');

    logger.append('INFO', 'fresh startup line');
    logger.flushSync();
    const activeText = fs.readFileSync(path.join(tmpDir, 'desktop.log'), 'utf8');
    assert.match(activeText, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} INFO  \[DESKTOP\] fresh startup line$/m);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
