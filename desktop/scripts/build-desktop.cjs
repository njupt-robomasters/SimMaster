'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const desktopRoot = path.resolve(__dirname, '..');
const srcDir = path.join(desktopRoot, 'src');
const testDir = path.join(desktopRoot, 'test');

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

const testFiles = fs
  .readdirSync(testDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.test.cjs'))
  .map((entry) => path.join(testDir, entry.name))
  .sort();

if (testFiles.length === 0) {
  console.error('[desktop:build] No desktop test files found in desktop/test/.');
  process.exit(1);
}

const testRun = spawnSync(process.execPath, ['--test', ...testFiles], { stdio: 'inherit' });
if (testRun.status !== 0) {
  process.exit(testRun.status || 1);
}

console.log(
  `[desktop:build] Verified ${files.length} desktop source modules and ${testFiles.length} test suites.`,
);
