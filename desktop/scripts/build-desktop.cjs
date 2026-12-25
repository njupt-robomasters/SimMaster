'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const desktopRoot = path.resolve(__dirname, '..');
const srcDir = path.join(desktopRoot, 'src');

const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.cjs'));
for (const file of files) {
  const full = path.join(srcDir, file);
  const res = spawnSync(process.execPath, ['--check', full], { stdio: 'inherit' });
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

const testFile = path.join(desktopRoot, 'test', 'shm-bridge.test.cjs');
if (fs.existsSync(testFile)) {
  const res = spawnSync(process.execPath, [testFile], { stdio: 'inherit' });
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

console.log(`[desktop:build] Verified ${files.length} desktop source modules and tests.`);
