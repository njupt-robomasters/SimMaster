'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const desktopRoot = path.resolve(__dirname, '..');
const srcDir = path.join(desktopRoot, 'src');

function collectCjsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectCjsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.cjs')) {
      results.push(full);
    }
  }
  return results.sort();
}

const files = collectCjsFiles(srcDir);
for (const full of files) {
  const res = spawnSync(process.execPath, ['--check', full], { stdio: 'inherit' });
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

const smokeTests = ['config', 'desktop-wiring', 'shm-bridge']
  .map(name => path.join(desktopRoot, 'test', name + '.test.cjs'));
const smoke = spawnSync(process.execPath, ['--test', ...smokeTests], { stdio: 'inherit' });
if (smoke.status !== 0) {
  process.exit(smoke.status || 1);
}

console.log(`[desktop:build] Verified ${files.length} desktop source modules and tests.`);
