import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { verifyNoRepoScriptsBundled } from '../package-engine.mjs';

const root = path.resolve(import.meta.dirname, '../..');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '原生 构建-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

// Only the explicitly supplied Node executable is available to the generators.
function generate(script, args, env = {}) {
  return execFileSync(process.execPath, [path.resolve(root, script), ...args], {
    encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: 'pipe',
    env: { ...process.env, PATH: '', ...env },
  });
}

test('native version headers agree, retain timestamps and reject VERSIONINFO overflow', t => {
  const dir = fixture(t);
  const script = 'backend/common/build_version.mjs';
  const version = 'v4.6.8-中文 "预览"';
  const env = { SIMMASTER_BUILD_VERSION: version };
  assert.equal(generate(script, [], env).trim(), version);
  const engine = path.join(dir, 'generated', 'engine_version.hpp');
  const render = path.join(dir, 'generated', 'app_version.hpp');
  for (const header of [engine, render]) {
    generate(script, [header], env);
    assert.ok(fs.readFileSync(header, 'utf8').includes(JSON.stringify(version)));
    fs.utimesSync(header, 100, 100);
    generate(script, [header], env);
    assert.equal(fs.statSync(header).mtimeMs, 100000);
  }
  assert.match(fs.readFileSync(engine, 'utf8'), /#define ENGINE_VERSION_NUMERIC 4,6,8,0/);
  generate(script, [engine], { SIMMASTER_BUILD_VERSION: '3daa4259-dirty' });
  assert.match(fs.readFileSync(engine, 'utf8'), /#define ENGINE_VERSION "3daa4259-dirty"/);
  assert.match(fs.readFileSync(engine, 'utf8'), /#define ENGINE_VERSION_NUMERIC \d+,\d+,\d+,0/);
  assert.throws(() => generate(script, [engine], { SIMMASTER_BUILD_VERSION: 'v65536.2.3' }), /VERSIONINFO limit/);
});

test('render settings validate JSON and retain Unicode across MSVC literal boundaries', t => {
  const dir = fixture(t);
  const schema = path.join(dir, 'settings.json');
  const header = path.join(dir, 'settings.hpp');
  const embed = () => generate('backend/render/cmake/embed_render_settings.mjs', [schema, header]);
  const input = JSON.stringify('X'.repeat(2046) + '🚀中文') + '\r\n';
  fs.writeFileSync(schema, input);
  embed();
  const chunks = fs.readFileSync(header, 'utf8').split('\n').filter(line => line.startsWith('"'))
    .map(line => JSON.parse(line.replace(/;$/, '')));
  assert.equal(chunks.length, 2);
  assert.ok(chunks[0].endsWith('🚀'));
  assert.equal(chunks.join(''), input.replace('\r\n', '\n'));
  fs.writeFileSync(schema, '{');
  assert.throws(embed, /SyntaxError/);
});

test('HLSL embedding normalizes CRLF and rejects recursive, missing and duplicate entry points', t => {
  const dir = fixture(t);
  const script = path.join(dir, 'embed.mjs');
  fs.copyFileSync(path.join(root, 'backend/render/shaders/embed.mjs'), script);
  const header = path.join(dir, 'shader.hpp');
  const embed = () => generate(script, [header]);
  const put = (name, value) => fs.writeFileSync(path.join(dir, name), value);
  const include = '#include "shared.hlsli"';
  const helper = 'float4 helperPS() { return 0; }';
  const pass = 'float4 colorPS() { return helperPS(); }';
  put('color.hlsl', include + '\r\n' + pass + '\r\n');
  put('shared.hlsli', helper);
  embed();
  const result = fs.readFileSync(header, 'utf8');
  const digest = createHash('sha256').update('color.hlsl\0' + helper + '\n' + pass + '\n').digest('hex');
  assert.ok(result.includes(digest));
  assert.match(result, /if \(entry == "colorPS"\) return color;/);
  assert.doesNotMatch(result, /entry == "helperPS"/);
  put('shared.hlsli', include);
  assert.throws(embed, /Recursive shader include/);
  put('shared.hlsli', helper);
  put('other.hlsl', pass);
  assert.throws(embed, /Duplicate shader entry point/);
  put('other.hlsl', '// no entry');
  assert.throws(embed, /Missing shader entry point/);
});

test('product validation permits OpenOCD configs and skips only the unpublished profile', async t => {
  const dir = fixture(t);
  function put(name) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
    return file;
  }
  put('openocd_proxy/scripts/target/test.cfg');
  put('user_data/private.py');
  await assert.rejects(verifyNoRepoScriptsBundled(dir), /private\.py/);
  const check = () => verifyNoRepoScriptsBundled(dir, { excludeProfile: true });
  await check();
  for (const file of ['runtime/libpython3.12.so.1.0', 'resources/engine/python313t.dll', 'runtime/py.exe',
    'resources/app/extra.PYC', 'tools/helper.sh', 'runtime/legacy.mjs', 'runtime/scripts/attach']) {
    const target = put(file);
    await assert.rejects(check(), /Build script leakage/);
    fs.unlinkSync(target);
  }
});
