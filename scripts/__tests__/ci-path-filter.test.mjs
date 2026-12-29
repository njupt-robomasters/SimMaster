import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedPaths, classifyChanges, hasVerifiedPackages, resolveJobs } from '../ci-path-filter.mjs';

const selected = record => Object.keys(record).filter(name => record[name]);
for (const [label, paths, expected] of [
  ['docs', ['README.md', 'web/MODULE.md', 'backend/render/a.MD', 'backend/SimMaster.Core/Boards/README.md',
    'scripts/nested/a.md', 'assets/help.md', 'docs/design/a.txt', 'desktop/test/notes.mdx'], []],
  ['unrelated', ['.gitignore', 'cad/a.py', 'refs/file.txt', 'not-web/foo.ts'], []],
  ['web', ['web/src/main.ts'], ['web', 'preview']],
  ['asset', ['assets/manifest.json'], ['web', 'preview']],
  ['hosted TURN', ['functions/api/turn.ts'], ['web', 'preview']],
  ['engine', ['backend/SimMaster.Engine/Program.cs'], ['engine', 'packages']],
  ['engine tests', ['backend/SimMaster.Engine.Tests/Smoke.cs'], ['engine']],
  ['render', ['backend/render/platform/macos.mm'], ['render', 'packages']],
  ['Pages helper', ['scripts/ci/preview-url.mjs'], ['web', 'preview']],
  ['Linux linkage gate', ['scripts/ci/linux-render.mjs'], ['render', 'packages']],
  ['render script', ['scripts/build-render.mjs'], ['render', 'packages']],
  ['MCU', ['backend/qemu-mcu/clock.c'], ['mcu', 'packages']],
  ['board', ['backend/SimMaster.Core/Boards/mcu.board.json'], ['engine', 'mcu', 'packages']],
  ['MCU tooling', ['scripts/build-qemu.mjs'], ['mcu', 'packages']],
  ['protocol', ['proto/pose.proto'], ['web', 'engine', 'preview']],
  ['desktop', ['desktop/src/main.cjs'], ['web', 'packages']],
  ['Engine ZIP cold start', ['scripts/verify-engine-package.mjs'], ['web', 'packages']],
  ['macOS runtime extraction', ['scripts/portable-dmg.mjs'], ['web', 'engine', 'packages']],
  ['desktop tests', ['desktop/test/cpu.test.cjs'], ['web']],
  ['cross-domain', ['backend/render/main.cpp', 'web/foo.ts', 'backend/Foo.cs'], ['web', 'engine', 'render', 'packages', 'preview']],
  ['Web and docs', ['web/main.ts', 'backend/render/README.md'], ['web', 'preview']],
  ['pipeline', ['.github/workflows/ci.yml'], ['web', 'engine', 'render', 'mcu', 'packages']],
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
  assert.deepEqual(plan('web/main.ts', 'push'), ['web', 'preview']);
  assert.deepEqual(plan('backend/SimMaster.Engine.Tests/Rpc.cs'), ['engine']);
  assert.deepEqual(plan('scripts/verify-engine-package.mjs'), ['web', 'engine', 'render', 'packages', 'comment']);
  assert.deepEqual(plan('backend/render/main.cpp'), ['web', 'engine', 'render', 'packages', 'comment']);
  assert.deepEqual(plan('backend/render/main.cpp', 'pull_request', { sameRepo: false }), ['render']);
  assert.deepEqual(plan('backend/qemu-mcu/can.c', 'pull_request', { sameRepo: false }), all);
  assert.deepEqual(plan('backend/qemu-mcu/can.c'), [...all, 'comment']);
  assert.deepEqual(plan('web/main.ts', 'pull_request', { packageLabel: true }),
    ['web', 'engine', 'render', 'packages', 'preview', 'comment']);
  assert.deepEqual(plan('web/main.ts', 'pull_request', { packageLabel: true, sameRepo: false }), ['web']);
  assert.deepEqual(plan('backend/render/main.cpp', 'push', { verifiedTree: true }), ['render']);
  assert.deepEqual(plan('backend/render/main.cpp', 'push'), ['web', 'engine', 'render', 'packages']);
  assert.deepEqual(plan('backend/qemu-mcu/irq.c', 'push', { verifiedTree: true }), ['engine', 'mcu']);
  assert.deepEqual(plan('README.md', 'workflow_dispatch'), all);
});

test('only an unexpired package marker from this repository’s successful PR CI can suppress master packaging', async () => {
  const env = { GITHUB_REPOSITORY: 'org/project', GITHUB_API_URL: 'https://example.invalid', GITHUB_TOKEN: 'read' };
  const good = { conclusion: 'success', event: 'pull_request', path: '.github/workflows/ci.yml',
    head_repository: { full_name: env.GITHUB_REPOSITORY } };
  const check = (patch, marker = {}) => hasVerifiedPackages('tree', env, async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer read');
    const root = env.GITHUB_API_URL + '/repos/org/project/actions/';
    if (url === root + 'artifacts?name=ci-packages-tree') {
      return Response.json({ artifacts: [{ name: 'ci-packages-tree', workflow_run: { id: 123 }, ...marker }] });
    }
    assert.equal(url, root + 'runs/123');
    return Response.json({ ...good, ...patch });
  });
  assert.equal(await check({}), true);
  assert.equal(await check({ path: good.path + '@refs/pull/123/merge' }), true);
  assert.equal(await check({ path: good.path + '.disabled@master' }), false);
  for (const patch of [{ conclusion: 'failure' }, { event: 'push' }, { path: 'other.yml' }, { head_repository: null }]) {
    assert.equal(await check(patch), false);
  }
  assert.equal(await check({}, { expired: true }), false);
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
  writeFileSync(join(cwd, 'backend/delete.cs'), 'deleted');
  const before = commit();
  git('switch', '-qc', 'feature');
  renameSync(join(cwd, beforeName), join(cwd, afterName));
  rmSync(join(cwd, 'backend/delete.cs'));
  const head = commit();
  git('switch', '-q', 'master');
  mkdirSync(join(cwd, 'backend/qemu-mcu'));
  writeFileSync(join(cwd, 'backend/qemu-mcu/can.c'), 'base only');
  const base = commit();
  const payload = { pull_request: { base: { sha: base }, head: { sha: head, repo: { full_name: 'org/ci' } }, labels: [] } };
  const paths = [beforeName, afterName, 'backend/delete.cs'].sort();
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
  assert.deepEqual(values, {
    web: 'true', engine: 'true', render: 'true', mcu: 'false', packages: 'true', preview: 'true', comment: 'true',
    tree: git('rev-parse', 'HEAD^{tree}'),
  });
});
