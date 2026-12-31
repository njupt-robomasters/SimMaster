import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const binary = process.env.SIMMASTER_ENGINE_CLI_BIN;
const scratch = process.env.SIMMASTER_ENGINE_CLI_TMP ?? path.resolve(import.meta.dirname, '../../tmp/engine-doctor');

// build-engine --test supplies the staged engine. Never discover or launch an
// arbitrary installation. The one file edit uses an isolated Linux fixture.
function doctorTest(name, verify) {
  test(name, { skip: !binary && 'Run build-engine --test with the staged executable' }, t => {
    assert.ok(path.isAbsolute(binary));
    mkdirSync(scratch, { recursive: true });
    const cwd = mkdtempSync(path.join(scratch, '外设 检查 '));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    function run(args, status = 0, input = '') {
      const child = spawnSync(binary, args, {
        cwd, input, windowsHide: true, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
      });
      if (child.error) throw child.error;
      assert.equal(child.status, status, child.stdout + child.stderr);
      assert.equal(child.stderr, '');
      assert.doesNotMatch(child.stdout, /SimMaster\.Engine listening on/i);
      return child.stdout;
    }
    function preview(args, entry = 'doctor', status = 0) {
      const output = JSON.parse(run([entry, ...args, '--dry-run', '--json'], status));
      assert.equal(output.dryRun, true);
      assert.equal(output.ok, status === 0);
      assert.ok(Array.isArray(output.commands));
      if (status) assert.ok(output.error);
      return output;
    }
    verify({ run, preview, cwd });
    assert.deepEqual(readdirSync(cwd), [], 'Preview must not create state or configuration files');
  });
}

doctorTest('doctor and check share help, menu and side-effect-free plans', ({ run, preview }) => {
  const help = run(['doctor', '--help']);
  assert.equal(run(['check', '-h']), help);
  for (const name of ['--menu', '--json', '--dry-run', '--wsl', 'install-deps', 'uvc', 'hik', 'serial', 'lidar', '--redirect']) {
    assert.ok(help.includes(name), name);
  }
  assert.match(run(['doctor', '--menu'], 0, '0\n'), /MID-360/);
  assert.deepEqual(preview([]), preview([], 'check'));
  if (process.platform === 'darwin') {
    assert.deepEqual(preview([]).commands, []);
    assert.match(preview([]).messages.join(' '), /macOS.*MID-360/);
  }
  const tools = preview(['--wsl', 'Ubuntu 开发']).commands.map(command => command[4]);
  for (const tool of ['dpkg-query', 'id', 'uname', '/bin/sh']) assert.ok(tools.includes(tool), tool);
  for (const args of [['wsl'], ['install-deps'], ['uvc', 'check'], ['hik', 'check'], ['hik', 'view'],
    ['hik', 'aravis'], ['serial', 'check'], ['lidar']]) {
    const output = preview(args);
    assert.equal(output.scope, args[0]);
    assert.ok(output.commands.length > 0);
  }
});

doctorTest('camera previews preserve UVC controls, Aravis software output and argv boundaries', ({ preview, cwd }) => {
  const config = preview(['uvc', 'config', '-d', '/dev/video_sim0', '--format', 'yuyv',
    '--width', '1280', '--height', '720', '--fps=120', '--gain', '0', '--exposure', '20']);
  assert.deepEqual(config.commands, [
    ['v4l2-ctl', '-d', '/dev/video_sim0', '--set-fmt-video=width=1280,height=720,pixelformat=YUYV', '--set-parm=120'],
    ['v4l2-ctl', '-d', '/dev/video_sim0', '--set-ctrl=exposure_time_absolute=20,gain=0'],
  ]);
  const [previewUvc] = preview(['uvc', 'view', '--wsl', 'Ubuntu 开发']).commands;
  assert.deepEqual(previewUvc.slice(0, 5), ['wsl.exe', '-d', 'Ubuntu 开发', '--exec', 'ffplay']);
  assert.ok(previewUvc.includes('mjpeg') && previewUvc.includes('60'));
  const [aravis] = preview(['hik', 'aravis']).commands;
  assert.ok(aravis.includes('GST_PLUGIN_FEATURE_RANK=gtkglsink:NONE,glimagesink:NONE,xvimagesink:NONE'));
  const file = path.join(cwd, "相机 'local' config.ini");
  assert.equal(preview(['hik', 'fix-mvs', '--config', file]).commands[0].at(-1), file);
});

doctorTest('serial and MID-360 validate binary input, target and explicit temporary redirection', ({ preview }) => {
  const serial = preview(['serial', 'hex', '-d', '/dev/ttyACM0', '-b', '230400', '--send', '0xAA,55;1 02', '--duration=.5']);
  assert.equal(serial.details.seconds, 0.5);
  assert.ok(serial.commands[0].includes('230400'));
  assert.match(serial.messages.join('\n'), /AA 55 01 02/);
  const wsl = preview(['--wsl', 'Ubuntu 开发', 'serial', 'hex']);
  assert.deepEqual(wsl.details.requiredTools, ['socat']);
  assert.deepEqual(wsl.commands[0].slice(0, 6), ['wsl.exe', '-d', 'Ubuntu 开发', '--exec', 'socat', 'STDIO']);
  assert.deepEqual(preview(['--wsl', 'Ubuntu', 'lidar']).details.requiredTools, ['socat', 'timeout']);
  assert.equal(preview(['lidar', 'check']).details.redirect, false);
  const lidar = preview(['lidar', 'check', '--host', '127.0.0.101', '--port', '56010', '--duration', '3', '--redirect']);
  assert.equal(lidar.details.redirect, true);
  assert.ok(lidar.commands[0].includes('127.0.0.101') && lidar.commands[0].includes('56010'));
  for (const args of [['serial', 'hex', '--send', 'FFF'], ['serial', 'hex', '--baud', '12345'],
    ['serial', 'hex', '--duration', 'Infinity'], ['uvc', 'config', '--gain', '-1'],
    ['uvc', 'config', '-d', '/dev/../../tmp/name'], ['lidar', '--port', '65536'], ['lidar', '--host', 'localhost'],
    ['lidar', '--host', '1.2.3'], ['lidar', '--host', '127.1'], ['lidar', '--host', '127.00.0.1'],
    ['wsl', '--wsl=--exec'], ['--menu'], ['install-deps', 'check'], ['hik', 'fix-mvs', '--redirect']]) {
    assert.deepEqual(preview(args, 'check', 2).commands, []);
  }
});

if (process.platform === 'linux') {
  doctorTest('MVS fix changes only GuidePage in an isolated file and is idempotent', ({ cwd, run }) => {
    const file = path.join(cwd, "相机 'quoted' $(invalid).ini");
    writeFileSync(file, '[Camera]\nShowPage=true\n[guidepage]\n ShowPage = true\nshowPage=true\n[Other]\na=1\n');
    const update = ['doctor', 'hik', 'fix-mvs', '--config', file];
    run(update);
    const expected = '[Camera]\nShowPage=true\n[guidepage]\nShowPage=false\n[Other]\na=1\n';
    assert.equal(readFileSync(file, 'utf8'), expected);
    run(update);
    assert.equal(readFileSync(file, 'utf8'), expected);
    rmSync(file);
  });
}
