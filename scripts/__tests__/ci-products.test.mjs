import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyDiagnostic, verifyLinkage } from '../ci/linux-render.mjs';
import { previewUrl } from '../ci/preview-url.mjs';

test('Pages uses the immutable deployment URL, ignores aliases and refuses unrelated domains', () => {
  const project = 'test-pages';
  const hash = 'https://ab123cde.test-pages.pages.dev';
  const alias = 'https://pr-preview.test-pages.pages.dev';
  const other = 'https://12345678.wrong.pages.dev';
  assert.equal(previewUrl(alias + '\n' + other + '\n' + hash + '/', project, 'pr-preview'), hash);
  assert.equal(previewUrl(hash, project, 'canary'), 'https://canary.test-pages.pages.dev');
  assert.equal(previewUrl(hash, 'simmaster', 'canary'), 'https://canary.simmaster.app');
  assert.equal(previewUrl(hash, project, 'canary', 'https://canary.example.app/'), 'https://canary.example.app');
  assert.throws(() => previewUrl(hash, project, 'canary', 'http://insecure.example.app'), /Invalid canary preview URL/);
  assert.throws(() => previewUrl(hash, project, 'master'), /Unknown preview branch/);
  for (const invalid of [alias, other, hash + '.other.invalid', hash + 'x', '']) {
    assert.throws(() => previewUrl(invalid, project, 'pr-preview'), /immutable/);
  }
});

test('Linux render requires local $ORIGIN only, no missing libraries and no hard Vulkan dependency', () => {
  const dynamic = '0x000000000000001d (RUNPATH)            Library runpath: [$ORIGIN]';
  const ldd = 'libc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x0100000)';
  verifyLinkage(dynamic, ldd);
  verifyLinkage(dynamic.replace('RUNPATH', 'RPATH'), ldd);
  for (const bad of ['', '/tmp/build', '$ORIGIN:/tmp/build', '$ORIGIN/../lib']) {
    assert.throws(() => verifyLinkage(dynamic.replace('$ORIGIN', bad), ldd));
  }
  assert.throws(() => verifyLinkage(dynamic + '\n(NEEDED) Shared library: [libvulkan.so.1]', ldd));
  assert.throws(() => verifyLinkage(dynamic, ldd + '\nlibxcb.so.1 => not found'));
  assert.throws(() => verifyLinkage(dynamic, 'not a dynamic executable'));
});

test('probe distinguishes a reported ICD failure from a crash or a bare exit code', () => {
  const pattern = /No compatible Vulkan ICD/;
  const message = 'render: No compatible Vulkan ICD (Vulkan 1.1 required)';
  verifyDiagnostic({ status: 1, stderr: message }, pattern);
  assert.throws(() => verifyDiagnostic({ status: 0, stderr: message }, pattern));
  assert.throws(() => verifyDiagnostic({ status: null, signal: 'SIGSEGV', stderr: message }, pattern));
  assert.throws(() => verifyDiagnostic({ status: 1, stdout: message, stderr: '' }, pattern));
});
