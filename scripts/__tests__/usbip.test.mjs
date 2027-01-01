import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = name => readFileSync(new URL('../../backend/engine/sensors/' + name, import.meta.url), 'utf8');
const scripts = source('usbip_wsl_scripts.hpp');
const binary = process.env.SIMMASTER_ENGINE_CLI_BIN;
const noShell = process.platform === 'win32' && 'POSIX shell suite runs on Linux and macOS';
const shells = ['/bin/sh', '/bin/dash'].filter(existsSync);

test('embedded WSL programs parse as POSIX shell without execution', { skip: noShell }, () => {
  const programs = [...(scripts + source('usbip_wsl.cpp')).matchAll(/R"SH\(([\s\S]*?)\)SH"/g)];
  assert.ok(programs.length >= 5);
  for (const shell of shells) for (const [, program] of programs) {
    const result = spawnSync(shell, ['-n', '-c', program], { encoding: 'utf8', timeout: 2000 });
    assert.equal(result.status, 0, result.stderr);
  }
});

test('WSL only announces the socket it owns on the selected loopback port', { skip: noShell }, () => {
  const predicate = scripts.match(/'([^']+)' \/proc\/net\/tcp/)?.[1];
  assert.ok(predicate);
  assert.doesNotMatch(predicate, /system|getline|[|<>]/);
  const row = (address, state, inode) =>
    `0: ${address} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 0 0 ${inode} 1 0\n`;
  const check = input => spawnSync('awk', ['-v', 'port=C0A1', '-v', 'inode=socket:[42]', predicate], {
    input, encoding: 'utf8', timeout: 2000,
  }).status;
  const others = row('00000000:C0A1', '0A', 42) + row('0100007F:C0A2', '0A', 42)
    + row('0100007F:C0A1', '0A', 123) + row('0100007F:C0A1', '01', 42);
  assert.equal(check(others), 1);
  assert.equal(check(others + row('0100007F:C0A1', '0A', 42)), 0);
});

// Exercise only the binary codec. Input/output are pipes. Never run a listener,
// guest command, permission change, device filesystem write or privileged tool.
function exchange(packet, bus, hs = 2, ss = 9, shell = '/bin/sh') {
  const codec = scripts.match(/^(bus=\$2 hs=\$3 ss=\$4[\s\S]*?^test "\$port" -ge 0)$/m)?.[1];
  assert.ok(codec);
  assert.doesNotMatch(codec, /\/sys\/|\/dev\/|\/run\/|wsl|systemd|chmod|sudo|pkexec/);
  const program = 'set -efu\n' + codec + '\nprintf "%s %s %s" "$port" "$((num*65536+dev))" "$speed" >&2\n';
  return spawnSync(shell, ['-c', program, 'fixture', '-', String(bus), String(hs), String(ss)],
    { input: packet, timeout: 2000 });
}

function response(bus, speed) {
  const packet = Buffer.alloc(320);
  packet.writeUInt32BE(0x01110003);
  packet.write('1-' + bus, 264);
  packet.writeUInt32BE(1, 296);
  packet.writeUInt32BE(bus, 300);
  packet.writeUInt32BE(speed, 304);
  return packet;
}

test('WSL import sends a padded 40-byte USB/IP request and decodes both kernel hub speeds', { skip: noShell }, () => {
  assert.ok(shells.length > 0);
  for (const shell of shells) for (const [bus, speed, expected] of [[1, 5, '9 65537 5'], [2, 3, '2 65538 3'], [8, 3, '2 65544 3']]) {
    const reply = exchange(response(bus, speed), bus, 2, 9, shell);
    assert.equal(reply.status, 0, reply.stderr.toString());
    const request = Buffer.alloc(40);
    request.writeUInt32BE(0x01118003);
    request.write('1-' + bus, 8);
    assert.deepEqual(reply.stdout, request);
    assert.equal(reply.stderr.toString(), expected);
  }
});

test('WSL rejects malformed headers, wrong devices, incomplete and unavailable imports', { skip: noShell }, () => {
  const truncated = response(1, 5).subarray(0, 319);
  for (const bad of [truncated, response(2, 5), response(1, 4)]) {
    assert.equal(exchange(bad, 1).status, 1);
  }
  for (const offset of [0, 3, 7, 264, 267, 296, 299, 303, 304]) {
    const bad = response(1, 5);
    bad[offset] ^= 1;
    assert.equal(exchange(bad, 1).status, 1, 'offset ' + offset);
  }
  assert.equal(exchange(response(1, 5), 1, 0, -1).status, 1);
});

test('engine usbip command dispatches before server startup and rejects invalid options', {
  skip: !binary && 'build-engine --test supplies the staged executable',
}, () => {
  const run = args => spawnSync(binary, ['usbip', ...args], {
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  const help = run(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /SimMaster\.Engine usbip/);
  assert.match(help.stdout, /--detach-bus/);
  assert.doesNotMatch(help.stdout, /listening on/i);
  const invalid = run(['--json', '--port', '0']);
  assert.equal(invalid.status, 1, invalid.stderr);
  const result = JSON.parse(invalid.stdout);
  assert.equal(result.ok, false);
  assert.match(result.error, /65535/);
});
