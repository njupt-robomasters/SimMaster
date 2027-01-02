import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { packageWebRelease } from '../package-desktop.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

async function writeFixtureFiles(rootDir, fileMap) {
  for (const [rel, content] of Object.entries(fileMap)) {
    const full = path.join(rootDir, ...rel.split('/'));
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content, 'utf8');
  }
}

test('OpenOCD scripts include native adapters, target definitions and their Tcl dependencies', () => {
  const root = path.join(REPO_ROOT, 'backend', 'engine', 'openocd', 'scripts');
  const scripts = new Set(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(f => f.isFile()).map(f => path.relative(root, path.join(f.parentPath, f.name)).split(path.sep).join('/')));
  for (const adapter of ['simmaster', 'stlink', 'jlink', 'cmsis-dap']) {
    assert.ok(scripts.has('interface/' + adapter + '.cfg'), adapter);
  }
  // Replacing the script tree with a newer upstream snapshot can drop support
  // for the ST-Link transport names in distribution builds of OpenOCD 0.12.
  const stlink = fs.readFileSync(path.join(root, 'interface', 'stlink.cfg'), 'utf8');
  assert.ok(stlink.includes('dapdirect_swd') && stlink.includes('transport list'));
  for (const chip of ['stm32f4x', 'stm32h7x']) {
    const contents = fs.readFileSync(path.join(root, 'target', chip + '.cfg'), 'utf8');
    assert.match(contents, /target create/);
    assert.match(contents, /flash bank/);
  }
  assert.ok(scripts.has('COPYING'));
  for (const file of scripts) {
    const contents = fs.readFileSync(path.join(root, file), 'utf8');
    for (const match of contents.matchAll(/^\s*source\s+\[find\s+([\w./-]+)\]/gm)) {
      assert.ok(scripts.has(match[1]), file + ' requires ' + match[1]);
    }
  }
});

test('desktop icons ship a dedicated RGBA design at every Windows and Linux size', () => {
  const resources = path.join(REPO_ROOT, 'desktop', 'resources');
  const favicon = fs.readFileSync(path.join(REPO_ROOT, 'web', 'src', 'assets', 'images', 'brand', 'app-icon.png'));
  const ico = fs.readFileSync(path.join(resources, 'icon.ico'));
  const sizes = [16, 32, 48, 64, 128, 256];
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), sizes.length);

  function checkPng(bytes, size) {
    assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
    assert.equal(bytes[25], 6, 'PNG must include an alpha channel for rounded corners');
    assert.ok(!bytes.equals(favicon), 'desktop backgrounds must be independent of the black favicon');
  }

  for (const [index, size] of sizes.entries()) {
    const entry = 6 + index * 16;
    const length = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert.equal(ico[entry] || 256, size);
    assert.equal(ico[entry + 1] || 256, size);
    checkPng(ico.subarray(offset, offset + length), size);
  }
  checkPng(fs.readFileSync(path.join(resources, 'icon.png')), 512);
});

test('Pages always deploys both functions and updates the stats Worker only on stable releases', () => {
  const release = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.doesNotMatch(release, /vite_enable_cf_turn/i);
  assert.ok(!release.includes('mv functions/api/turn-credentials.ts'));
  const pages = release.split('\n  deploy-cloudflare-pages:')[1];
  const checkouts = pages.split('\n      - ').filter(step => step.includes('actions/checkout@'));
  assert.equal(checkouts.length, 1);
  assert.ok(!checkouts[0].includes('if:'));
  const steps = pages.split('\n      - ');
  const worker = steps.findIndex(step => step.includes('npx --yes wrangler@4 deploy --config workers/stats/wrangler.toml'));
  assert.ok(worker > 0 && worker < steps.findIndex(step => step.includes('Deploy web bundle to Cloudflare Pages')));
  assert.ok(steps[worker].includes("if: ${{ !contains(github.ref_name, '-') }}"));
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
    assert.ok(steps[worker].includes('secrets.' + name));
  }
  assert.ok(pages.includes('wrangler@3 pages deploy build/pages-deploy'));
});

test('packageWebRelease bundles repo-root LICENSE and THIRD-PARTY-LICENSES.md alongside index.html and _headers', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-legal-'));
  try {
    const webSource = path.join(tmpRoot, 'web-src');
    const releaseDir = path.join(tmpRoot, 'release');
    await writeFixtureFiles(webSource, {
      'index.html': '<!doctype html><html><body>SimMaster</body></html>',
      '_headers': '/*\n  Cache-Control: no-cache\n',
    });

    const archive = await packageWebRelease(
      {
        webSource,
        webHeadersFile: path.join(webSource, '_headers'),
        sharedAssets: null,
        licenseFile: path.join(REPO_ROOT, 'LICENSE'),
        thirdPartyFile: path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md'),
      },
      { releaseDir, skipZip: true, webOnly: true },
      'v0.0.0-test',
    );

    const unpackedWeb = path.join(releaseDir, 'unpacked', 'SimMaster-Web-v0.0.0-test');
    assert.equal(archive, null);
    assert.equal(fs.existsSync(path.join(releaseDir, 'dist', 'SimMaster-Web-v0.0.0-test.zip')), false);
    assert.equal(fs.existsSync(path.join(unpackedWeb, 'index.html')), true);
    assert.equal(fs.existsSync(path.join(unpackedWeb, '_headers')), true);
    assert.equal(fs.existsSync(path.join(unpackedWeb, 'LICENSE')), true);
    assert.equal(fs.existsSync(path.join(unpackedWeb, 'THIRD-PARTY-LICENSES.md')), true);
    assert.match(await fsp.readFile(path.join(unpackedWeb, 'LICENSE'), 'utf8'), /MIT License/);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('repo-root LICENSE and THIRD-PARTY-LICENSES.md exist and package-desktop.mjs preserves ZIP format with zero external sibling lookup', async () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'LICENSE')), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md')), true);
  const thirdParty = await fsp.readFile(path.join(REPO_ROOT, 'THIRD-PARTY-LICENSES.md'), 'utf8');
  assert.doesNotMatch(thirdParty, /Avalonia|NLayer/);
  assert.match(thirdParty, /Electron/);
  assert.match(thirdParty, /Three\.js/);
  assert.match(thirdParty, /meshoptimizer/);
  assert.match(thirdParty, /libwebp/);
  assert.match(thirdParty, /MuJoCo/);
  assert.match(thirdParty, /libjpeg-turbo/);
  assert.match(thirdParty, /CC BY-NC-SA 4\.0/);

  const src = await fsp.readFile(path.join(REPO_ROOT, 'scripts', 'release-archive.mjs'), 'utf8');
  assert.match(src, /await writePackageZip/);
  assert.doesNotMatch(src, /resolvePythonCommand|zipfile/);
  assert.doesNotMatch(src, /nativeRenderAssets/);
  assert.doesNotMatch(src, /Launch-SimMaster\.cmd['"],\s*'@echo off/);
  assert.doesNotMatch(src, /REF_SIMMASTER_ROOT/);
  assert.doesNotMatch(src, /tryRunElectronBuilder/);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'desktop', 'electron-builder.yml')), false);
});
