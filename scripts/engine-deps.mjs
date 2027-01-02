import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { nativeBuildJobs, nativeToolchain } from './native-toolchain.mjs';

const root = path.resolve(import.meta.dirname, '..');
// Git Bash's GNU tar treats a Windows drive letter as a remote host and lacks ZIP support.
export const archiveTool = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
const cache = path.join(root, 'tools', 'cache', 'engine');
const github = 'https://codeload.github.com/';
const json = 'https://raw.githubusercontent.com/nlohmann/json/v3.12.0/';
const archives = {
  'quickjs.tar.gz': [github + 'quickjs-ng/quickjs/tar.gz/refs/tags/v0.19.0', '99e20b45dc75293abad3a795957de1a5302e16bdbc707c93550aaf20c9891baf'],
  'civetweb.tar.gz': [github + 'civetweb/civetweb/tar.gz/refs/tags/v1.16', 'f0e471c1bf4e7804a6cfb41ea9d13e7d623b2bcc7bc1e2a4dd54951a24d60285'],
  'asio.tar.gz': [github + 'chriskohlhoff/asio/tar.gz/refs/tags/asio-1-36-0', '0310a76b27e1854f09f696b30de57dc490b5e1b17faed1eb8c9a2891f956e52b'],
  'pugixml.tar.gz': [github + 'zeux/pugixml/tar.gz/refs/tags/v1.16', '357bcab8877dc9943f355d3a72daba1b053238ba955f50fa81586afb65090219'],
  'miniz.tar.gz': [github + 'richgel999/miniz/tar.gz/refs/tags/3.1.2', '98468f8924934b723276680f85238b6c78bf1f8b49b4459cc9b7214a20e2e9fb'],
  'json.hpp': [json + 'single_include/nlohmann/json.hpp', 'aaf127c04cb31c406e5b04a63f1ae89369fccde6d8fa7cdda1ed4f32dfc5de63'],
  'json.LICENSE': [json + 'LICENSE.MIT', '46a65cffd1ea955132d95a8dd921640714a8d6b537d2e4e482d31145ae95b603'],
  'jpeg.tar.gz': ['https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/3.2.2/libjpeg-turbo-3.2.2.tar.gz', '6d47c2b56790451c118a7a5d6a905c7a0f0ca51ba7adeaf5321f576d95ed385a'],
};
if (process.platform === 'win32') {
  archives['nasm.zip'] = ['https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/win64/nasm-2.16.03-win64.zip', '3ee4782247bcb874378d02f7eab4e294a84d3d15f3f6ee2de2f47a46aa7226e6'];
}

export function runNative(file, args, env = process.env, cwd = root) {
  const result = spawnSync(file, args, { env, cwd, stdio: 'inherit', windowsHide: true, timeout: 900000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(path.basename(file) + ' failed (' + (result.status ?? result.signal) + ')');
}

function matches(file, digest) {
  return fs.existsSync(file) && createHash('sha256').update(fs.readFileSync(file)).digest('hex') === digest;
}

export function verifiedSource(name, url, digest) {
  fs.mkdirSync(cache, { recursive: true });
  const file = path.join(cache, name);
  if (matches(file, digest)) return file;
  const temp = file + '.' + process.pid + '.part';
  try {
    runNative('curl', ['-fsSL', '--retry', '3', '--max-time', '150', '--output', temp, url]);
    if (!matches(temp, digest)) throw Error('SHA-256 mismatch: ' + name);
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
  return file;
}

function prepare(name, destination) {
  const [url, digest] = archives[name];
  const output = path.join(destination, name.split('.')[0]);
  if (!name.endsWith('.gz') && !name.endsWith('.zip')) {
    const file = path.join(destination, name);
    if (!matches(file, digest)) fs.copyFileSync(verifiedSource(name, url, digest), file);
    return;
  }
  const marker = path.join(output, '.source-sha256');
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === digest) return;
  const archive = verifiedSource(name, url, digest);
  const members = {
    'asio.tar.gz': ['asio-asio-1-36-0/asio/include', 'asio-asio-1-36-0/asio/LICENSE_1_0.txt'],
    'civetweb.tar.gz': ['civetweb-1.16/src', 'civetweb-1.16/include', 'civetweb-1.16/LICENSE.md'],
    'pugixml.tar.gz': ['pugixml-1.16/src', 'pugixml-1.16/LICENSE.md'],
  };
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(output, { recursive: true });
  runNative(archiveTool, ['-xf', archive, '-C', output, '--strip-components=1', ...members[name] ?? []]);
  fs.writeFileSync(marker, digest);
}

/** The CI cache restores the static library alone, without CMake's host-specific paths. */
export function jpegLibraryStamp(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) return null;
  return archives['jpeg.tar.gz'][1] + ' ' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function engineDependencies(platform, configuration) {
  const dir = path.join(root, 'tools', 'engine', platform);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of Object.keys(archives)) prepare(name, dir);
  const { cmake, env, ninja, ccache, cCompiler, cxxCompiler } = nativeToolchain();
  if (!ninja) throw Error('Ninja is required to build the native engine');
  const configure = ['-G', 'Ninja', '-DCMAKE_MAKE_PROGRAM=' + ninja, '-DCMAKE_BUILD_TYPE=' + configuration,
    '-DCMAKE_C_COMPILER=' + cCompiler, ...(ccache ? ['-DCMAKE_C_COMPILER_LAUNCHER=' + ccache] : [])];
  const jpeg = path.join(dir, 'jpeg');
  const build = path.join(dir, 'jpeg-' + configuration);
  const marker = path.join(build, '.library-sha256');
  const library = path.join(build, process.platform === 'win32' ? 'turbojpeg-static.lib' : 'libturbojpeg.a');
  const stamp = jpegLibraryStamp(library);
  if (!stamp || !fs.existsSync(marker) || fs.readFileSync(marker, 'utf8') !== stamp) {
    const nasm = process.platform === 'win32' ? ['-DCMAKE_ASM_NASM_COMPILER=' + path.join(dir, 'nasm', 'nasm.exe')] : [];
    runNative(cmake, ['-S', jpeg, '-B', build, ...configure, ...nasm,
      '-DCMAKE_PROJECT_INCLUDE:FILEPATH=' + path.join(root, 'backend/common/toolchain.cmake'), '-DENABLE_SHARED=OFF', '-DWITH_CRT_DLL=OFF',
      '-DWITH_TOOLS=OFF', '-DWITH_TESTS=OFF', '-DWITH_SIMD=ON'], env);
    runNative(cmake, ['--build', build, '--clean-first', '--target', 'turbojpeg-static', '--parallel', String(nativeBuildJobs())], env);
    const built = jpegLibraryStamp(library);
    if (!built) throw Error('Missing static JPEG library: ' + library);
    fs.writeFileSync(marker, built);
  }
  configure.push('-DCMAKE_CXX_COMPILER=' + cxxCompiler, '-DENGINE_DEPS:PATH=' + dir, '-DJPEG_BUILD:PATH=' + build);
  if (ccache) configure.push('-DCMAKE_CXX_COMPILER_LAUNCHER=' + ccache);
  return { dir, cmake, env, configure };
}
