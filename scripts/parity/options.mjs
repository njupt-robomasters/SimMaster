import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

export const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
export const VIEWPORT = { width: 1280, height: 720 };

export function printHelp() {
  console.log(`
SimMaster Visual Parity Audit Harness

Usage:
  node scripts/visual-parity-audit.mjs [options]

Options:
  --mode <stage1|full>   Audit mode (default: stage1)
  --dist <dir>           Built web directory to serve (default: build/web)
  --out <dir>            Output directory for PNGs, report.json, and sheets/ (default: tmp/parity-diff)
  --native <dir>         Native golden reference PNG directory (default: tmp/native-ref)
  --no-stitch            Skip invoking scripts/stitch-parity-sheets.py
  --strict               Also fail on console errors, fallback views or a failed refresh
  --keep-profile         Keep a unique Chrome profile under tmp/ for debugging
  -h, --help             Show this help message
`.trim());
}

function resolveDirArg(raw, fallbackRelToRepo) {
  if (!raw) return path.join(REPO_ROOT, fallbackRelToRepo);
  const fromCwd = path.resolve(process.cwd(), raw);
  if (existsSync(fromCwd)) return fromCwd;
  const fromRepo = path.resolve(REPO_ROOT, raw);
  if (existsSync(fromRepo)) return fromRepo;
  return fromCwd;
}

export function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string', default: 'stage1' },
      dist: { type: 'string' },
      out: { type: 'string' },
      native: { type: 'string' },
      'no-stitch': { type: 'boolean' },
      strict: { type: 'boolean', default: false },
      'keep-profile': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const mode = values.mode.toLowerCase();
  if (mode !== 'stage1' && mode !== 'full') {
    throw new Error(`Invalid --mode "${mode}". Expected "stage1" or "full".`);
  }
  return {
    mode,
    distDir: resolveDirArg(values.dist, 'build/web'),
    outDir: values.out ? path.resolve(values.out) : path.join(REPO_ROOT, 'tmp/parity-diff'),
    nativeDir: resolveDirArg(values.native, 'tmp/native-ref'),
    stitch: !values['no-stitch'],
    strict: values.strict,
    keepProfile: values['keep-profile'],
    help: values.help,
  };
}
