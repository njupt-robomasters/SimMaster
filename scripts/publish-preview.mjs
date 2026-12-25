#!/usr/bin/env node
/**
 * Atomically publishes `web/dist/` into `dist-preview/web/` without interrupting the running preview server.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SRC_DIST = path.join(REPO_ROOT, 'web', 'dist');
const TARGET_DIR = path.join(REPO_ROOT, 'dist-preview', 'web');
const STAGE_DIR = path.join(REPO_ROOT, 'dist-preview', `.web-staging-${Date.now()}`);

async function copyDir(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      await copyDir(s, d);
    } else if (entry.isFile()) {
      await fs.copyFile(s, d);
    }
  }
}

async function main() {
  await copyDir(SRC_DIST, STAGE_DIR);
  // Write/overwrite target files cleanly so active server never sees missing dir on Windows
  await fs.mkdir(TARGET_DIR, { recursive: true });
  await copyDir(STAGE_DIR, TARGET_DIR);
  await fs.rm(STAGE_DIR, { recursive: true, force: true });
  console.log(`[publish-preview] Published ${SRC_DIST} -> ${TARGET_DIR} at ${new Date().toISOString()}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
