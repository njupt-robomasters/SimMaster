'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  UPDATE_STAGING_DIRNAME, UPDATE_BACKUP_DIRNAME, launchDetachedSwapUpdater, cleanupUpdateBackup,
} = require('../src/updater.cjs');

test('generated Windows swap script executes end-to-end swap, backup, relaunch, and cleanup cleanly', { skip: process.platform !== 'win32' }, async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-live-swap-'));
  try {
    const installDir = path.join(tmpDir, 'app');
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const markerFile = path.join(tmpDir, 'relaunched-args.txt');
    const exePath = path.join(installDir, 'SimMaster.cmd');

    await fsp.mkdir(stagedDir, { recursive: true });
    // Old installed files
    await fsp.writeFile(path.join(installDir, 'version.txt'), '0.13.0', 'utf8');
    await fsp.writeFile(path.join(installDir, 'obsolete-old.txt'), 'OLD', 'utf8');
    await fsp.writeFile(exePath, '@echo off\r\nexit /b 0\r\n', 'utf8');

    // New staged files
    await fsp.writeFile(path.join(stagedDir, 'version.txt'), '0.14.0', 'utf8');
    await fsp.writeFile(
      path.join(stagedDir, 'SimMaster.cmd'),
      `@echo off\r\necho %* > "${markerFile}"\r\nexit /b 0\r\n`,
      'utf8',
    );

    const launch = launchDetachedSwapUpdater({
      installDir,
      stagedDir,
      exePath,
      parentPid: 0, // no live parent to wait for
      platform: 'win32',
      currentVersion: '0.13.0',
      tempDir: tmpDir,
      dryRun: true,
    });

    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launch.scriptPath],
      { stdio: 'pipe', windowsHide: true },
    );

    // Wait briefly for detached cmd.exe relaunch to flush markerFile
    for (let i = 0; i < 40 && !fs.existsSync(markerFile); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }

    assert.equal(await fsp.readFile(path.join(installDir, 'version.txt'), 'utf8'), '0.14.0');
    assert.equal(fs.existsSync(path.join(installDir, 'obsolete-old.txt')), false);
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_STAGING_DIRNAME)), false);
    assert.equal(
      await fsp.readFile(path.join(installDir, UPDATE_BACKUP_DIRNAME, 'version.txt'), 'utf8'),
      '0.13.0',
    );
    assert.ok(fs.existsSync(markerFile), 'updated executable should have relaunched');
    const relaunchedArgs = (await fsp.readFile(markerFile, 'utf8')).trim();
    assert.match(relaunchedArgs, /--updated-from=0\.13\.0/);

    // Healthy startup cleanup removes .prev-backup
    const cleanup = await cleanupUpdateBackup(installDir);
    assert.equal(cleanup.cleanedBackup, true);
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_BACKUP_DIRNAME)), false);
    assert.equal(await fsp.readFile(path.join(installDir, 'version.txt'), 'utf8'), '0.14.0');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('generated Windows swap script mid-Step-2 rollback preserves unbacked-up install files cleanly', { skip: process.platform !== 'win32' }, async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-midstep2-rollback-'));
  let locker = null;
  try {
    const installDir = path.join(tmpDir, 'app');
    const lockedDir = path.join(installDir, 'm_locked');
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const exePath = path.join(installDir, 'SimMaster.exe');

    await fsp.mkdir(lockedDir, { recursive: true });
    await fsp.mkdir(stagedDir, { recursive: true });

    // Items before, at, and after the locked directory so Step 2 fails halfway
    await fsp.writeFile(path.join(installDir, 'a_first.txt'), 'OLD-A-BACKED-UP', 'utf8');
    await fsp.writeFile(path.join(lockedDir, 'keep.txt'), 'OLD-LOCKED-SUBDIR', 'utf8');
    await fsp.writeFile(path.join(installDir, 'z_untouched.txt'), 'OLD-Z-UNTOUCHED', 'utf8');

    // Staged update files that must NOT be installed when Step 2 fails
    await fsp.writeFile(path.join(stagedDir, 'new_only.txt'), 'NEW-STAGED', 'utf8');

    // Hold a live OS directory lock on m_locked by running a child process with cwd=lockedDir
    locker = spawn(
      process.execPath,
      ['-e', 'process.stdout.write("LOCKED\\n"); setInterval(() => {}, 1000);'],
      { cwd: lockedDir, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for lock holder')), 5000);
      locker.stdout.on('data', (chunk) => {
        if (String(chunk).includes('LOCKED')) {
          clearTimeout(timer);
          resolve();
        }
      });
      locker.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const launch = launchDetachedSwapUpdater({
      installDir,
      stagedDir,
      exePath,
      parentPid: 0,
      platform: 'win32',
      currentVersion: '0.13.0',
      moveRetrySeconds: 1,
      tempDir: tmpDir,
      dryRun: true,
    });

    let scriptFailed = false;
    try {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launch.scriptPath],
        { stdio: 'pipe', windowsHide: true },
      );
    } catch (err) {
      scriptFailed = err && err.status === 1;
    }
    assert.equal(scriptFailed, true, 'swap script should exit 1 when Step 2 hits a locked entry');

    // Release directory lock before verifying & cleaning up
    locker.kill();
    await new Promise((resolve) => locker.once('exit', resolve));
    locker = null;

    // 1. Items moved to .prev-backup before the failure MUST be restored
    assert.equal(
      await fsp.readFile(path.join(installDir, 'a_first.txt'), 'utf8'),
      'OLD-A-BACKED-UP',
    );
    // 2. Locked item MUST remain intact
    assert.equal(
      await fsp.readFile(path.join(lockedDir, 'keep.txt'), 'utf8'),
      'OLD-LOCKED-SUBDIR',
    );
    // 3. Untouched items AFTER the failing item MUST NEVER be deleted by rollback
    assert.equal(
      await fsp.readFile(path.join(installDir, 'z_untouched.txt'), 'utf8'),
      'OLD-Z-UNTOUCHED',
    );
    // 4. Staged files MUST NOT have been moved into installDir, and .prev-backup is cleaned up
    assert.equal(fs.existsSync(path.join(installDir, 'new_only.txt')), false);
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_BACKUP_DIRNAME)), false);
    assert.equal(
      await fsp.readFile(path.join(stagedDir, 'new_only.txt'), 'utf8'),
      'NEW-STAGED',
    );

    // Also verify pre-Step-2 failure (missing $StagedDir) preserves live install files
    // and never overwrites them with a pre-existing stale .prev-backup
    const staleBackup = path.join(installDir, UPDATE_BACKUP_DIRNAME);
    await fsp.mkdir(staleBackup, { recursive: true });
    await fsp.writeFile(path.join(staleBackup, 'a_first.txt'), 'STALE-BACKUP-DO-NOT-RESTORE', 'utf8');
    const missingStageLaunch = launchDetachedSwapUpdater({
      installDir,
      stagedDir: path.join(installDir, UPDATE_STAGING_DIRNAME, 'does-not-exist'),
      exePath,
      parentPid: 0,
      platform: 'win32',
      currentVersion: '0.13.0',
      tempDir: tmpDir,
      dryRun: true,
    });
    let missingStageFailed = false;
    try {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', missingStageLaunch.scriptPath],
        { stdio: 'pipe', windowsHide: true },
      );
    } catch (err) {
      missingStageFailed = err && err.status === 1;
    }
    assert.equal(missingStageFailed, true);
    assert.equal(
      await fsp.readFile(path.join(installDir, 'a_first.txt'), 'utf8'),
      'OLD-A-BACKED-UP',
    );
    assert.equal(
      await fsp.readFile(path.join(installDir, 'z_untouched.txt'), 'utf8'),
      'OLD-Z-UNTOUCHED',
    );
  } finally {
    if (locker && locker.exitCode === null) {
      locker.kill();
      await new Promise((resolve) => locker.once('exit', resolve));
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('generated Windows swap script Step-3 rollback merges into surviving directory without nesting and relaunches previous executable', { skip: process.platform !== 'win32' }, async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-step3-rollback-'));
  let locker = null;
  try {
    const installDir = path.join(tmpDir, 'app');
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const exePath = path.join(installDir, 'SimMaster.cmd');
    const rollbackMarker = path.join(tmpDir, 'rollback-relaunched.txt');

    // Existing installation with resources/app/version.txt and SimMaster.cmd
    await fsp.mkdir(path.join(installDir, 'resources', 'app'), { recursive: true });
    await fsp.writeFile(path.join(installDir, 'resources', 'app', 'version.txt'), 'OLD-0.13.0', 'utf8');
    await fsp.writeFile(
      exePath,
      `@echo off\r\necho ROLLBACK_OK > "${rollbackMarker}"\r\nexit /b 0\r\n`,
      'utf8',
    );

    // Staged update has a valid resources/ folder AND a second locked folder that forces Step 3 to fail halfway
    const stagedResources = path.join(stagedDir, 'resources', 'app');
    const stagedLocked = path.join(stagedDir, 'z_locked_stage');
    await fsp.mkdir(stagedResources, { recursive: true });
    await fsp.mkdir(stagedLocked, { recursive: true });
    await fsp.writeFile(path.join(stagedResources, 'version.txt'), 'NEW-0.14.0', 'utf8');
    await fsp.writeFile(path.join(stagedLocked, 'payload.txt'), 'STAGED-LOCKED', 'utf8');

    // Lock z_locked_stage so Step 3 moves resources/ into installDir, then fails on z_locked_stage;
    // simultaneously create a surviving dir in installDir by holding a lock on stagedResources? Wait:
    // we can inject a hook or pre-test surviving target dir by locking a directory inside staged/resources AFTER move?
    // Even cleaner: lock stagedLocked so Step 3 fails after moving resources/, AND verify Restore-DirectoryContents directly
    // when installDir\resources survives (e.g. hold cwd lock on staged\resources\surviving -> moves? No, cwd blocks Move-Item).
    // Instead, create a file inside installDir\resources via a tiny ReadOnly/surviving directory scenario or lock z_locked_stage:
    locker = spawn(
      process.execPath,
      ['-e', 'process.stdout.write("LOCKED\\n"); setInterval(() => {}, 1000);'],
      { cwd: stagedLocked, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for stage locker')), 5000);
      locker.stdout.on('data', (chunk) => {
        if (String(chunk).includes('LOCKED')) {
          clearTimeout(timer);
          resolve();
        }
      });
      locker.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const launch = launchDetachedSwapUpdater({
      installDir,
      stagedDir,
      exePath,
      parentPid: 0,
      platform: 'win32',
      currentVersion: '0.13.0',
      moveRetrySeconds: 1,
      tempDir: tmpDir,
      dryRun: true,
    });

    // Inject a pre-existing surviving directory at $InstallDir\resources right before backup restore
    // by simulating Remove-Item failing to remove resources\ (still present on disk) during Step-3 rollback.
    const patchedScript = launch.scriptContent.replace(
      '$rollbackOk = $true',
      'New-Item -ItemType Directory -Path (Join-Path $InstallDir \'resources\\app\') -Force | Out-Null\r\n  $rollbackOk = $true',
    );
    await fsp.writeFile(launch.scriptPath, `\uFEFF${patchedScript}`, 'utf8');

    let scriptFailed = false;
    try {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launch.scriptPath],
        { stdio: 'pipe', windowsHide: true },
      );
    } catch (err) {
      scriptFailed = err && err.status === 1;
    }
    assert.equal(scriptFailed, true, 'swap script should exit 1 when Step 3 fails');

    // Wait briefly for rollback relaunch of previous SimMaster.cmd
    for (let i = 0; i < 40 && !fs.existsSync(rollbackMarker); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }

    // 1. Old resources/app/version.txt restored at exact path (NO resources/resources nesting!)
    assert.equal(
      await fsp.readFile(path.join(installDir, 'resources', 'app', 'version.txt'), 'utf8'),
      'OLD-0.13.0',
    );
    assert.equal(
      fs.existsSync(path.join(installDir, 'resources', 'resources')),
      false,
      'Step-3 rollback must NEVER nest backup into resources/resources',
    );
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_BACKUP_DIRNAME)), false);
    // 2. Previous executable was relaunched after clean rollback
    assert.ok(fs.existsSync(rollbackMarker), 'previous executable should be relaunched after rollback');
    assert.match(await fsp.readFile(rollbackMarker, 'utf8'), /ROLLBACK_OK/);
    // 3. Updater log written to %TEMP%\simmaster-updater.log
    assert.equal(fs.existsSync(path.join(os.tmpdir(), 'simmaster-updater.log')), true);
  } finally {
    if (locker && locker.exitCode === null) {
      locker.kill();
      await new Promise((resolve) => locker.once('exit', resolve));
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
