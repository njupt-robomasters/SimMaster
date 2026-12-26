/**
 * Empirically verified pruning rules for bundled Portable Renode 1.17.1 runtimes.
 *
 * Keeps Portable Renode bundled and fully operational for headless STM32F407 (Cortex-M4F)
 * and STM32H723 (Cortex-M7) simulation (`--console`, `--disable-gui --plain`, `scripts/monitor.py`,
 * `SimMaster.RenodePlugins.dll`, `BoardBridge`, `LiveMemServer`, `LocalGdb` RSP, and `BoardAction.Restart`),
 * while removing unused non-ARM CPU translators, GUI frontends/frameworks, LLVM disassembler,
 * dev headers/XML docs, and Windows-only desktop/SDK assemblies.
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

/**
 * Only the little-endian ARM Cortex-M translator is required for STM32F407 and STM32H723.
 */
const KEPT_TRANSLATOR_FILES = new Set([
  'translate-arm-m-le.so',
  'translate-arm-m-le.dll',
  'translate-arm-m-le.dylib',
]);

/**
 * Cross-platform bloat under `platform-lib/<rid>/` verified safe to prune on both Windows and Linux.
 */
const PRUNED_PLATFORM_LIB_FILES = new Set([
  'renode-ui',
  'renode-ui.exe',
  'libllvm-disas.so',
  'libllvm-disas.dll',
  'libllvm-disas.dylib',
  'kvm-x86.so',
  'kvm-x86_64.so',
  'librenode.h',
  'librenode.lib',
  'dnne.h',
  'renodenativeinterface.xml',
]);

/**
 * Bare Portable Renode directories/files already stripped by build-engine staging;
 * guarded here as well so direct staging from `tools/<platform>/renode` is equally clean.
 */
const PRUNED_TOP_DIRS = new Set(['platforms', 'tests', 'tools', 'plugins']);
const PRUNED_TOP_FILES = new Set([
  'renode-test',
  'renode-test.bat',
  'createdump',
  'createdump.exe',
  'index.html',
]);
const PRUNED_EXTENSIONS = new Set(['.pdb', '.pyc']);

/**
 * Cross-platform GUI, video-binding, XML-doc, and optional unused Renode plugin assemblies
 * at the Renode root (empirically verified on both win-x64 and linux-x64).
 */
export const CROSS_PLATFORM_PRUNED_ROOT_FILES = new Set([
  // GtkSharp / Xwt / TermSharp GUI stack
  'atksharp.dll',
  'cairosharp.dll',
  'gdksharp.dll',
  'giosharp.dll',
  'glibsharp.dll',
  'gtksharp.dll',
  'pangosharp.dll',
  'xwt.dll',
  'xwt.gtk3.dll',
  'xwt.gtk3.dll.config',
  'xwt.wpf.dll',
  'termsharp.dll',
  'termsharp.dll.config',
  // GirCore GLib / GObject / GStreamer video display bindings
  'glib-2.0.dll',
  'gobject-2.0.dll',
  'gst-1.0.dll',
  'gstapp-1.0.dll',
  'gstbase-1.0.dll',
  // Visual Basic runtime (unused by Renode / IronPython / SimMaster plugins)
  'microsoft.visualbasic.core.dll',
  'microsoft.visualbasic.dll',
  // XML docs & unused optional Renode plugins
  'sprache.xml',
  'samplecommandplugin.dll',
  'wiresharkplugin.dll',
  'cosimulationplugin.dll',
  'systemcplugin.dll',
  'traceplugin.dll',
]);

/**
 * Windows-only desktop GUI, Windows SDK / WinRT, crash-dump diagnostics, and unused
 * `Microsoft.Windows.Compatibility` assemblies (NEVER applied on Linux/macOS; keeps CoreCLR
 * and `vcruntime140_cor3.dll` intact).
 */
export const WINDOWS_ONLY_PRUNED_ROOT_FILES = new Set([
  // Windows SDK / WinRT projection (~23 MiB raw)
  'microsoft.windows.sdk.net.dll',
  'winrt.runtime.dll',
  // WPF + WinForms + UIAutomation + Reach + Printing + Ribbon + Xaml + System.Drawing
  'accessibility.dll',
  'directwriteforwarder.dll',
  'microsoft.visualbasic.forms.dll',
  'presentationcore.dll',
  'presentationframework.dll',
  'presentationframework.aero.dll',
  'presentationframework.aero2.dll',
  'presentationframework.aerolite.dll',
  'presentationframework.classic.dll',
  'presentationframework.fluent.dll',
  'presentationframework.luna.dll',
  'presentationframework.royale.dll',
  'presentationframework-systemcore.dll',
  'presentationframework-systemdata.dll',
  'presentationframework-systemdrawing.dll',
  'presentationframework-systemxml.dll',
  'presentationframework-systemxmllinq.dll',
  'presentationui.dll',
  'reachframework.dll',
  'system.design.dll',
  'system.drawing.dll',
  'system.drawing.common.dll',
  'system.drawing.design.dll',
  'system.printing.dll',
  'system.private.windows.core.dll',
  'system.private.windows.gdiplus.dll',
  'system.windows.controls.ribbon.dll',
  'system.windows.forms.dll',
  'system.windows.forms.design.dll',
  'system.windows.forms.design.editors.dll',
  'system.windows.forms.primitives.dll',
  'system.windows.input.manipulations.dll',
  'system.windows.presentation.dll',
  'system.windows.primitives.dll',
  'system.xaml.dll',
  'uiautomationclient.dll',
  'uiautomationclientsideproviders.dll',
  'uiautomationprovider.dll',
  'uiautomationtypes.dll',
  'windowsbase.dll',
  'windowsformsintegration.dll',
  // Native WPF rendering binaries (note: vcruntime140_cor3.dll is intentionally preserved)
  'd3dcompiler_47_cor3.dll',
  'penimc_cor3.dll',
  'presentationnative_cor3.dll',
  'wpfgfx_cor3.dll',
  // Windows symbol/crash-dump diagnostics
  'microsoft.diasymreader.native.amd64.dll',
  'microsoft.diasymreader.native.arm64.dll',
  // Unused Microsoft.Windows.Compatibility enterprise assemblies
  'system.servicemodel.dll',
  'system.servicemodel.duplex.dll',
  'system.servicemodel.http.dll',
  'system.servicemodel.netframingbase.dll',
  'system.servicemodel.nettcp.dll',
  'system.servicemodel.primitives.dll',
  'system.servicemodel.security.dll',
  'system.servicemodel.syndication.dll',
  'system.servicemodel.web.dll',
  'system.web.services.description.dll',
  'system.data.sqlclient.dll',
  'sni.dll',
  'system.data.oledb.dll',
  'system.data.odbc.dll',
  'system.speech.dll',
  'system.directoryservices.dll',
  'system.directoryservices.accountmanagement.dll',
  'system.directoryservices.protocols.dll',
  'system.diagnostics.eventlog.messages.dll',
  'system.diagnostics.eventlog.dll',
  'system.diagnostics.performancecounter.dll',
  'system.management.dll',
]);

/**
 * Core files that must NEVER be pruned regardless of platform.
 */
const PROTECTED_REL_PATHS = new Set([
  '.renode-root',
  'renode',
  'renode.exe',
  'renode.dll',
  'renode.deps.json',
  'renode.runtimeconfig.json',
  'infrastructure.dll',
  'simmaster.renodeplugins.dll',
  'f407.repl',
  'h723.repl',
  'scripts/monitor.py',
  'vcruntime140_cor3.dll',
  'coreclr.dll',
  'clrjit.dll',
  'hostfxr.dll',
  'hostpolicy.dll',
  'libcoreclr.so',
  'libclrjit.so',
  'libhostfxr.so',
  'libhostpolicy.so',
  'system.private.corelib.dll',
]);

function normalizeRelPosix(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function normalizePlatform(platformOrRid) {
  const value = String(platformOrRid || '').trim().toLowerCase();
  if (value === 'windows' || value.startsWith('win-')) return 'windows';
  if (value === 'linux' || value.startsWith('linux-')) return 'linux';
  if (value === 'macos' || value.startsWith('osx-') || value === 'darwin') return 'macos';
  return value;
}

/**
 * Returns true if a relative path inside a Portable Renode directory should be pruned.
 *
 * @param {string} relPath Relative path inside the Renode directory (POSIX or Windows separators)
 * @param {string} platformOrRid Target platform (`windows`|`linux`|`macos`) or RID (`win-x64`|`linux-x64`|...)
 * @param {boolean} [isDirectory=false] Whether the entry is a directory
 * @returns {boolean}
 */
export function shouldPruneRenodeRelPath(relPath, platformOrRid, isDirectory = false) {
  const rel = normalizeRelPosix(relPath);
  if (!rel) return false;
  const lower = rel.toLowerCase();

  if (PROTECTED_REL_PATHS.has(lower)) {
    return false;
  }

  const parts = lower.split('/');
  const top = parts[0];
  const base = parts[parts.length - 1];
  const platform = normalizePlatform(platformOrRid);

  // Bare Renode top-level exclusions (platforms/, tests/, tools/, plugins/, non-monitor scripts)
  if (PRUNED_TOP_DIRS.has(top)) {
    return true;
  }
  if (top === 'scripts') {
    if (isDirectory && parts.length === 1) return false;
    return lower !== 'scripts/monitor.py';
  }
  if (isDirectory) {
    return false;
  }

  const ext = path.posix.extname(base);
  if (PRUNED_EXTENSIONS.has(ext)) {
    return true;
  }

  // `platform-lib/<rid>/*`
  if (parts.length === 3 && top === 'platform-lib') {
    if (/^translate-.+\.(so|dll|dylib)$/.test(base)) {
      return !KEPT_TRANSLATOR_FILES.has(base);
    }
    if (PRUNED_PLATFORM_LIB_FILES.has(base)) {
      return true;
    }
    return false;
  }

  // Root-level files
  if (parts.length === 1) {
    if (PRUNED_TOP_FILES.has(base)) {
      return true;
    }
    if (CROSS_PLATFORM_PRUNED_ROOT_FILES.has(base)) {
      return true;
    }
    if (platform === 'windows') {
      if (WINDOWS_ONLY_PRUNED_ROOT_FILES.has(base)) {
        return true;
      }
      if (/^mscordaccore_.+\.dll$/.test(base)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Filter callback compatible with `copyDir` and `measureDir` in `scripts/package-desktop.mjs`.
 * Returns `true` to KEEP an entry and `false` to exclude (prune) it.
 */
export function makeRenodeStageFilter(renodeRoot, platformOrRid) {
  return (fullPath, entry) => {
    const rel = path.relative(renodeRoot, fullPath);
    return !shouldPruneRenodeRelPath(rel, platformOrRid, Boolean(entry?.isDirectory?.()));
  };
}

/**
 * Prunes entries referencing removed assembly/native basenames from `Renode.deps.json` text
 * while keeping `libraries["Renode/<ver>"]` and all remaining targets intact.
 *
 * @param {string} depsJsonContent Raw UTF-8 (optional BOM) text of `Renode.deps.json`
 * @param {Iterable<string>} removedBasenames Basenames of deleted files (case-insensitive match)
 * @returns {{ content: string, removedEntries: number }}
 */
export function syncPrunedRenodeDepsJson(depsJsonContent, removedBasenames) {
  const removedLower = new Set();
  for (const name of removedBasenames) {
    if (name) removedLower.add(path.posix.basename(String(name).replace(/\\/g, '/')).toLowerCase());
  }
  if (removedLower.size === 0) {
    return { content: depsJsonContent, removedEntries: 0 };
  }

  const parsed = JSON.parse(String(depsJsonContent).replace(/^\uFEFF/, ''));
  let removedEntries = 0;

  if (parsed && typeof parsed.targets === 'object' && parsed.targets !== null) {
    for (const targetPkgs of Object.values(parsed.targets)) {
      if (!targetPkgs || typeof targetPkgs !== 'object') continue;
      for (const pkg of Object.values(targetPkgs)) {
        if (!pkg || typeof pkg !== 'object') continue;
        for (const sectionName of ['runtime', 'native', 'runtimeTargets']) {
          const section = pkg[sectionName];
          if (!section || typeof section !== 'object') continue;
          for (const key of Object.keys(section)) {
            const base = path.posix.basename(key.replace(/\\/g, '/')).toLowerCase();
            if (removedLower.has(base)) {
              delete section[key];
              removedEntries += 1;
            }
          }
        }
      }
    }
  }

  return {
    content: `${JSON.stringify(parsed, null, 2)}\n`,
    removedEntries,
  };
}

/**
 * Collects every candidate file basename that would be pruned for a given platform/directory,
 * or removes pruned files in-place from an already-staged `renodeDir` and syncs `Renode.deps.json`.
 *
 * @param {string} renodeDir Staged Renode runtime directory to prune in-place
 * @param {string} platformOrRid Target platform or RID
 * @returns {Promise<{ removedFiles: number, removedBytes: number, depsEntriesPruned: number }>}
 */
export async function pruneStagedRenodeDir(renodeDir, platformOrRid) {
  if (!renodeDir || !fsSync.existsSync(renodeDir)) {
    return { removedFiles: 0, removedBytes: 0, depsEntriesPruned: 0 };
  }

  let removedFiles = 0;
  let removedBytes = 0;
  const removedBasenames = new Set();

  async function walk(curDir) {
    const entries = await fs.readdir(curDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(curDir, entry.name);
      const rel = path.relative(renodeDir, full);
      const isDir = entry.isDirectory();
      if (shouldPruneRenodeRelPath(rel, platformOrRid, isDir)) {
        if (isDir) {
          const stats = await measureSubtree(full);
          removedFiles += stats.files;
          removedBytes += stats.bytes;
          await fs.rm(full, { recursive: true, force: true });
        } else {
          const st = await fs.lstat(full);
          removedFiles += 1;
          removedBytes += st.isFile() ? st.size : 0;
          removedBasenames.add(entry.name);
          await fs.rm(full, { force: true });
        }
      } else if (isDir) {
        await walk(full);
      }
    }
  }

  await walk(renodeDir);

  // Sync Renode.deps.json for both newly removed files and any files already filtered during copy
  const depsPath = path.join(renodeDir, 'Renode.deps.json');
  let depsEntriesPruned = 0;
  if (fsSync.existsSync(depsPath)) {
    const platform = normalizePlatform(platformOrRid);
    const remainingRootLower = new Set(
      (await fs.readdir(renodeDir)).map((name) => name.toLowerCase()),
    );
    const allKnownPruned = new Set(removedBasenames);
    for (const f of CROSS_PLATFORM_PRUNED_ROOT_FILES) {
      if (!remainingRootLower.has(f)) allKnownPruned.add(f);
    }
    if (platform === 'windows') {
      for (const f of WINDOWS_ONLY_PRUNED_ROOT_FILES) {
        if (!remainingRootLower.has(f)) allKnownPruned.add(f);
      }
    }
    const rawDeps = await fs.readFile(depsPath, 'utf8');
    // Also detect any mscordaccore_*.dll entries missing on disk for Windows
    if (platform === 'windows') {
      const parsedPeek = JSON.parse(rawDeps.replace(/^\uFEFF/, ''));
      for (const targetPkgs of Object.values(parsedPeek?.targets || {})) {
        if (!targetPkgs || typeof targetPkgs !== 'object') continue;
        for (const pkg of Object.values(targetPkgs)) {
          if (!pkg || typeof pkg !== 'object') continue;
          for (const secName of ['runtime', 'native', 'runtimeTargets']) {
            for (const key of Object.keys(pkg?.[secName] || {})) {
              const base = path.posix.basename(key.replace(/\\/g, '/'));
              if (/^mscordaccore_.+\.dll$/i.test(base) && !remainingRootLower.has(base.toLowerCase())) {
                allKnownPruned.add(base);
              }
            }
          }
        }
      }
    }
    const synced = syncPrunedRenodeDepsJson(rawDeps, allKnownPruned);
    depsEntriesPruned = synced.removedEntries;
    if (depsEntriesPruned > 0) {
      await fs.writeFile(depsPath, synced.content, 'utf8');
    }
  }

  return { removedFiles, removedBytes, depsEntriesPruned };
}

/**
 * Copies a Portable Renode directory to `dstDir` while applying pruning rules and syncing `Renode.deps.json`,
 * avoiding copying pruned bloat to disk first.
 *
 * @param {string} srcDir Source staged/portable Renode directory
 * @param {string} dstDir Destination directory inside desktop staging tree
 * @param {string} platformOrRid Target platform or RID
 * @returns {Promise<{ removedFiles: number, removedBytes: number, copiedFiles: number, depsEntriesPruned: number }>}
 */
export async function stagePrunedRenodeDir(srcDir, dstDir, platformOrRid) {
  let removedFiles = 0;
  let removedBytes = 0;
  let copiedFiles = 0;
  const removedBasenames = new Set();

  async function walkCopy(curSrc, curDst) {
    await fs.mkdir(curDst, { recursive: true });
    const entries = await fs.readdir(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      const s = path.join(curSrc, entry.name);
      const d = path.join(curDst, entry.name);
      const rel = path.relative(srcDir, s);
      const isDir = entry.isDirectory();

      if (shouldPruneRenodeRelPath(rel, platformOrRid, isDir)) {
        if (isDir) {
          const stats = await measureSubtree(s);
          removedFiles += stats.files;
          removedBytes += stats.bytes;
        } else {
          const st = await fs.lstat(s);
          removedFiles += 1;
          removedBytes += st.isFile() ? st.size : 0;
          removedBasenames.add(entry.name);
        }
        continue;
      }

      if (isDir) {
        await walkCopy(s, d);
      } else if (entry.isSymbolicLink()) {
        const linkTarget = await fs.readlink(s);
        await fs.symlink(linkTarget, d).catch(async () => {
          await fs.copyFile(s, d);
        });
        copiedFiles += 1;
      } else if (entry.isFile()) {
        await fs.copyFile(s, d);
        copiedFiles += 1;
      }
    }
  }

  await walkCopy(srcDir, dstDir);

  let depsEntriesPruned = 0;
  const depsPath = path.join(dstDir, 'Renode.deps.json');
  if (fsSync.existsSync(depsPath) && removedBasenames.size > 0) {
    const rawDeps = await fs.readFile(depsPath, 'utf8');
    const synced = syncPrunedRenodeDepsJson(rawDeps, removedBasenames);
    depsEntriesPruned = synced.removedEntries;
    if (depsEntriesPruned > 0) {
      await fs.writeFile(depsPath, synced.content, 'utf8');
    }
  }

  return { removedFiles, removedBytes, copiedFiles, depsEntriesPruned };
}

async function measureSubtree(dirPath) {
  let files = 0;
  let bytes = 0;
  async function walk(cur) {
    const entries = await fs.readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const st = await fs.stat(full);
        files += 1;
        bytes += st.size;
      }
    }
  }
  await walk(dirPath);
  return { files, bytes };
}
