import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const bundleId = 'org.simmaster.desktop';
const macLocales = ['en', 'zh_CN', 'zh_TW'];
export const macLocaleDirs = macLocales.map(locale => locale + '.lproj');
export const includeMacLocale = name => !name.endsWith('.lproj') || macLocaleDirs.includes(name);
export const macLocaleRoot = contents => path.join(contents, 'Frameworks', 'Electron Framework.framework', 'Resources');

// The Windows ICO already contains the hand-sized PNGs. Reuse them in the
// macOS iconset to keep the Dock, Finder and menus crisp at either pixel scale.
async function makeAppIcon(layout, sources) {
  const iconset = path.join(layout.resources, 'SimMaster.iconset');
  const ico = await fs.readFile(sources.iconIco);
  const sizes = new Map([[512, await fs.readFile(sources.iconPng)]]);
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const entry = 6 + i * 16;
    const offset = ico.readUInt32LE(entry + 12);
    const data = ico.subarray(offset, offset + ico.readUInt32LE(entry + 8));
    if (data.readUInt32BE() === 0x89504e47) sizes.set(ico[entry] || 256, data);
  }
  await fs.mkdir(iconset);
  try {
    for (const size of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
      const image = sizes.get(size * scale);
      if (!image) continue;
      const file = 'icon_' + size + 'x' + size + (scale === 2 ? '@2x.png' : '.png');
      await fs.writeFile(path.join(iconset, file), image);
    }
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(layout.resources, 'SimMaster.icns')]);
  } finally {
    await fs.rm(iconset, { recursive: true, force: true });
  }
}

async function brandExecutable(contents, original, name, metadata) {
  const binaries = path.join(contents, 'MacOS');
  await fs.rename(path.join(binaries, original), path.join(binaries, name));
  const plist = path.join(contents, 'Info.plist');
  const info = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', plist]));
  Object.assign(info, { CFBundleName: name, CFBundleExecutable: name, ...metadata });
  delete info.ElectronAsarIntegrity; // default_app.asar is excluded from the bundle.
  const xml = execFileSync('plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], { input: JSON.stringify(info) });
  await fs.writeFile(plist, xml);
}

export async function configureMacBundle(layout, sources, version, rid) {
  if (process.platform !== 'darwin') throw new Error('Building a signed .app requires a macOS host.');
  const arch = rid.split('-')[1] === 'arm64' ? 'arm64' : 'x86_64';
  execFileSync('lipo', [path.join(layout.contents, 'MacOS', 'Electron'), '-verify_arch', arch]);
  await brandExecutable(layout.contents, 'Electron', 'SimMaster', {
    CFBundleIdentifier: bundleId,
    CFBundleDisplayName: 'SimMaster',
    CFBundleShortVersionString: version,
    CFBundleVersion: version.split('-')[0],
    CFBundleIconFile: 'SimMaster.icns',
    CFBundleLocalizations: macLocales,
    CFBundleURLTypes: [{ CFBundleURLName: bundleId, CFBundleURLSchemes: ['simmaster'] }],
  });
  for (const locale of macLocaleDirs) {
    await fs.access(path.join(macLocaleRoot(layout.contents), locale, 'locale.pak'));
  }
  await makeAppIcon(layout, sources);
  await fs.rm(path.join(layout.resources, 'electron.icns'), { force: true });

  // Chromium computes helper paths from the main executable name.
  const frameworks = path.join(layout.contents, 'Frameworks');
  for (const original of await fs.readdir(frameworks)) {
    if (!original.startsWith('Electron Helper') || !original.endsWith('.app')) continue;
    const stem = path.basename(original, '.app');
    const name = stem.replace(/^Electron/, 'SimMaster');
    const helper = path.join(frameworks, name + '.app');
    await fs.rename(path.join(frameworks, original), helper);
    const role = stem.match(/\((\w+)\)/)?.[1]?.toLowerCase();
    await brandExecutable(path.join(helper, 'Contents'), stem, name, {
      CFBundleIdentifier: [bundleId, 'helper', role].filter(Boolean).join('.'),
    });
  }
}

function isMachOOrNativeAddon(name, stat) {
  if (!stat.isFile()) return false;
  return /\.(?:dylib|node|so)$/i.test(name);
}

function walkFilesSorted(rootDir, predicate, out) {
  if (!fsSync.existsSync(rootDir)) return;
  for (const entry of fsSync.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(rootDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walkFilesSorted(full, predicate, out);
    } else if (predicate(entry.name, fsSync.lstatSync(full))) {
      out.push(full);
    }
  }
}

/**
 * Collect macOS ad-hoc signing targets in Apple TN3127 inside-out order.
 * Explicitly skips `Contents/Resources/engine/` and external `openocd_proxy/` so
 * embedded Engine and OpenOCD binaries stay byte-for-byte identical to the
 * standalone Engine archive (`nested == standalone` and `desktop_proxy == standalone_proxy`).
 */
export function collectMacSigningTargets(layout) {
  const targets = [];
  const seen = new Set();
  const add = (targetPath) => {
    const resolved = path.resolve(targetPath);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      targets.push(targetPath);
    }
  };

  // 1. Native addons inside app/ (e.g. koffi.node), never touching Resources/engine/.
  if (layout.app && fsSync.existsSync(layout.app)) {
    const addons = [];
    walkFilesSorted(layout.app, isMachOOrNativeAddon, addons);
    for (const file of addons) add(file);
  }

  // 2. Frameworks (libraries & helpers first, then framework bundle) and Helper .app bundles.
  const frameworksDir = path.join(layout.contents, 'Frameworks');
  if (fsSync.existsSync(frameworksDir)) {
    const entries = fsSync.readdirSync(frameworksDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.isDirectory()) continue;
      if (entry.name.endsWith('.dylib')) add(path.join(frameworksDir, entry.name));
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !entry.name.endsWith('.framework')) continue;
      const fwDir = path.join(frameworksDir, entry.name);
      const versionsDir = path.join(fwDir, 'Versions');
      const currentLink = path.join(versionsDir, 'Current');
      const versionRoot = fsSync.existsSync(currentLink) ? fsSync.realpathSync(currentLink) : fwDir;

      const libsDir = path.join(versionRoot, 'Libraries');
      const nestedLibs = [];
      walkFilesSorted(libsDir, isMachOOrNativeAddon, nestedLibs);
      for (const lib of nestedLibs) add(lib);

      const helpersDir = path.join(versionRoot, 'Helpers');
      if (fsSync.existsSync(helpersDir)) {
        for (const helper of fsSync.readdirSync(helpersDir, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name))) {
          if (helper.isSymbolicLink()) continue;
          const helperPath = path.join(helpersDir, helper.name);
          if (helper.isDirectory() && helper.name.endsWith('.app')) {
            add(helperPath);
          } else if (helper.isFile()) {
            const st = fsSync.lstatSync(helperPath);
            if ((st.mode & 0o111) !== 0 || helper.name.endsWith('.dylib')) add(helperPath);
          }
        }
      }

      add(fwDir);
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !entry.name.endsWith('.app')) continue;
      add(path.join(frameworksDir, entry.name));
    }
  }

  // 3. Finally sign the outer .app bundle itself (without --deep).
  add(layout.bundle);
  return targets;
}

export function signMacBundle(layout) {
  const targets = collectMacSigningTargets(layout);
  for (const target of targets) {
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', target], { stdio: 'inherit' });
  }
  const verifyTargets = targets.filter((t) => t === layout.bundle || t.endsWith('.app') || t.endsWith('.framework'));
  for (const target of verifyTargets) {
    execFileSync('codesign', ['--verify', '--strict', target], { stdio: 'inherit' });
  }
  // build-engine.mjs already ad-hoc signs openocd_proxy/bin/openocd; verify it without
  // re-signing so desktop openocd_proxy stays byte-identical to the standalone Engine ZIP.
  if (layout.proxy) {
    const proxyBin = path.join(layout.proxy, 'bin', 'openocd');
    if (fsSync.existsSync(proxyBin)) {
      try {
        execFileSync('codesign', ['--verify', '--strict', proxyBin], { stdio: 'pipe' });
      } catch {
        execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', proxyBin], { stdio: 'inherit' });
        execFileSync('codesign', ['--verify', '--strict', proxyBin], { stdio: 'inherit' });
      }
    }
  }
}
