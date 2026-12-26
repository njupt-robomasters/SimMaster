import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { formatGitBuildVersion } from './src/version';

function runGit(cwd: string, args: string[]): string | null {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout ?? '';
}

function readFallbackPackageVersion(): string {
  for (const pkgPath of [
    path.resolve(__dirname, 'package.json'),
    path.resolve(__dirname, '..', 'package.json'),
  ]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next package.json candidate
    }
  }
  return '0.13.0';
}

function resolveGitBuildVersion(): string {
  const repoRoot = path.resolve(__dirname, '..');
  const ciTag =
    process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME?.trim()
      ? process.env.GITHUB_REF_NAME.trim()
      : null;
  const exactTag = ciTag || runGit(repoRoot, ['describe', '--tags', '--exact-match'])?.trim() || null;
  const shortCommit = exactTag ? null : runGit(repoRoot, ['rev-parse', '--short', 'HEAD'])?.trim() || null;
  const hasGitCommit = Boolean(exactTag || shortCommit);
  const porcelain = hasGitCommit ? runGit(repoRoot, ['status', '--porcelain', '--', ':(exclude)agents/']) : null;
  const dirty = Boolean(porcelain && porcelain.trim().length > 0);
  const fallbackPackageVersion = readFallbackPackageVersion();

  return formatGitBuildVersion({
    exactTag,
    shortCommit,
    dirty,
    fallbackPackageVersion,
  });
}

function resolveBuildDate(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function resolveBuildId(buildVersion: string): string {
  return `${buildVersion}#${Date.now().toString(36)}`;
}

const APP_BUILD_VERSION = resolveGitBuildVersion();
const APP_BUILD_DATE = resolveBuildDate();
const APP_BUILD_ID = resolveBuildId(APP_BUILD_VERSION);

function copyCloudflareHeadersPlugin(): Plugin {
  let resolvedOutDir = path.resolve(__dirname, '../build/web');
  return {
    name: 'simmaster-copy-cf-headers',
    apply: 'build',
    configResolved(config) {
      resolvedOutDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const src = path.resolve(__dirname, '_headers');
      if (!fs.existsSync(src)) {
        throw new Error(`Missing Cloudflare Pages headers file: ${src}`);
      }
      fs.mkdirSync(resolvedOutDir, { recursive: true });
      fs.copyFileSync(src, path.join(resolvedOutDir, '_headers'));
      // Record stamped build version beside build/web (without polluting publish root) so
      // package-desktop.mjs detects stale or pre-commit `-dirty` web builds automatically.
      const stampPath = path.resolve(resolvedOutDir, '..', 'web-build-version.txt');
      fs.writeFileSync(stampPath, `${APP_BUILD_VERSION}\n`, 'utf8');
    },
  };
}

export default defineConfig({
  base: './',
  define: {
    __SIMMASTER_BUILD_VERSION__: JSON.stringify(APP_BUILD_VERSION),
    __SIMMASTER_BUILD_DATE__: JSON.stringify(APP_BUILD_DATE),
    __SIMMASTER_BUILD_ID__: JSON.stringify(APP_BUILD_ID),
  },
  plugins: [react(), tailwindcss(), copyCloudflareHeadersPlugin()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  publicDir: false,
  build: {
    outDir: '../build/web',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 2500,
    rollupOptions: {
      treeshake: {
        moduleSideEffects(id) {
          const normalized = id.replace(/\\/g, '/');
          if (normalized.endsWith('.css')) return true;
          // Pure render / UI barrel modules have no intentional import-time side effects;
          // allow Rollup to drop unused barrel re-exports (e.g. CoordinateTransform -> three)
          // when entry modules only import RenderBackendRegistry from '@/render'.
          if (
            normalized.includes('/src/render/') ||
            normalized.includes('/src/ui/arena/') ||
            normalized.includes('/src/ui/mobile/') ||
            normalized.includes('/src/ui/hud/')
          ) {
            return false;
          }
          return true;
        },
      },
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          const normalized = id.replace(/\\/g, '/');
          if (
            normalized.includes('/node_modules/react/') ||
            normalized.includes('/node_modules/react-dom/') ||
            normalized.includes('/node_modules/scheduler/') ||
            normalized.includes('/node_modules/zustand/') ||
            normalized.includes('/node_modules/use-sync-external-store/')
          ) {
            return 'react';
          }
          if (
            normalized.includes('/node_modules/three/build/three.webgpu') ||
            normalized.includes('/node_modules/three/build/three.tsl') ||
            normalized.includes('/node_modules/three/examples/jsm/tsl/')
          ) {
            return undefined;
          }
          if (normalized.includes('/node_modules/three/')) {
            return 'three';
          }
          if (
            normalized.includes('/node_modules/protobufjs/') ||
            normalized.includes('/node_modules/@protobufjs/')
          ) {
            return 'net';
          }
          if (normalized.includes('/node_modules/lucide-react/')) {
            return 'icons';
          }
          if (normalized.includes('/node_modules/fflate/')) {
            return 'fflate';
          }
          if (normalized.includes('/node_modules/qrcode/')) {
            return 'qrcode';
          }
          return undefined;
        },
      },
    },
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['mujoco-js'],
  },
  server: {
    port: 0,
    strictPort: false,
    fs: {
      allow: [path.resolve(__dirname, '..')],
    },
  },
});
