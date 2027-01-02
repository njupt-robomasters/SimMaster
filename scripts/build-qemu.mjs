#!/usr/bin/env node
/** Build just the ARM TCG system emulator and the SimMaster STM32 machine. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const cache = path.join(root, 'tools', 'cache', 'qemu');
const integration = path.join(root, 'backend', 'qemu');
const version = '9.2.4';
const source = path.join(cache, 'qemu-' + version);
const dtc = 'b6910bec11614980a21e46fbccc35934b671bd81';
const downloads = {
  qemu: ['https://download.qemu.org/qemu-' + version + '.tar.xz', 'f3cc1c4eabfdb288218ac3e33763dbe9e276d8bc890b867a2335d58de2ddd39a'],
  dtc: ['https://codeload.github.com/dgibson/dtc/tar.gz/' + dtc, 'e115f987eec23a1ba25150a46ced1675de3716072d3b4905afb3a9cda0f007c7', 'dtc.tar.gz'],
  pkgconf: ['https://distfiles.ariadne.space/pkgconf/pkgconf-2.3.0.tar.xz', '3a9080ac51d03615e7c1910a0a2a8df08424892b5f13b0628a204d3fcce0ea8b'],
  pcre: ['https://github.com/PCRE2Project/pcre2/releases/download/pcre2-10.45/pcre2-10.45.tar.bz2', '21547f3516120c75597e5b30a992e27a592a31950b5140e7b8bfde3f192033c4'],
  ffi: ['https://github.com/libffi/libffi/releases/download/v3.4.8/libffi-3.4.8.tar.gz', 'bc9842a18898bfacb0ed1252c4febcc7e78fa139fd27fdc7a3e30d9d9356119b'],
  glib: ['https://download.gnome.org/sources/glib/2.82/glib-2.82.5.tar.xz', '05c2031f9bdf6b5aba7a06ca84f0b4aced28b19bf1b50c6ab25cc675277cbc3f'],
  intl: ['https://codeload.github.com/frida/proxy-libintl/tar.gz/refs/tags/0.4', '13ef3eea0a3bc0df55293be368dfbcff5a8dd5f4759280f28e030d1494a5dffb', 'proxy-libintl-0.4.tar.gz'],
};
const platforms = { 'macos-arm64': 'darwin-arm64', 'linux-x64': 'linux-x64', 'windows-x64': 'win32-x64' };
const host = process.platform + '-' + process.arch;
const hostRid = Object.keys(platforms).find((rid) => platforms[rid] === host);
const jobs = String(Math.min(8, availableParallelism()));
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };

export function qemuPlan(rid = hostRid) {
  if (!Object.hasOwn(platforms, rid)) throw new Error('Unsupported QEMU RID: ' + rid);
  const ext = rid === 'windows-x64' ? '.exe' : '';
  const exe = 'qemu' + ext;
  const ninjaTarget = 'qemu-system-arm' + ext;
  return {
    version, rid, exe, ninjaTarget, output: path.join(root, 'build', rid, 'qemu'),
    configure: [
      '--target-list=arm-softmmu', '--without-default-devices', '--without-default-features',
      '--enable-tcg', '--enable-fdt=internal', '--disable-werror', '--disable-debug-info',
      '--disable-docs', '--disable-plugins', '--disable-tools', '--disable-guest-agent',
      '--disable-user', '--disable-download', '--disable-install-blobs',
      '--disable-qom-cast-debug', '--extra-cflags=-O3',
      // UCRT64's glib-2.0.pc lists libintl but omits its static dependency on libiconv.
      ...(rid === 'windows-x64' ? ['--static', '--extra-ldflags=-liconv'] : []),
    ],
  };
}

function run(file, args, cwd = cache, capture = false) {
  const p = spawnSync(file, args, { cwd, env, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8', windowsHide: true });
  if (p.error) throw p.error;
  if (p.status !== 0) throw new Error(file + ' failed (' + (p.status ?? p.signal) + ')');
  return p.stdout;
}

function writeChanged(file, bytes) {
  if (!fs.existsSync(file) || !fs.readFileSync(file).equals(Buffer.from(bytes))) fs.writeFileSync(file, bytes);
}

const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const machineFiles = () => fs.readdirSync(integration).filter(name => /^[a-z0-9_-]+\.(c|h|inc)$/.test(name)).sort();

export function sourceArchiveName(id) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid QEMU source fingerprint');
  return 'SimMaster-QEMU-Source-' + id.slice(0, 8) + '.zip';
}

export function sourceLink(id) {
  return 'https://github.com/njupt-robomasters/SimMaster/releases/download/qemu-sources/' + sourceArchiveName(id);
}

// Git may check the same source tree out with CRLF on Windows.
export function sourceText(name) {
  return fs.readFileSync(path.join(root, name), 'utf8').replaceAll('\r\n', '\n');
}

export function qemuSourcePlan(rid = hostRid) {
  qemuPlan(rid);
  const collect = (dir, pattern) => fs.readdirSync(path.join(root, dir)).filter(n => pattern.test(n)).sort().map(n => dir + '/' + n);
  const local = ['scripts/build-qemu.mjs', ...machineFiles().map(n => 'backend/qemu/' + n),
    ...collect('backend/engine/manifests', /^board-.*\.json$/), ...collect('scripts/__tests__', /^qemu-.*\.mjs$/)]
    .map(name => ({ name, sha256: createHash('sha256').update(sourceText(name)).digest('hex') }));
  const archives = Object.entries(downloads).map(([key, [url, sha256, archive]]) =>
    ({ name: 'tools/cache/qemu/' + (archive ?? path.basename(url)), sha256, url, key }));
  const manifest = { version, platforms: Object.keys(platforms), files: [...local, ...archives] };
  const id = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  // Each runner only caches the upstream inputs consumed by its own compiler.
  const files = manifest.files.filter(f => !f.url || rid === 'macos-arm64' || ['qemu', 'dtc'].includes(f.key));
  return { rid, version, files, id, manifest: { ...manifest, id } };
}

export function fetchArchive(key) {
  const [url, expected, name] = downloads[key];
  const file = path.join(cache, name ?? path.basename(url));
  if (!fs.existsSync(file)) {
    const tmp = file + '.part';
    run('curl', ['--fail', '--location', '--retry', '3', '--output', path.basename(tmp), url]);
    if (digest(tmp) !== expected) throw new Error('SHA-256 mismatch: ' + tmp);
    fs.renameSync(tmp, file);
  } else if (digest(file) !== expected) throw new Error('SHA-256 mismatch: ' + file);
  return file;
}

function fetchSource(key, target, marker) {
  const file = fetchArchive(key);
  const expected = downloads[key][1];
  const pending = path.join(target, '.simmaster-extracting');
  if (fs.existsSync(pending) || !fs.existsSync(path.join(target, marker))) {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(pending, expected);
    // MSYS tar copies symlink targets and fails when a target occurs later in
    // the archive. Windows bsdtar creates the native link in archive order.
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    const dir = path.relative(cache, target).split(path.sep).join('/');
    run(tar, ['xf', path.basename(file), '-C', dir, '--strip-components', '1']);
    if (!fs.existsSync(path.join(target, marker))) throw new Error('Incomplete source archive: ' + key);
    fs.unlinkSync(pending);
  }
}

// No Homebrew mutations. Python, build tools and the entire static GLib chain
// are private to the worktree. Linux and MSYS2 use their native SDKs.
function macDependencies() {
  const prefix = path.join(root, 'tools', 'macos', 'qemu-deps');
  const bin = path.join(prefix, 'bin');
  const python = path.join(cache, 'venv', 'bin');
  Object.assign(env, {
    UV_PYTHON_INSTALL_DIR: path.join(cache, 'python'), UV_CACHE_DIR: path.join(cache, 'uv-cache'),
    UV_PYTHON_BIN_DIR: path.join(cache, 'python', 'bin'),
    PATH: [python, bin, env.PATH].join(path.delimiter),
    PKG_CONFIG_PATH: path.join(prefix, 'lib', 'pkgconfig'), PKG_CONFIG_ALLOW_SYSTEM_CFLAGS: '1',
    PKG_CONFIG_ALLOW_SYSTEM_LIBS: '1', CPATH: path.join(prefix, 'include'), LIBRARY_PATH: path.join(prefix, 'lib'),
  });
  if (!fs.existsSync(path.join(python, 'python3'))) run('uv', ['venv', '--python', '3.12', 'venv']);
  if (!fs.existsSync(path.join(python, 'meson'))) {
    run('uv', ['pip', 'install', '--python', 'venv', 'meson==1.7.2', 'ninja==1.11.1.4', 'pycotap==1.3.1', 'distlib==0.4.0', 'packaging==26.4', 'setuptools==84.2.1', 'tomli==2.5.0', 'pip==26.3.1']);
  }
  if (fs.existsSync(path.join(prefix, 'lib', 'pkgconfig', 'glib-2.0.pc'))) return;
  for (const [key, dir] of [['pkgconf', 'pkgconf-2.3.0'], ['pcre', 'pcre2-10.45'], ['ffi', 'libffi-3.4.8']]) {
    const cwd = path.join(cache, dir);
    fetchSource(key, cwd, 'configure');
    const opts = ['--prefix=' + prefix, '--disable-shared', '--enable-static'];
    if (key === 'ffi') opts.push('--disable-docs');
    run('./configure', opts, cwd);
    run('make', ['-j', jobs], cwd);
    run('make', ['install'], cwd);
  }
  if (!fs.existsSync(path.join(bin, 'pkg-config'))) fs.symlinkSync('pkgconf', path.join(bin, 'pkg-config'));
  const glib = path.join(cache, 'glib-2.82.5');
  fetchSource('glib', glib, 'meson.build');
  fetchSource('intl', path.join(glib, 'subprojects', 'proxy-libintl'), 'meson.build');
  run('meson', ['setup', 'glib-build', glib, '--prefix=' + prefix, '--libdir=lib', '--default-library=static',
    '--buildtype=release', '--wrap-mode=nodownload', '-Dtests=false', '-Dintrospection=disabled', '-Dnls=disabled',
    '-Dxattr=false', '-Dlibmount=disabled', '-Dselinux=disabled', '-Dman-pages=disabled', '-Ddocumentation=false',
    '-Dinstalled_tests=false', '-Dglib_debug=disabled', '-Dsystemtap=disabled', '-Ddtrace=false', '-Dsysprof=disabled']);
  run('meson', ['compile', '-C', 'glib-build', '-j', jobs]);
  run('meson', ['install', '-C', 'glib-build']);
}

// Expose the existing unwind helper to the read-only clock accessor.
// All CPU translation and JIT protection stay stock.
function integrateClock() {
  const tcg = path.join(source, 'accel', 'tcg');
  const unwind = path.join(tcg, 'translate-all.c');
  const read = path.join(tcg, 'cputlb.c');
  const helper = '#include "../../hw/arm/simmaster/clock-read.inc"';
  const header = '#include "../../hw/arm/simmaster/clock-read.h"';
  const original = fs.readFileSync(unwind, 'utf8');
  if (!original.includes('static int cpu_unwind_data_from_tb(')) throw new Error('Unknown QEMU TB metadata API');
  if (!original.includes(helper)) writeChanged(unwind, original + '\n' + helper + '\n');
  const input = fs.readFileSync(read, 'utf8');
  if (input.includes(header)) return;
  const routine = 'static uint32_t do_ld_4(';
  const load = '        ret = do_ld_mmio_beN(cpu, p->full, 0, p->addr, 4, mmu_idx, type, ra);';
  if (input.split(routine).length !== 2 || input.split(load).length !== 2) throw new Error('Unknown QEMU MMIO dispatch API');
  const clock = [
    '        if (type == MMU_DATA_LOAD &&',
    '            sm_dwt_mmio(cpu, p->full->phys_addr | (p->addr & ~TARGET_PAGE_MASK), ra, &ret)) {',
    '            return (memop & MO_BSWAP) == MO_LE ? ret : bswap32(ret);',
    '        }',
  ].join('\n');
  writeChanged(read, input.replace(routine, header + '\n' + routine).replace(load, clock + '\n' + load));
}

// Keep the hooks tied to the pinned QEMU revision. Match exactly one site
// on both a fresh tree and an incremental build with the CYCCNT hook.
function integrateNativeSources() {
  const change = (file, edits) => {
    const target = path.join(source, file);
    let input = fs.readFileSync(target, 'utf8');
    for (const [before, after] of edits) {
      if (input.split(after).length === 2) continue;
      if (input.includes(after) || input.split(before).length !== 2) throw new Error('Unknown QEMU hook in ' + file);
      input = input.replace(before, after);
    }
    writeChanged(target, input);
  };
  // Newer glibc preserves const in memchr's result. libfdt only reads the
  // delimiter, while strtoul needs a mutable char ** for its end pointer.
  change('subprojects/dtc/libfdt/fdt_overlay.c', [
    ['\t\tchar *sep, *endptr;', '\t\tconst char *sep;\n\t\tchar *endptr;'],
  ]);
  const start = 'static void *rr_cpu_thread_fn(void *arg)';
  const wait = [
    '        if (icount_enabled() && all_cpu_threads_idle()) {',
    '            /*',
    '             * When all cpus are sleeping (e.g in WFI), to avoid a deadlock',
    '             * in the main_loop, wake it up in order to start the warp timer.',
    '             */',
    '            qemu_notify_event();',
    '        }', '', '        rr_wait_io_event();',
  ].join('\n');
  change('accel/tcg/tcg-accel-ops-rr.c', [
    [start, '#include "../../hw/arm/simmaster/rr-loop.inc"\n\n' + start],
    ['r = tcg_cpu_exec(cpu);', 'r = sm_tcg_exec(cpu);'],
    [wait, '        sm_rr_wait();'],
  ]);
  const header = '#include "internal-target.h"';
  const rewind = '        cpu_io_recompile(cpu, retaddr);';
  const load = '        ret = do_ld_mmio_beN(cpu, p->full, 0, p->addr, 4, mmu_idx, type, ra);';
  const port = [
    '        if (type == MMU_DATA_LOAD && ra && !cpu->neg.can_do_io &&',
    '            !cpu->singlestep_enabled &&',
    '            sm_port_read(iotlb_to_section(cpu, p->full->xlat_section, p->full->attrs)->mr,',
    '                         p->full->phys_addr | (p->addr & ~TARGET_PAGE_MASK),',
    '                         p->full->attrs, cpu, ra, &ret)) {',
    '            return (memop & MO_BSWAP) == MO_LE ? ret : bswap32(ret);',
    '        }',
  ].join('\n');
  change('accel/tcg/cputlb.c', [
    [header, header + '\n#include "../../hw/arm/simmaster/profile.h"'],
    [rewind, '        sm_count(SM_REWIND);\n' + rewind],
    [load, port + '\n' + load],
  ]);
  const count = 'uint64_t ptimer_get_count(ptimer_state *s)';
  const at = 'uint64_t ptimer_get_count_at(ptimer_state *s, int64_t now)';
  // Reuse all the existing fractional period, disabled and wrap handling.
  // The stock accessor samples the QEMU virtual clock only when it used to.
  change('include/hw/ptimer.h', [[count + ';', count + ';\n' + at + ';']]);
  change('hw/core/ptimer.c', [
    [count + '\n{', count + '\n{\n    return ptimer_get_count_at(s, -1);\n}\n\n' + at + '\n{'],
    ['        int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);\n        int64_t next = s->next_event;',
     '        if (now < 0) {\n            now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);\n        }\n        int64_t next = s->next_event;'],
  ]);
  // Only the two ICSR summary bits scan the complete vector table. QEMU
  // already recomputes pending priority on every active/pending change.
  const nvic = 'static void nvic_recompute_state(NVICState *s)\n{';
  const reset = '    memset(s->vectors, 0, sizeof(s->vectors));';
  const flags = [
    '        /* ISRPENDING - set if any external IRQ is pending */',
    '        if (nvic_isrpending(s)) {',
    '            val |= (1 << 22);',
    '        }',
    '        /* RETTOBASE - set if only one handler is active */',
    '        if (nvic_rettobase(s)) {',
    '            val |= (1 << 11);',
    '        }',
  ].join('\n');
  change('include/hw/intc/armv7m_nvic.h', [
    ['    bool vectpending_is_s_banked;', '    bool vectpending_is_s_banked;\n    int icsr_summary;'],
  ]);
  change('hw/intc/armv7m_nvic.c', [
    [nvic, nvic + '\n    s->icsr_summary = -1;'],
    [reset, reset + '\n    s->icsr_summary = -1;'],
    [flags, [
      '        if (s->icsr_summary < 0) {',
      '            s->icsr_summary = (nvic_isrpending(s) << 22) | (nvic_rettobase(s) << 11);',
      '        }',
      '        val |= s->icsr_summary;',
    ].join('\n')],
  ]);
  const timerNotify = 'static void aio_timerlist_notify(void *opaque, QEMUClockType type)\n{';
  change('util/async.c', [[timerNotify, [
    timerNotify,
    '    AioContext *ctx = opaque;',
    '    /* A virtual warp cannot expire a timer on an empty AIO list.',
    '     * Inserting its first timer sends a separate notification. */',
    '    if (type == QEMU_CLOCK_VIRTUAL && icount_enabled() &&',
    '        !timerlist_has_timers(ctx->tlg.tl[type])) {',
    '        return;',
    '    }',
  ].join('\n')]]);
}

function integrateMachine() {
  const arm = path.join(source, 'hw', 'arm');
  const dst = path.join(arm, 'simmaster');
  fs.mkdirSync(dst, { recursive: true });
  const files = machineFiles();
  for (const file of files) writeChanged(path.join(dst, file), fs.readFileSync(path.join(integration, file)));
  const meson = path.join(arm, 'meson.build');
  const original = fs.readFileSync(meson, 'utf8').replace(/^arm_ss\.add\(files\('simmaster\/.*\)\)\n/m, '');
  const marker = "hw_arch += {'arm': arm_ss}";
  if (!original.includes(marker)) throw new Error('Unknown ARM meson layout');
  const list = files.filter((name) => name.endsWith('.c')).map((name) => "'simmaster/" + name + "'").join(', ');
  writeChanged(meson, original.replace(marker, 'arm_ss.add(files(' + list + '))\n' + marker));
}

// Match upstream configure before any network or toolchain work. MSYS2
// converts the drive prefix to /c/... before configure sees the path.
export function checkQemuBuildPath(dir, rid) {
  const sourcePath = rid === 'windows-x64' ? dir.replace(/^[A-Za-z]:/, '') : dir;
  if (/[\s:]/.test(sourcePath)) {
    throw new Error('QEMU configure requires a build path without spaces or colons: ' + dir);
  }
}

function checkWindowsSymlinks() {
  // Meson's symlink-install-tree.py requires native file symlinks. This
  // local probe leaves no files and never changes system permissions.
  const dir = fs.mkdtempSync(path.join(cache, '.symlink-check-'));
  try {
    fs.symlinkSync(fileURLToPath(import.meta.url), path.join(dir, 'probe'), 'file');
  } catch (cause) {
    throw new Error('QEMU requires a Windows builder with permission to create file symlinks in ' + cache, { cause });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function buildQemu(rid, reconfigure = false) {
  const plan = qemuPlan(rid);
  if (rid !== hostRid) throw new Error('QEMU requires a native ' + rid + ' builder');
  checkQemuBuildPath(root, rid);
  fs.mkdirSync(cache, { recursive: true });
  if (rid === 'windows-x64') {
    const drive = path.parse(process.execPath).root;
    const msys = [process.env.MSYS2_ROOT, path.join(drive, 'msys64'), 'C:\\msys64']
      .find(dir => dir && fs.existsSync(path.join(dir, 'ucrt64/bin/gcc.exe')));
    if (msys && !env.MSYSTEM) {
      const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') || 'Path';
      env[key] = [path.join(msys, 'ucrt64/bin'), path.join(msys, 'usr/bin'), env[key]].join(';');
      env.MSYSTEM = 'UCRT64';
      env.MSYS = 'winsymlinks:native';
    }
    checkWindowsSymlinks();
    // QEMU 9.2's mkvenv passes file://C:/... to pip, which ignores the drive.
    env.PIP_FIND_LINKS = pathToFileURL(path.join(source, 'python', 'wheels')).href;
  }
  fetchSource('qemu', source, 'configure');
  fetchSource('dtc', path.join(source, 'subprojects', 'dtc'), 'meson.build');
  if (rid === 'macos-arm64') macDependencies();
  const sourceId = qemuSourcePlan(rid).id;
  integrateMachine();
  integrateClock();
  integrateNativeSources();
  const build = path.join(cache, 'qemu-build-' + rid);
  fs.mkdirSync(build, { recursive: true });
  const stamp = path.join(build, '.simmaster-configure');
  const options = JSON.stringify([version, ...plan.configure]);
  if (reconfigure || !fs.existsSync(path.join(build, 'build.ninja')) ||
      !fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8') !== options) {
    run('sh', ['../qemu-' + version + '/configure', ...plan.configure], build);
    writeChanged(stamp, options);
  }
  run('ninja', ['-j', jobs, plan.ninjaTarget], build);
  const compiled = path.join(build, plan.ninjaTarget);
  if (!run(compiled, ['-machine', 'help'], build, true).includes('simmaster-stm32')) throw new Error('QEMU machine missing');
  if (qemuSourcePlan(rid).id !== sourceId) throw new Error('QEMU inputs changed during compilation. Rebuild before packaging.');
  fs.mkdirSync(plan.output, { recursive: true });
  const dest = path.join(plan.output, plan.exe);
  const binary = path.join(build, 'simmaster-' + plan.exe);
  fs.copyFileSync(compiled, binary);
  if (rid === 'macos-arm64') {
    run('strip', ['-x', binary]);
    run('codesign', ['--force', '--sign', '-', binary]);
    run('codesign', ['--verify', '--strict', binary]);
  } else {
    run('strip', ['--strip-unneeded', binary]);
  }
  for (const fn of ['COPYING', 'COPYING.LIB']) fs.copyFileSync(path.join(source, fn), path.join(plan.output, fn));
  const notices = ['QEMU ' + version + ' with SimMaster STM32 HIL, GPL-2.0-or-later.',
    'Build scripts and machine sources: scripts/build-qemu.mjs and backend/qemu/.',
    'Corresponding source: ' + sourceLink(sourceId),
    'Source SHA-256 ' + sourceId];
  const licenses = path.join(plan.output, 'LICENSES');
  fs.mkdirSync(licenses, { recursive: true });
  const deps = { dtc: ['qemu-' + version + '/subprojects/dtc', 'GPL'] };
  if (rid === 'macos-arm64') Object.assign(deps, {
    ffi: ['libffi-3.4.8', 'LICENSE'], glib: ['glib-2.82.5', 'COPYING'], intl: ['glib-2.82.5/subprojects/proxy-libintl', 'COPYING'], pcre: ['pcre2-10.45', 'LICENCE.md'],
  });
  for (const [key, [dir, name]] of Object.entries(deps)) {
    fs.copyFileSync(path.join(cache, dir, name), path.join(licenses, key + '.txt'));
  }
  for (const key of ['qemu', ...Object.keys(deps)]) notices.push(downloads[key][0], 'SHA-256 ' + downloads[key][1]);
  fs.writeFileSync(path.join(plan.output, 'NOTICE'), notices.join('\n') + '\n');
  run(binary, ['--version'], plan.output);
  fs.renameSync(binary, dest);
  return dest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { rid: { type: 'string', default: hostRid }, 'dry-run': { type: 'boolean' },
    reconfigure: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) console.log('node scripts/build-qemu.mjs [--rid macos-arm64|linux-x64|windows-x64] [--dry-run] [--reconfigure]');
  else if (values['dry-run']) console.log(JSON.stringify(qemuPlan(values.rid), null, 2));
  else console.log(buildQemu(values.rid, values.reconfigure));
}
