import fs from 'node:fs/promises';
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

export function signMacBundle(layout) {
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', layout.bundle], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', layout.bundle], { stdio: 'inherit' });
  const proxyBin = path.join(layout.proxy, 'bin', 'openocd');
  execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', proxyBin], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--strict', proxyBin], { stdio: 'inherit' });
}
