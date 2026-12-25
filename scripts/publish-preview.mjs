#!/usr/bin/env node
/**
 * Publishes `web/dist/` into the preview mirror directory (`tmp/preview/web/` by default)
 * without interrupting a running preview server.
 *
 * Usage:
 *   node scripts/publish-preview.mjs [--target <dir>] [--dir <dir>] [--src <dir>]
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let srcDir = path.join(REPO_ROOT, 'web', 'dist');
  let targetDir = path.join(REPO_ROOT, 'tmp', 'preview', 'web');
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if ((arg === '--target' || arg === '--dir') && i + 1 < argv.length) {
      targetDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--target=')) {
      targetDir = path.resolve(arg.slice('--target='.length));
    } else if (arg.startsWith('--dir=')) {
      targetDir = path.resolve(arg.slice('--dir='.length));
    } else if (arg === '--src' && i + 1 < argv.length) {
      srcDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--src=')) {
      srcDir = path.resolve(arg.slice('--src='.length));
    }
  }
  return { srcDir, targetDir, showHelp };
}

async function copyDir(src, dst, { deferRootIndex = false } = {}) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  let deferredIndex = null;

  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (deferRootIndex && entry.isFile() && entry.name.toLowerCase() === 'index.html') {
      deferredIndex = { s, d };
      continue;
    }
    if (entry.isDirectory()) {
      await copyDir(s, d);
    } else if (entry.isFile()) {
      await fs.copyFile(s, d);
    }
  }

  if (deferredIndex) {
    await fs.copyFile(deferredIndex.s, deferredIndex.d);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.showHelp) {
    console.log(
      'Usage: node scripts/publish-preview.mjs [--target <dir>] [--dir <dir>] [--src <dir>]\n' +
        `  Default source: ${path.join(REPO_ROOT, 'web', 'dist')}\n` +
        `  Default target: ${path.join(REPO_ROOT, 'tmp', 'preview', 'web')}`,
    );
    return;
  }

  if (!fsSync.existsSync(opts.srcDir)) {
    throw new Error(`Web build directory not found: ${opts.srcDir}. Run web build first.`);
  }

  const stageDir = path.join(path.dirname(opts.targetDir), `.web-staging-${Date.now()}`);
  try {
    await copyDir(opts.srcDir, stageDir);
    await fs.mkdir(opts.targetDir, { recursive: true });
    // Copy assets and chunks before index.html so active preview clients never load stale chunks
    await copyDir(stageDir, opts.targetDir, { deferRootIndex: true });
    console.log(`[publish-preview] Published ${opts.srcDir} -> ${opts.targetDir} at ${new Date().toISOString()}`);
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[publish-preview] Failed:', err.message || err);
  process.exit(1);
});
