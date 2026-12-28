import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Mount outside the disposable extraction tree. Even a failed detach must never
// leave the caller attempting to recursively delete files on a mounted volume.
export function withReadOnlyDiskImage(archive, inspect) {
  if (process.platform !== 'darwin') throw new Error('Apple disk images require a macOS build host.');
  const mount = fs.mkdtempSync(path.join(path.dirname(archive), '.mount-'));
  let attached = false;
  try {
    execFileSync('hdiutil', ['attach', '-nobrowse', '-readonly', '-quiet', '-mountpoint', mount, archive]);
    attached = true;
    return inspect(mount);
  } finally {
    if (attached) execFileSync('hdiutil', ['detach', '-quiet', mount]);
    // hdiutil removes mount directories on some macOS versions.
    if (fs.existsSync(mount)) fs.rmdirSync(mount);
  }
}

// Renode expects its .NET dependencies, plugins and platform-lib beside its
// native executable. Preserve the rest of Contents too, including the icon.
export function extractRenodeBundle(volume, destination) {
  const contents = path.join(volume, 'Renode.app', 'Contents');
  const options = { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false };
  fs.cpSync(path.join(contents, 'MacOS'), destination, options);
  for (const entry of fs.readdirSync(contents)) {
    if (entry !== 'MacOS') fs.cpSync(path.join(contents, entry), path.join(destination, entry), options);
  }
}

// Only use the SDK's top-level framework. The image also carries private
// framework copies within the viewer and the studio app bundles.
export function extractMujocoFramework(volume, destination, version) {
  const framework = path.join(volume, 'mujoco.framework', 'Versions', 'Current');
  fs.mkdirSync(destination, { recursive: true });
  fs.copyFileSync(path.join(framework, `libmujoco.${version}.dylib`), path.join(destination, 'libmujoco.dylib'));
  const include = path.join(destination, 'include', 'mujoco');
  fs.mkdirSync(include, { recursive: true });
  const headers = path.join(framework, 'Headers');
  for (const file of fs.readdirSync(headers)) {
    if (/^mj\w*\.h$|^mujoco\.h$/.test(file)) fs.copyFileSync(path.join(headers, file), path.join(include, file));
  }
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES']) {
    fs.copyFileSync(path.join(volume, file), path.join(destination, file));
  }
}
