#!/usr/bin/env node
import fs from 'node:fs/promises';
import fsSync, { existsSync as exists } from 'node:fs';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { parseArgs as parse } from 'node:util';
import { desktopLayout } from './desktop-layout.mjs';
import { detectHostRid, parseArgs as engineArgs } from './build-engine.mjs';
import { lockFactoryImages, stageDesktopFirmware, verifyPackagedQemu } from './desktop-firmware.mjs';
import { copyPublishedAssets } from './assets/published-assets.mjs';
import { configureMacBundle, includeMacLocale, macLocaleDirs, signMacBundle } from './macos-bundle.mjs';
import { archiveStem, createZipArchive, pruneOldDistArchives, publishUnpackedArtifact, resolveEffectiveAppVersion,
  resolvePythonCommand, resolveReleaseVersionInfo, writeSha256Sums } from './release-archive.mjs';
import { verifyEngineArchive } from './verify-engine-package.mjs';
import { copyEngine, packageEngine, verifyEngineTree } from './package-engine.mjs';
import { packageQemuSource } from './package-qemu-source.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DESKTOP_ROOT = path.join(REPO_ROOT, 'desktop');
const BUILD_ROOT = path.join(REPO_ROOT, 'build');
const DESKTOP_BUILD_ROOT = path.join(BUILD_ROOT, 'desktop');
const ALLOWED_ELECTRON_LOCALES = new Set(['en-US.pak', 'zh-CN.pak', 'zh-TW.pak']);
const CF_PAGES_MAX_FILE_BYTES = 25 * 1024 * 1024; // Cloudflare Pages hard single-file limit (25 MiB)

export function parseArgs(argv) {
  const { values } = parse({ args: argv, options: {
    rid: { type: 'string', short: 'r', default: detectHostRid() },
    output: { type: 'string', short: 'o', default: path.join(REPO_ROOT, 'release') },
    version: { type: 'string' }, 'firmware-dir': { type: 'string' }, 'extra-firmware-dir': { type: 'string' },
    'require-built': { type: 'boolean' }, 'skip-zip': { type: 'boolean' }, 'web-only': { type: 'boolean' },
    'all': { type: 'boolean' }, 'skip-web': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values['web-only'] && values['skip-web']) throw Error('Incompatible Web options');
  const { rid, platInfo, publishDir } = engineArgs(['--rid', values.rid]);
  const spec = { ...platInfo, koffiAbi: platInfo.platform + '_' + rid.split('-')[1],
    exeName: platInfo.isPosix ? 'SimMaster' : 'SimMaster.exe',
    electronBin: platInfo.platform === 'darwin' ? 'Electron.app' : platInfo.isPosix ? 'electron' : 'electron.exe' };
  return { rid, spec, publishDir, releaseDir: path.resolve(values.output), versionOverride: values.version,
    firmwareDir: values['firmware-dir'] && path.resolve(values['firmware-dir']),
    extraFirmwareDir: values['extra-firmware-dir'] && path.resolve(values['extra-firmware-dir']),
    requireBuilt: values['require-built'], skipZip: values['skip-zip'], webOnly: values['web-only'],
    all: values.all && !values['web-only'], skipWeb: values['skip-web'], dryRun: values['dry-run'], showHelp: values.help };
}

function resolveSources() {
  return {
    electronDist: path.join(DESKTOP_ROOT, 'node_modules', 'electron', 'dist'),
    desktopSrc: path.join(DESKTOP_ROOT, 'src'),
    iconIco: path.join(DESKTOP_ROOT, 'resources', 'icon.ico'),
    iconPng: path.join(DESKTOP_ROOT, 'resources', 'icon.png'),
    koffiDir: path.join(DESKTOP_ROOT, 'node_modules', 'koffi'),
    webSource: path.join(BUILD_ROOT, 'web'),
    webHeadersFile: path.join(REPO_ROOT, 'web', '_headers'),
    sharedAssets: path.join(REPO_ROOT, 'assets'),
    licenseFile: path.join(REPO_ROOT, 'LICENSE'),
    thirdPartyFile: path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md'),
  };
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
    } else if (entry.isSymbolicLink()) {
      const linkTarget = await fs.readlink(s);
      await fs.symlink(linkTarget, d).catch(async () => {
        await fs.copyFile(s, d);
      });
    } else if (entry.isFile()) {
      await fs.copyFile(s, d);
    }
  }
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function verifyNoRepoScriptsBundled(rootDir, { checkResourcesApp = true, appDir = path.join(rootDir, 'resources', 'app') } = {}) {
  const violations = [];
  const forbiddenDirs = [
    path.join(rootDir, 'scripts'),
    ...(checkResourcesApp ? [path.join(appDir, 'scripts')] : []),
  ];
  for (const d of forbiddenDirs) {
    if (exists(d)) violations.push(path.relative(rootDir, d));
  }

  async function scanDir(dir) {
    if (!exists(dir)) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        await scanDir(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (
          ext === '.mjs' ||
          ext === '.py' ||
          entry.name === 'package-desktop.mjs' ||
          entry.name === 'build-assets.mjs'
        ) {
          violations.push(rel);
        }
      }
    }
  }

  const topEntries = await fs.readdir(rootDir, { withFileTypes: true });
  for (const entry of topEntries) {
    if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.mjs' || ext === '.py') violations.push(entry.name);
    }
  }
  if (checkResourcesApp) {
    await scanDir(appDir);
  } else {
    await scanDir(rootDir);
  }

  if (violations.length > 0) {
    throw new Error(`Build script leakage detected in package: ${violations.join(', ')}`);
  }
}

async function assertCloudflarePagesFileSizeLimit(rootDir, maxBytes = CF_PAGES_MAX_FILE_BYTES) {
  const violations = [];
  let fileCount = 0;
  let largestFile = null;

  async function scan(curDir) {
    const entries = await fs.readdir(curDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(curDir, entry.name);
      if (entry.isDirectory()) {
        await scan(full);
      } else if (entry.isFile()) {
        const st = await fs.stat(full);
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        fileCount += 1;
        if (!largestFile || st.size > largestFile.size) {
          largestFile = { rel, size: st.size };
        }
        if (st.size > maxBytes) {
          violations.push({ rel, size: st.size });
        }
      }
    }
  }

  await scan(rootDir);

  if (violations.length > 0) {
    violations.sort((a, b) => b.size - a.size);
    const details = violations
      .map((v) => `  - ${v.rel}: ${formatMB(v.size)} (${v.size} bytes)`)
      .join('\n');
    throw new Error(
      `Cloudflare Pages single-file size limit exceeded (max ${formatMB(maxBytes)} / ${maxBytes} bytes):\n${details}`,
    );
  }

  return { fileCount, largestFile };
}

export async function copyKoffiForAbi(koffiSrc, koffiDst, koffiAbi) {
  const binary = path.join('build', 'koffi', koffiAbi, 'koffi.node');
  await fs.mkdir(path.dirname(path.join(koffiDst, binary)), { recursive: true });
  // Stage exactly one native ABI. Windows also ships linker-only .exp and .lib files.
  for (const rel of ['index.js', 'indirect.js', 'package.json', 'LICENSE.txt', binary]) {
    await fs.copyFile(path.join(koffiSrc, rel), path.join(koffiDst, rel));
  }
}

export async function copyDesktopIcons(sources, appDir) {
  const iconsDst = path.join(appDir, 'icons');
  await fs.mkdir(iconsDst, { recursive: true });
  if (sources.iconIco && exists(sources.iconIco)) {
    await fs.copyFile(sources.iconIco, path.join(iconsDst, 'icon.ico'));
  }
  if (sources.iconPng && exists(sources.iconPng)) {
    await fs.copyFile(sources.iconPng, path.join(iconsDst, 'icon.png'));
  }
  return iconsDst;
}

export async function writeComplianceNotices(stageDir, sources) {
  const licenses = path.join(stageDir, 'licenses');
  await fs.mkdir(licenses, { recursive: true });
  for (const [name, target] of [['LICENSE', 'electron-LICENSE.txt'], ['LICENSES.chromium.html', 'chromium.html']]) {
    await fs.copyFile(path.join(sources.electronDist, name), path.join(licenses, target));
    await fs.rm(path.join(stageDir, name), { force: true });
  }
  await fs.copyFile(path.join(sources.koffiDir, 'LICENSE.txt'), path.join(licenses, 'koffi-LICENSE.txt'));
  await fs.copyFile(sources.licenseFile, path.join(stageDir, 'LICENSE'));
  await fs.copyFile(sources.thirdPartyFile, path.join(stageDir, 'THIRD-PARTY-LICENSES.md'));
}

export async function packageWebRelease(sources, opts, releaseVer) {
  if (!sources.webSource) {
    throw new Error('Web build not found (expected build/web/). Run web build first.');
  }
  const distDir = path.join(opts.releaseDir, 'dist');
  const unpackedRoot = path.join(opts.releaseDir, 'unpacked');
  const webBaseName = archiveStem('Web', releaseVer);
  const zipName = `${webBaseName}.zip`;
  const destZip = path.join(distDir, zipName);
  const staging = path.join(DESKTOP_BUILD_ROOT, 'web');

  await fs.mkdir(staging, { recursive: true });
  const stageDir = await fs.mkdtemp(path.join(staging, 'stage-'));
  try {
    await copyDir(sources.webSource, stageDir);
    const stagedHeaders = path.join(stageDir, '_headers');
    if (!exists(stagedHeaders) && sources.webHeadersFile && exists(sources.webHeadersFile)) {
      await fs.copyFile(sources.webHeadersFile, stagedHeaders);
    }
    if (sources.sharedAssets) {
      await copyPublishedAssets(sources.sharedAssets, path.join(stageDir, 'assets'));
    }
    if (sources.licenseFile && exists(sources.licenseFile)) {
      await fs.copyFile(sources.licenseFile, path.join(stageDir, 'LICENSE'));
    }
    if (sources.thirdPartyFile && exists(sources.thirdPartyFile)) {
      await fs.copyFile(sources.thirdPartyFile, path.join(stageDir, 'THIRD-PARTY-LICENSES.md'));
    }
    const stagedIndex = path.join(stageDir, 'index.html');
    if (!exists(stagedIndex)) {
      throw new Error(`Web release verification failed: missing ${stagedIndex}`);
    }
    if (!exists(stagedHeaders) || (await fs.stat(stagedHeaders)).size === 0) {
      throw new Error(
        `Web release verification failed: missing non-empty _headers beside index.html in ${stageDir}`,
      );
    }
    for (const legalFile of ['LICENSE', 'THIRD-PARTY-LICENSES.md']) {
      const legalPath = path.join(stageDir, legalFile);
      if (!exists(legalPath) || (await fs.stat(legalPath)).size === 0) {
        throw new Error(`Web release verification failed: missing non-empty ${legalPath}`);
      }
    }
    await verifyNoRepoScriptsBundled(stageDir, { checkResourcesApp: false });
    const cfSizeStats = await assertCloudflarePagesFileSizeLimit(stageDir);
    const largestSummary = cfSizeStats.largestFile
      ? `largest: ${cfSizeStats.largestFile.rel} ${formatMB(cfSizeStats.largestFile.size)}`
      : 'empty';
    console.log(
      `[package-desktop] Verified Cloudflare Pages <= 25 MiB/file gate (${cfSizeStats.fileCount} files; ${largestSummary})`,
    );

    if (!opts.skipZip) {
      await fs.mkdir(distDir, { recursive: true });
      await createZipArchive(stageDir, destZip, { posixExec: false });
      await pruneOldDistArchives(distDir, /^SimMaster-Web-.+\.zip$/i, zipName);
      const stat = await fs.stat(destZip);
      console.log(
        `[package-desktop] Created web archive -> ${destZip} (${formatMB(stat.size)}, verified PK\\x03\\x04 + _headers + <= 25 MiB/file)`,
      );
    }

    await publishUnpackedArtifact(stageDir, unpackedRoot, webBaseName, 'unpacked web');
    return opts.skipZip ? null : destZip;
  } finally {
    if (exists(stageDir)) {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function runDeterministicAssembler(opts, sources, appVersion, releaseVer) {
  const { rid, spec } = opts;
  const staging = path.join(DESKTOP_BUILD_ROOT, rid);

  if (!exists(sources.electronDist)) {
    throw new Error(`Electron runtime not found at ${sources.electronDist}. Run pnpm install first.`);
  }
  if (!sources.webSource) {
    throw new Error('Web build not found (expected build/web/). Run web build first.');
  }

  await fs.mkdir(staging, { recursive: true });
  const stageDir = await fs.mkdtemp(path.join(staging, 'stage-'));
  try {

    const layout = desktopLayout(stageDir, spec);
    const includeRuntime = (file, entry) => {
      if (entry.name === 'default_app.asar') return false;
      if (layout.bundle) return includeMacLocale(entry.name);
      return path.basename(path.dirname(file)) !== 'locales' || ALLOWED_ELECTRON_LOCALES.has(entry.name);
    };
    if (layout.bundle) {
      await copyDir(path.join(sources.electronDist, spec.electronBin), layout.bundle, includeRuntime);
      await configureMacBundle(layout, sources, appVersion, rid);
    } else {
      await copyDir(sources.electronDist, stageDir, includeRuntime);
      await fs.rename(path.join(stageDir, spec.electronBin), layout.executable);
    }

    // Desktop shell and the host's Koffi prebuild.
    const appDir = layout.app;
    await fs.mkdir(appDir, { recursive: true });
    await copyDir(sources.desktopSrc, path.join(appDir, 'src'), (_src, entry) => !entry.name.endsWith('.d.ts'));
    await copyDesktopIcons(sources, appDir);
    await fs.writeFile(
      path.join(appDir, 'package.json'),
      JSON.stringify(
        {
          name: 'simmaster-desktop',
          productName: 'SimMaster',
          version: appVersion,
          releaseVersion: releaseVer,
          private: true,
          main: 'src/main.cjs',
          dependencies: { koffi: '^2.10.0' },
        },
        null,
        2,
      ),
      'utf8',
    );
    await copyKoffiForAbi(sources.koffiDir, path.join(appDir, 'node_modules', 'koffi'), spec.koffiAbi);

    // Web frontend bundle and shared assets.
    const webDst = path.join(appDir, 'web');
    await copyDir(sources.webSource, webDst);
    if (sources.sharedAssets) {
      await copyPublishedAssets(sources.sharedAssets, path.join(webDst, 'assets'));
    }

    const assets = path.join(webDst, 'assets');
    const originalDir = layout.firmware;
    const defaults = opts.firmwareDir ? await stageDesktopFirmware(assets, opts.firmwareDir) : [];
    if (opts.extraFirmwareDir) {
      const originals = await stageDesktopFirmware(assets, opts.extraFirmwareDir, originalDir);
      if (defaults.some(file => !originals.includes(file))) {
        throw new Error('Missing original ELF for a packaged default firmware.');
      }
    }

    await lockFactoryImages(assets);
    await copyEngine(opts.publishDir, layout.engine);
    await writeComplianceNotices(layout.legal, sources);
    await fs.writeFile(path.join(layout.resources, 'package-manifest.json'), JSON.stringify({
      version: appVersion, releaseVersion: releaseVer, rid, kind: 'desktop',
      originalFirmwareBundled: !!opts.extraFirmwareDir,
      keptLocales: layout.bundle ? macLocaleDirs : [...ALLOWED_ELECTRON_LOCALES],
    }, null, 2) + '\n');
    if (!spec.isPosix) {
      const python = resolvePythonCommand();
      execFileSync(python.bin, [...python.prefixArgs, path.join(import.meta.dirname, 'stamp-pe.py'),
        layout.executable, sources.iconIco, appVersion], { stdio: 'inherit', windowsHide: true, timeout: 30000 });
    }
    await verifyNoRepoScriptsBundled(stageDir, { appDir });
    if (layout.bundle) signMacBundle(layout);
    await verifyPackagedQemu(layout, spec);
    const name = archiveStem('Desktop', releaseVer, rid);
    if (!opts.skipZip) {
      const dist = path.join(opts.releaseDir, 'dist');
      const zip = path.join(dist, name + '.zip');
      const candidate = zip + '.' + process.pid + '.tmp';
      try {
        await createZipArchive(stageDir, candidate, { posixExec: spec.isPosix });
        if (spec.platform === 'win32') await verifyEngineArchive(candidate, opts, true);
        await fs.rename(candidate, zip);
      } finally { await fs.rm(candidate, { force: true }); }
      await pruneOldDistArchives(dist, new RegExp('^SimMaster-Desktop-.+-' + rid + '\\.zip$'), name + '.zip');
    }
    await publishUnpackedArtifact(stageDir, path.join(opts.releaseDir, 'unpacked'), name, 'desktop');
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.showHelp) {
    console.log('node scripts/package-desktop.mjs [-r windows-x64|linux-x64|macos-arm64] [-o DIR] [--version TAG]\n' +
      '  [--firmware-dir DIR] [--extra-firmware-dir DIR] [--require-built] [--web-only | --skip-web] [--all] [--skip-zip] [--dry-run]');
    return;
  }
  const pkgJson = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const appVersion = pkgJson.version || '0.1.0';
  const versionInfo = resolveReleaseVersionInfo(appVersion, {
    versionOverride: opts.versionOverride,
  });
  const releaseVer = versionInfo.releaseVersion;
  const effectiveAppVersion = resolveEffectiveAppVersion(appVersion, versionInfo);
  if (!/^[\w][\w.+-]*$/.test(releaseVer)) throw Error('Invalid package version');
  const sources = resolveSources();
  if (opts.dryRun) {
    const print = (component, rid) => {
      const stem = archiveStem(component, releaseVer, rid);
      console.log(path.join(opts.releaseDir, opts.skipZip ? 'unpacked' : 'dist', opts.skipZip ? stem : stem + '.zip'));
    };
    if (!opts.skipWeb) print('Web');
    if (!opts.webOnly) print('Desktop', opts.rid);
    if (opts.all) {
      print('Engine', opts.rid);
      if (!opts.skipZip) print('QEMU-Source', opts.rid);
    }
    return;
  }
  if (!opts.webOnly) {
    if (opts.rid !== detectHostRid()) throw Error('Native host required for desktop packaging');
    if (!opts.requireBuilt && !exists(path.join(opts.publishDir, opts.spec.engineBin))) {
      execFileSync(process.execPath, ['scripts/build-engine.mjs', '--build-render', '--with-qemu'], {
        windowsHide: true, cwd: REPO_ROOT, stdio: 'inherit', timeout: 600000,
      });
    }
    await verifyEngineTree(opts);
  }
  const stamp = path.join(BUILD_ROOT, 'web-build-version.txt');
  const current = exists(stamp) && fsSync.readFileSync(stamp, 'utf8').trim();
  const expected = versionInfo.expectedWebStampVersion;
  if (!exists(path.join(sources.webSource, 'index.html')) || (expected && current !== expected)) {
    if (opts.requireBuilt) throw Error('Expected prebuilt Web ' + expected + ', found ' + current);
    const env = { ...process.env };
    if (versionInfo.isTagBuild) Object.assign(env, { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: releaseVer });
    const build = spawnSync('pnpm', ['--filter', '@simmaster/web', 'build'], {
      cwd: REPO_ROOT, env, stdio: 'inherit', windowsHide: true, shell: process.platform === 'win32', timeout: 300000,
    });
    if (build.status !== 0) throw build.error ?? Error('Web build failed');
  }
  if (!opts.skipWeb) await packageWebRelease(sources, opts, releaseVer);
  if (!opts.webOnly) await runDeterministicAssembler(opts, sources, effectiveAppVersion, releaseVer);
  if (opts.all) {
    // Freeze the version across minute boundaries and reuse the same native build.
    await packageEngine({ ...opts, versionOverride: releaseVer });
    if (!opts.skipZip) await packageQemuSource({ rid: opts.rid, output: opts.releaseDir });
  } else if (!opts.skipZip) {
    await writeSha256Sums(path.join(opts.releaseDir, 'dist'));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) await main();
