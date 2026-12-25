import { defineConfig } from 'vite';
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
  const exactTag = runGit(repoRoot, ['describe', '--tags', '--exact-match'])?.trim() || null;
  const shortCommit = exactTag ? null : runGit(repoRoot, ['rev-parse', '--short', 'HEAD'])?.trim() || null;
  const hasGitCommit = Boolean(exactTag || shortCommit);
  const porcelain = hasGitCommit ? runGit(repoRoot, ['status', '--porcelain']) : null;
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

const APP_BUILD_VERSION = resolveGitBuildVersion();
const APP_BUILD_DATE = resolveBuildDate();

export default defineConfig({
  base: './',
  define: {
    __SIMMASTER_BUILD_VERSION__: JSON.stringify(APP_BUILD_VERSION),
    __SIMMASTER_BUILD_DATE__: JSON.stringify(APP_BUILD_DATE),
  },
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 2500,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
          react: ['react', 'react-dom', 'zustand'],
          net: ['trystero', 'protobufjs'],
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
