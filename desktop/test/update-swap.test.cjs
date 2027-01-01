'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  UPDATE_STAGING_DIRNAME, UPDATE_BACKUP_DIRNAME, quoteWindowsArg, buildSwapScript,
  launchDetachedSwapUpdater, parseUpdatedFromArg, cleanupUpdateBackup,
} = require('../src/updater.cjs');

test('quoteWindowsArg and buildSwapScript preserve Windows relaunch arguments with spaces and quotes', async () => {
  assert.equal(quoteWindowsArg('--updated-from=0.13.0'), '--updated-from=0.13.0');
  assert.equal(quoteWindowsArg(''), '""');
  assert.equal(quoteWindowsArg('C:\\Users\\John Doe\\cfg'), '"C:\\Users\\John Doe\\cfg"');
  assert.equal(quoteWindowsArg('C:\\Users\\John Doe\\cfg\\'), '"C:\\Users\\John Doe\\cfg\\\\"');
  assert.equal(quoteWindowsArg('--note=hello "world"'), '"--note=hello \\"world\\""');
  assert.equal(
    quoteWindowsArg('C:\\Program Files\\"quoted"'),
    '"C:\\Program Files\\\\\\"quoted\\""',
  );

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-args-test-'));
  try {
    const installDir = path.join(tmpDir, 'install');
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const exePath = path.join(installDir, 'SimMaster.exe');
    const spacedConfigDir = "C:\\Users\\John Doe\\SimMaster's Config\\";
    const quotedFlag = '--note=hello "world" $HOME';

    const built = buildSwapScript({
      installDir,
      stagedDir,
      exePath,
      parentPid: 0,
      platform: 'win32',
      currentVersion: '0.13.0',
      relaunchArgs: ['--config-dir', spacedConfigDir, quotedFlag],
    });

    assert.match(built.scriptContent, /'"C:\\Users\\John Doe\\SimMaster''s Config\\\\"'/);
    assert.match(built.scriptContent, /'"--note=hello \\"world\\" \$HOME"'/);
    assert.match(built.scriptContent, /\$RelaunchArgumentLine = \$RelaunchArgs -join ' '/);
    assert.match(
      built.scriptContent,
      /Start-Process -FilePath \$ExePath -ArgumentList \$RelaunchArgumentLine -WorkingDirectory \$InstallDir/,
    );

    if (process.platform === 'win32') {
      // Execute the generated $RelaunchArgs + Start-Process logic against real node.exe
      const dumpScript = path.join(tmpDir, 'dump-argv.cjs');
      const outJson = path.join(tmpDir, 'argv-out.json');
      await fsp.writeFile(
        dumpScript,
        "require('node:fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)), 'utf8');\n",
        'utf8',
      );

      const liveBuilt = buildSwapScript({
        installDir,
        stagedDir,
        exePath: process.execPath,
        parentPid: 0,
        platform: 'win32',
        currentVersion: '0.13.0',
        relaunchArgs: ['--config-dir', spacedConfigDir, quotedFlag],
      });
      const psScript = path.join(tmpDir, 'verify-relaunch-args.ps1');
      // Extract the generated $RelaunchArgs line from buildSwapScript and test Start-Process with node.exe
      const relaunchLine = liveBuilt.scriptContent
        .split(/\r?\n/)
        .find((l) => l.startsWith('$RelaunchArgs = '));
      assert.ok(relaunchLine, 'expected $RelaunchArgs assignment in generated .ps1');
      const harness = [
        '$ErrorActionPreference = "Stop"',
        relaunchLine,
        `$Prefix = @('${quoteWindowsArg(dumpScript).replace(/'/g, "''")}', '${quoteWindowsArg(outJson).replace(/'/g, "''")}')`,
        "$ArgumentLine = ($Prefix + $RelaunchArgs) -join ' '",
        `Start-Process -FilePath '${process.execPath.replace(/'/g, "''")}' -ArgumentList $ArgumentLine -Wait -NoNewWindow`,
      ].join('\r\n');
      await fsp.writeFile(psScript, `\uFEFF${harness}`, 'utf8');
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psScript],
        { stdio: 'pipe', windowsHide: true },
      );

      const received = JSON.parse(await fsp.readFile(outJson, 'utf8'));
      assert.deepEqual(received, [
        '--updated-from=0.13.0',
        '--config-dir',
        spacedConfigDir,
        quotedFlag,
      ]);
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('buildSwapScript, launchDetachedSwapUpdater, parseUpdatedFromArg, and cleanupUpdateBackup work cleanly across Windows and Linux', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-swap-test-'));
  try {
    const installDir = path.join(tmpDir, "SimMaster's App Dir");
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const exeWin = path.join(installDir, 'SimMaster.exe');
    const exeLinux = path.join(installDir, 'SimMaster');

    // 1. Windows PowerShell swap script generation & syntax validation
    const winBuilt = buildSwapScript({
      installDir,
      stagedDir,
      exePath: exeWin,
      parentPid: 4242,
      platform: 'win32',
      currentVersion: '0.13.0',
    });
    assert.equal(winBuilt.extension, '.ps1');
    assert.match(winBuilt.scriptContent, /\$ParentPid = 4242/);
    assert.match(winBuilt.scriptContent, /AddSeconds\(15\)/);
    assert.match(winBuilt.scriptContent, /'\.prev-backup'/);
    assert.match(winBuilt.scriptContent, /'\.update'/);
    assert.match(winBuilt.scriptContent, /--updated-from=0\.13\.0/);
    assert.match(winBuilt.scriptContent, /SimMaster''s App Dir/); // single quote safely escaped
    // P0-1 & P0-4: $step3Started guard, child-process wait, Move-Item retry backoff, updater log, and non-nesting Step-3 rollback
    assert.match(winBuilt.scriptContent, /\$step3Started = \$false/);
    assert.match(winBuilt.scriptContent, /if \(\$step3Started\)/);
    assert.match(winBuilt.scriptContent, /simmaster-updater\.log/);
    assert.match(winBuilt.scriptContent, /Win32_Process/);
    assert.match(winBuilt.scriptContent, /ExecutablePath/);
    assert.match(winBuilt.scriptContent, /function Move-ItemWithRetry/);
    assert.match(winBuilt.scriptContent, /function Restore-DirectoryContents/);
    assert.match(winBuilt.scriptContent, /Copy-Item -LiteralPath \$child\.FullName -Destination \$childDst -Force/);
    assert.ok(
      winBuilt.scriptContent.indexOf('$movedToBackup.Add($item.Name)') <
        winBuilt.scriptContent.indexOf('$step3Started = $true') &&
        winBuilt.scriptContent.indexOf('$step3Started = $true') <
          winBuilt.scriptContent.indexOf('$stagedItems = Get-ChildItem'),
      'Windows swap script must flip $step3Started = $true strictly after Step 2 and before Step 3',
    );

    // Spawn dry-run + mock spawn verification for Windows
    const spawnCalls = [];
    let unrefCalled = false;
    const winLaunch = launchDetachedSwapUpdater({
      installDir,
      stagedDir,
      exePath: exeWin,
      parentPid: 4242,
      platform: 'win32',
      currentVersion: '0.13.0',
      tempDir: tmpDir,
      spawnImpl: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return {
          pid: 9999,
          unref() {
            unrefCalled = true;
          },
        };
      },
    });
    assert.equal(winLaunch.spawned, true);
    assert.equal(winLaunch.pid, 9999);
    assert.equal(unrefCalled, true);
    assert.equal(spawnCalls[0].cmd, 'powershell.exe');
    assert.equal(spawnCalls[0].opts.detached, true);
    assert.equal(spawnCalls[0].opts.stdio, 'ignore');
    assert.ok(fs.existsSync(winLaunch.scriptPath));

    // On Windows host, validate generated .ps1 parses with ZERO PowerShell syntax errors!
    if (process.platform === 'win32') {
      const checkCmd = [
        '$errors = $null;',
        `[void][System.Management.Automation.Language.Parser]::ParseFile('${winLaunch.scriptPath.replace(/'/g, "''")}', [ref]$null, [ref]$errors);`,
        'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
      ].join(' ');
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', checkCmd], {
        stdio: 'pipe',
      });
    }

    // 2. Linux POSIX sh swap script generation
    const linuxLaunch = launchDetachedSwapUpdater({
      installDir,
      stagedDir,
      exePath: exeLinux,
      parentPid: 7777,
      platform: 'linux',
      currentVersion: '0.13.0',
      tempDir: tmpDir,
      dryRun: true,
    });
    assert.equal(linuxLaunch.spawned, false);
    assert.equal(linuxLaunch.command, '/bin/sh');
    assert.ok(linuxLaunch.scriptPath.endsWith('.sh'));
    assert.match(linuxLaunch.scriptContent, /^#!\/usr\/bin\/env sh/);
    assert.match(linuxLaunch.scriptContent, /PARENT_PID=7777/);
    assert.match(linuxLaunch.scriptContent, /rollback\(\)/);
    assert.match(linuxLaunch.scriptContent, /--updated-from=0\.13\.0/);
    assert.match(linuxLaunch.scriptContent, /SimMaster'\\''s App Dir/);
    // P0-1 & P0-4: STEP3_STARTED guard, /tmp/simmaster-updater.log, non-nesting copy rollback, and rollback relaunch
    assert.match(linuxLaunch.scriptContent, /STEP3_STARTED=0/);
    assert.match(linuxLaunch.scriptContent, /if \[ "\$STEP3_STARTED" -eq 1 \]; then/);
    assert.match(linuxLaunch.scriptContent, /\/tmp\/simmaster-updater\.log/);
    assert.match(linuxLaunch.scriptContent, /cp -a "\$entry\/\." "\$target\/"/);
    assert.match(linuxLaunch.scriptContent, /ROLLBACK_OK/);
    assert.ok(
      linuxLaunch.scriptContent.indexOf('mv -f "$entry" "$BACKUP_DIR/" || rollback') <
        linuxLaunch.scriptContent.indexOf('STEP3_STARTED=1') &&
        linuxLaunch.scriptContent.indexOf('STEP3_STARTED=1') <
          linuxLaunch.scriptContent.indexOf('mv -f "$entry" "$INSTALL_DIR/" || rollback'),
      'Linux swap script must flip STEP3_STARTED=1 strictly after Step 2 and before Step 3',
    );

    // 3. parseUpdatedFromArg
    assert.equal(parseUpdatedFromArg(['--foo', '--updated-from=0.13.0']), '0.13.0');
    assert.equal(parseUpdatedFromArg(['--updated-from', '0.13.5']), '0.13.5');
    assert.equal(parseUpdatedFromArg(['--no-engine']), null);

    // 4. cleanupUpdateBackup cleans .prev-backup and .update while preserving live files
    const liveInstall = path.join(tmpDir, 'live-install');
    await fsp.mkdir(path.join(liveInstall, UPDATE_BACKUP_DIRNAME), { recursive: true });
    await fsp.mkdir(path.join(liveInstall, UPDATE_STAGING_DIRNAME, 'staged'), { recursive: true });
    await fsp.writeFile(path.join(liveInstall, 'SimMaster.exe'), 'CURRENT');
    await fsp.writeFile(path.join(liveInstall, UPDATE_BACKUP_DIRNAME, 'SimMaster.exe'), 'OLD');
    await fsp.writeFile(path.join(liveInstall, UPDATE_STAGING_DIRNAME, 'stale.zip'), 'STALE');

    const cleanup = await cleanupUpdateBackup(liveInstall);
    assert.equal(cleanup.cleanedBackup, true);
    assert.equal(cleanup.cleanedStaging, true);
    assert.deepEqual(cleanup.errors, []);
    assert.equal(fs.existsSync(path.join(liveInstall, UPDATE_BACKUP_DIRNAME)), false);
    assert.equal(fs.existsSync(path.join(liveInstall, UPDATE_STAGING_DIRNAME)), false);
    assert.equal(await fsp.readFile(path.join(liveInstall, 'SimMaster.exe'), 'utf8'), 'CURRENT');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

for (const rollback of [false, true]) {
  const action = rollback ? 'rolls back an invalid stage' : 'swaps in the new version';
  test('POSIX updater ' + action + ' and preserves portable user data', { skip: process.platform === 'win32' }, async t => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'desktop 更新 '));
    t.after(() => fsp.rm(tempDir, { recursive: true, force: true }));
    const installDir = path.join(tempDir, "SimMaster's App");
    const stagedDir = path.join(installDir, UPDATE_STAGING_DIRNAME, 'staged');
    const exePath = path.join(installDir, 'SimMaster');
    const dataDir = path.join(installDir, 'user_data');
    const marker = path.join(tempDir, 'relaunch.txt');
    await fsp.mkdir(stagedDir, { recursive: true });
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'profile'), 'untouched');
    for (const [dir, label] of [[installDir, 'old'], [stagedDir, 'new']]) {
      await fsp.writeFile(path.join(dir, 'version'), label);
      const stub = [
        '#!/bin/sh',
        'printf "%s\\n" ' + label + ' "$@" > "$MARKER.tmp"',
        'mv "$MARKER.tmp" "$MARKER"',
      ].join('\n');
      await fsp.writeFile(path.join(dir, 'SimMaster'), stub, { mode: 0o755 });
    }
    if (rollback) await fsp.mkdir(path.join(stagedDir, 'user_data'));
    const swap = launchDetachedSwapUpdater({
      installDir, stagedDir, exePath, tempDir, parentPid: 0, dryRun: true,
      currentVersion: '0.13.0', relaunchArgs: ['--config-dir', '中文 配置'],
    });
    execFileSync(swap.command, ['-n', swap.scriptPath]);
    // Keep the generated updater's diagnostic log inside this isolated fixture.
    const isolated = swap.scriptContent.replace("LOG_FILE='/tmp/simmaster-updater.log'", 'LOG_FILE="$UPDATE_LOG"');
    assert.notEqual(isolated, swap.scriptContent);
    await fsp.writeFile(swap.scriptPath, isolated);
    const run = () => execFileSync(swap.command, swap.args, {
      env: { ...process.env, MARKER: marker, UPDATE_LOG: path.join(tempDir, 'swap.log') },
      stdio: 'pipe', timeout: 5000,
    });
    if (rollback) assert.throws(run, { status: 1 });
    else run();
    for (let i = 0; i < 100 && !fs.existsSync(marker); ++i) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const args = (await fsp.readFile(marker, 'utf8')).trim().split('\n');
    assert.deepEqual(args, rollback ? ['old'] : ['new', '--updated-from=0.13.0', '--config-dir', '中文 配置']);
    assert.equal(await fsp.readFile(path.join(dataDir, 'profile'), 'utf8'), 'untouched');
    assert.equal(await fsp.readFile(path.join(installDir, 'version'), 'utf8'), rollback ? 'old' : 'new');
    assert.equal(fs.existsSync(path.join(installDir, UPDATE_BACKUP_DIRNAME)), !rollback);
  });
}
