import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { delimiter, join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

const directory = join(import.meta.dirname, '..', '..', '.github', 'workflows');
const workflows = Object.fromEntries(readdirSync(directory).filter(f => /\.ya?ml$/.test(f)).map(name =>
  [name, readFileSync(join(directory, name), 'utf8').replaceAll('\r\n', '\n')]));
const ci = workflows['ci.yml'];
const release = workflows['release.yml'];
const native = workflows['_build-native.yml'];
const pack = workflows['_package-native.yml'];
const preview = workflows['_preview-web.yml'];
const web = workflows['_build-web.yml'];

test('one PR workflow, no branch push except master, independent clean v* release', () => {
  const triggeredBy = pattern => Object.keys(workflows).filter(file => pattern.test(workflows[file]));
  assert.deepEqual(triggeredBy(/^  pull_request(?:_target)?:/m), ['ci.yml']);
  assert.deepEqual(triggeredBy(/^  push:/m), ['ci.yml', 'release.yml']);
  assert.match(ci, /^  push:\n    branches: \[master\]\n  pull_request:\n    branches: \[master, 'refactor\/\*\*'\]$/m);
  assert.match(ci, /^  workflow_dispatch:/m);
  assert.match(release, /^  push:\n    tags:\n      - 'v\*'/m);
  assert.match(release, /\n      clean: true/);
  assert.match(release, /include_macos: \$\{\{ vars\.INCLUDE_MACOS == 'true' \}\}/);
  assert.match(release, /python3 scripts\/ci\/verify-packages.py --release "\$GITHUB_REF_NAME" --exclude macos-arm64/);
  assert.match(ci, /include_macos: \$\{\{ needs\.changes\.outputs\.include_macos == 'true' \}\}/);
  // Sparse checkout in changes job must include backend/qemu + backend/engine/manifests for qemuSourcePlan
  assert.match(ci, /sparse-checkout: \|\n\s+scripts\n\s+backend\/qemu\n\s+backend\/engine\/manifests/);
  // Web and native build in parallel (native does not depend on web); package depends on both
  assert.match(ci, /  native:\n    needs: changes/);
  assert.match(ci, /  package:\n    needs: \[changes, web, native\]/);
  assert.doesNotMatch(release, /  native:\n    needs: web/);
  assert.match(release, /  package:\n    needs: \[web, native\]/);
  assert.match(release, /sparse-checkout: \|\n\s+functions\n\s+workers\/stats/);
  // Tiered Web Vitest: PR runs --core, master push / release runs full suite
  assert.match(ci, /full_tests: \$\{\{ github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch' \}\}/);
  assert.match(release, /full_tests: true/);
  assert.match(web, /node scripts\/ci-check\.mjs --only web-test --core/);
  assert.match(web, /node scripts\/ci-check\.mjs --only web-test\n/);
  // Decoupled .npmrc: workflows do not override electron_mirror
  assert.doesNotMatch(pack, /electron_mirror/);
  assert.match(release, /sha256sum --check --strict SHA256SUMS.txt/);
  assert.match(preview, /CF_BRANCH: \$\{\{ github\.event_name == 'pull_request' && 'pr-preview' \|\| 'canary' \}\}/);
  assert.match(preview, /CF_PAGES_CANARY_URL: \$\{\{ vars\.CF_PAGES_CANARY_URL \|\| '' \}\}/);
  for (const content of Object.values(workflows)) {
    assert.doesNotMatch(content, /dorny\/paths-filter/);
    for (const [, target] of content.matchAll(/uses: \.\/\.github\/workflows\/(\S+)/g)) {
      assert.ok(workflows[target], 'Missing reusable workflow ' + target);
    }
  }
});

test('Web, Engine and render each have one build site, and all consumers reuse checked outputs', () => {
  for (const caller of [ci, release]) {
    assert.equal(caller.match(/uses: .*\/_build-web.yml/g)?.length, 1);
    assert.equal(caller.match(/uses: .*\/_build-native.yml/g)?.length, 1);
    assert.equal(caller.match(/uses: .*\/_package-native.yml/g)?.length, 1);
  }
  const all = Object.values(workflows).join('\n');
  for (const command of ['node scripts/ci-check.mjs --only web-tsc,web-build', 'node scripts/build-engine.mjs', 'node scripts/build-render.mjs']) {
    assert.equal(all.split(command).length - 1, 1, command);
  }
  assert.doesNotMatch(all, /pnpm .*@simmaster\/web (?:run )?build/);
  for (const consumer of [pack, preview]) {
    assert.match(consumer, /uses: actions\/download-artifact@[^\n]+\n\s+with:\n\s+name: web-build/);
    assert.match(consumer, /node scripts\/package-desktop\.mjs --require-built/);
  }
  assert.match(web, /uses: actions\/upload-artifact@[^\n]+\n\s+with:\n\s+name: web-build/);
  assert.match(native, /node scripts\/build-engine.mjs .*--test/);
  assert.match(native, /SIMMASTER_BUILD_VERSION: \$\{\{ inputs\.version \}\}/);
  assert.match(native, /build\/\$RID\/openocd_proxy/);
  assert.match(native, /uses: actions\/upload-artifact@[^\n]+\n\s+with:\n\s+name: native-built-\$\{\{ matrix\.rid \}\}/);
  assert.match(native, /sccache-action/);
  assert.doesNotMatch(native, /shell: pwsh/);
  for (const workflow of [web, native, pack]) {
    for (const step of workflow.split('\n      - ').slice(1)) {
      if (step.includes('\n        run:')) assert.match(step, /timeout-minutes: \d+/, step.split('\n')[0]);
    }
  }
  assert.match(pack, /node scripts\/package-engine\.mjs/);
  assert.match(pack, /node scripts\/package-qemu-source\.mjs/);
  assert.match(pack, /build\/\$RID\/qemu\/NOTICE/);
  assert.match(pack, /scripts\/ci\/verify-packages.py/);
  for (const wf of [native, pack]) {
    assert.match(wf, /include_macos:\n        type: boolean\n        default: false/);
    const matrixMatch = wf.match(/matrix: \$\{\{ fromJSON\(inputs\.include_macos && '([^']+)' \|\| '([^']+)'\) \}\}/);
    assert.ok(matrixMatch, 'Expected opt-in macOS fromJSON matrix expression');
    const fullMatrix = JSON.parse(matrixMatch[1]).include;
    const defaultMatrix = JSON.parse(matrixMatch[2]).include;
    assert.deepEqual(fullMatrix.map(entry => entry.rid), ['windows-x64', 'linux-x64', 'macos-arm64']);
    assert.deepEqual(defaultMatrix.map(entry => entry.rid), ['windows-x64', 'linux-x64']);
  }
  assert.match(native, /lipo .* -verify_arch arm64/);
  assert.match(native, /node scripts\/build-render.mjs .*--test/);
  assert.equal(native.match(/node scripts\/ci\/linux-render.mjs/g)?.length, 1);
});

test('native caches roll compiler objects forward but reuse only verified target outputs outside releases', () => {
  const steps = native.split('\n      - ').slice(1);
  const cached = steps.filter(step => /uses: (?:actions\/cache|mozilla-actions\/sccache-action)/.test(step));
  for (const step of cached) assert.match(step, /if: .*?!inputs\.clean/, step.split('\n')[0]);
  assert.match(native, /SIMMASTER_CLEAN_BUILD: \$\{\{ inputs\.clean \}\}/);
  assert.match(native, /CCACHE_DISABLE=1/);
  assert.match(native, /SCCACHE_GHA_ENABLED: \$\{\{ !inputs\.clean \}\}/);
  const compiler = cached.find(step => step.includes('env.CCACHE_DIR'));
  assert.match(compiler, /key: .*outputs\.ccache .*github\.sha .*github\.run_id .*github\.run_attempt /);
  assert.match(compiler, /restore-keys: .*outputs\.ccache .*-/);
  assert.doesNotMatch(native, /~\/.cache\/ccache/);
  assert.equal(native.match(/sudo apt-get update/g)?.length, 1);
  assert.equal(native.match(/sudo apt-get install/g)?.length, 1);
  for (const target of ['render', 'engine', 'qemu']) {
    const scoped = cached.filter(step => step.includes('path: build/${{ matrix.rid }}/native-cache/' + target));
    assert.equal(scoped.length, 2, target);
    assert.match(scoped[0], /uses: actions\/cache\/restore@/);
    assert.ok(scoped[0].includes('restore-keys: ${{ steps.keys.outputs.' + target + ' }}-'));
    assert.match(scoped[1], /uses: actions\/cache\/save@/);
    assert.ok(scoped[1].includes('steps.plan.outputs.' + target + " == 'true'"));
    assert.ok(scoped[1].includes('steps.' + target + '_cache.outputs.cache-primary-key'));
  }
  const attach = steps.find(step => step.includes('native-cache.mjs --attach'));
  assert.match(attach, /engine-contract\.mjs/);
  assert.match(attach, /engine-hil\.mjs/);
  assert.match(attach, /CTestTestfile\.cmake[\s\S]*--no-tests=error/);
  assert.match(native, /ctest .*\^render_.*--no-tests=error/);
});

test('Actions upload one ZIP per public artifact and identify the same build throughout', () => {
  const uploads = content => content.split('\n      - ').filter(step =>
    step.includes('actions/upload-artifact@') && step.includes('name: SimMaster-'));
  const packSteps = uploads(pack);
  assert.equal(packSteps.length, 3);
  for (const component of ['Desktop', 'Engine']) {
    const name = 'SimMaster-' + component + '-${{ inputs.version }}-${{ matrix.rid }}';
    const step = packSteps.find(s => s.includes('name: ' + name));
    assert.ok(step?.includes('release/dist/' + name + '.zip'), name);
  }
  const sourceName = 'SimMaster-QEMU-Source-${{ steps.source.outputs.hash8 }}';
  const source = packSteps.find(step => step.includes('name: ' + sourceName));
  assert.ok(source?.includes('release/dist/' + sourceName + '.zip'));
  assert.ok(source.includes("matrix.rid == 'linux-x64'"));
  assert.ok(release.includes('gh release upload qemu-sources'));
  assert.ok(release.includes('release/sources/'));
  const staticName = 'SimMaster-Web-${{ steps.stamp.outputs.version }}';
  const webSteps = uploads(web);
  assert.equal(webSteps.length, 1);
  assert.ok(webSteps[0].includes('name: ' + staticName));
  assert.ok(webSteps[0].includes('release/dist/' + staticName + '.zip'));
  assert.ok(webSteps[0].includes('if: inputs.packages'));
  for (const step of [...webSteps, ...packSteps]) {
    assert.equal(step.match(/\.zip/g)?.length, 1);
    for (const line of ['release/dist/SHA256SUMS.txt', 'if-no-files-found: error',
      'compression-level: 0', 'retention-days: ${{ inputs.retention_days }}']) assert.ok(step.includes(line), line);
  }
  assert.match(ci, /name: ci-packages-.*\n\s+path: checked-tree.txt\n\s+retention-days: 3/);
  assert.match(ci, /HAS_PACKAGES: .*packages == 'true' && needs.package.result == 'success'/);
  assert.ok(ci.includes('BUILD_VERSION: ${{ needs.web.outputs.version || needs.changes.outputs.version }}'));
  assert.ok(preview.includes('COMMIT_SHA: ${{ github.sha }}'));
  assert.ok(preview.includes('release/unpacked/SimMaster-Web-$VERSION'));
  assert.ok(release.includes('pattern: SimMaster-*'));
  assert.ok(release.includes('name: SimMaster-Web-${{ github.ref_name }}'));
  assert.ok(release.includes('release/dist/SimMaster-Web-${GITHUB_REF_NAME}.zip'));
  assert.ok(release.includes('sha256sum --check --strict --ignore-missing SHA256SUMS.txt'));
});

function embeddedScript(job) {
  const definition = ci.split('\n  ' + job + ':\n')[1].split(/\n  [a-z]+:\n/)[0];
  const body = definition.match(/^          script: \|\n((?:^            [^\n]*\n?)+)/m)?.[1];
  assert.ok(body, 'Missing GitHub script in ' + job);
  return body;
}

test('the stable CI Gate fails a selected job that was skipped, cancelled or failed', () => {
  assert.match(ci, /  gate:\n    name: CI Gate\n    needs: \[changes, web, native, package, preview, comment\]\n    if: always\(\)/);
  const verify = (plan, jobs) => {
    const defaults = Object.fromEntries(['web', 'engine', 'render', 'packages', 'preview', 'mcu', 'comment'].map(k => [k, 'false']));
    const needs = { changes: { result: 'success', outputs: { ...defaults, ...plan } } };
    for (const name of ['web', 'native', 'package', 'preview', 'comment']) needs[name] = { result: jobs[name] ?? 'skipped' };
    if (jobs.changes) needs.changes.result = jobs.changes;
    const errors = [];
    runInNewContext(embeddedScript('gate'), {
      process: { env: { RESULTS: JSON.stringify(needs) } }, core: { setFailed: message => errors.push(message) },
    });
    return errors;
  };
  assert.deepEqual(verify({}, {}), []);
  assert.equal(verify({ web: undefined }, {}).length, 1);
  assert.deepEqual(verify({ render: 'true' }, { native: 'success' }), []);
  assert.equal(verify({}, { changes: 'failure' }).length, 1);
  const plan = { web: 'true', engine: 'true', packages: 'true', comment: 'true', preview: 'true' };
  const jobs = { web: 'success', native: 'success', package: 'success', preview: 'success', comment: 'success' };
  assert.deepEqual(verify(plan, jobs), []);
  for (const key of Object.keys(jobs)) for (const result of ['skipped', 'cancelled', 'failure']) {
    assert.equal(verify(plan, { ...jobs, [key]: result }).length, 1, key + ' ' + result);
  }
});

test('the PR preview updates only its own bot comment and ignores a superseded revision', async () => {
  const sha = 'abc123456';
  const marker = '<!-- simmaster-pr-preview -->';
  const changes = [];
  const comments = [{ user: { login: 'reviewer' }, id: 12, body: marker }];
  const context = { sha: '123456789', repo: { owner: 'org', repo: 'test' }, runId: 45, payload: { pull_request: { number: 8, head: { sha } } } };
  const github = {
    paginate: async () => comments,
    rest: {
      pulls: { get: async () => ({ data: { head: { sha } } }) },
      issues: {
        createComment: async entry => changes.push(entry),
        updateComment: async entry => changes.push(entry),
      },
    },
  };
  const env = { BUILD_VERSION: '20261231-2020-1234567', GITHUB_SERVER_URL: 'https://example.invalid', PREVIEW_URL: 'https://abcd1234.project.pages.dev', HAS_WEB: 'true', HAS_PACKAGES: 'true' };
  const run = () => runInNewContext('(async () => {\n' + embeddedScript('comment') + '\n})()', {
    context, github, process: { env },
  });
  await run();
  assert.equal(changes[0].issue_number, 8);
  assert.equal(changes[0].comment_id, undefined);
  assert.ok(changes[0].body.includes(env.PREVIEW_URL));
  assert.ok(changes[0].body.includes('SimMaster-Engine-' + env.BUILD_VERSION + '-<rid>.zip'));
  assert.ok(!changes[0].body.includes(sha.slice(0, 7)));
  assert.doesNotMatch(changes[0].body, /--allow-origin/);
  assert.ok(changes[0].body.includes('/org/test/actions/runs/45#artifacts'));
  comments.push({ user: { login: 'github-actions[bot]' }, id: 14, body: changes[0].body });
  env.HAS_PACKAGES = 'false';
  await run();
  assert.equal(changes[1].comment_id, 14);
  assert.doesNotMatch(changes[1].body, /Engine|#artifacts/);
  env.PREVIEW_URL = 'https://pr-preview.project.pages.dev';
  await assert.rejects(run(), /immutable Cloudflare Pages origin/);
  env.PREVIEW_URL = '';
  env.BUILD_VERSION = '';
  await run();
  assert.match(changes[2].body, /Deployment failed/);
  assert.ok(changes[2].body.includes(context.sha.slice(0, 7)));
  assert.doesNotMatch(changes[2].body, /--allow-origin/);
  context.payload.pull_request.head.sha = 'stale';
  await run();
  assert.equal(changes.length, 3);
});

test('the real CI command runs the type checker once and retains it for a standalone build', t => {
  mkdirSync('tmp/ci', { recursive: true });
  const cwd = mkdtempSync(resolve('tmp/ci/command-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const win = process.platform === 'win32';
  writeFileSync(join(cwd, win ? 'pnpm.cmd' : 'pnpm'), win ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
  env.PATH = cwd + delimiter + process.env.PATH;
  const run = steps => execFileSync(process.execPath, [join(import.meta.dirname, '..', 'ci-check.mjs'), '--only', steps], {
    env, encoding: 'utf8',
  });
  const normal = run('web-tsc,web-build');
  assert.equal(normal.match(/exec tsc --noEmit/g)?.length, 1);
  assert.match(normal, /@simmaster\/web build:fast/);
  assert.match(run('web-build'), /@simmaster\/web build\r?\n/);
});

test('local render verification also runs the native CTest suite in one build', t => {
  mkdirSync('tmp/ci', { recursive: true });
  const root = mkdtempSync(resolve('tmp/ci/render-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = join(root, 'scripts');
  mkdirSync(join(scripts, 'lib'), { recursive: true });
  const cli = join(scripts, 'ci-check.mjs');
  writeFileSync(cli, readFileSync(join(import.meta.dirname, '..', 'ci-check.mjs')));
  writeFileSync(join(scripts, 'lib', 'cli.mjs'), readFileSync(join(import.meta.dirname, '..', 'lib', 'cli.mjs')));
  writeFileSync(join(scripts, 'build-render.mjs'), 'console.log("renderer flags", ...process.argv.slice(2))');
  const result = execFileSync(process.execPath, [cli, 'render'], { encoding: 'utf8' });
  assert.equal(result.match(/renderer flags --configuration Release --test/g)?.length, 1);
});
