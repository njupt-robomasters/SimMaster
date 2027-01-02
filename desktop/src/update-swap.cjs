'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UPDATE_STAGING_DIRNAME = '.update';
const UPDATE_BACKUP_DIRNAME = '.prev-backup';

function isMacAppBundleDir(installDir, platform = process.platform) {
  if (platform !== 'darwin' || typeof installDir !== 'string' || !installDir.trim()) return false;
  return path.basename(path.resolve(installDir)).toLowerCase().endsWith('.app');
}

/**
 * Resolves staging and backup directories on the same filesystem as the install target.
 * For macOS `.app` bundles, staging/backup sit as hidden siblings beside `SimMaster.app`
 * so the signed bundle itself is replaced atomically without modifying its interior.
 */
function resolveUpdateWorkPaths(installDir, platform = process.platform) {
  const resolvedInstall = path.resolve(installDir);
  if (isMacAppBundleDir(resolvedInstall, platform)) {
    const parentDir = path.dirname(resolvedInstall);
    const bundleName = path.basename(resolvedInstall);
    return {
      isAppBundle: true,
      installDir: resolvedInstall,
      parentDir,
      bundleName,
      writableCheckDir: parentDir,
      updateDir: path.join(parentDir, `.${bundleName}${UPDATE_STAGING_DIRNAME}`),
      backupDir: path.join(parentDir, `.${bundleName}${UPDATE_BACKUP_DIRNAME}`),
    };
  }
  return {
    isAppBundle: false,
    installDir: resolvedInstall,
    parentDir: path.dirname(resolvedInstall),
    bundleName: null,
    writableCheckDir: resolvedInstall,
    updateDir: path.join(resolvedInstall, UPDATE_STAGING_DIRNAME),
    backupDir: path.join(resolvedInstall, UPDATE_BACKUP_DIRNAME),
  };
}

function resolvePowerShellExecutable(env = process.env, existsSyncImpl = fs.existsSync) {
  const systemRoot = (env && (env.SystemRoot || env.SYSTEMROOT || env.windir)) || 'C:\\Windows';
  const absolute = path.win32.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  if (process.platform === 'win32') {
    return existsSyncImpl(absolute) ? absolute : 'powershell.exe';
  }
  return absolute;
}

function escapePowerShellSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Quotes a single CLI argument for Windows CreateProcess / PowerShell 5.1
 * `Start-Process -ArgumentList`, which joins array elements with spaces
 * without quoting elements that contain whitespace or double quotes.
 */
function quoteWindowsArg(value) {
  const s = String(value);
  if (s.length === 0) {
    return '""';
  }
  if (!/[\s"]/.test(s)) {
    return s;
  }
  const escaped = s
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/g, '$1$1');
  return `"${escaped}"`;
}

function escapePosixSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

// Wait for the parent and embedded engine, preserve user_data, back up the existing
// installation, and roll back cleanly with original relaunch arguments on failure.
function buildSwapScript({
  installDir,
  stagedDir,
  exePath,
  parentPid,
  platform = process.platform,
  currentVersion = '0.0.0',
  waitTimeoutSeconds = 15,
  moveRetrySeconds = 10,
  relaunchArgs = [],
  logFilePath = null,
} = {}) {
  const resolvedInstall = path.resolve(installDir);
  const resolvedStaged = path.resolve(stagedDir);
  const resolvedExe = path.resolve(exePath);
  const safePid = Number.isInteger(parentPid) && parentPid > 0 ? parentPid : 0;
  const safeOldVer = String(currentVersion || '0.0.0').replace(/[^A-Za-z0-9._+-]/g, '');
  const safeWaitSec = Math.max(1, Math.min(60, Math.round(waitTimeoutSeconds || 15)));
  const safeMoveRetrySec = Math.max(0, Math.min(30, Math.round(moveRetrySeconds ?? 10)));
  const extraArgs = Array.isArray(relaunchArgs) ? relaunchArgs.map((a) => String(a)) : [];
  const allRelaunchArgs = [`--updated-from=${safeOldVer}`, ...extraArgs];
  const workPaths = resolveUpdateWorkPaths(resolvedInstall, platform);
  const options = {
    resolvedInstall,
    resolvedStaged,
    resolvedExe,
    safePid,
    safeWaitSec,
    safeMoveRetrySec,
    allRelaunchArgs,
    rollbackArgs: extraArgs,
    logFilePath: logFilePath ? path.resolve(logFilePath) : null,
    workPaths,
  };
  const windows = platform === 'win32';
  const scriptContent = windows
    ? powerShellSwapScript(options)
    : workPaths.isAppBundle
      ? macAppBundleSwapScript(options)
      : posixSwapScript(options);
  return {
    extension: windows ? '.ps1' : '.sh',
    scriptContent,
    relaunchArgs: allRelaunchArgs,
    rollbackArgs: extraArgs,
  };
}

function powerShellSwapScript({
  resolvedInstall,
  resolvedStaged,
  resolvedExe,
  safePid,
  safeWaitSec,
  safeMoveRetrySec,
  allRelaunchArgs,
  rollbackArgs,
  logFilePath,
}) {
  const psArgArray = allRelaunchArgs
    .map((arg) => escapePowerShellSingleQuoted(quoteWindowsArg(arg)))
    .join(', ');
  const psRollbackArray = rollbackArgs
    .map((arg) => escapePowerShellSingleQuoted(quoteWindowsArg(arg)))
    .join(', ');
  const logLine = logFilePath
    ? `$LogPath = ${escapePowerShellSingleQuoted(logFilePath)}`
    : "$LogPath = Join-Path $env:TEMP 'simmaster-updater.log'";
  return [
    '$ErrorActionPreference = "Stop"',
    `$InstallDir = ${escapePowerShellSingleQuoted(resolvedInstall)}`,
    `$StagedDir = ${escapePowerShellSingleQuoted(resolvedStaged)}`,
    `$ExePath = ${escapePowerShellSingleQuoted(resolvedExe)}`,
    `$ParentPid = ${safePid}`,
    `$UpdateDirName = ${escapePowerShellSingleQuoted(UPDATE_STAGING_DIRNAME)}`,
    `$BackupDirName = ${escapePowerShellSingleQuoted(UPDATE_BACKUP_DIRNAME)}`,
    '$BackupDir = Join-Path $InstallDir $BackupDirName',
    '$UpdateDir = Join-Path $InstallDir $UpdateDirName',
    `$RelaunchArgs = @(${psArgArray})`,
    `$RollbackArgs = @(${psRollbackArray})`,
    logLine,
    '',
    'function Write-UpdaterLog([string]$Message) {',
    '  try {',
    "    $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff')",
    '    Add-Content -LiteralPath $LogPath -Value "[$ts] $Message" -Encoding UTF8 -ErrorAction SilentlyContinue',
    '  } catch {}',
    '}',
    '',
    `function Move-ItemWithRetry([string]$Source, [string]$Destination, [int]$MaxSeconds = ${safeMoveRetrySec}) {`,
    '  $retryDeadline = (Get-Date).AddSeconds($MaxSeconds)',
    '  $delayMs = 150',
    '  $attempt = 0',
    '  while ($true) {',
    '    $attempt++',
    '    try {',
    '      Move-Item -LiteralPath $Source -Destination $Destination -Force -ErrorAction Stop',
    '      return',
    '    } catch {',
    '      if ((Get-Date) -ge $retryDeadline) {',
    '        Write-UpdaterLog "Move-Item failed after $attempt attempt(s): $Source -> $Destination : $($_.Exception.Message)"',
    '        throw',
    '      }',
    '      Write-UpdaterLog "Retrying Move-Item (attempt $attempt, wait ${delayMs}ms): $Source -> $Destination : $($_.Exception.Message)"',
    '      Start-Sleep -Milliseconds $delayMs',
    '      $delayMs = [Math]::Min(1000, [int]($delayMs * 1.6))',
    '    }',
    '  }',
    '}',
    '',
    'function Restore-DirectoryContents([string]$SrcDir, [string]$DstDir) {',
    '  if (-not (Test-Path -LiteralPath $DstDir -PathType Container)) {',
    '    New-Item -ItemType Directory -Path $DstDir -Force | Out-Null',
    '  }',
    '  foreach ($child in (Get-ChildItem -LiteralPath $SrcDir -Force)) {',
    '    $childDst = Join-Path $DstDir $child.Name',
    '    if ($child.PSIsContainer) {',
    '      Restore-DirectoryContents -SrcDir $child.FullName -DstDir $childDst',
    '    } else {',
    '      Copy-Item -LiteralPath $child.FullName -Destination $childDst -Force -ErrorAction Stop',
    '    }',
    '  }',
    '}',
    '',
    'Write-UpdaterLog "Starting update swap in $InstallDir (parentPid=$ParentPid)"',
    '',
    '# 1. Wait for parent process to exit (up to 15s) so all DLL/EXE locks release',
    'if ($ParentPid -gt 0) {',
    `  $deadline = (Get-Date).AddSeconds(${safeWaitSec})`,
    '  while ((Get-Date) -lt $deadline) {',
    '    $proc = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue',
    '    if (-not $proc) { break }',
    '    Start-Sleep -Milliseconds 250',
    '  }',
    '  Start-Sleep -Milliseconds 300',
    '}',
    '',
    '# Wait briefly for child processes running from inside $InstallDir to exit',
    "$installPrefix = $InstallDir.TrimEnd('\\', '/') + '\\'",
    '$childDeadline = (Get-Date).AddSeconds(5)',
    'while ((Get-Date) -lt $childDeadline) {',
    '  $stragglers = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '    $_.ProcessId -ne $PID -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($installPrefix, [System.StringComparison]::OrdinalIgnoreCase)',
    '  })',
    '  if ($stragglers.Count -eq 0) { break }',
    '  Write-UpdaterLog "Waiting for $($stragglers.Count) child process(es) under $InstallDir to exit"',
    '  Start-Sleep -Milliseconds 250',
    '}',
    '',
    '$backupPrepared = $false',
    '$step3Started = $false',
    'try {',
    '  if (-not (Test-Path -LiteralPath $StagedDir)) {',
    '    throw "Staged update directory not found: $StagedDir"',
    '  }',
    '  if (Test-Path -LiteralPath $BackupDir) {',
    '    Remove-Item -LiteralPath $BackupDir -Recurse -Force',
    '  }',
    '  New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null',
    '  $backupPrepared = $true',
    '',
    '  # 2. Move existing install files (excluding user_data, .update and .prev-backup) to .prev-backup',
    '  Write-UpdaterLog "Step 2: moving existing installation entries into $BackupDir"',
    '  $existing = Get-ChildItem -LiteralPath $InstallDir -Force',
    '  foreach ($item in $existing) {',
    '    if ($item.Name -eq $UpdateDirName -or $item.Name -eq $BackupDirName -or $item.Name -eq "user_data") { continue }',
    '    $dst = Join-Path $BackupDir $item.Name',
    `    Move-ItemWithRetry -Source $item.FullName -Destination $dst -MaxSeconds ${safeMoveRetrySec}`,
    '  }',
    '',
    '  # 3. Move staged update files into install directory',
    '  $step3Started = $true',
    '  Write-UpdaterLog "Step 3: moving staged update entries into $InstallDir"',
    '  $stagedItems = Get-ChildItem -LiteralPath $StagedDir -Force',
    '  foreach ($item in $stagedItems) {',
    '    if ($item.Name -eq "user_data") { throw "Invalid update content" }',
    '    $dst = Join-Path $InstallDir $item.Name',
    `    Move-ItemWithRetry -Source $item.FullName -Destination $dst -MaxSeconds ${safeMoveRetrySec}`,
    '  }',
    '',
    '  # Clean staging directory after successful swap',
    '  if (Test-Path -LiteralPath $UpdateDir) {',
    '    Remove-Item -LiteralPath $UpdateDir -Recurse -Force -ErrorAction SilentlyContinue',
    '  }',
    '',
    '  # 4. Relaunch updated executable with --updated-from so startup cleans .prev-backup',
    '  Write-UpdaterLog "Step 4: swap succeeded; relaunching $ExePath"',
    "  $RelaunchArgumentLine = $RelaunchArgs -join ' '",
    '  Start-Process -FilePath $ExePath -ArgumentList $RelaunchArgumentLine -WorkingDirectory $InstallDir',
    '} catch {',
    '  Write-UpdaterLog "Swap failed (backupPrepared=$backupPrepared, step3Started=$step3Started): $($_.Exception.Message)"',
    '  # Rollback: only clean $InstallDir when Step 3 has started (so a mid-Step-2 failure',
    '  # preserves untouched install items), then restore everything from .prev-backup.',
    '  if ($step3Started) {',
    '    $currentItems = Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue',
    '    foreach ($item in $currentItems) {',
    '      if ($item.Name -eq $UpdateDirName -or $item.Name -eq $BackupDirName -or $item.Name -eq "user_data") { continue }',
    '      Remove-Item -LiteralPath $item.FullName -Recurse -Force -ErrorAction SilentlyContinue',
    '    }',
    '  }',
    '  $rollbackOk = $true',
    '  if ($backupPrepared -and (Test-Path -LiteralPath $BackupDir)) {',
    '    $backupItems = Get-ChildItem -LiteralPath $BackupDir -Force -ErrorAction SilentlyContinue',
    '    foreach ($item in $backupItems) {',
    '      $dst = Join-Path $InstallDir $item.Name',
    '      try {',
    '        if ($item.PSIsContainer -and (Test-Path -LiteralPath $dst -PathType Container)) {',
    '          Write-UpdaterLog "Rollback target directory still exists ($dst); copying contents recursively without nesting"',
    '          Restore-DirectoryContents -SrcDir $item.FullName -DstDir $dst',
    '          Remove-Item -LiteralPath $item.FullName -Recurse -Force -ErrorAction SilentlyContinue',
    '        } else {',
    '          Move-ItemWithRetry -Source $item.FullName -Destination $dst -MaxSeconds 3',
    '        }',
    '      } catch {',
    '        $rollbackOk = $false',
    '        Write-UpdaterLog "Rollback restore failed for $($item.Name): $($_.Exception.Message)"',
    '      }',
    '    }',
    '    if (-not (Get-ChildItem -LiteralPath $BackupDir -Force -ErrorAction SilentlyContinue)) {',
    '      Remove-Item -LiteralPath $BackupDir -Force -ErrorAction SilentlyContinue',
    '    }',
    '  }',
    '  if ($rollbackOk -and $backupPrepared -and (Test-Path -LiteralPath $ExePath -PathType Leaf)) {',
    '    Write-UpdaterLog "Rollback succeeded; relaunching previous executable $ExePath"',
    '    try {',
    '      if ($RollbackArgs.Count -gt 0) {',
    "        $RollbackArgumentLine = $RollbackArgs -join ' '",
    '        Start-Process -FilePath $ExePath -ArgumentList $RollbackArgumentLine -WorkingDirectory $InstallDir',
    '      } else {',
    '        Start-Process -FilePath $ExePath -WorkingDirectory $InstallDir',
    '      }',
    '    } catch {',
    '      Write-UpdaterLog "Failed to relaunch previous executable after rollback: $($_.Exception.Message)"',
    '    }',
    '  }',
    '  exit 1',
    '} finally {',
    '  if ($PSCommandPath) {',
    '    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
    '  }',
    '}',
    '',
  ].join('\r\n');
}

function posixWaitForEngineSnippet(installVar) {
  return [
    `# Wait briefly for embedded SimMaster.Engine running inside ${installVar} to exit`,
    'engine_wait=0',
    'while [ "$engine_wait" -lt 20 ]; do',
    `  if ! ps -eo pid=,args= 2>/dev/null | grep -F "${installVar}" | grep -F "SimMaster.Engine" | grep -v grep >/dev/null 2>&1; then`,
    '    break',
    '  fi',
    '  log_msg "Waiting for SimMaster.Engine under ' + installVar + ' to exit"',
    '  sleep 0.25',
    '  engine_wait=$((engine_wait + 1))',
    'done',
  ];
}

function posixSwapScript({
  resolvedInstall,
  resolvedStaged,
  resolvedExe,
  safePid,
  safeWaitSec,
  allRelaunchArgs,
  rollbackArgs,
  logFilePath,
}) {
  const shArgsQuoted = allRelaunchArgs.map(escapePosixSingleQuoted).join(' ');
  const shRollbackQuoted = rollbackArgs.map(escapePosixSingleQuoted).join(' ');
  const rollbackRelaunchCmd = shRollbackQuoted
    ? `nohup "$EXE_PATH" ${shRollbackQuoted} >/dev/null 2>&1 &`
    : 'nohup "$EXE_PATH" >/dev/null 2>&1 &';
  const waitIterations = safeWaitSec * 4;
  const logAssignment = logFilePath
    ? `LOG_FILE=${escapePosixSingleQuoted(logFilePath)}`
    : 'LOG_FILE="${TMPDIR:-/tmp}/simmaster-updater-$$.log"';
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    `INSTALL_DIR=${escapePosixSingleQuoted(resolvedInstall)}`,
    `STAGED_DIR=${escapePosixSingleQuoted(resolvedStaged)}`,
    `EXE_PATH=${escapePosixSingleQuoted(resolvedExe)}`,
    `PARENT_PID=${safePid}`,
    `UPDATE_NAME=${escapePosixSingleQuoted(UPDATE_STAGING_DIRNAME)}`,
    `BACKUP_NAME=${escapePosixSingleQuoted(UPDATE_BACKUP_DIRNAME)}`,
    'BACKUP_DIR="$INSTALL_DIR/$BACKUP_NAME"',
    'UPDATE_DIR="$INSTALL_DIR/$UPDATE_NAME"',
    logAssignment,
    'BACKUP_PREPARED=0',
    'STEP3_STARTED=0',
    '',
    'log_msg() {',
    "  printf '[%s] %s\\n' \"$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo 'time')\" \"$1\" >> \"$LOG_FILE\" 2>/dev/null || true",
    '}',
    '',
    'log_msg "Starting update swap in $INSTALL_DIR (parent_pid=$PARENT_PID)"',
    '',
    '# 1. Wait for parent PID to exit (up to 15s)',
    'if [ "$PARENT_PID" -gt 0 ] 2>/dev/null; then',
    '  i=0',
    `  while [ "$i" -lt ${waitIterations} ]; do`,
    '    if ! kill -0 "$PARENT_PID" 2>/dev/null; then',
    '      break',
    '    fi',
    '    sleep 0.25',
    '    i=$((i + 1))',
    '  done',
    '  sleep 0.25',
    'fi',
    '',
    ...posixWaitForEngineSnippet('$INSTALL_DIR'),
    '',
    'rollback() {',
    '  set +e',
    '  log_msg "Swap failed; starting rollback (backup_prepared=$BACKUP_PREPARED, step3_started=$STEP3_STARTED)"',
    '  if [ "$STEP3_STARTED" -eq 1 ]; then',
    '    for entry in "$INSTALL_DIR"/* "$INSTALL_DIR"/.[!.]* "$INSTALL_DIR"/..?*; do',
    '      [ -e "$entry" ] || [ -L "$entry" ] || continue',
    '      name=$(basename "$entry")',
    '      [ "$name" = "$UPDATE_NAME" ] && continue',
    '      [ "$name" = "$BACKUP_NAME" ] && continue',
    '      [ "$name" = "user_data" ] && continue',
    '      rm -rf "$entry"',
    '    done',
    '  fi',
    '  ROLLBACK_OK=1',
    '  if [ "$BACKUP_PREPARED" -eq 1 ] && [ -d "$BACKUP_DIR" ]; then',
    '    for entry in "$BACKUP_DIR"/* "$BACKUP_DIR"/.[!.]* "$BACKUP_DIR"/..?*; do',
    '      [ -e "$entry" ] || [ -L "$entry" ] || continue',
    '      name=$(basename "$entry")',
    '      target="$INSTALL_DIR/$name"',
    '      if [ -d "$entry" ] && [ ! -L "$entry" ] && [ -d "$target" ]; then',
    '        log_msg "Rollback target directory still exists ($target); copying contents without nesting"',
    '        if cp -a "$entry/." "$target/"; then',
    '          rm -rf "$entry"',
    '        else',
    '          ROLLBACK_OK=0',
    '          log_msg "Rollback copy failed for $name"',
    '        fi',
    '      else',
    '        if ! mv -f "$entry" "$target"; then',
    '          ROLLBACK_OK=0',
    '          log_msg "Rollback mv failed for $name"',
    '        fi',
    '      fi',
    '    done',
    '    rmdir "$BACKUP_DIR" 2>/dev/null || true',
    '  fi',
    '  if [ "$ROLLBACK_OK" -eq 1 ] && [ "$BACKUP_PREPARED" -eq 1 ] && [ -x "$EXE_PATH" ]; then',
    '    log_msg "Rollback succeeded; relaunching previous executable $EXE_PATH"',
    `    cd "$INSTALL_DIR" && ${rollbackRelaunchCmd}`,
    '  fi',
    '  rm -f "$0" 2>/dev/null || true',
    '  exit 1',
    '}',
    '',
    '[ -d "$STAGED_DIR" ] || rollback',
    'rm -rf "$BACKUP_DIR"',
    'mkdir -p "$BACKUP_DIR"',
    'BACKUP_PREPARED=1',
    '',
    '# 2. Move existing install files (excluding user_data, .update and .prev-backup) into .prev-backup',
    'log_msg "Step 2: moving existing installation entries into $BACKUP_DIR"',
    'for entry in "$INSTALL_DIR"/* "$INSTALL_DIR"/.[!.]* "$INSTALL_DIR"/..?*; do',
    '  [ -e "$entry" ] || [ -L "$entry" ] || continue',
    '  name=$(basename "$entry")',
    '  [ "$name" = "$UPDATE_NAME" ] && continue',
    '  [ "$name" = "$BACKUP_NAME" ] && continue',
    '  [ "$name" = "user_data" ] && continue',
    '  mv -f "$entry" "$BACKUP_DIR/" || rollback',
    'done',
    '',
    '# 3. Move staged update files into install directory',
    'STEP3_STARTED=1',
    'log_msg "Step 3: moving staged update entries into $INSTALL_DIR"',
    'for entry in "$STAGED_DIR"/* "$STAGED_DIR"/.[!.]* "$STAGED_DIR"/..?*; do',
    '  [ -e "$entry" ] || [ -L "$entry" ] || continue',
    '  [ "$(basename "$entry")" != "user_data" ] || rollback',
    '  mv -f "$entry" "$INSTALL_DIR/" || rollback',
    'done',
    '',
    'rm -rf "$UPDATE_DIR" || true',
    'chmod +x "$EXE_PATH" 2>/dev/null || true',
    '',
    '# 4. Relaunch updated binary with --updated-from so healthy startup cleans .prev-backup',
    'log_msg "Step 4: swap succeeded; relaunching $EXE_PATH"',
    'cd "$INSTALL_DIR"',
    `nohup "$EXE_PATH" ${shArgsQuoted} >/dev/null 2>&1 &`,
    'rm -f "$0" 2>/dev/null || true',
    '',
  ].join('\n');
}

function macAppBundleSwapScript({
  resolvedInstall,
  resolvedStaged,
  resolvedExe,
  safePid,
  safeWaitSec,
  allRelaunchArgs,
  rollbackArgs,
  logFilePath,
  workPaths,
}) {
  const shArgsQuoted = allRelaunchArgs.map(escapePosixSingleQuoted).join(' ');
  const shRollbackQuoted = rollbackArgs.map(escapePosixSingleQuoted).join(' ');
  const rollbackRelaunchCmd = shRollbackQuoted
    ? `nohup "$EXE_PATH" ${shRollbackQuoted} >/dev/null 2>&1 &`
    : 'nohup "$EXE_PATH" >/dev/null 2>&1 &';
  const waitIterations = safeWaitSec * 4;
  const stagedAppPath = path.basename(resolvedStaged).toLowerCase().endsWith('.app')
    ? resolvedStaged
    : path.join(resolvedStaged, workPaths.bundleName);
  const logAssignment = logFilePath
    ? `LOG_FILE=${escapePosixSingleQuoted(logFilePath)}`
    : 'LOG_FILE="${TMPDIR:-/tmp}/simmaster-updater-$$.log"';
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    `APP_PATH=${escapePosixSingleQuoted(resolvedInstall)}`,
    `PARENT_DIR=${escapePosixSingleQuoted(workPaths.parentDir)}`,
    `STAGED_APP=${escapePosixSingleQuoted(stagedAppPath)}`,
    `BACKUP_APP=${escapePosixSingleQuoted(workPaths.backupDir)}`,
    `UPDATE_DIR=${escapePosixSingleQuoted(workPaths.updateDir)}`,
    `EXE_PATH=${escapePosixSingleQuoted(resolvedExe)}`,
    `PARENT_PID=${safePid}`,
    logAssignment,
    'BACKUP_PREPARED=0',
    'STEP3_STARTED=0',
    '',
    'log_msg() {',
    "  printf '[%s] %s\\n' \"$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo 'time')\" \"$1\" >> \"$LOG_FILE\" 2>/dev/null || true",
    '}',
    '',
    'log_msg "Starting macOS .app bundle swap for $APP_PATH (parent_pid=$PARENT_PID)"',
    '',
    '# 1. Wait for parent PID to exit',
    'if [ "$PARENT_PID" -gt 0 ] 2>/dev/null; then',
    '  i=0',
    `  while [ "$i" -lt ${waitIterations} ]; do`,
    '    if ! kill -0 "$PARENT_PID" 2>/dev/null; then',
    '      break',
    '    fi',
    '    sleep 0.25',
    '    i=$((i + 1))',
    '  done',
    '  sleep 0.25',
    'fi',
    '',
    ...posixWaitForEngineSnippet('$APP_PATH'),
    '',
    'rollback() {',
    '  set +e',
    '  log_msg "Bundle swap failed; starting rollback (backup_prepared=$BACKUP_PREPARED, step3_started=$STEP3_STARTED)"',
    '  if [ "$STEP3_STARTED" -eq 1 ] && [ -e "$APP_PATH" ]; then',
    '    rm -rf "$APP_PATH"',
    '  fi',
    '  ROLLBACK_OK=1',
    '  if [ "$BACKUP_PREPARED" -eq 1 ] && [ -d "$BACKUP_APP" ]; then',
    '    if ! mv "$BACKUP_APP" "$APP_PATH"; then',
    '      ROLLBACK_OK=0',
    '      log_msg "Rollback mv failed for $BACKUP_APP -> $APP_PATH"',
    '    fi',
    '  fi',
    '  if [ "$ROLLBACK_OK" -eq 1 ] && [ "$BACKUP_PREPARED" -eq 1 ] && [ -x "$EXE_PATH" ]; then',
    '    log_msg "Rollback succeeded; relaunching previous bundle executable $EXE_PATH"',
    `    cd "$PARENT_DIR" && ${rollbackRelaunchCmd}`,
    '  fi',
    '  rm -f "$0" 2>/dev/null || true',
    '  exit 1',
    '}',
    '',
    '[ -d "$STAGED_APP" ] && [ -d "$STAGED_APP/Contents/MacOS" ] || rollback',
    'rm -rf "$BACKUP_APP"',
    '',
    '# 2. Move existing SimMaster.app bundle aside atomically (portable user_data sits outside .app)',
    'log_msg "Step 2: moving existing bundle $APP_PATH to $BACKUP_APP"',
    'mv "$APP_PATH" "$BACKUP_APP" || rollback',
    'BACKUP_PREPARED=1',
    '',
    '# 3. Move staged SimMaster.app bundle into place atomically',
    'STEP3_STARTED=1',
    'log_msg "Step 3: moving staged bundle $STAGED_APP to $APP_PATH"',
    'mv "$STAGED_APP" "$APP_PATH" || rollback',
    '',
    'rm -rf "$UPDATE_DIR" || true',
    'chmod +x "$EXE_PATH" 2>/dev/null || true',
    '',
    '# 4. Relaunch updated bundle executable with --updated-from so startup cleans backup',
    'log_msg "Step 4: bundle swap succeeded; relaunching $EXE_PATH"',
    'cd "$PARENT_DIR"',
    `nohup "$EXE_PATH" ${shArgsQuoted} >/dev/null 2>&1 &`,
    'rm -f "$0" 2>/dev/null || true',
    '',
  ].join('\n');
}

/**
 * Writes the detached swap updater script inside a private temp directory (`0o700` on POSIX)
 * and spawns it detached (`unref()`), awaiting spawn confirmation so launch errors reject cleanly.
 */
async function launchDetachedSwapUpdater({
  installDir,
  stagedDir,
  exePath,
  parentPid = process.pid,
  platform = process.platform,
  tempDir = os.tmpdir(),
  dryRun = false,
  spawnImpl = spawn,
  env = process.env,
  ...scriptOptions
} = {}) {
  if (!installDir || !stagedDir || !exePath) {
    throw new Error('launchDetachedSwapUpdater requires installDir, stagedDir, and exePath');
  }

  const resolvedTempRoot = path.resolve(tempDir);
  fs.mkdirSync(resolvedTempRoot, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(resolvedTempRoot, 'simmaster-updater-'));
  if (platform !== 'win32') {
    try {
      fs.chmodSync(workDir, 0o700);
    } catch {
      // Best-effort on non-POSIX filesystems
    }
  }
  const logPath = scriptOptions.logFilePath
    ? path.resolve(scriptOptions.logFilePath)
    : path.join(workDir, 'simmaster-updater.log');

  const built = buildSwapScript({
    installDir,
    stagedDir,
    exePath,
    parentPid,
    platform,
    ...scriptOptions,
    logFilePath: logPath,
  });

  const scriptName = `swap${built.extension}`;
  const scriptPath = path.join(workDir, scriptName);

  if (platform === 'win32') {
    // Write UTF-8 with BOM so Windows PowerShell 5.1 handles non-ASCII paths reliably
    fs.writeFileSync(scriptPath, `\uFEFF${built.scriptContent}`, { encoding: 'utf8', flag: 'wx' });
  } else {
    fs.writeFileSync(scriptPath, built.scriptContent, { encoding: 'utf8', mode: 0o700, flag: 'wx' });
  }

  const command = platform === 'win32' ? resolvePowerShellExecutable(env) : '/bin/sh';
  const args =
    platform === 'win32'
      ? [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-WindowStyle',
          'Hidden',
          '-File',
          scriptPath,
        ]
      : [scriptPath];

  const launch = { scriptPath, workDir, logPath, scriptContent: built.scriptContent, command, args };
  if (dryRun) return { spawned: false, pid: null, ...launch };

  const child = spawnImpl(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });

  if (child && typeof child.once === 'function') {
    await new Promise((resolve, reject) => {
      let settled = false;
      const onSpawn = () => {
        if (settled) return;
        settled = true;
        child.removeListener?.('error', onError);
        // Keep an error listener attached after spawn so late errors never crash the main process.
        if (typeof child.on === 'function') child.on('error', () => {});
        resolve();
      };
      const onError = (err) => {
        if (settled) return;
        settled = true;
        child.removeListener?.('spawn', onSpawn);
        reject(err);
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
    });
  } else if (child && typeof child.on === 'function') {
    child.on('error', () => {});
  }

  if (child && typeof child.unref === 'function') {
    child.unref();
  }

  return {
    spawned: true,
    pid: child && typeof child.pid === 'number' ? child.pid : null,
    ...launch,
  };
}

/**
 * Extracts `--updated-from=<version>` from CLI argv if launched after a swap update.
 */
function parseUpdatedFromArg(argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg.startsWith('--updated-from=')) {
      const val = arg.slice('--updated-from='.length).trim();
      return val || null;
    }
    if (arg === '--updated-from' && argv[i + 1]) {
      const val = String(argv[i + 1]).trim();
      return val || null;
    }
  }
  return null;
}

module.exports = {
  UPDATE_STAGING_DIRNAME,
  UPDATE_BACKUP_DIRNAME,
  isMacAppBundleDir,
  resolveUpdateWorkPaths,
  resolvePowerShellExecutable,
  quoteWindowsArg,
  buildSwapScript,
  launchDetachedSwapUpdater,
  parseUpdatedFromArg,
};
