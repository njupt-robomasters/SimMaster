import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  getEngineElectronBuilderFilter,
  isExcludedEngineRelPath,
  isExcludedSimRenderRelPath,
  makeEngineStageFilter,
  makeSimRenderStageFilter,
  parseArgs as parsePackagerArgs,
  stageDesktopRuntimes,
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

test('engine staging filter excludes runtime/renode, runtime/render, and duplicate mujoco libs while keeping engine core', () => {
  const winSpec = parsePackagerArgs(['--rid', 'win-x64']).spec;
  const linuxSpec = parsePackagerArgs(['--rid', 'linux-x64']).spec;

  for (const excluded of [
    'runtime/renode',
    'runtime/renode/renode.exe',
    'runtime/renode/f407.repl',
    'runtime/render',
    'runtime/render/SimRender.exe',
    'runtime/render/dxcompiler.dll',
    'runtime/render/dxil.dll',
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
    'SimMaster.OpenOcd.exe',
    'hostfxr.dll',
    'libhostfxr.so',
    'runtime/sensors/usbip_attach.py',
  ]) {
    assert.equal(isExcludedEngineRelPath(kept, winSpec), false, `win should keep ${kept}`);
    assert.equal(isExcludedEngineRelPath(kept, linuxSpec), false, `linux should keep ${kept}`);
  }

  const engineRoot = path.join(os.tmpdir(), 'fake-engine-root');
  const filterWin = makeEngineStageFilter(engineRoot, winSpec);
  assert.equal(filterWin(path.join(engineRoot, 'SimMaster.Engine.exe')), true);
  assert.equal(filterWin(path.join(engineRoot, 'mujoco.dll')), false);
  assert.equal(filterWin(path.join(engineRoot, 'runtime', 'render', 'SimRender.exe')), false);
  assert.equal(filterWin(path.join(engineRoot, 'runtime', 'renode', 'renode.exe')), false);

  const ebFilter = getEngineElectronBuilderFilter(winSpec);
  assert.ok(ebFilter.includes('!runtime/renode/**'));
  assert.ok(ebFilter.includes('!runtime/render/**'));
  assert.ok(ebFilter.includes('!mujoco.dll'));
  assert.ok(ebFilter.includes('!libmujoco.so'));
  assert.ok(ebFilter.includes('!libmujoco.so.*'));
});

test('stageDesktopRuntimes deduplicates engine/render/mujoco while preserving complete Portable Renode (win-x64 & linux-x64)', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-slim-stage-'));
  try {
    for (const rid of ['win-x64', 'linux-x64']) {
      const isWin = rid === 'win-x64';
      const { spec } = parsePackagerArgs(['--rid', rid]);
      const srcRoot = path.join(tmpRoot, `src-${rid}`);
      const stageDir = path.join(tmpRoot, `stage-${rid}`);
      const engineSource = path.join(srcRoot, 'engine-publish');
      const simRenderDir = path.join(srcRoot, 'simrender-out');
      const renodeDir = path.join(srcRoot, 'renode-staged');
      const mujocoDir = path.join(srcRoot, 'mujoco');
      const usbipAttachScript = path.join(srcRoot, 'sensors', 'usbip_attach.py');

      const simRenderBin = isWin ? 'SimRender.exe' : 'SimRender';
      const coreClrLib = isWin ? 'coreclr.dll' : 'libcoreclr.so';

      await writeFixtureFiles(engineSource, {
        [spec.engineBin]: 'ENGINE-BIN',
        [spec.hostfxrLib]: 'HOSTFXR',
        'SimMaster.Engine.dll': 'ENGINE-DLL',
        'SimMaster.Engine.runtimeconfig.json': '{"runtimeOptions":{"includedFrameworks":[{"name":"Microsoft.NETCore.App"}]}}',
        [spec.mujocoLib]: 'DUPLICATE-MUJOCO-IN-ENGINE',
        ...(isWin ? {} : { 'libmujoco.so.3.17.0': 'DUPLICATE-VERSIONED-MUJOCO' }),
        [`runtime/render/${simRenderBin}`]: 'DUPLICATE-SIMRENDER',
        ...(isWin ? { 'runtime/render/dxcompiler.dll': 'DUPLICATE-DXC', 'runtime/render/dxil.dll': 'DUPLICATE-DXIL' } : {}),
        [`runtime/renode/${spec.renodeBin}`]: 'DUPLICATE-RENODE',
        'runtime/sensors/usbip_attach.py': '#!/usr/bin/env python3\n',
      });

      await writeFixtureFiles(simRenderDir, {
        [simRenderBin]: 'CANONICAL-SIMRENDER',
        ...(isWin ? { 'dxcompiler.dll': 'DXC', 'dxil.dll': 'DXIL' } : {}),
        'cmake/CMakeCache.txt': 'CMAKE-CACHE-DO-NOT-STAGE',
        'out/SimRender.exe': 'STALE-OUT-DO-NOT-STAGE',
      });

      await writeFixtureFiles(renodeDir, {
        '.renode-root': 'root',
        [spec.renodeBin]: 'RENODE-BIN',
        'Renode.dll': 'RENODE-DLL',
        'Renode.deps.json': '{}',
        'Renode.runtimeconfig.json': '{}',
        'SimMaster.RenodePlugins.dll': 'PLUGINS',
        'f407.repl': '// f407',
        'h723.repl': '// h723',
        'scripts/monitor.py': '# monitor',
        [coreClrLib]: 'CORECLR',
        [`platform-lib/${rid}/translate-arm-m-le.so`]: 'ARM-M-LE-KEEP',
        [`platform-lib/${rid}/translate-riscv64-le.so`]: 'RISCV-UNPRUNED',
      });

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
        sources: { engineSource, simRenderDir, renodeDir, mujocoDir, usbipAttachScript },
      });

      // 1. Engine has NO duplicate runtime/renode, runtime/render, or mujoco lib
      assert.equal(fs.existsSync(path.join(result.engineDst, spec.engineBin)), true);
      assert.equal(fs.existsSync(path.join(result.engineDst, 'runtime', 'renode')), false);
      assert.equal(fs.existsSync(path.join(result.engineDst, 'runtime', 'render')), false);
      assert.equal(fs.existsSync(path.join(result.engineDst, spec.mujocoLib)), false);
      assert.equal(fs.existsSync(path.join(result.engineDst, 'libmujoco.so.3.17.0')), false);

      // 2. MuJoCo lives solely in resources/runtime/mujoco/
      assert.equal(fs.existsSync(path.join(result.mujocoDst, spec.mujocoLib)), true);
      assert.equal(fs.existsSync(path.join(result.mujocoDst, 'VERSION')), true);

      // 3. SimRender binaries bundled cleanly WITHOUT duplicate runtime/render/assets/ or cmake/out/
      assert.equal(fs.existsSync(path.join(result.simRenderDst, simRenderBin)), true);
      assert.equal(fs.existsSync(path.join(result.simRenderDst, 'assets')), false);
      assert.equal(fs.existsSync(path.join(result.simRenderDst, 'cmake')), false);
      assert.equal(fs.existsSync(path.join(result.simRenderDst, 'out')), false);
      assert.equal(isExcludedSimRenderRelPath('cmake/CMakeCache.txt'), true);
      assert.equal(isExcludedSimRenderRelPath('out/SimRender.exe'), true);
      assert.equal(isExcludedSimRenderRelPath(simRenderBin), false);
      assert.equal(typeof makeSimRenderStageFilter(simRenderDir), 'function');
      if (isWin) {
        assert.equal(fs.existsSync(path.join(result.simRenderDst, 'dxcompiler.dll')), true);
        assert.equal(fs.existsSync(path.join(result.simRenderDst, 'dxil.dll')), true);
      }

      // 4. Complete Portable Renode is copied intact without pruning
      assert.equal(fs.existsSync(path.join(result.renodeDst, spec.renodeBin)), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'SimMaster.RenodePlugins.dll')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'f407.repl')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'h723.repl')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'scripts', 'monitor.py')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'platform-lib', rid, 'translate-arm-m-le.so')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'platform-lib', rid, 'translate-riscv64-le.so')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, coreClrLib)), true);
    }
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('package-desktop.mjs preserves standard ZIP_DEFLATED compresslevel=6 archive format', async () => {
  const src = await fsp.readFile(path.join(REPO_ROOT, 'scripts', 'package-desktop.mjs'), 'utf8');
  assert.match(src, /zipfile\.ZipFile\(out,\s*"w",\s*compression=zipfile\.ZIP_DEFLATED,\s*compresslevel=6\)/);
  assert.doesNotMatch(src, /nativeSimRenderAssets/);
});
