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
  makeEngineStageFilter,
  parseArgs as parsePackagerArgs,
  stageDesktopRuntimes,
} from '../package-desktop.mjs';
import {
  makeRenodeStageFilter,
  pruneStagedRenodeDir,
  shouldPruneRenodeRelPath,
  stagePrunedRenodeDir,
  syncPrunedRenodeDepsJson,
} from '../prune-renode.mjs';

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

test('shouldPruneRenodeRelPath preserves required ARM-M/CoreCLR/SimMaster files and prunes bloat on Windows and Linux', () => {
  // Always preserved on BOTH Windows and Linux
  const mustKeepBoth = [
    '.renode-root',
    'Renode.dll',
    'Renode.deps.json',
    'Renode.runtimeconfig.json',
    'Infrastructure.dll',
    'SimMaster.RenodePlugins.dll',
    'f407.repl',
    'h723.repl',
    'scripts/monitor.py',
    'System.Private.CoreLib.dll',
    'IronPython.dll',
    'crypto.dll',
    'Lib/os.py',
    'licenses/LICENSE',
  ];
  for (const rel of mustKeepBoth) {
    assert.equal(shouldPruneRenodeRelPath(rel, 'windows'), false, `win must keep ${rel}`);
    assert.equal(shouldPruneRenodeRelPath(rel, 'linux'), false, `linux must keep ${rel}`);
  }

  // Platform binaries & ARM-M little-endian translator preserved
  assert.equal(shouldPruneRenodeRelPath('renode.exe', 'win-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/win-x64/translate-arm-m-le.so', 'win-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/win-x64/nethost.dll', 'win-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('coreclr.dll', 'win-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('clrjit.dll', 'win-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('vcruntime140_cor3.dll', 'win-x64'), false);

  assert.equal(shouldPruneRenodeRelPath('renode', 'linux-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/linux-x64/translate-arm-m-le.so', 'linux-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('libcoreclr.so', 'linux-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('libclrjit.so', 'linux-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('libSystem.IO.Compression.Native.so', 'linux-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('libSystem.Native.so', 'linux-x64'), false);
  assert.equal(shouldPruneRenodeRelPath('libclrgc.so', 'linux-x64'), false);

  // Non-ARM-M-LE translators, GUI frontend, LLVM disassembler, and headers pruned on BOTH platforms
  const nonArmTranslators = [
    'translate-xtensa-le.so',
    'translate-arm64-le.so',
    'translate-arm-experimental-le.so',
    'translate-arm-m-be.so',
    'translate-riscv64-le.so',
    'translate-riscv-le.so',
    'translate-ppc64-be.so',
    'translate-ppc64-le.so',
    'translate-ppc-be.so',
    'translate-ppc-le.so',
    'translate-arm-be.so',
    'translate-arm-le.so',
    'translate-x86_64-le.so',
    'translate-i386-le.so',
    'translate-sparc-le.so',
    'translate-sparc-be.so',
  ];
  for (const name of nonArmTranslators) {
    assert.equal(shouldPruneRenodeRelPath(`platform-lib/win-x64/${name}`, 'win-x64'), true, `win prune ${name}`);
    assert.equal(shouldPruneRenodeRelPath(`platform-lib/linux-x64/${name}`, 'linux-x64'), true, `linux prune ${name}`);
  }
  assert.equal(shouldPruneRenodeRelPath('platform-lib/win-x64/renode-ui.exe', 'win-x64'), true);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/linux-x64/renode-ui', 'linux-x64'), true);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/win-x64/libllvm-disas.so', 'win-x64'), true);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/linux-x64/libllvm-disas.so', 'linux-x64'), true);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/linux-x64/kvm-x86.so', 'linux-x64'), true);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/linux-x64/kvm-x86_64.so', 'linux-x64'), true);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/win-x64/librenode.h', 'win-x64'), true);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/win-x64/librenode.lib', 'win-x64'), true);
  assert.equal(shouldPruneRenodeRelPath('platform-lib/win-x64/RenodeNativeInterface.xml', 'win-x64'), true);

  // Cross-platform GUI / video / optional unused plugins pruned on both
  for (const guiDll of [
    'GtkSharp.dll',
    'GdkSharp.dll',
    'AtkSharp.dll',
    'CairoSharp.dll',
    'GioSharp.dll',
    'GLibSharp.dll',
    'PangoSharp.dll',
    'Xwt.dll',
    'Xwt.Gtk3.dll',
    'Xwt.Gtk3.dll.config',
    'Xwt.WPF.dll',
    'TermSharp.dll',
    'Gst-1.0.dll',
    'Sprache.xml',
    'WiresharkPlugin.dll',
  ]) {
    assert.equal(shouldPruneRenodeRelPath(guiDll, 'win-x64'), true, `win prune ${guiDll}`);
    assert.equal(shouldPruneRenodeRelPath(guiDll, 'linux-x64'), true, `linux prune ${guiDll}`);
  }

  // Windows-only GUI / SDK / diagnostics pruned ONLY on Windows
  for (const winOnly of [
    'Microsoft.Windows.SDK.NET.dll',
    'WinRT.Runtime.dll',
    'PresentationFramework.dll',
    'PresentationCore.dll',
    'WindowsBase.dll',
    'wpfgfx_cor3.dll',
    'D3DCompiler_47_cor3.dll',
    'System.Windows.Forms.dll',
    'System.Windows.Forms.Design.dll',
    'System.Drawing.Common.dll',
    'Microsoft.DiaSymReader.Native.amd64.dll',
    'mscordaccore_amd64_amd64_10.0.1426.52326.dll',
    'System.ServiceModel.Primitives.dll',
    'System.Data.SqlClient.dll',
    'sni.dll',
    'System.Speech.dll',
  ]) {
    assert.equal(shouldPruneRenodeRelPath(winOnly, 'win-x64'), true, `win prune ${winOnly}`);
    assert.equal(shouldPruneRenodeRelPath(winOnly, 'linux-x64'), false, `linux must not match win-only ${winOnly}`);
  }

  // Bare Renode directories & non-monitor scripts guarded
  assert.equal(shouldPruneRenodeRelPath('platforms', 'win-x64', true), true);
  assert.equal(shouldPruneRenodeRelPath('tests', 'linux-x64', true), true);
  assert.equal(shouldPruneRenodeRelPath('scripts', 'win-x64', true), false);
  assert.equal(shouldPruneRenodeRelPath('scripts/monitor.py', 'win-x64', false), false);
  assert.equal(shouldPruneRenodeRelPath('scripts/single-node/demo.resc', 'win-x64', false), true);
});

test('syncPrunedRenodeDepsJson removes pruned entries while preserving Renode library identity and CoreCLR', () => {
  const sampleDeps = JSON.stringify(
    {
      targets: {
        '.NETCoreApp,Version=v10.0/win-x64': {
          'Renode/1.17.1': {
            runtime: { 'Renode.dll': {} },
          },
          'runtimepack.Microsoft.NETCore.App.Runtime.win-x64/10.0.14': {
            runtime: { 'System.Private.CoreLib.dll': {} },
            native: {
              'coreclr.dll': {},
              'mscordaccore_amd64_amd64_10.0.1426.52326.dll': {},
            },
          },
          'runtimepack.Microsoft.WindowsDesktop.App.Runtime.win-x64/10.0.14': {
            runtime: {
              'PresentationFramework.dll': {},
              'System.Windows.Forms.dll': {},
              'System.Configuration.ConfigurationManager.dll': {},
            },
            native: {
              'wpfgfx_cor3.dll': {},
              'vcruntime140_cor3.dll': {},
            },
          },
          'GtkSharp/3.24.24.95': {
            runtime: { 'lib/net6.0/GtkSharp.dll': {} },
          },
        },
      },
      libraries: {
        'Renode/1.17.1': { type: 'project', serviceable: false, sha512: '' },
      },
    },
    null,
    2,
  );

  const synced = syncPrunedRenodeDepsJson(sampleDeps, [
    'PresentationFramework.dll',
    'System.Windows.Forms.dll',
    'wpfgfx_cor3.dll',
    'GtkSharp.dll',
    'mscordaccore_amd64_amd64_10.0.1426.52326.dll',
  ]);
  assert.equal(synced.removedEntries, 5);
  const parsed = JSON.parse(synced.content);
  assert.ok(parsed.libraries['Renode/1.17.1'], 'Renode/1.17.1 library entry must be preserved');
  const t = parsed.targets['.NETCoreApp,Version=v10.0/win-x64'];
  assert.ok(t['Renode/1.17.1'].runtime['Renode.dll']);
  assert.ok(t['runtimepack.Microsoft.NETCore.App.Runtime.win-x64/10.0.14'].native['coreclr.dll']);
  assert.equal(
    'mscordaccore_amd64_amd64_10.0.1426.52326.dll' in t['runtimepack.Microsoft.NETCore.App.Runtime.win-x64/10.0.14'].native,
    false,
  );
  assert.ok(t['runtimepack.Microsoft.WindowsDesktop.App.Runtime.win-x64/10.0.14'].runtime['System.Configuration.ConfigurationManager.dll']);
  assert.ok(t['runtimepack.Microsoft.WindowsDesktop.App.Runtime.win-x64/10.0.14'].native['vcruntime140_cor3.dll']);
  assert.equal(
    'PresentationFramework.dll' in t['runtimepack.Microsoft.WindowsDesktop.App.Runtime.win-x64/10.0.14'].runtime,
    false,
  );
  assert.equal('lib/net6.0/GtkSharp.dll' in t['GtkSharp/3.24.24.95'].runtime, false);
});

test('engine staging filter excludes runtime/renode, runtime/render, and duplicate mujoco libs while keeping engine core', () => {
  const winSpec = parsePackagerArgs(['--rid', 'win-x64']).spec;
  const linuxSpec = parsePackagerArgs(['--rid', 'linux-x64']).spec;

  // Excluded duplicates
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

  // Preserved engine files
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

test('stageDesktopRuntimes deduplicates engine/render/mujoco and prunes Renode end-to-end (win-x64 & linux-x64)', async () => {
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
      const renodeUiBin = isWin ? 'renode-ui.exe' : 'renode-ui';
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
      });

      const depsJson = JSON.stringify(
        {
          targets: {
            [`.NETCoreApp,Version=v10.0/${rid}`]: {
              'Renode/1.17.1': { runtime: { 'Renode.dll': {} } },
              'CorePack/10.0': { native: { [coreClrLib]: {} } },
              'GtkSharp/3.24': { runtime: { 'lib/net6.0/GtkSharp.dll': {} } },
              ...(isWin
                ? {
                    'WinDesktop/10.0': {
                      runtime: { 'PresentationFramework.dll': {}, 'Microsoft.Windows.SDK.NET.dll': {} },
                      native: { 'wpfgfx_cor3.dll': {}, 'vcruntime140_cor3.dll': {} },
                    },
                  }
                : {}),
            },
          },
          libraries: { 'Renode/1.17.1': { type: 'project' } },
        },
        null,
        2,
      );

      await writeFixtureFiles(renodeDir, {
        '.renode-root': 'root',
        [spec.renodeBin]: 'RENODE-BIN',
        'Renode.dll': 'RENODE-DLL',
        'Renode.deps.json': depsJson,
        'Renode.runtimeconfig.json': '{}',
        'Infrastructure.dll': 'INFRA',
        'SimMaster.RenodePlugins.dll': 'PLUGINS',
        'f407.repl': '// f407',
        'h723.repl': '// h723',
        'scripts/monitor.py': '# monitor',
        [coreClrLib]: 'CORECLR',
        'GtkSharp.dll': 'GTK-BLOAT',
        'Xwt.dll': 'XWT-BLOAT',
        'WiresharkPlugin.dll': 'WIRESHARK-BLOAT',
        [`platform-lib/${rid}/translate-arm-m-le.so`]: 'ARM-M-LE-KEEP',
        [`platform-lib/${rid}/translate-xtensa-le.so`]: 'XTENSA-PRUNE',
        [`platform-lib/${rid}/translate-riscv64-le.so`]: 'RISCV-PRUNE',
        [`platform-lib/${rid}/${renodeUiBin}`]: 'UI-PRUNE',
        [`platform-lib/${rid}/libllvm-disas.so`]: 'LLVM-DISAS-PRUNE',
        [`platform-lib/${rid}/librenode.h`]: 'HEADER-PRUNE',
        ...(isWin
          ? {
              'vcruntime140_cor3.dll': 'VCRUNTIME-KEEP',
              'PresentationFramework.dll': 'WPF-BLOAT',
              'Microsoft.Windows.SDK.NET.dll': 'WINSDK-BLOAT',
              'wpfgfx_cor3.dll': 'WPFGFX-BLOAT',
              'mscordaccore_amd64_amd64_10.0.1426.52326.dll': 'DAC-BLOAT',
            }
          : {
              [`platform-lib/${rid}/kvm-x86_64.so`]: 'KVM-PRUNE',
            }),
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

      // 3. SimRender binaries bundled cleanly WITHOUT duplicate runtime/render/assets/
      assert.equal(fs.existsSync(path.join(result.simRenderDst, simRenderBin)), true);
      assert.equal(fs.existsSync(path.join(result.simRenderDst, 'assets')), false);
      if (isWin) {
        assert.equal(fs.existsSync(path.join(result.simRenderDst, 'dxcompiler.dll')), true);
        assert.equal(fs.existsSync(path.join(result.simRenderDst, 'dxil.dll')), true);
      }

      // 4. Pruned Portable Renode preserves all required MCU files and drops verified bloat
      assert.ok(result.renodePruneStats.removedFiles >= 8);
      assert.equal(fs.existsSync(path.join(result.renodeDst, spec.renodeBin)), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'SimMaster.RenodePlugins.dll')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'f407.repl')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'h723.repl')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'scripts', 'monitor.py')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'platform-lib', rid, 'translate-arm-m-le.so')), true);
      assert.equal(fs.existsSync(path.join(result.renodeDst, coreClrLib)), true);

      assert.equal(fs.existsSync(path.join(result.renodeDst, 'platform-lib', rid, 'translate-xtensa-le.so')), false);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'platform-lib', rid, 'translate-riscv64-le.so')), false);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'platform-lib', rid, renodeUiBin)), false);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'platform-lib', rid, 'libllvm-disas.so')), false);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'GtkSharp.dll')), false);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'Xwt.dll')), false);
      assert.equal(fs.existsSync(path.join(result.renodeDst, 'WiresharkPlugin.dll')), false);

      if (isWin) {
        assert.equal(fs.existsSync(path.join(result.renodeDst, 'vcruntime140_cor3.dll')), true);
        assert.equal(fs.existsSync(path.join(result.renodeDst, 'PresentationFramework.dll')), false);
        assert.equal(fs.existsSync(path.join(result.renodeDst, 'Microsoft.Windows.SDK.NET.dll')), false);
        assert.equal(fs.existsSync(path.join(result.renodeDst, 'wpfgfx_cor3.dll')), false);
        assert.equal(fs.existsSync(path.join(result.renodeDst, 'mscordaccore_amd64_amd64_10.0.1426.52326.dll')), false);
      } else {
        assert.equal(fs.existsSync(path.join(result.renodeDst, 'platform-lib', rid, 'kvm-x86_64.so')), false);
      }

      const prunedDeps = JSON.parse(await fsp.readFile(path.join(result.renodeDst, 'Renode.deps.json'), 'utf8'));
      assert.ok(prunedDeps.libraries['Renode/1.17.1']);
      const target = prunedDeps.targets[`.NETCoreApp,Version=v10.0/${rid}`];
      assert.equal('lib/net6.0/GtkSharp.dll' in target['GtkSharp/3.24'].runtime, false);
      assert.ok(target['CorePack/10.0'].native[coreClrLib]);

      // 5. Also verify in-place pruneStagedRenodeDir (electron-builder path) matches stagePrunedRenodeDir
      const inPlaceDir = path.join(tmpRoot, `inplace-${rid}`);
      await fsp.cp(renodeDir, inPlaceDir, { recursive: true });
      const inPlaceStats = await pruneStagedRenodeDir(inPlaceDir, spec.platformDir);
      assert.equal(inPlaceStats.removedFiles, result.renodePruneStats.removedFiles);
      assert.equal(fs.existsSync(path.join(inPlaceDir, 'platform-lib', rid, 'translate-arm-m-le.so')), true);
      assert.equal(fs.existsSync(path.join(inPlaceDir, 'platform-lib', rid, 'libllvm-disas.so')), false);
      assert.equal(fs.existsSync(path.join(inPlaceDir, 'GtkSharp.dll')), false);

      // 6. Verify makeRenodeStageFilter agrees with shouldPruneRenodeRelPath
      const renodeFilter = makeRenodeStageFilter(renodeDir, spec.platformDir);
      assert.equal(renodeFilter(path.join(renodeDir, 'f407.repl'), { isDirectory: () => false }), true);
      assert.equal(
        renodeFilter(path.join(renodeDir, 'platform-lib', rid, 'translate-xtensa-le.so'), { isDirectory: () => false }),
        false,
      );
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
