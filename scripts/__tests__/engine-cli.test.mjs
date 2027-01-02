import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// build-engine --test injects the exact binary it staged. Never run a stale
// executable from a different build or invoke a real URL handler in this suite.
const binary = process.env.SIMMASTER_ENGINE_CLI_BIN;
const scratch = process.env.SIMMASTER_ENGINE_CLI_TMP ?? path.resolve(import.meta.dirname, '../../tmp/engine-cli');
const token = 'ac'.repeat(32);

function cliTest(name, check) {
  test(name, { skip: !binary && 'Run build-engine --test with the staged executable' }, t => {
    assert.ok(path.isAbsolute(binary), 'Expected an absolute engine path');
    mkdirSync(scratch, { recursive: true });
    const work = mkdtempSync(path.join(scratch, '引擎 CLI '));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const data = path.join(work, '离线 配置');
    const settings = path.join(data, 'engine.json');

    function run(args, { input = '', status = 0 } = {}) {
      const child = spawnSync(binary, args, {
        cwd: work, input, windowsHide: true, encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL',
      });
      if (child.error) throw child.error;
      const output = child.stdout + child.stderr;
      assert.equal(output.includes(token), false, 'Private tokens must not be echoed');
      assert.doesNotMatch(output, /SimMaster\.Engine listening on/i);
      assert.equal(child.status, status, output);
      if (status !== 0) assert.match(child.stderr, /SimMaster\.Engine:/);
      return child.stdout;
    }
    const options = ['serve', '--dry-run', '--config-dir', data];
    const show = (...args) => JSON.parse(run([...options, ...args]));
    const reject = (...args) => run([...options, ...args], { status: 1 });
    const configure = (input, status = 0) => run(['configure', '--config-dir', data], { input, status });
    check({ run, show, reject, configure, data, settings });
  });
}

cliTest('engine CLI gives local discovery guidance and previews settings without creating user data', ({ run, show, data }) => {
  const help = run(['--help']);
  for (const entry of ['serve', 'configure', 'register', 'unregister', 'doctor', 'check', 'usbip',
    '--allow-lan', '--listen', '--idle-timeout-ms', '--dry-run', '--session-token-stdin', '127.0.0.1', '18740', '18744']) {
    assert.ok(help.includes(entry), entry);
  }
  assert.equal(run(['serve', '-h']), help);
  // Non-TTY piped invocation with no arguments prints help instead of triggering desktop launch.
  assert.equal(run([]), help);
  assert.match(run(['register', '--help']), /register/);
  assert.match(run(['unregister', '-h']), /unregister/);
  assert.match(run(['configure', '--help']), /configure/);
  assert.ok(run(['--version']).trim());
  assert.deepEqual(show(), {
    port: '18740-18744', idleTimeoutMs: 30000, lanInterface: null, autoMount: true,
    listen: '127.0.0.1', allowLan: false, hostMode: 'standalone', keepAlive: false, ephemeralSensors: false,
  });
  assert.equal(existsSync(data), false);
});

cliTest('engine CLI persists only settings, validates before publication and honors overrides', ({ show, configure, data, settings }) => {
  configure('23200-23203\n1250\n192.168.40.0/24\nn\n');
  const saved = readFileSync(settings, 'utf8');
  assert.deepEqual(JSON.parse(saved), {
    port: '23200-23203', idleTimeoutMs: 1250, lanInterface: '192.168.40.0/24', autoMount: false,
  });
  assert.equal(show().port, '23200-23203');
  assert.equal(show().idleTimeoutMs, 1250);
  assert.equal(show().autoMount, false);
  assert.equal(show().allowLan, false);
  assert.equal(show('--allow-lan').lanInterface, '192.168.40.0/24');
  const override = show('--port=24167', '--idle-timeout-ms', '900', '--allow-lan', '--listen=192.168.0.7');
  assert.equal(override.port, '24167');
  assert.equal(override.idleTimeoutMs, 900);
  assert.equal(override.lanInterface, '192.168.0.7');
  assert.equal(override.listen, '127.0.0.1');
  configure('\n\n\n\n');
  for (const input of ['0\n', '24167\n', '\n-20\n', '\n\nbad\n', '\n\n\nmaybe\n']) configure(input, 1);
  assert.equal(readFileSync(settings, 'utf8'), saved);
  assert.deepEqual(readdirSync(data), ['engine.json']);
});

cliTest('engine CLI ignores saved settings in isolated modes and never discloses the embedded session', ({ run, show, reject, configure, data, settings }) => {
  configure('\n\n\n\n');
  writeFileSync(settings, '{"allowLan":true,"sessionToken":"' + token + '"}');
  reject();
  for (const flag of ['--headless', '--headless=new', '--loopback-only', '--ephemeral-sensors', '--exit-on-stdin-eof',
    '--mute-audio', '--no-activate']) {
    assert.equal(show(flag).allowLan, false);
  }
  assert.equal(show('--port', '0').port, '0');
  assert.equal(show('--loopback-only').autoMount, false);
  reject('--session-token', token, '--port', '12345');
  const embedded = show('--session-token', token, '--port', '0');
  assert.equal(embedded.hostMode, 'desktop-embedded');
  assert.equal(embedded.port, '0');
  assert.equal(embedded.keepAlive, true);
  const embeddedStdin = JSON.parse(run(['serve', '--dry-run', '--config-dir', data, '--session-token-stdin'], {
    input: token + '\r\n',
  }));
  assert.equal(embeddedStdin.hostMode, 'desktop-embedded');
  assert.equal(embeddedStdin.port, '0');
  assert.equal(embeddedStdin.keepAlive, true);
  run(['serve', '--dry-run', '--config-dir', data, '--session-token', token, '--session-token-stdin'], {
    input: token + '\n', status: 1,
  });
  run(['serve', '--dry-run', '--config-dir', data, '--session-token-stdin', '--port', '12345'], {
    input: token + '\n', status: 1,
  });
  assert.equal(JSON.parse(run(['--headless=new', '--dry-run', '--port=0', '--mute-audio'])).port, '0');
  configure('22222\n2000\n\nn\n');
  assert.equal(show().port, '22222');
});

cliTest('engine CLI rejects malformed saved settings without changing the file', ({ configure, reject, settings }) => {
  configure('\n\n\n\n');
  const original = JSON.parse(readFileSync(settings, 'utf8'));
  for (const invalid of [
    { port: '0' }, { port: 18740 }, { port: '22000-19000' },
    { idleTimeoutMs: -1 }, { idleTimeoutMs: 1.2 }, { idleTimeoutMs: '30000' },
    { lanInterface: '127.0.0.1' }, { lanInterface: 'localhost' }, { lanInterface: '10.0.0.99/24' },
    { autoMount: 1 }, { allowLan: true }, { token },
  ]) {
    const text = JSON.stringify({ ...original, ...invalid });
    writeFileSync(settings, text);
    reject();
    assert.equal(readFileSync(settings, 'utf8'), text);
  }
  for (const text of ['{', 'null', JSON.stringify(original) + ' '.repeat(16384)]) {
    writeFileSync(settings, text);
    reject();
    configure('\n', 1);
    assert.equal(readFileSync(settings, 'utf8'), text);
  }
});

cliTest('engine CLI validates interface ranges and requires a separate explicit pairing endpoint', ({ show, reject }) => {
  assert.equal(show('--listen', '127.0.0.1').allowLan, false);
  assert.equal(show('--allow-lan').lanInterface, '0.0.0.0');
  assert.equal(show('--allow-lan', '--ephemeral-sensors').lanInterface, '127.0.0.1');
  assert.equal(show('--allow-lan', '--listen', '10.10.0.0/16').lanInterface, '10.10.0.0/16');
  assert.equal(show('--allow-lan', '--listen', '192.168.1.50/32').lanInterface, '192.168.1.50/32');
  reject('--listen', '0.0.0.0');
  reject('--listen', '192.168.2.5');
  reject('--allow-lan', '--loopback-only');
  reject('--allow-lan', '--session-token', token);
  for (const address of ['127.0.0.1', '127.0.0.2', '224.0.0.1', '192.168.1.4/24', '1.2.3', '10.00.0.1',
    '10.1.0.0/33', '10.0.0.0/', '127.0.0.1/32', '::1', 'example.net', '1.2.3.4:80', '1.2.3.4,127.0.0.1']) {
    reject('--allow-lan', '--listen', address);
  }
});

cliTest('engine CLI rejects invalid options and protocol payloads before dispatch', ({ run, reject, show }) => {
  for (const port of ['', '-1', '-0', '123abc', '65536', '0-2', '50-42', '1-2-3']) reject('--port', port);
  reject('--port', '17', '--port', '18');
  reject('--idle-timeout-ms', '0');
  reject('--idle-timeout-ms=86400001');
  reject('--allow-lan=false');
  reject('--unknown-' + token);
  reject('--config-dir');
  reject('--listen');
  reject('--session-token', 'test');
  reject('--allow-origin', 'https://example.org/path');
  assert.equal(show('--port=65535', '--allow-origin', 'https://example.org/', '--allow-origin', 'https://team.example').port, '65535');
  for (const args of [
    ['--protocol'], ['--protocol', 'https://example.org'], ['--protocol', 'simmaster-engine://launch?url=other'],
    ['--protocol', 'simmaster-engine://launch#' + token], ['--protocol', 'simmaster-engine://launch/other'],
    ['--protocol', 'simmaster-engine://launch', '--loopback-only'], ['--protocol', 'simmaster-engine://launch/', '--port', '0'],
  ]) run(args, { status: 1 });
});
