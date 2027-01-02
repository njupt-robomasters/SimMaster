import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { qemuSourcePlan, sourceArchiveName } from '../build-qemu.mjs';
import { changedPaths, classifyChanges, hasVerifiedPackages, resolveIncludeMacos, resolveJobs } from '../ci-path-filter.mjs';

const selected = record => Object.keys(record).filter(name => record[name]);
for (const [label, paths, expected] of [
  ['docs', ['README.md', 'web/MODULE.md', 'backend/render/a.MD', 'backend/engine/boards/README.md',
    'scripts/nested/a.md', 'assets/help.md', 'docs/design/a.txt', 'desktop/test/notes.mdx'], []],
  ['unrelated', ['.gitignore', 'cad/a.py', 'refs/file.txt', 'not-web/foo.ts'], []],
  ['web', ['web/src/main.ts'], ['web', 'preview']],
  ['asset', ['assets/manifest.json'], ['web', 'preview']],
  ['third-party licenses', ['THIRD-PARTY-LICENSES.md'], ['web', 'engine', 'packages', 'preview']],
  ['shared MCU protocol', ['assets/robots/shared/drivers/servo.js'], ['web', 'mcu', 'packages', 'preview']],
  ['robot MCU protocol', ['assets/robots/demo/local/drivers/serial.js'], ['web', 'mcu', 'packages', 'preview']],
  ['robot local extension', ['assets/robots/demo/local/extra.json'], ['web', 'mcu', 'packages', 'preview']],
  ['robot ECU', ['assets/robots/demo/local/ecu.json'], ['web', 'engine', 'mcu', 'packages', 'preview']],
  ['robot firmware', ['assets/robots/demo/local/firmware/control.elf'], ['web', 'engine', 'mcu', 'packages', 'preview']],
  ['robot definition', ['assets/robots/demo/robot.json'], ['web', 'engine', 'preview']],
  ['arena physics xml', ['assets/arenas/demo/scene.xml'], ['web', 'engine', 'preview']],
  ['game controller', ['assets/robots/demo/local/controller.js'], ['web', 'preview']],
  ['published assets script', ['scripts/assets/published-assets.mjs'], ['web', 'packages', 'preview']],
  ['robot layers script', ['scripts/assets/robot-layers.mjs'], ['web', 'packages', 'preview']],
  ['hosted TURN', ['functions/api/turn.ts'], ['web', 'preview']],
  ['engine', ['backend/engine/main.cpp'], ['engine', 'packages']],
  ['engine tests', ['scripts/engine-contract.mjs'], ['web', 'engine']],
  ['engine startup', ['scripts/engine-startup.mjs'], ['web', 'engine']],
  ['render', ['backend/render/platform/macos.mm'], ['render', 'packages']],
  ['Pages helper', ['scripts/ci/preview-url.mjs'], ['web', 'preview']],
  ['Linux linkage gate', ['scripts/ci/linux-render.mjs'], ['render', 'packages']],
  ['native toolchain', ['scripts/native-toolchain.mjs'], ['web', 'engine', 'render', 'packages']],
  ['render staging', ['scripts/render-staging.mjs'], ['render', 'packages']],
  ['render script', ['scripts/build-render.mjs'], ['render', 'packages']],
  ['MCU', ['backend/qemu/clock.c'], ['mcu', 'packages']],
  ['board', ['backend/engine/manifests/board-mcu.json'], ['engine', 'mcu', 'packages']],
  ['MCU tooling', ['scripts/build-qemu.mjs'], ['mcu', 'packages']],
  ['source archive', ['scripts/package-qemu-source.mjs'], ['web', 'mcu', 'packages']],
  ['protocol', ['proto/pose.proto'], ['web', 'engine', 'preview']],
  ['desktop', ['desktop/src/main.cjs'], ['web', 'packages']],
  ['native CLI checks', ['scripts/__tests__/engine-cli.test.mjs'], ['web', 'engine']],
  ['Windows stamp', ['scripts/stamp-pe.mjs'], ['web', 'packages']],
  ['shared ZIP', ['scripts/package-zip.mjs'], ['web', 'packages', 'preview']],
  ['Engine ZIP cold start', ['scripts/verify-engine-package.mjs'], ['web', 'packages']],
  ['macOS runtime extraction', ['scripts/portable-dmg.mjs'], ['web', 'engine', 'packages']],
  ['desktop tests', ['desktop/test/cpu.test.cjs'], ['web']],
  ['cross-domain', ['backend/render/main.cpp', 'web/foo.ts', 'backend/engine/foo.cpp'], ['web', 'engine', 'render', 'packages', 'preview']],
  ['Web and docs', ['web/main.ts', 'backend/render/README.md'], ['web', 'preview']],
  ['Web ZIP workflow', ['.github/workflows/_build-web.yml'], ['web', 'packages', 'preview']],
  ['package native workflow', ['.github/workflows/_package-native.yml'], ['web', 'engine', 'render', 'mcu', 'packages']],
  ['pipeline', ['.github/workflows/ci.yml'], ['web', 'engine', 'render', 'mcu', 'packages']],
  ['native cache policy', ['scripts/ci/native-cache.mjs'], ['web', 'engine', 'render', 'mcu', 'packages']],
]) {
  test('CI paths · ' + label, () => assert.deepEqual(selected(classifyChanges(paths)), expected));
}

const plan = (path, event = 'pull_request', options = {}) =>
  selected(resolveJobs(classifyChanges([path]), { event, sameRepo: true, ...options }));
const all = ['web', 'engine', 'render', 'mcu', 'packages'];
test('resolve package dependencies separately from the changed scopes', () => {
  assert.deepEqual(plan('docs/design.md'), []);
  assert.deepEqual(plan('web/main.ts'), ['web', 'preview', 'comment']);
  assert.deepEqual(plan('web/main.ts', 'pull_request', { sameRepo: false }), ['web']);
  assert.deepEqual(plan('.github/workflows/_build-web.yml'),
    ['web', 'engine', 'render', 'packages', 'preview', 'comment']);
  assert.deepEqual(plan('web/main.ts', 'push'), ['web', 'preview']);
  assert.deepEqual(plan('scripts/engine-contract.mjs'), ['web', 'engine']);
  assert.deepEqual(plan('scripts/engine-examples/run.mjs'), ['web']);
  assert.deepEqual(plan('scripts/verify-engine-package.mjs'), ['web', 'engine', 'render', 'packages', 'comment']);
  assert.deepEqual(plan('backend/render/main.cpp'), ['web', 'engine', 'render', 'packages', 'comment']);
  assert.deepEqual(plan('backend/render/main.cpp', 'pull_request', { sameRepo: false }), ['render']);
  assert.deepEqual(plan('backend/qemu/can.c', 'pull_request', { sameRepo: false }), all);
  assert.deepEqual(plan('backend/qemu/can.c'), [...all, 'comment']);
  assert.deepEqual(plan('web/main.ts', 'pull_request', { packageLabel: true }),
    ['web', 'engine', 'render', 'packages', 'preview', 'comment']);
  assert.deepEqual(plan('web/main.ts', 'pull_request', { packageLabel: true, sameRepo: false }), ['web']);
  assert.deepEqual(plan('backend/render/main.cpp', 'push', { verifiedTree: true }), ['render']);
  assert.deepEqual(plan('backend/render/main.cpp', 'push'), ['web', 'engine', 'render', 'packages']);
  assert.deepEqual(plan('backend/qemu/irq.c', 'push', { verifiedTree: true }), ['engine', 'mcu']);
  assert.deepEqual(plan('README.md', 'workflow_dispatch'), all);
});

test('only a complete unexpired batch from this repository’s successful PR CI can suppress master packaging', async () => {
  const env = { GITHUB_REPOSITORY: 'org/project', GITHUB_API_URL: 'https://example.invalid', GITHUB_TOKEN: 'read' };
  const good = { conclusion: 'success', event: 'pull_request', path: '.github/workflows/ci.yml',
    head_repository: { full_name: env.GITHUB_REPOSITORY } };
  const version = '20261231-2030-123abcd';
  const makeArtifacts = platforms => {
    const list = [{ name: 'SimMaster-Web-' + version, size_in_bytes: 10 }];
    for (const rid of platforms) {
      for (const kind of ['Desktop', 'Engine']) {
        list.push({ name: 'SimMaster-' + kind + '-' + version + '-' + rid, size_in_bytes: 10 });
      }
    }
    list.push({ name: sourceArchiveName(qemuSourcePlan('linux-x64').id).slice(0, -4), size_in_bytes: 10 });
    return list;
  };
  const artifacts = makeArtifacts(['windows-x64', 'linux-x64']);
  const fullArtifacts = makeArtifacts(['windows-x64', 'linux-x64', 'macos-arm64']);
  const check = (patch, marker = {}, batch = artifacts, options = {}) => hasVerifiedPackages('tree', env, async (url, reqOptions) => {
    assert.equal(reqOptions.headers.Authorization, 'Bearer read');
    const root = env.GITHUB_API_URL + '/repos/org/project/actions/';
    if (url === root + 'artifacts?name=ci-packages-tree') {
      return Response.json({ artifacts: [{ name: 'ci-packages-tree', workflow_run: { id: 123 }, ...marker }] });
    }
    if (url === root + 'runs/123/artifacts?per_page=100') return Response.json({ artifacts: batch });
    assert.equal(url, root + 'runs/123');
    return Response.json({ ...good, ...patch });
  }, options);
  assert.equal(await check({}), true);
  assert.equal(await check({}, {}, artifacts, { includeMacos: true }), false);
  assert.equal(await check({}, {}, fullArtifacts, { includeMacos: true }), true);
  assert.equal(resolveIncludeMacos({}, []), false);
  assert.equal(resolveIncludeMacos({ INCLUDE_MACOS: 'true' }, []), true);
  assert.equal(resolveIncludeMacos({}, [{ name: 'include-macos' }]), true);
  assert.equal(await check({ path: good.path + '@refs/pull/123/merge' }), true);
  assert.equal(await check({ path: good.path + '.disabled@master' }), false);
  for (const patch of [{ conclusion: 'failure' }, { event: 'push' }, { path: 'other.yml' }, { head_repository: null }]) {
    assert.equal(await check(patch), false);
  }
  assert.equal(await check({}, { expired: true }), false);
  for (const [index, file] of artifacts.entries()) {
    assert.equal(await check({}, {}, artifacts.filter(a => a !== file)), false, 'Missing ' + file.name);
    for (const patch of [{ expired: true }, { size_in_bytes: 0 }, { name: file.name.replace(/-[a-f0-9]{8}$/, '-invalid').replace(version, 'v1.0.0') }]) {
      const batch = artifacts.with(index, { ...file, ...patch });
      assert.equal(await check({}, {}, batch), false, 'Unusable ' + file.name);
    }
  }
  assert.equal(await check({}, { name: 'ci-packages-another-tree' }), false);
  await assert.rejects(hasVerifiedPackages('tree', env, async () => new Response(null, { status: 403 })), /403/);
});

test('real git diff and CLI handle moved, deleted, multiline and non-ASCII paths without unrelated base changes', t => {
  mkdirSync('tmp/ci', { recursive: true });
  const cwd = mkdtempSync('tmp/ci/filter-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.email=ci@example.invalid', '-c', 'user.name=CI',
    '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '--', '.');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch=master');
  for (const dir of ['backend/render', 'web', 'docs']) mkdirSync(join(cwd, dir), { recursive: true });
  const beforeName = 'backend/render/中文 name.cpp';
  const afterName = process.platform === 'win32' ? 'web/中文 name.ts' : 'web/制表\t换行\nname.ts';
  writeFileSync(join(cwd, beforeName), 'moved');
  writeFileSync(join(cwd, 'backend/delete.cpp'), 'deleted');
  const before = commit();
  git('switch', '-qc', 'feature');
  renameSync(join(cwd, beforeName), join(cwd, afterName));
  rmSync(join(cwd, 'backend/delete.cpp'));
  const head = commit();
  git('switch', '-q', 'master');
  mkdirSync(join(cwd, 'backend/qemu'));
  writeFileSync(join(cwd, 'backend/qemu/can.c'), 'base only');
  const base = commit();
  const payload = { pull_request: { base: { sha: base }, head: { sha: head, repo: { full_name: 'org/ci' } }, labels: [] } };
  const paths = [beforeName, afterName, 'backend/delete.cpp'].sort();
  assert.deepEqual(changedPaths('pull_request', payload, cwd).sort(), paths);
  assert.deepEqual(changedPaths('push', { before, after: head }, cwd).sort(), paths);
  assert.deepEqual(changedPaths('push', { before: '0'.repeat(40), after: head }, cwd), [afterName]);
  assert.throws(() => changedPaths('push', { before: '--help', after: head }, cwd), /Invalid git/);
  git('merge', '--quiet', 'feature');
  const event = join(cwd, 'event.json');
  const output = join(cwd, 'ci-output');
  writeFileSync(event, JSON.stringify(payload));
  execFileSync(process.execPath, [join(import.meta.dirname, '..', 'ci-path-filter.mjs')], {
    cwd, env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'org/ci',
      GITHUB_EVENT_PATH: 'event.json', GITHUB_OUTPUT: 'ci-output' },
  });
  const values = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('=')));
  assert.match(values.version, /^[0-9a-f]{6,40}(?:-dirty)?$/);
  const { version: _version, ...rest } = values;
  assert.deepEqual(rest, {
    web: 'true', engine: 'true', render: 'true', mcu: 'false', packages: 'true', preview: 'true', comment: 'true',
    include_macos: 'false',
    tree: git('rev-parse', 'HEAD^{tree}'),
  });
});
