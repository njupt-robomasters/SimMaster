#!/usr/bin/env node
/**
 * Assembles the offline Windows x64 desktop distribution package into
 * `dist-preview/desktop-win-x64/` with atomic staging, compliance notices,
 * size breakdown reporting, and build-script exclusion verification.
 *
 * Usage:
 *   node scripts/package-desktop.mjs
 *   node scripts/package-desktop.mjs --output <dir>
 *   node scripts/package-desktop.mjs --dry-run
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const REF_SIMMASTER_ROOT = path.resolve(REPO_ROOT, '..', 'SimMaster');

const args = process.argv.slice(2);
const outIdx = args.indexOf('--output');
const TARGET_DIR =
  outIdx >= 0 && args[outIdx + 1]
    ? path.resolve(args[outIdx + 1])
    : path.join(REPO_ROOT, 'dist-preview', 'desktop-win-x64');
const DRY_RUN = args.includes('--dry-run');

const SOURCES = {
  electronDist: path.join(REPO_ROOT, 'desktop', 'node_modules', 'electron', 'dist'),
  desktopSrc: path.join(REPO_ROOT, 'desktop', 'src'),
  desktopPkg: path.join(REPO_ROOT, 'desktop', 'package.json'),
  koffiDir: path.join(REPO_ROOT, 'desktop', 'node_modules', 'koffi'),
  webDistCandidates: [
    path.join(REPO_ROOT, 'web', 'dist'),
    path.join(REPO_ROOT, 'dist-preview', 'web'),
  ],
  sharedAssets: path.join(REPO_ROOT, 'assets'),
  engineCandidates: [
    path.join(REPO_ROOT, 'dist-preview', 'runtime', 'engine'),
    path.join(REPO_ROOT, 'backend', 'build', 'windows', 'intermediate', 'dotnet', 'bin', 'SimMaster.Engine', 'release'),
    path.join(REPO_ROOT, 'backend', 'SimMaster.Engine', 'bin', 'Release', 'net8.0', 'win-x64', 'publish'),
    path.join(REPO_ROOT, 'backend', 'SimMaster.Engine', 'bin', 'Release', 'net8.0', 'publish'),
    path.join(REPO_ROOT, 'backend', 'SimMaster.Engine', 'bin', 'Release', 'net8.0'),
  ],
  simRenderDir: path.join(REPO_ROOT, 'dist-preview', 'runtime', 'render'),
  renodeDir: path.join(REF_SIMMASTER_ROOT, 'tools', 'windows', 'renode'),
  mujocoDir: path.join(REF_SIMMASTER_ROOT, 'tools', 'windows', 'mujoco'),
  licenseFile: path.join(REF_SIMMASTER_ROOT, 'LICENSE'),
  thirdPartyFile: path.join(REF_SIMMASTER_ROOT, 'THIRD-PARTY-LICENSES.md'),
};

function exists(p) {
  return fsSync.existsSync(p);
}

async function copyDir(src, dst, filterFn = null) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (filterFn && !filterFn(s, entry)) continue;
    if (entry.isDirectory()) {
      await copyDir(s, d, filterFn);
    } else if (entry.isFile()) {
      await fs.copyFile(s, d);
    }
  }
}

async function measureDir(dirPath) {
  let bytes = 0;
  let files = 0;
  if (!exists(dirPath)) return { bytes: 0, files: 0 };
  async function walk(cur) {
    const entries = await fs.readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const st = await fs.stat(full);
        bytes += st.size;
        files += 1;
      }
    }
  }
  await walk(dirPath);
  return { bytes, files };
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function firstExistingDir(candidates) {
  for (const dir of candidates) {
    if (exists(dir)) {
      const entries = fsSync.readdirSync(dir);
      if (entries.length > 0) return dir;
    }
  }
  return null;
}

async function verifyNoRepoScriptsBundled(packageRoot) {
  const violations = [];
  const forbiddenTopOrAppDirs = [
    path.join(packageRoot, 'scripts'),
    path.join(packageRoot, 'resources', 'app', 'scripts'),
  ];
  for (const d of forbiddenTopOrAppDirs) {
    if (exists(d)) violations.push(path.relative(packageRoot, d));
  }

  async function scanDir(dir) {
    if (!exists(dir)) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(packageRoot, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        await scanDir(full);
      } else if (entry.isFile()) {
        // Check root + app bundle for repo build/orchestration scripts
        const ext = path.extname(entry.name).toLowerCase();
        if (ext === '.mjs' || ext === '.py' || entry.name === 'package-desktop.mjs' || entry.name === 'build-assets.mjs') {
          violations.push(rel);
        }
      }
    }
  }

  // Scan top-level files and resources/app (excluding Renode's own board .resc script directory)
  const topEntries = await fs.readdir(packageRoot, { withFileTypes: true });
  for (const entry of topEntries) {
    if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.mjs' || ext === '.py') violations.push(entry.name);
    }
  }
  await scanDir(path.join(packageRoot, 'resources', 'app'));

  if (violations.length > 0) {
    throw new Error(`Build script leakage detected in package: ${violations.join(', ')}`);
  }
}

async function atomicSwapDir(stageDir, targetDir) {
  const parent = path.dirname(targetDir);
  await fs.mkdir(parent, { recursive: true });
  const backupDir = path.join(parent, `.${path.basename(targetDir)}-old-${Date.now()}`);
  let movedOld = false;
  try {
    if (exists(targetDir)) {
      try {
        await fs.rename(targetDir, backupDir);
        movedOld = true;
      } catch {
        // Windows fallback when directory handle is held: remove contents then rename
        await fs.rm(targetDir, { recursive: true, force: true });
      }
    }
    await fs.rename(stageDir, targetDir);
  } catch (err) {
    if (movedOld && !exists(targetDir) && exists(backupDir)) {
      await fs.rename(backupDir, targetDir);
    }
    throw err;
  }
  if (movedOld && exists(backupDir)) {
    await fs.rm(backupDir, { recursive: true, force: true });
  }
}

function printBreakdown(rows) {
  const nameW = 28;
  const sizeW = 14;
  const zipW = 14;
  const filesW = 8;
  const sep = '-'.repeat(nameW + sizeW + zipW + filesW + 9);
  console.log('\nDesktop Win-x64 Package Size Breakdown:');
  console.log(sep);
  console.log(
    `${'Component'.padEnd(nameW)} | ${'Uncompressed'.padStart(sizeW)} | ${'ZIP Est.'.padStart(zipW)} | ${'Files'.padStart(filesW)}`,
  );
  console.log(sep);

  let totalBytes = 0;
  let totalZip = 0;
  let totalFiles = 0;
  for (const r of rows) {
    totalBytes += r.bytes;
    totalZip += r.zipEst;
    totalFiles += r.files;
    console.log(
      `${r.name.padEnd(nameW)} | ${formatMB(r.bytes).padStart(sizeW)} | ${formatMB(r.zipEst).padStart(zipW)} | ${String(r.files).padStart(filesW)}`,
    );
  }
  console.log(sep);
  console.log(
    `${'TOTAL'.padEnd(nameW)} | ${formatMB(totalBytes).padStart(sizeW)} | ${formatMB(totalZip).padStart(zipW)} | ${String(totalFiles).padStart(filesW)}`,
  );
  console.log(sep);
  return { totalBytes, totalZip, totalFiles };
}

async function copyKoffiWin64(koffiSrc, koffiDst) {
  await fs.mkdir(koffiDst, { recursive: true });
  for (const f of ['index.js', 'indirect.js', 'package.json', 'LICENSE.txt']) {
    const src = path.join(koffiSrc, f);
    if (exists(src)) await fs.copyFile(src, path.join(koffiDst, f));
  }
  const win64Prebuild = path.join(koffiSrc, 'build', 'koffi', 'win32_x64');
  if (exists(win64Prebuild)) {
    await copyDir(win64Prebuild, path.join(koffiDst, 'build', 'koffi', 'win32_x64'));
  } else {
    throw new Error(`Missing koffi win32_x64 prebuild at ${win64Prebuild}`);
  }
}

async function main() {
  const pkgJson = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const appVersion = pkgJson.version || '0.13.0';

  const webSource = firstExistingDir(SOURCES.webDistCandidates);
  const engineSource = firstExistingDir(SOURCES.engineCandidates);

  if (!exists(SOURCES.electronDist)) {
    throw new Error(`Electron runtime not found at ${SOURCES.electronDist}`);
  }
  if (!exists(SOURCES.renodeDir)) {
    throw new Error(`Portable Renode 1.17.1 not found at ${SOURCES.renodeDir}`);
  }
  if (!exists(SOURCES.mujocoDir)) {
    throw new Error(`Portable MuJoCo not found at ${SOURCES.mujocoDir}`);
  }
  if (!webSource) {
    throw new Error(`Web build not found in: ${SOURCES.webDistCandidates.join(', ')}`);
  }

  console.log(`[package-desktop] Version: ${appVersion}`);
  console.log(`[package-desktop] Web source: ${webSource}`);
  console.log(`[package-desktop] Engine source: ${engineSource || '(not yet built; skipped)'}`);
  console.log(`[package-desktop] Target: ${TARGET_DIR}`);

  if (DRY_RUN) {
    const eSize = await measureDir(SOURCES.electronDist);
    const sSize = await measureDir(SOURCES.desktopSrc);
    const kSize = await measureDir(path.join(SOURCES.koffiDir, 'build', 'koffi', 'win32_x64'));
    const wSize = await measureDir(webSource);
    const aSize = await measureDir(SOURCES.sharedAssets);
    const engSize = engineSource ? await measureDir(engineSource) : { bytes: 0, files: 0 };
    const rSize = await measureDir(SOURCES.simRenderDir);
    const renodeSize = await measureDir(SOURCES.renodeDir);
    const mjSize = exists(path.join(SOURCES.mujocoDir, 'mujoco.dll'))
      ? { bytes: (await fs.stat(path.join(SOURCES.mujocoDir, 'mujoco.dll'))).size, files: 1 }
      : { bytes: 0, files: 0 };

    printBreakdown([
      { name: 'Electron Runtime', bytes: eSize.bytes, zipEst: Math.round(eSize.bytes * 0.42), files: eSize.files },
      { name: 'Desktop App + koffi', bytes: sSize.bytes + kSize.bytes, zipEst: Math.round((sSize.bytes + kSize.bytes) * 0.42), files: sSize.files + kSize.files },
      { name: 'Web Bundle', bytes: wSize.bytes, zipEst: Math.round(wSize.bytes * 0.35), files: wSize.files },
      { name: 'Shared Assets', bytes: aSize.bytes, zipEst: Math.round(aSize.bytes * 0.90), files: aSize.files },
      { name: 'SimMaster.Engine', bytes: engSize.bytes, zipEst: Math.round(engSize.bytes * 0.44), files: engSize.files },
      { name: 'SimRender (D3D12)', bytes: rSize.bytes, zipEst: Math.round(rSize.bytes * 0.43), files: rSize.files },
      { name: 'Portable Renode 1.17.1', bytes: renodeSize.bytes, zipEst: Math.round(renodeSize.bytes * 0.38), files: renodeSize.files },
      { name: 'Portable MuJoCo', bytes: mjSize.bytes, zipEst: Math.round(mjSize.bytes * 0.42), files: mjSize.files },
    ]);
    console.log('[package-desktop] Dry run complete.');
    return;
  }

  const stageDir = path.join(path.dirname(TARGET_DIR), `.desktop-staging-${Date.now()}`);
  try {
    await fs.rm(stageDir, { recursive: true, force: true });
    await fs.mkdir(stageDir, { recursive: true });

    // 1. Electron runtime (electron.exe renamed to SimMaster.exe)
    await copyDir(SOURCES.electronDist, stageDir, (_src, entry) => entry.name !== 'default_app.asar');
    const electronExe = path.join(stageDir, 'electron.exe');
    const simMasterExe = path.join(stageDir, 'SimMaster.exe');
    if (exists(electronExe)) {
      await fs.rename(electronExe, simMasterExe);
    }

    // 2. Desktop shell app code + minimal package.json + koffi win32_x64
    const appDir = path.join(stageDir, 'resources', 'app');
    await fs.mkdir(appDir, { recursive: true });
    await copyDir(SOURCES.desktopSrc, path.join(appDir, 'src'), (_src, entry) => !entry.name.endsWith('.d.ts'));
    await fs.writeFile(
      path.join(appDir, 'package.json'),
      JSON.stringify(
        {
          name: 'simmaster-desktop',
          productName: 'SimMaster 2027',
          version: appVersion,
          private: true,
          main: 'src/main.cjs',
          dependencies: { koffi: '^2.10.0' },
        },
        null,
        2,
      ),
      'utf8',
    );
    await copyKoffiWin64(SOURCES.koffiDir, path.join(appDir, 'node_modules', 'koffi'));

    // 3. Web frontend bundle + shared compressed assets
    const webDst = path.join(appDir, 'web');
    await copyDir(webSource, webDst);
    if (exists(SOURCES.sharedAssets)) {
      await copyDir(SOURCES.sharedAssets, path.join(webDst, 'assets'));
    }

    // 4. SimMaster.Engine (when compiled)
    const runtimeRoot = path.join(stageDir, 'resources', 'runtime');
    const engineDst = path.join(runtimeRoot, 'engine');
    let engineBundled = false;
    if (engineSource) {
      await copyDir(engineSource, engineDst);
      engineBundled = true;
    }

    // 5. SimRender (SimRender.exe, dxcompiler.dll, dxil.dll)
    const simRenderDst = path.join(runtimeRoot, 'render');
    if (exists(SOURCES.simRenderDir)) {
      await copyDir(SOURCES.simRenderDir, simRenderDst);
    }

    // 6. Portable Renode 1.17.1
    const renodeDst = path.join(runtimeRoot, 'renode');
    await copyDir(SOURCES.renodeDir, renodeDst);

    // 7. Portable MuJoCo DLL (+ VERSION & LICENSE)
    const mujocoDst = path.join(runtimeRoot, 'mujoco');
    await fs.mkdir(mujocoDst, { recursive: true });
    for (const file of ['mujoco.dll', 'LICENSE', 'VERSION']) {
      const src = path.join(SOURCES.mujocoDir, file);
      if (exists(src)) {
        await fs.copyFile(src, path.join(mujocoDst, file));
      }
    }
    if (engineBundled && exists(path.join(SOURCES.mujocoDir, 'mujoco.dll'))) {
      await fs.copyFile(path.join(SOURCES.mujocoDir, 'mujoco.dll'), path.join(engineDst, 'mujoco.dll'));
    }

    // 8. Compliance notices
    const licensesDst = path.join(stageDir, 'licenses');
    await fs.mkdir(licensesDst, { recursive: true });
    if (exists(SOURCES.licenseFile)) {
      await fs.copyFile(SOURCES.licenseFile, path.join(licensesDst, 'LICENSE'));
    }
    if (exists(SOURCES.thirdPartyFile)) {
      await fs.copyFile(SOURCES.thirdPartyFile, path.join(licensesDst, 'THIRD-PARTY-LICENSES.md'));
    }
    if (exists(path.join(SOURCES.koffiDir, 'LICENSE.txt'))) {
      await fs.copyFile(path.join(SOURCES.koffiDir, 'LICENSE.txt'), path.join(licensesDst, 'koffi-LICENSE.txt'));
    }
    if (exists(path.join(SOURCES.mujocoDir, 'LICENSE'))) {
      await fs.copyFile(path.join(SOURCES.mujocoDir, 'LICENSE'), path.join(licensesDst, 'mujoco-LICENSE.txt'));
    }
    await fs.writeFile(
      path.join(licensesDst, 'NOTICE.txt'),
      [
        `SimMaster 2027 Desktop (v${appVersion})`,
        'Includes Electron, Chromium, koffi (MIT), MuJoCo (Apache-2.0), Renode (BSD-3-Clause), and DirectX Shader Compiler.',
        'See accompanying LICENSE and THIRD-PARTY-LICENSES.md files for complete notices.',
      ].join('\n') + '\n',
      'utf8',
    );

    // 9. Optional launcher script
    const launcherPath = path.join(stageDir, 'Launch-SimMaster.cmd');
    await fs.writeFile(
      launcherPath,
      '@echo off\r\nstart "" "%~dp0SimMaster.exe" %*\r\n',
      'utf8',
    );
    const launcherBytes = (await fs.stat(launcherPath)).size;

    // 10. Measure exact sizes
    const electronTotal = await measureDir(stageDir);
    const appTotal = await measureDir(appDir);
    const webSourceTotal = await measureDir(webSource);
    const sharedAssetsTotal = await measureDir(SOURCES.sharedAssets);
    const desktopCodeTotal = {
      bytes: Math.max(0, appTotal.bytes - webSourceTotal.bytes - sharedAssetsTotal.bytes),
      files: Math.max(0, appTotal.files - webSourceTotal.files - sharedAssetsTotal.files),
    };
    const engineTotal = await measureDir(engineDst);
    const renderTotal = await measureDir(simRenderDst);
    const renodeTotal = await measureDir(renodeDst);
    const mujocoTotal = await measureDir(mujocoDst);
    const licensesDirTotal = await measureDir(licensesDst);
    const licensesTotal = {
      bytes: licensesDirTotal.bytes + launcherBytes,
      files: licensesDirTotal.files + 1,
    };

    const electronRuntimeOnly = {
      bytes: Math.max(
        0,
        electronTotal.bytes -
          appTotal.bytes -
          engineTotal.bytes -
          renderTotal.bytes -
          renodeTotal.bytes -
          mujocoTotal.bytes -
          licensesTotal.bytes,
      ),
      files: Math.max(
        0,
        electronTotal.files -
          appTotal.files -
          engineTotal.files -
          renderTotal.files -
          renodeTotal.files -
          mujocoTotal.files -
          licensesTotal.files,
      ),
    };

    const rows = [
      { name: 'Electron Runtime', bytes: electronRuntimeOnly.bytes, zipEst: Math.round(electronRuntimeOnly.bytes * 0.42), files: electronRuntimeOnly.files },
      { name: 'Desktop App + koffi', bytes: desktopCodeTotal.bytes, zipEst: Math.round(desktopCodeTotal.bytes * 0.42), files: desktopCodeTotal.files },
      { name: 'Web Bundle', bytes: webSourceTotal.bytes, zipEst: Math.round(webSourceTotal.bytes * 0.35), files: webSourceTotal.files },
      { name: 'Shared Assets', bytes: sharedAssetsTotal.bytes, zipEst: Math.round(sharedAssetsTotal.bytes * 0.90), files: sharedAssetsTotal.files },
      { name: 'SimMaster.Engine', bytes: engineTotal.bytes, zipEst: Math.round(engineTotal.bytes * 0.44), files: engineTotal.files },
      { name: 'SimRender (D3D12)', bytes: renderTotal.bytes, zipEst: Math.round(renderTotal.bytes * 0.43), files: renderTotal.files },
      { name: 'Portable Renode 1.17.1', bytes: renodeTotal.bytes, zipEst: Math.round(renodeTotal.bytes * 0.38), files: renodeTotal.files },
      { name: 'Portable MuJoCo', bytes: mujocoTotal.bytes, zipEst: Math.round(mujocoTotal.bytes * 0.42), files: mujocoTotal.files },
      { name: 'Licenses & Launcher', bytes: licensesTotal.bytes, zipEst: Math.round(licensesTotal.bytes * 0.30), files: licensesTotal.files },
    ];

    // 11. Strict build-script exclusion check
    await verifyNoRepoScriptsBundled(stageDir);

    const totals = printBreakdown(rows);

    await fs.writeFile(
      path.join(stageDir, 'package-manifest.json'),
      JSON.stringify(
        {
          version: appVersion,
          platform: 'win32-x64',
          packagedAtIso: new Date().toISOString(),
          webSource: path.relative(REPO_ROOT, webSource).replace(/\\/g, '/'),
          engineBundled,
          simRenderBundled: renderTotal.files > 0,
          renodeBundled: renodeTotal.files > 0,
          mujocoBundled: mujocoTotal.files > 0,
          repoScriptsExcluded: true,
          totalUncompressedBytes: totals.totalBytes,
          estimatedZipBytes: totals.totalZip,
          components: rows,
        },
        null,
        2,
      ),
      'utf8',
    );

    // 12. Atomic swap into target directory
    await atomicSwapDir(stageDir, TARGET_DIR);
    console.log(`[package-desktop] Verified zero repo scripts bundled.`);
    console.log(`[package-desktop] Published offline desktop package -> ${TARGET_DIR}`);
  } finally {
    if (exists(stageDir)) {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('[package-desktop] Failed:', err);
  process.exit(1);
});
