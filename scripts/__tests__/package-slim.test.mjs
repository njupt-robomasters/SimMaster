import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { OPENOCD_CONFIGS, RENODE_VERSION, stagePortableRenode } from '../build-engine.mjs';

import {
  copyDesktopIcons,
  isExcludedEngineRelPath,
  isExcludedRenderRelPath,
  makeEngineStageFilter,
  makeRenderStageFilter,
  packageWebRelease,
  parseArgs as parsePackagerArgs,
  stageDesktopRuntimes,
  verifyStandaloneDesktopStage,
  writeComplianceNotices,
} from '../package-desktop.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

async function writeFixtureFiles(rootDir, fileMap) {
  for (const [rel, content] of Object.entries(fileMap)) {
    const full = path.join(rootDir, ...rel.split('/'));
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content, 'utf8');
  }
}

test('OpenOCD scripts include native adapters, target definitions and their Tcl dependencies', () => {
  const root = path.join(REPO_ROOT, 'backend', 'SimMaster.OpenOcd', 'scripts');
  const scripts = new Set(OPENOCD_CONFIGS);
  for (const adapter of ['simmaster', 'stlink', 'jlink', 'cmsis-dap']) {
    assert.ok(scripts.has('interface/' + adapter + '.cfg'), adapter);
  }
  // Replacing the script tree with a newer upstream snapshot can drop support
  // for the ST-Link transport names in distribution builds of OpenOCD 0.12.
  const stlink = fs.readFileSync(path.join(root, 'interface', 'stlink.cfg'), 'utf8');
  assert.ok(stlink.includes('dapdirect_swd') && stlink.includes('transport list'));
  for (const chip of ['stm32f4x', 'stm32h7x']) {
    const contents = fs.readFileSync(path.join(root, 'target', chip + '.cfg'), 'utf8');
    assert.match(contents, /target create/);
    assert.match(contents, /flash bank/);
  }
  assert.ok(scripts.has('COPYING'));
  for (const file of scripts) {
    const contents = fs.readFileSync(path.join(root, file), 'utf8');
    for (const match of contents.matchAll(/^\s*source\s+\[find\s+([\w./-]+)\]/gm)) {
      assert.ok(scripts.has(match[1]), file + ' requires ' + match[1]);
    }
  }
});

function proxyFixture(isWin) {
  return {
    'SimMaster.OpenOcd.dll': 'OPENOCD-DLL',
    'SimMaster.OpenOcd.deps.json': '{}',
    'SimMaster.OpenOcd.runtimeconfig.json': '{"runtimeOptions":{"includedFrameworks":[{"name":"Microsoft.NETCore.App"}]}}',
    [isWin ? 'SimMaster.OpenOcd.exe' : 'SimMaster.OpenOcd']: 'STALE-APPHOST',
    [isWin ? 'runtime/openocd_proxy/bin/openocd.exe' : 'runtime/openocd_proxy/bin/openocd']: 'NATIVE-APPHOST',
    ...Object.fromEntries(OPENOCD_CONFIGS.map((file) => ['runtime/openocd_proxy/scripts/' + file, file])),
    'runtime/openocd_proxy/bin/unused.dll': 'MUST-NOT-BUNDLE',
    ...(isWin ? {} : { 'sim-child': 'LINUX-CHILD' }),
  };
}

function portableRenodeFixture(spec) {
  return {
    '.renode-root': 'root',
    [spec.renodeBin]: 'RENODE-BIN',
    [spec.platformDir === 'windows' ? 'renode-test.bat' : 'renode-test']: 'RENODE-TEST',
    'Infrastructure.dll': 'INFRA',
    'Renode.dll': 'RENODE-DLL',
    'Renode.deps.json': JSON.stringify({ libraries: { ['Renode/' + RENODE_VERSION]: {} } }),
    'Renode.runtimeconfig.json': '{}',
    'index.html': 'INDEX',
    'scripts/monitor.py': '# monitor',
    'scripts/single-node/stm32f4_discovery.resc': 'SCRIPT',
    'platforms/boards/stm32f4_discovery.repl': 'BOARD',
    'plugins/SystemCModule/CMakeLists.txt': 'PLUGIN',
    'tests/example.robot': 'TEST',
    'tools/dts2repl-version.sh': 'TOOL',
    'tools/NativeInterface/example/.clang-format': 'HIDDEN',
  };
}

async function listMatchingBasenames(rootDir, basenameLower) {
  const found = [];
  async function walk(cur) {
    const entries = await fsp.readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase() === basenameLower) {
        found.push(path.relative(rootDir, full).replace(/\\/g, '/'));
      }
    }
  }
  await walk(rootDir);
  return found.sort();
}

test('engine staging filter excludes nested runtime/ tree (renode/render/scripts/sensors) and duplicate mujoco libs while keeping engine core and .NET runtimes/', () => {
  const winSpec = parsePackagerArgs(['--rid', 'win-x64']).spec;
  const linuxSpec = parsePackagerArgs(['--rid', 'linux-x64']).spec;

  for (const excluded of [
    'runtime',
    'runtime/renode',
    'runtime/renode/renode.exe',
    'runtime/renode/f407.repl',
    'runtime/render',
    'runtime/render/render.exe',
    'runtime/render/dxcompiler.dll',
    'runtime/render/dxil.dll',
    'runtime/scripts',
    'runtime/scripts/usbip_attach.py',
    'runtime/sensors',
    'runtime/sensors/usbip_attach.py',
    'SimMaster.OpenOcd.exe',
    'SimMaster.OpenOcd',
    'mujoco.dll',
    'libmujoco.so',
    'libmujoco.so.3.17.0',
    'libmujoco.dylib',
    'libmujoco.3.17.0.dylib',
  ]) {
    assert.equal(isExcludedEngineRelPath(excluded, winSpec), true, `win should exclude ${excluded}`);
    assert.equal(isExcludedEngineRelPath(excluded, linuxSpec), true, `linux should exclude ${excluded}`);
  }

  for (const kept of [
    'SimMaster.Engine.exe',
    'SimMaster.Engine',
    'SimMaster.Engine.dll',
    'SimMaster.Engine.runtimeconfig.json',
    'SimMaster.OpenOcd.dll',
    'SimMaster.OpenOcd.deps.json',
    'SimMaster.OpenOcd.runtimeconfig.json',
    'hostfxr.dll',
    'libhostfxr.so',
    'runtimes/win-x64/native/libSkiaSharp.dll',
  ]) {
    assert.equal(isExcludedEngineRelPath(kept, winSpec), false, `win should keep ${kept}`);
    assert.equal(isExcludedEngineRelPath(kept, linuxSpec), false, `linux should keep ${kept}`);
  }

  const engineRoot = path.join(os.tmpdir(), 'fake-engine-root');
  const filterWin = makeEngineStageFilter(engineRoot, winSpec);
  assert.equal(filterWin(path.join(engineRoot, 'SimMaster.Engine.exe')), true);
  assert.equal(filterWin(path.join(engineRoot, 'runtimes', 'win-x64', 'native', 'libSkiaSharp.dll')), true);
  assert.equal(filterWin(path.join(engineRoot, 'mujoco.dll')), false);
  assert.equal(filterWin(path.join(engineRoot, 'runtime')), false);
  assert.equal(filterWin(path.join(engineRoot, 'runtime', 'render', 'render.exe')), false);
  assert.equal(filterWin(path.join(engineRoot, 'runtime', 'renode', 'renode.exe')), false);
  assert.equal(filterWin(path.join(engineRoot, 'runtime', 'scripts', 'usbip_attach.py')), false);
  assert.equal(filterWin(path.join(engineRoot, 'runtime', 'sensors', 'usbip_attach.py')), false);
});

test('stageDesktopRuntimes deduplicates engine/render/mujoco/scripts so usbip_attach.py exists ONLY at resources/runtime/scripts/usbip_attach.py (win-x64 & linux-x64)', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-slim-stage-'));
  try {
    for (const rid of ['win-x64', 'linux-x64']) {
      const isWin = rid === 'win-x64';
      const { spec } = parsePackagerArgs(['--rid', rid]);
      const srcRoot = path.join(tmpRoot, `src-${rid}`);
      const stageDir = path.join(tmpRoot, `stage-${rid}`);
      const engineSource = path.join(srcRoot, 'engine-publish');
      const renderDir = path.join(srcRoot, 'render-out');
      const renodeDir = path.join(srcRoot, 'renode-staged');
      const mujocoDir = path.join(srcRoot, 'mujoco');
      const usbipAttachScript = path.join(srcRoot, 'sensors', 'usbip_attach.py');

      const renderBin = isWin ? 'render.exe' : 'render';
      const coreClrLib = isWin ? 'coreclr.dll' : 'libcoreclr.so';

      await writeFixtureFiles(engineSource, {
        ...proxyFixture(isWin),
        [spec.engineBin]: 'ENGINE-BIN',
        [spec.hostfxrLib]: 'HOSTFXR',
        'SimMaster.Engine.dll': 'ENGINE-DLL',
        'SimMaster.Engine.runtimeconfig.json': '{"runtimeOptions":{"includedFrameworks":[{"name":"Microsoft.NETCore.App"}]}}',
        [spec.mujocoLib]: 'DUPLICATE-MUJOCO-IN-ENGINE',
        ...(isWin ? {} : { 'libmujoco.so.3.17.0': 'DUPLICATE-VERSIONED-MUJOCO' }),
        [`runtime/render/${renderBin}`]: 'DUPLICATE-RENDER',
        ...(isWin ? { 'runtime/render/dxcompiler.dll': 'DUPLICATE-DXC', 'runtime/render/dxil.dll': 'DUPLICATE-DXIL' } : {}),
        [`runtime/renode/${spec.renodeBin}`]: 'DUPLICATE-RENODE',
        'runtime/scripts/usbip_attach.py': '#!/usr/bin/env python3\n',
        'runtime/sensors/usbip_attach.py': '#!/usr/bin/env python3\n',
      });

      await writeFixtureFiles(renderDir, {
        [renderBin]: 'CANONICAL-RENDER',
        ...(isWin ? { 'dxcompiler.dll': 'DXC', 'dxil.dll': 'DXIL' } : {}),
        'cmake/CMakeCache.txt': 'CMAKE-CACHE-DO-NOT-STAGE',
        'out/render.exe': 'STALE-OUT-DO-NOT-STAGE',
      });

      const portable = path.join(srcRoot, 'portable');
      const plugins = path.join(srcRoot, 'plugins');
      const renodeFiles = {
        ...portableRenodeFixture(spec),
        [coreClrLib]: 'CORECLR',
        [`platform-lib/${rid}/translate-arm-m-le.so`]: 'ARM-M-LE-KEEP',
        [`platform-lib/${rid}/translate-riscv64-le.so`]: 'RISCV-UNPRUNED',
      };
      await writeFixtureFiles(portable, renodeFiles);
      await writeFixtureFiles(plugins, { 'SimMaster.RenodePlugins.dll': 'PLUGINS' });
      stagePortableRenode(portable, plugins, renodeDir, spec.renodeBin);

      await writeFixtureFiles(mujocoDir, {
        [spec.mujocoLib]: 'CANONICAL-MUJOCO',
        ...(isWin ? {} : { 'libmujoco.so.3.17.0': 'CANONICAL-MUJOCO-VER' }),
        LICENSE: 'Apache-2.0',
        VERSION: '3.17.0',
      });
      await fsp.mkdir(path.dirname(usbipAttachScript), { recursive: true });
      await fsp.writeFile(usbipAttachScript, '#!/usr/bin/env python3\n', 'utf8');

      const result = await stageDesktopRuntimes({
        stageDir,
        spec,
        sources: { engineSource, renderDir, renodeDir, mujocoDir, usbipAttachScript },
      });

      // 1. Engine has ZERO nested runtime/ directory and NO duplicate mujoco lib
      assert.equal(fs.existsSync(path.join(result.engineDst, spec.engineBin)), true);
      assert.equal(fs.existsSync(path.join(result.engineDst, 'runtime')), false);
      assert.equal(fs.existsSync(path.join(result.engineDst, 'runtime', 'renode')), false);
      assert.equal(fs.existsSync(path.join(result.engineDst, 'runtime', 'render')), false);
      assert.equal(fs.existsSync(path.join(result.engineDst, 'runtime', 'scripts')), false);
      assert.equal(fs.existsSync(path.join(result.engineDst, 'runtime', 'sensors')), false);
      assert.equal(fs.existsSync(path.join(result.engineDst, spec.mujocoLib)), false);
      assert.equal(fs.existsSync(path.join(result.engineDst, 'libmujoco.so.3.17.0')), false);

      const exe = isWin ? 'openocd.exe' : 'openocd';
      assert.deepEqual(await fsp.readdir(path.join(stageDir, 'openocd_proxy', 'bin')), [exe]);
      assert.equal(fs.existsSync(path.join(result.engineDst, isWin ? 'SimMaster.OpenOcd.exe' : 'SimMaster.OpenOcd')), false);
      assert.deepEqual(await listMatchingBasenames(stageDir, 'simmaster.openocd.dll'), ['resources/runtime/engine/SimMaster.OpenOcd.dll']);
      assert.deepEqual(await listMatchingBasenames(stageDir, 'simmaster.cfg'), ['openocd_proxy/scripts/interface/simmaster.cfg']);
      for (const cfg of ['stm32f4x.cfg', 'stm32h7x.cfg']) {
        assert.deepEqual(await listMatchingBasenames(stageDir, cfg), ['openocd_proxy/scripts/target/' + cfg]);
      }
      if (!isWin && process.platform !== 'win32') {
        assert.equal((await fsp.stat(path.join(result.proxyDst, 'bin', exe))).mode & 0o777, 0o755);
        assert.equal((await fsp.stat(path.join(result.engineDst, 'sim-child'))).mode & 0o777, 0o755);
        assert.equal((await fsp.stat(path.join(result.engineDst, spec.engineBin))).mode & 0o777, 0o755);
        assert.equal((await fsp.stat(path.join(result.renodeDst, spec.renodeBin))).mode & 0o777, 0o755);
        assert.equal((await fsp.stat(path.join(result.renodeDst, 'renode-test'))).mode & 0o777, 0o755);
      }

      // 2. usbip_attach.py appears EXACTLY ONCE at resources/runtime/scripts/usbip_attach.py (no runtime/sensors/)
      assert.equal(fs.existsSync(path.join(result.scriptsDst, 'usbip_attach.py')), true);
      assert.equal(fs.existsSync(path.join(stageDir, 'resources', 'runtime', 'sensors')), false);
      const foundAttach = await listMatchingBasenames(stageDir, 'usbip_attach.py');
      assert.deepEqual(foundAttach, ['resources/runtime/scripts/usbip_attach.py']);

      // 3. MuJoCo lives solely in resources/runtime/mujoco/
      assert.equal(fs.existsSync(path.join(result.mujocoDst, spec.mujocoLib)), true);
      assert.equal(fs.existsSync(path.join(result.mujocoDst, 'VERSION')), true);

      // 4. Render binaries bundled cleanly WITHOUT duplicate runtime/render/assets/ or cmake/out/
      assert.equal(fs.existsSync(path.join(result.renderDst, renderBin)), true);
      assert.equal(fs.existsSync(path.join(result.renderDst, 'assets')), false);
      assert.equal(fs.existsSync(path.join(result.renderDst, 'cmake')), false);
      assert.equal(fs.existsSync(path.join(result.renderDst, 'out')), false);
      assert.equal(isExcludedRenderRelPath('cmake/CMakeCache.txt'), true);
      assert.equal(isExcludedRenderRelPath('out/render.exe'), true);
      assert.equal(isExcludedRenderRelPath(renderBin), false);
      assert.equal(typeof makeRenderStageFilter(renderDir), 'function');
      if (isWin) {
        assert.equal(fs.existsSync(path.join(result.renderDst, 'dxcompiler.dll')), true);
        assert.equal(fs.existsSync(path.join(result.renderDst, 'dxil.dll')), true);
      }

      // 5. Complete Portable Renode is copied intact without pruning
      for (const [name, content] of Object.entries(renodeFiles)) {
        assert.equal(await fsp.readFile(path.join(result.renodeDst, name), 'utf8'), content, name);
      }
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'SimMaster.RenodePlugins.dll')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'f407.repl')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'h723.repl')), true);
    }
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('desktop icons ship a dedicated RGBA design at every Windows and Linux size', () => {
  const resources = path.join(REPO_ROOT, 'desktop', 'resources');
  const favicon = fs.readFileSync(path.join(REPO_ROOT, 'assets', 'images', 'brand', 'app-icon.png'));
  const ico = fs.readFileSync(path.join(resources, 'icon.ico'));
  const sizes = [16, 32, 48, 64, 128, 256];
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), sizes.length);

  function checkPng(bytes, size) {
    assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
    assert.equal(bytes[25], 6, 'PNG must include an alpha channel for rounded corners');
    assert.ok(!bytes.equals(favicon), 'desktop backgrounds must be independent of the black favicon');
  }

  for (const [index, size] of sizes.entries()) {
    const entry = 6 + index * 16;
    const length = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert.equal(ico[entry] || 256, size);
    assert.equal(ico[entry + 1] || 256, size);
    checkPng(ico.subarray(offset, offset + length), size);
  }
  checkPng(fs.readFileSync(path.join(resources, 'icon.png')), 512);
});

test('clean desktop layout stages app/icons, resources/package-manifest.json, root LICENSE + THIRD-PARTY-LICENSES.md, and raw licenses/ texts without duplicates or NOTICE.txt', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-layout-verify-'));
  try {
    const { spec } = parsePackagerArgs(['--rid', 'win-x64']);
    const srcRoot = path.join(tmpRoot, 'src');
    const stageDir = path.join(tmpRoot, 'stage');
    const electronDist = path.join(srcRoot, 'electron-dist');
    const koffiDir = path.join(srcRoot, 'koffi');
    const mujocoDir = path.join(srcRoot, 'mujoco');
    const engineSource = path.join(srcRoot, 'engine');
    const renodeDir = path.join(srcRoot, 'renode');
    const iconIco = path.join(srcRoot, 'icons', 'icon.ico');
    const iconPng = path.join(srcRoot, 'icons', 'icon.png');
    const usbipAttachScript = path.join(srcRoot, 'usbip_attach.py');
    const licenseFile = path.join(REPO_ROOT, 'LICENSE');
    const thirdPartyFile = path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md');

    await writeFixtureFiles(electronDist, {
      'LICENSE': 'Copyright (c) Electron contributors\nMIT License\n',
      'LICENSES.chromium.html': '<html><body>Chromium Third Party Licenses</body></html>',
    });
    await writeFixtureFiles(koffiDir, { 'LICENSE.txt': 'koffi MIT License' });
    await writeFixtureFiles(renodeDir, {
      ...portableRenodeFixture(spec),
      'SimMaster.RenodePlugins.dll': 'PLUGINS',
      'f407.repl': '// f407',
      'h723.repl': '// h723',
    });
    await writeFixtureFiles(mujocoDir, {
      'mujoco.dll': 'MUJOCO-DLL',
      'VERSION': '3.17.0',
      'LICENSE': 'Apache License 2.0 (MuJoCo)',
    });
    await writeFixtureFiles(engineSource, {
      ...proxyFixture(true),
      'SimMaster.Engine.exe': 'ENGINE',
      'hostfxr.dll': 'HOSTFXR',
      'SimMaster.Engine.dll': 'DLL',
      'SimMaster.Engine.runtimeconfig.json': '{"runtimeOptions":{"includedFrameworks":[{"name":"Microsoft.NETCore.App"}]}}',
      'runtime/scripts/usbip_attach.py': '#!/usr/bin/env python3\n',
    });
    await writeFixtureFiles(path.dirname(iconIco), {
      'icon.ico': 'ICO-DATA',
      'icon.png': 'PNG-DATA',
    });
    await fsp.writeFile(usbipAttachScript, '#!/usr/bin/env python3\n', 'utf8');

    // Simulate Electron dist copy to stageDir (bringing Electron's root LICENSE + LICENSES.chromium.html)
    await writeFixtureFiles(stageDir, {
      'SimMaster.exe': 'ELECTRON-RENAMED',
      'LICENSE': 'Copyright (c) Electron contributors\nMIT License\n',
      'LICENSES.chromium.html': '<html><body>Chromium Third Party Licenses</body></html>',
      'resources/app/package.json': '{"name":"simmaster-desktop"}',
      'resources/package-manifest.json': '{"version":"0.1.0"}',
    });

    const sources = {
      electronDist,
      koffiDir,
      mujocoDir,
      engineSource,
      renodeDir,
      iconIco,
      iconPng,
      usbipAttachScript,
      licenseFile,
      thirdPartyFile,
    };

    const appDir = path.join(stageDir, 'resources', 'app');
    await copyDesktopIcons(sources, appDir);
    await stageDesktopRuntimes({ stageDir, sources, spec });
    await writeComplianceNotices(stageDir, sources);

    // Verify clean layout passes verifyStandaloneDesktopStage
    await verifyStandaloneDesktopStage(stageDir, { spec, sources });

    // Assert exact icon, manifest, and license paths
    assert.equal(fs.existsSync(path.join(appDir, 'icons', 'icon.ico')), true);
    assert.equal(fs.existsSync(path.join(appDir, 'icons', 'icon.png')), true);
    assert.equal(fs.existsSync(path.join(appDir, 'resources')), false);

    assert.equal(fs.existsSync(path.join(stageDir, 'resources', 'package-manifest.json')), true);
    assert.equal(fs.existsSync(path.join(stageDir, 'package-manifest.json')), false);
    assert.equal(fs.existsSync(path.join(stageDir, 'Launch-SimMaster.cmd')), false);

    const rootLicenseText = await fsp.readFile(path.join(stageDir, 'LICENSE'), 'utf8');
    assert.match(rootLicenseText, /SimMaster Contributors/);
    assert.doesNotMatch(rootLicenseText, /Electron contributors/);
    const rootThirdPartyText = await fsp.readFile(path.join(stageDir, 'THIRD-PARTY-LICENSES.md'), 'utf8');
    assert.match(rootThirdPartyText, /Electron/);
    assert.match(rootThirdPartyText, /CC BY-NC-SA 4\.0/);

    assert.equal(fs.existsSync(path.join(stageDir, 'LICENSES.chromium.html')), false);
    const licenseDirEntries = (await fsp.readdir(path.join(stageDir, 'licenses'))).sort();
    assert.deepEqual(licenseDirEntries, [
      'chromium.html',
      'electron-LICENSE.txt',
      'koffi-LICENSE.txt',
      'mujoco-LICENSE.txt',
    ]);
    assert.match(
      await fsp.readFile(path.join(stageDir, 'licenses', 'electron-LICENSE.txt'), 'utf8'),
      /Electron contributors/,
    );

    // Negative verification checks: every forbidden regression must fail verifyStandaloneDesktopStage
    const checkRejects = async (mutate, pattern) => {
      const copyRoot = path.join(tmpRoot, `neg-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
      await fsp.cp(stageDir, copyRoot, { recursive: true });
      await mutate(copyRoot);
      await assert.rejects(() => verifyStandaloneDesktopStage(copyRoot, { spec, sources }), pattern);
    };

    for (const file of ['.renode-root', 'plugins/SystemCModule/CMakeLists.txt', 'tests/example.robot']) {
      await checkRejects(
        (dir) => fsp.unlink(path.join(dir, 'resources', 'runtime', 'renode', file)),
        /incomplete portable Renode/i,
      );
    }
    await checkRejects(
      async (dir) => {
        await fsp.unlink(path.join(dir, 'openocd_proxy', 'scripts', 'target', 'swj-dp.tcl'));
      },
      /missing openocd_proxy/i,
    );
    await checkRejects(
      async (dir) => {
        await writeFixtureFiles(dir, { 'openocd_proxy/bin/hostfxr.dll': 'DUPLICATE' });
      },
      /duplicate OpenOCD/i,
    );
    await checkRejects(
      async (dir) => {
        await fsp.mkdir(path.join(dir, 'resources', 'runtime', 'engine', 'runtime'), { recursive: true });
      },
      /nested engine runtime/i,
    );
    await checkRejects(
      async (dir) => {
        await writeFixtureFiles(dir, { 'resources/runtime/sensors/usbip_attach.py': '# dup\n' });
      },
      /usbip_attach\.py exactly once/i,
    );
    await checkRejects(
      async (dir) => {
        await fsp.mkdir(path.join(dir, 'resources', 'app', 'resources'), { recursive: true });
      },
      /resources\/app\/resources|resources\\app\\resources/i,
    );
    await checkRejects(
      async (dir) => {
        await fsp.writeFile(path.join(dir, 'Launch-SimMaster.cmd'), '@echo off\n', 'utf8');
      },
      /Launch-SimMaster\.cmd/,
    );
    await checkRejects(
      async (dir) => {
        await fsp.writeFile(path.join(dir, 'package-manifest.json'), '{}', 'utf8');
      },
      /package-manifest\.json/,
    );
    await checkRejects(
      async (dir) => {
        await fsp.writeFile(path.join(dir, 'licenses', 'LICENSE'), 'dup', 'utf8');
      },
      /licenses[\\/]+LICENSE/,
    );
    await checkRejects(
      async (dir) => {
        await fsp.writeFile(path.join(dir, 'licenses', 'THIRD-PARTY-LICENSES.md'), 'dup', 'utf8');
      },
      /THIRD-PARTY-LICENSES\.md/,
    );
    await checkRejects(
      async (dir) => {
        await fsp.writeFile(path.join(dir, 'licenses', 'NOTICE.txt'), 'redundant', 'utf8');
      },
      /NOTICE\.txt/,
    );
    await checkRejects(
      async (dir) => {
        await fsp.writeFile(path.join(dir, 'LICENSES.chromium.html'), '<html></html>', 'utf8');
      },
      /LICENSES\.chromium\.html/,
    );
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Pages deploys the static ZIP unless the web build enables hosted TURN', () => {
  const release = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  const globals = release.split('\njobs:')[0];
  assert.ok(globals.includes("VITE_ENABLE_CF_TURN: ${{ vars.VITE_ENABLE_CF_TURN == 'true' && 'true' || 'false' }}"));
  const pages = release.split('\n  deploy-cloudflare-pages:')[1];
  const checkouts = pages.split('\n      - ').filter(step => step.includes('actions/checkout@'));
  assert.equal(checkouts.length, 1);
  assert.ok(checkouts[0].includes("if: env.VITE_ENABLE_CF_TURN == 'true'"));
  assert.ok(pages.includes('wrangler@3 pages deploy build/pages-deploy'));
});

test('packageWebRelease bundles repo-root LICENSE and THIRD-PARTY-LICENSES.md alongside index.html and _headers', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-legal-'));
  try {
    const webSource = path.join(tmpRoot, 'web-src');
    const releaseDir = path.join(tmpRoot, 'release');
    await writeFixtureFiles(webSource, {
      'index.html': '<!doctype html><html><body>SimMaster</body></html>',
      '_headers': '/*\n  Cache-Control: no-cache\n',
    });

    const archive = await packageWebRelease(
      {
        webSource,
        webHeadersFile: path.join(webSource, '_headers'),
        sharedAssets: null,
        licenseFile: path.join(REPO_ROOT, 'LICENSE'),
        thirdPartyFile: path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md'),
      },
      { releaseDir, skipZip: true, webOnly: true },
      'v0.0.0-test',
    );

    const unpackedWeb = path.join(releaseDir, 'unpacked', 'SimMaster-v0.0.0-test-web');
    assert.equal(archive, null);
    assert.equal(fs.existsSync(path.join(releaseDir, 'dist', 'SimMaster-v0.0.0-test-web.zip')), false);
    assert.equal(fs.existsSync(path.join(unpackedWeb, 'index.html')), true);
    assert.equal(fs.existsSync(path.join(unpackedWeb, '_headers')), true);
    assert.equal(fs.existsSync(path.join(unpackedWeb, 'LICENSE')), true);
    assert.equal(fs.existsSync(path.join(unpackedWeb, 'THIRD-PARTY-LICENSES.md')), true);
    assert.match(await fsp.readFile(path.join(unpackedWeb, 'LICENSE'), 'utf8'), /MIT License/);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('repo-root LICENSE and THIRD-PARTY-LICENSES.md exist and package-desktop.mjs preserves ZIP format with zero external sibling lookup', async () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'LICENSE')), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md')), true);
  const thirdParty = await fsp.readFile(path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md'), 'utf8');
  assert.doesNotMatch(thirdParty, /Avalonia|NLayer/);
  assert.match(thirdParty, /Electron/);
  assert.match(thirdParty, /Three\.js/);
  assert.match(thirdParty, /meshoptimizer/);
  assert.match(thirdParty, /libwebp/);
  assert.match(thirdParty, /MuJoCo/);
  assert.match(thirdParty, /Renode/);
  assert.match(thirdParty, /CC BY-NC-SA 4\.0/);

  const src = await fsp.readFile(path.join(REPO_ROOT, 'scripts', 'package-desktop.mjs'), 'utf8');
  assert.match(src, /zipfile\.ZipFile\(out,\s*"w",\s*compression=zipfile\.ZIP_DEFLATED,\s*compresslevel=6\)/);
  assert.doesNotMatch(src, /nativeRenderAssets/);
  assert.doesNotMatch(src, /Launch-SimMaster\.cmd['"],\s*'@echo off/);
  assert.doesNotMatch(src, /REF_SIMMASTER_ROOT/);
  assert.doesNotMatch(src, /tryRunElectronBuilder/);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'desktop', 'electron-builder.yml')), false);
});
