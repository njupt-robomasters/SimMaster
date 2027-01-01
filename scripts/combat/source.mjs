import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repo = fileURLToPath(new URL('../../', import.meta.url));
const webRequire = createRequire(join(repo, 'web/package.json'));
const { unzipSync } = webRequire('fflate');
const { build } = await import(pathToFileURL(webRequire.resolve('vite')).href);

export function newRun() {
  const root = join(repo, 'tmp', 'combat');
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, 'run-'));
}

// Keep both source trees independent. Neither checkout, its index nor node_modules is modified.
function stageSource(ref, out) {
  const hash = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], {
    cwd: repo, encoding: 'utf8',
  }).trim();
  // The registry discovers body documents relative to web/src. Resolve them in
  // the requested revision, including older trees without that registry.
  const bodies = execFileSync('git', ['ls-tree', '-rz', '--name-only', hash, '--', 'assets/robots'], {
    cwd: repo, encoding: 'utf8',
  }).split('\0').filter(name => /^assets\/robots\/[\w-]{1,64}\/robot\.json$/.test(name));
  const zip = execFileSync('git', ['archive', '--format=zip', hash, 'web/src', ...bodies], {
    cwd: repo, maxBuffer: 64 * 1024 * 1024,
  });
  for (const [name, bytes] of Object.entries(unzipSync(zip))) {
    if (name.endsWith('/')) continue;
    const path = resolve(out, name);
    if (!path.startsWith(out + sep)) throw new Error('Unexpected archive path');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  return hash;
}

export async function loadScenario(run, id, ref, entry) {
  const out = join(run, id);
  mkdirSync(out, { recursive: true });
  const hash = ref === 'worktree' ? 'worktree' : stageSource(ref, out);
  const source = join(ref === 'worktree' ? repo : out, 'web', 'src');
  // Resolve SSR externals from the same installed web toolchain in both isolated runs.
  symlinkSync(realpathSync(join(repo, 'web', 'node_modules')), join(out, 'node_modules'), 'junction');
  const file = join(out, 'entry.ts');
  writeFileSync(file, typeof entry === 'function' ? entry(source) : entry);
  await build({
    configFile: false, root: join(repo, 'web'), publicDir: false, logLevel: 'error',
    resolve: { alias: { '@': source } },
    build: {
      ssr: file, outDir: join(out, 'dist'), target: 'node22', minify: false,
      rollupOptions: { output: { entryFileNames: 'scenario.mjs' } },
    },
  });
  const mod = await import(pathToFileURL(join(out, 'dist', 'scenario.mjs')).href);
  return { hash, mod };
}

export const combatEntry = `
export { runeMotionAngleAt } from '@/sim/types';
export * from '@/sim/combat/BallisticsEngine';
export * from '@/sim/autoaim/WebSimpleAutoAim';
export * from '@/sim/physics/ArenaColliderXmlParser';
export * from '@/sim/math3d';
`;
