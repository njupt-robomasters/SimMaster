#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { qemuSourcePlan, sourceArchiveName } from './build-qemu.mjs';
import { archiveStem, resolveReleaseVersionInfo } from './release-archive.mjs';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Match one path at a time. A negated glob in an any-of filter matches almost every other file.
export function classifyChanges(paths) {
  const files = paths.filter(file => file === 'THIRD-PARTY-LICENSES.md' || !/\.(?:md|mdx|rst)$/i.test(file));
  const touches = (...patterns) => files.some(file => patterns.some(pattern => pattern.test(file)));
  const pipeline = touches(
    /^\.github\/workflows\/(?:ci|release|_build-native|_package-native)\.yml$/,
    /^scripts\/(?:ci-path-filter\.mjs|ci\/native-cache\.mjs|ci\/verify-packages\.py|__tests__\/test_ci_packages\.py)$/,
  );
  const shared = pipeline || touches(/^scripts\/ci-check\.mjs$/);
  const preview = touches(
    /^(?:web|assets|proto|functions|workers)\//,
    /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|LICENSE|THIRD-PARTY-LICENSES\.md)$/,
    /^scripts\/(?:gen-proto|package-desktop|package-zip|release-archive|lib\/build-version|ci\/preview-url|assets\/(?:published-assets|robot-layers))\.mjs$/,
    /^\.github\/workflows\/(?:_build-web|_preview-web)\.yml$/,
  );
  const mcu = pipeline || touches(
    /^assets\/robots\/(?:shared\/drivers\/|[^/]+\/local\/(?!controller\.js$))/,
    /^backend\/(?:qemu|engine\/(?:mcu|openocd|manifests))\//,
    /^scripts\/(?:__tests__\/)?[^/]*(?:qemu|mcu)[^/]*\.mjs$/,
    /^scripts\/lib\/download\.mjs$/,
    /^scripts\/fixtures\/mcu-/,
  );
  const engine = shared || touches(
    /^THIRD-PARTY-LICENSES\.md$/,
    /^assets\/(?:robots|arenas)\/.*(?:\.xml|robot\.json|ecu\.json|\.elf)$/,
    /^backend\/(?!render\/|qemu\/)/,
    /^proto\//,
    /^scripts\/__tests__\/(?:engine-cli|engine-doctor|usbip)\.test\.mjs$/,
    /^scripts\/(?:build-engine|native-toolchain|portable-dmg|lib\/(?:build-version|download)|engine-(?:deps|contract|hil|lidar|startup|usb))\.mjs$/,
  );
  const render = shared || touches(
    /^backend\/(?:render|common)\//,
    /^scripts\/(?:build-render|render-staging|native-toolchain|lib\/build-version|ci\/linux-render)\.mjs$/,
  );
  const web = shared || preview || touches(
    /^desktop\//, /^SimMaster\.(?:ps1|sh)$/,
    /^scripts\/(?!(?:build-(?:engine|render|qemu)|render-staging|ci\/linux-render)\.mjs$)/,
  );
  const packages = pipeline || mcu || touches(
    /^\.github\/workflows\/_build-web\.yml$/,
    /^THIRD-PARTY-LICENSES\.md$/,
    /^desktop\/(?!test\/)/,
    /^scripts\/stamp-pe\.mjs$/,
    /^backend\//,
    /^scripts\/(?:build-engine|build-render|render-staging|native-toolchain|ci\/linux-render|package-desktop|package-engine|verify-engine-package|desktop-layout|desktop-firmware|package-zip|release-archive|engine-deps|macos-bundle|portable-dmg|lib\/(?:build-version|download)|assets\/(?:published-assets|robot-layers))\.mjs$/,
  );
  return { web, engine, render, mcu, packages, preview };
}

export function resolveJobs(scopes, { event, sameRepo, packageLabel, verifiedTree }) {
  const manual = event === 'workflow_dispatch';
  const master = event === 'push';
  const trustedPr = event === 'pull_request' && sameRepo;
  // Fork MCU changes still need the real packaged backends, but never deploy or write comments.
  const packages = manual || (trustedPr && (scopes.packages || packageLabel))
    || (event === 'pull_request' && scopes.mcu) || (master && scopes.packages && !verifiedTree);
  const mcu = manual || scopes.mcu;
  const web = packages || scopes.web;
  const engine = packages || scopes.engine || mcu;
  const render = packages || scopes.render;
  const preview = scopes.preview && (master || trustedPr);
  return {
    web, engine, render, mcu, packages, preview,
    comment: trustedPr && (preview || packages),
  };
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
export function changedPaths(event, payload, cwd = process.cwd()) {
  if (event === 'workflow_dispatch') return [];
  const pr = payload.pull_request;
  const [base, head] = event === 'pull_request' ? [pr.base.sha, pr.head.sha] : [payload.before, payload.after];
  for (const sha of [base, head]) if (!/^[\da-f]{40}$/.test(sha)) throw new Error('Invalid git revision');
  // --no-renames makes a move a deletion + addition. NUL keeps tabs, line breaks and non-ASCII intact.
  const range = event === 'pull_request' ? base + '...' + head : base + '..' + head;
  const data = /^0+$/.test(base)
    ? git(cwd, 'ls-tree', '-r', '--name-only', '-z', head)
    : git(cwd, 'diff', '--no-renames', '--name-only', '-z', range, '--');
  return data.split('\0').filter(Boolean);
}

export function resolveIncludeMacos(env = process.env, labels = []) {
  return env.INCLUDE_MACOS === 'true' || labels.some(label => label?.name === 'include-macos');
}

// GitHub squash, merge and rebase can all change the commit ID. A green PR records the
// checked-out merge tree. The marker can outlive an individual package by minutes
// or the package can be manually deleted, so check the whole set from that run.
export async function hasVerifiedPackages(tree, env = process.env, request = fetch, { includeMacos = env.INCLUDE_MACOS === 'true' } = {}) {
  const api = env.GITHUB_API_URL + '/repos/' + env.GITHUB_REPOSITORY + '/actions/';
  const get = async path => {
    const response = await request(api + path, {
      headers: { Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error('Actions API HTTP ' + response.status);
    return response.json();
  };
  const name = 'ci-packages-' + tree;
  const { artifacts } = await get('artifacts?name=' + name);
  const platforms = includeMacos ? ['windows-x64', 'linux-x64', 'macos-arm64'] : ['windows-x64', 'linux-x64'];
  for (const marker of artifacts) {
    if (marker.expired || marker.name !== name || !marker.workflow_run?.id) continue;
    const run = await get('runs/' + marker.workflow_run.id);
    // GitHub may return a bare workflow path or append @<ref>.
    if (run.event === 'pull_request' && run.conclusion === 'success' &&
        run.path?.split('@', 1)[0] === '.github/workflows/ci.yml' && run.head_repository?.full_name === env.GITHUB_REPOSITORY) {
      const batch = await get('runs/' + marker.workflow_run.id + '/artifacts?per_page=100');
      const available = new Set(batch.artifacts.filter(a => !a.expired && a.size_in_bytes > 0).map(a => a.name));
      const web = [...available].find(name => /^SimMaster-Web-\w[\w.+-]*$/.test(name));
      if (!web) continue;
      const version = web.slice('SimMaster-Web-'.length);
      const source = sourceArchiveName(qemuSourcePlan('linux-x64').id).slice(0, -4);
      const complete = available.has(source) && platforms.every(rid =>
        ['Desktop', 'Engine'].every(component => available.has(archiveStem(component, version, rid))));
      if (complete) return true;
    }
  }
  return false;
}

async function main(env) {
  const event = env.GITHUB_EVENT_NAME;
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const scopes = classifyChanges(changedPaths(event, payload));
  const tree = git(process.cwd(), 'rev-parse', 'HEAD^{tree}').trim();
  const pr = payload.pull_request;
  const includeMacos = resolveIncludeMacos(env, pr?.labels ?? []);
  let verifiedTree = false;
  if (event === 'push' && scopes.packages) {
    try {
      verifiedTree = await hasVerifiedPackages(tree, env, fetch, { includeMacos });
    } catch (error) {
      console.warn('::warning::Cannot confirm PR packages, rebuilding them. ' + error.message);
    }
  }
  const plan = resolveJobs(scopes, {
    event, verifiedTree, sameRepo: pr?.head.repo?.full_name === env.GITHUB_REPOSITORY,
    packageLabel: pr?.labels.some(label => label.name === 'package-preview'),
  });
  const pkgPath = path.join(process.cwd(), 'package.json');
  const appVersion = existsSync(pkgPath)
    ? (JSON.parse(readFileSync(pkgPath, 'utf8')).version || '0.1.0')
    : '0.1.0';
  const version = resolveReleaseVersionInfo(appVersion, {
    env,
    repoRoot: process.cwd(),
  }).releaseVersion;
  console.log({ scopes, tree, verifiedTree, includeMacos, version, plan });
  for (const [key, value] of Object.entries({ ...plan, include_macos: includeMacos, tree, version })) {
    appendFileSync(env.GITHUB_OUTPUT, key + '=' + value + '\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.env);
