import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const bundleId = 'org.simmaster.desktop';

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
    CFBundleURLTypes: [{ CFBundleURLName: bundleId, CFBundleURLSchemes: ['simmaster'] }],
  });
  execFileSync('sips', ['-s', 'format', 'icns', sources.iconPng, '--out', path.join(layout.resources, 'SimMaster.icns')]);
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
}
