// Run on the staged ELF and on both copies shipped to Linux users.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function verifyLinkage(dynamic, ldd) {
  const roots = [...dynamic.matchAll(/\((?:RUNPATH|RPATH)\)[^\n]*?\[([^\]]*)\]/g)].map(match => match[1]);
  assert.deepEqual(roots, ['$ORIGIN'], 'render must resolve its private libraries beside the executable');
  assert.doesNotMatch(dynamic, /\(NEEDED\).*\[libvulkan\.so/m, 'the Vulkan loader must be optional at process start');
  assert.doesNotMatch(ldd, /not found|not a dynamic executable|statically linked/i);
  assert.match(ldd, /libc\.so\.\d+\s+=>\s+\//);
}

export function verifyDiagnostic(result, pattern) {
  if (result.error) throw result.error;
  assert.equal(result.status, 1, 'Expected a clean failure, got ' + (result.signal ?? result.status) + '\n' + result.stderr);
  assert.match(result.stderr, pattern);
}

function checkBinary(file, temp, softwareIcd) {
  const env = { ...process.env, LC_ALL: 'C', HOME: temp, XDG_CACHE_HOME: temp, XDG_RUNTIME_DIR: temp };
  delete env.LD_LIBRARY_PATH;
  const args = ['--headless', '--mute-audio', '--no-activate', '--list-adapters'];
  const run = (extraEnv, extraArgs = []) => spawnSync(file, [...args, ...extraArgs], {
    cwd: temp, timeout: 20000, encoding: 'utf8', env: { ...env, ...extraEnv },
  });
  const inspect = (tool, args) => execFileSync(tool, [...args, file], { encoding: 'utf8', env, timeout: 10000 });
  const dynamic = inspect('readelf', ['-d']);
  const deps = inspect('ldd', []);
  console.log(file, deps);
  verifyLinkage(dynamic, deps);

  // Deliberately unusable local loader files isolate dlopen failures without altering the runner.
  verifyDiagnostic(run({ LD_LIBRARY_PATH: temp }), /Vulkan loader unavailable.*libvulkan\.so\.1/i);
  const selectDriver = filename => ({ VK_DRIVER_FILES: filename, VK_ICD_FILENAMES: filename });
  verifyDiagnostic(run(selectDriver(join(temp, 'absent.json'))), /No compatible Vulkan ICD/i);
  verifyDiagnostic(run(selectDriver(softwareIcd)), /No hardware Vulkan driver detected.*(?:llvmpipe|lavapipe)/i);
  const software = run(selectDriver(softwareIcd), ['--allow-software-adapter']);
  assert.equal(software.status, 0, software.stderr);
  const adapters = JSON.parse(software.stdout);
  assert.ok(adapters.some(device => /llvmpipe|lavapipe/i.test(device.name)), software.stdout);
  console.log('Verified $ORIGIN, dynamic libraries, missing Vulkan loader, missing ICD and software-only ICD.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.platform, 'linux');
  const files = process.argv.slice(2);
  assert.ok(files.length, 'Pass at least one Linux render path');
  const drivers = '/usr/share/vulkan/icd.d';
  const lvp = readdirSync(drivers).find(name => /^lvp_icd(?:\.x86_64)?\.json$/.test(name));
  assert.ok(lvp, 'Mesa lavapipe ICD is required for the software-only checks');
  mkdirSync('tmp/ci', { recursive: true });
  const temp = mkdtempSync(resolve('tmp/ci/Vulkan 检查-'));
  try {
    for (const name of ['libvulkan.so', 'libvulkan.so.1']) writeFileSync(join(temp, name), '');
    for (const file of files) checkBinary(resolve(file), temp, join(drivers, lvp));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
