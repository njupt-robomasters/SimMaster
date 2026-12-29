import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { delimiter, join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { prepareBenchAssembly } from '../mcu-lab.mjs';

const directory = join(import.meta.dirname, '..', '..', '.github', 'workflows');
const workflows = Object.fromEntries(readdirSync(directory).filter(f => /\.ya?ml$/.test(f)).map(name =>
  [name, readFileSync(join(directory, name), 'utf8').replaceAll('\r\n', '\n')]));
const ci = workflows['ci.yml'];
const release = workflows['release.yml'];
const native = workflows['_build-native.yml'];
const preview = workflows['_preview-web.yml'];
const web = workflows['_build-web.yml'];

test('one PR workflow, no branch push except master, independent clean v* release', () => {
  const triggeredBy = pattern => Object.keys(workflows).filter(file => pattern.test(workflows[file]));
  assert.deepEqual(triggeredBy(/^  pull_request(?:_target)?:/m), ['ci.yml']);
  assert.deepEqual(triggeredBy(/^  push:/m), ['ci.yml', 'release.yml']);
  assert.match(ci, /^  push:\n    branches: \[master\]\n  pull_request:\n    branches: \[master\]/m);
  assert.match(ci, /^  workflow_dispatch:/m);
  assert.match(release, /^  push:\n    tags:\n      - 'v\*'/m);
  assert.match(release, /\n      clean: true/);
  assert.match(release, /python3 scripts\/ci\/verify-packages.py --release/);
  assert.match(release, /sha256sum --check --strict SHA256SUMS.txt/);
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
  }
  const all = Object.values(workflows).join('\n');
  for (const command of ['node scripts/ci-check.mjs --profile web', 'node scripts/build-engine.mjs', 'node scripts/build-render.mjs']) {
    assert.equal(all.split(command).length - 1, 1, command);
  }
  assert.doesNotMatch(all, /pnpm .*@simmaster\/web (?:run )?build|dotnet (?:build|publish)/);
  for (const consumer of [native, preview, release]) {
    assert.match(consumer, /uses: actions\/download-artifact@[^\n]+\n\s+with:\n\s+name: web-build/);
    assert.match(consumer, /node scripts\/package-desktop\.mjs --require-built/);
  }
  assert.match(web, /uses: actions\/upload-artifact@[^\n]+\n\s+with:\n\s+name: web-build/);
  assert.match(native, /dotnet test .* --no-build --runtime \$env:RID --filter Category=DualMcu /);
  assert.match(native, /\$counts\.passed -lt 4 -or \$counts\.total -ne \$counts\.passed/);
  assert.match(native, /node scripts\/bench-mcu\.mjs --no-build /);
  assert.match(native, /node scripts\/package-engine\.mjs/);
  assert.match(native, /node scripts\/package-qemu-source\.mjs/);
  assert.match(native, /python scripts\/ci\/verify-packages.py/);
  assert.deepEqual([...native.matchAll(/^          - rid: (\S+)/gm)].map(m => m[1]), ['win-x64', 'linux-x64', 'osx-arm64']);
  assert.match(native, /lipo .* -verify_arch arm64/);
  assert.match(native, /node scripts\/build-render.mjs .*--test/);
  assert.equal(native.match(/node scripts\/ci\/linux-render.mjs/g)?.length, 2);
});

function embeddedScript(job) {
  const definition = ci.split('\n  ' + job + ':\n')[1].split(/\n  [a-z]+:\n/)[0];
  const body = definition.match(/^          script: \|\n((?:^            [^\n]*\n?)+)/m)?.[1];
  assert.ok(body, 'Missing GitHub script in ' + job);
  return body;
}

test('the stable CI Gate fails a selected job that was skipped, cancelled or failed', () => {
  assert.match(ci, /  gate:\n    name: CI Gate\n    needs: \[changes, web, native, preview, comment\]\n    if: always\(\)/);
  const verify = (plan, jobs) => {
    const defaults = Object.fromEntries(['web', 'engine', 'render', 'packages', 'preview', 'mcu', 'comment'].map(k => [k, 'false']));
    const needs = { changes: { result: 'success', outputs: { ...defaults, ...plan } } };
    for (const name of ['web', 'native', 'preview', 'comment']) needs[name] = { result: jobs[name] ?? 'skipped' };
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
  const plan = { web: 'true', engine: 'true', comment: 'true', preview: 'true' };
  const jobs = { web: 'success', native: 'success', preview: 'success', comment: 'success' };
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
  const context = { repo: { owner: 'org', repo: 'test' }, runId: 45, payload: { pull_request: { number: 8, head: { sha } } } };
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
  const env = { GITHUB_SERVER_URL: 'https://example.invalid', PREVIEW_URL: 'https://abcd1234.project.pages.dev', HAS_WEB: 'true', HAS_PACKAGES: 'true' };
  const run = () => runInNewContext('(async () => {\n' + embeddedScript('comment') + '\n})()', {
    context, github, process: { env },
  });
  await run();
  assert.equal(changes[0].issue_number, 8);
  assert.equal(changes[0].comment_id, undefined);
  assert.ok(changes[0].body.includes(env.PREVIEW_URL));
  assert.ok(changes[0].body.includes('.\\SimMaster.Engine.exe --allow-origin ' + env.PREVIEW_URL + '`'));
  assert.ok(changes[0].body.includes('./SimMaster.Engine --allow-origin ' + env.PREVIEW_URL + '`'));
  assert.ok(changes[0].body.includes('/org/test/actions/runs/45#artifacts'));
  comments.push({ user: { login: 'github-actions[bot]' }, id: 14, body: changes[0].body });
  await run();
  assert.equal(changes[1].comment_id, 14);
  env.PREVIEW_URL = 'https://pr-preview.project.pages.dev';
  await assert.rejects(run(), /immutable Cloudflare Pages origin/);
  env.PREVIEW_URL = '';
  await run();
  assert.match(changes[2].body, /Deployment failed/);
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
  mkdirSync(scripts);
  const cli = join(scripts, 'ci-check.mjs');
  writeFileSync(cli, readFileSync(join(import.meta.dirname, '..', 'ci-check.mjs')));
  writeFileSync(join(scripts, 'build-render.mjs'), 'console.log("renderer flags", ...process.argv.slice(2))');
  const result = execFileSync(process.execPath, [cli, 'render'], { encoding: 'utf8' });
  assert.equal(result.match(/renderer flags --configuration Release --test/g)?.length, 1);
});

test('a packaged MCU check reuses the solution output and fails closed if it is missing', async t => {
  mkdirSync('tmp/ci', { recursive: true });
  const repo = mkdtempSync(resolve('tmp/ci/bench-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const settings = { values: { 'no-build': true }, rid: 'win-x64', dotnet: join(repo, 'unused'), out: repo };
  const output = join(repo, 'build', 'backend', settings.rid, 'bin', 'SimMaster.Mcu.Bench', 'release');
  mkdirSync(output, { recursive: true });
  const file = join(output, 'SimMaster.Mcu.Bench.dll');
  await assert.rejects(prepareBenchAssembly(settings, repo), /Missing MCU bench assembly/);
  writeFileSync(file, '');
  await assert.rejects(prepareBenchAssembly(settings, repo), /Missing MCU bench assembly/);
  writeFileSync(file, 'fixture');
  assert.equal(await prepareBenchAssembly(settings, repo), file);
});
