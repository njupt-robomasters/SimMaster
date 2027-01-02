#!/usr/bin/env node
/**
 * Local static preview server (default 127.0.0.1:8080 with automatic 8081..8089 fallback;
 * pass `--lan` or `--host 0.0.0.0` for LAN access).
 * Root resolution order:
 *   1. Explicit `--dir <path>` or `SIMMASTER_PREVIEW_DIR`
 *   2. `build/web/` (when `build/web/index.html` exists; `/assets/*` falls back to repo `assets/`)
 *   3. Newest `release/unpacked/SimMaster-Web-<ver>/` directory by mtime then name (containing `index.html`)
 *
 * Usage:
 *   node scripts/preview-server.mjs [--port <port>] [--dir <path>] [--host <addr>] [--lan] [--open | --no-open]
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/cli.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PORT = 8080;
const AUTO_PORT_MAX_OFFSET = 9; // 8080..8089
const UNPACKED_WEB_DIR_RE = /^SimMaster-Web-.+$/;

export function findNewestUnpackedWebDir(repoRoot = REPO_ROOT) {
  const unpackedRoot = path.join(repoRoot, 'release', 'unpacked');
  if (!fs.existsSync(unpackedRoot)) return null;

  let entries;
  try {
    entries = fs.readdirSync(unpackedRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (!UNPACKED_WEB_DIR_RE.test(entry.name)) continue;
    const fullDir = path.join(unpackedRoot, entry.name);
    const indexPath = path.join(fullDir, 'index.html');
    try {
      const idxStat = fs.statSync(indexPath);
      if (!idxStat.isFile()) continue;
      const dirStat = fs.statSync(fullDir);
      candidates.push({
        dir: fullDir,
        name: entry.name,
        mtimeMs: dirStat.mtimeMs,
        indexMtimeMs: idxStat.mtimeMs,
      });
    } catch {
      // Skip incomplete or unreadable unpacked directories
    }
  }

  candidates.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    if (b.indexMtimeMs !== a.indexMtimeMs) return b.indexMtimeMs - a.indexMtimeMs;
    if (b.name > a.name) return 1;
    if (b.name < a.name) return -1;
    return 0;
  });

  return candidates.length > 0 ? candidates[0].dir : null;
}

export function resolvePreviewWebDir({
  explicitDir = null,
  env = process.env,
  repoRoot = REPO_ROOT,
} = {}) {
  if (explicitDir) {
    return { dir: path.resolve(explicitDir), source: 'cli' };
  }
  const envDir = env.SIMMASTER_PREVIEW_DIR;
  if (envDir && envDir.trim()) {
    return { dir: path.resolve(envDir.trim()), source: 'env' };
  }

  const buildWebDir = path.join(repoRoot, 'build', 'web');
  if (fs.existsSync(path.join(buildWebDir, 'index.html'))) {
    return { dir: buildWebDir, source: 'build/web' };
  }

  const unpackedWebDir = findNewestUnpackedWebDir(repoRoot);
  if (unpackedWebDir) {
    return { dir: unpackedWebDir, source: 'release/unpacked' };
  }

  return { dir: buildWebDir, source: 'default-missing' };
}

function parsePortValue(raw, source) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid port value "${raw}" for ${source}. Expected integer 0..65535.`);
  }
  const num = Number(text);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(`Port out of range "${raw}" for ${source}. Expected integer 0..65535.`);
  }
  return num;
}

export function parseArgs(argv, { env = process.env, repoRoot = REPO_ROOT } = {}) {
  let port = env.PREVIEW_PORT !== undefined && env.PREVIEW_PORT !== ''
    ? parsePortValue(env.PREVIEW_PORT, 'PREVIEW_PORT')
    : DEFAULT_PORT;
  let explicitPort = Boolean(env.PREVIEW_PORT !== undefined && env.PREVIEW_PORT !== '');
  let host = env.PREVIEW_HOST || '127.0.0.1';
  let explicitDir = null;
  let openBrowser = false;
  let showHelp = false;

  const requireValue = (flag, index) => {
    if (index + 1 >= argv.length) {
      throw new Error(`Option "${flag}" requires a value.`);
    }
    return argv[index + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--open') {
      openBrowser = true;
    } else if (arg === '--no-open') {
      openBrowser = false;
    } else if (arg === '--lan') {
      host = '0.0.0.0';
    } else if (arg === '--port') {
      port = parsePortValue(requireValue('--port', i), '--port');
      i += 1;
      explicitPort = true;
    } else if (arg.startsWith('--port=')) {
      port = parsePortValue(arg.slice('--port='.length), '--port');
      explicitPort = true;
    } else if (arg === '--dir') {
      explicitDir = requireValue('--dir', i);
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      explicitDir = arg.slice('--dir='.length);
    } else if (arg === '--host') {
      host = requireValue('--host', i);
      i += 1;
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
    } else {
      throw new Error(`Unknown option "${arg}". Run with --help for usage.`);
    }
  }

  const resolved = resolvePreviewWebDir({ explicitDir, env, repoRoot });
  return {
    port,
    explicitPort,
    host,
    openBrowser,
    webDir: resolved.dir,
    webDirSource: resolved.source,
    showHelp,
  };
}

export function openBrowserUrl(url, { platform = process.platform, env = process.env, spawnImpl = spawn } = {}) {
  let child = null;
  if (platform === 'win32') {
    child = spawnImpl('cmd.exe', ['/d', '/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
  } else if (platform === 'darwin') {
    child = spawnImpl('open', [url], {
      detached: true,
      stdio: 'ignore',
    });
  } else if (env.DISPLAY || env.WAYLAND_DISPLAY) {
    child = spawnImpl('xdg-open', [url], {
      detached: true,
      stdio: 'ignore',
    });
  }
  if (child) {
    if (typeof child.on === 'function') child.on('error', () => {});
    if (typeof child.unref === 'function') child.unref();
    return true;
  }
  return false;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.stl': 'model/stl',
  '.mp3': 'audio/mpeg',
  '.hdr': 'image/vnd.radiance',
  '.elf': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

const COMPRESSIBLE_EXTS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.html',
  '.json',
  '.svg',
  '.xml',
  '.wasm',
]);

const COMPRESS_MIN_BYTES = 256;
const IMMUTABLE_CHUNK_REGEX = /[-.][A-Za-z0-9_-]{8,}\.(js|css|wasm)$/i;

function negotiateEncoding(acceptEncodingHeader) {
  if (!acceptEncodingHeader || typeof acceptEncodingHeader !== 'string') return null;
  const lower = acceptEncodingHeader.toLowerCase();
  const isAllowed = (enc) => {
    const match = new RegExp(`(?:^|,\\s*)${enc}(?:\\s*;\\s*q=([0-9.]+))?\\s*(?:,|$)`).exec(lower);
    if (!match) return false;
    if (match[1] !== undefined && Number(match[1]) === 0) return false;
    return true;
  };
  if (isAllowed('br')) return 'br';
  if (isAllowed('gzip')) return 'gzip';
  return null;
}

function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue || typeof headerValue !== 'string') return false;
  const trimmed = headerValue.trim();
  if (trimmed === '*') return true;
  const stripWeak = (tag) => tag.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  return trimmed.split(',').some((candidate) => stripWeak(candidate) === target);
}

function getLanAddresses() {
  const nets = os.networkInterfaces();
  const addrs = [];
  for (const list of Object.values(nets)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
        addrs.push(info.address);
      }
    }
  }
  return addrs;
}

function isLoopbackAddress(addr) {
  if (!addr || typeof addr !== 'string') return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isInsideRoot(rootDir, candidatePath) {
  const rel = path.relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function createPreviewServer({
  webDir,
  fallbackAssetsDir = path.join(REPO_ROOT, 'assets'),
} = {}) {
  const resolvedWebDir = path.resolve(webDir);
  const resolvedAssetsDir = path.resolve(fallbackAssetsDir);

  async function resolveFile(cleanPath) {
    if (cleanPath.includes('\0')) return null;
    const rawRel = cleanPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = rawRel.split('/').filter((seg) => seg.length > 0 && seg !== '.');
    if (segments.some((seg) => seg === '..' || seg.includes(':'))) {
      return null;
    }
    const rel = segments.join('/');

    const candidate = path.resolve(resolvedWebDir, rel || 'index.html');
    if (!isInsideRoot(resolvedWebDir, candidate)) return null;
    try {
      const st = await fsp.stat(candidate);
      if (st.isFile()) return candidate;
      if (st.isDirectory()) {
        const idx = path.resolve(candidate, 'index.html');
        if (isInsideRoot(resolvedWebDir, idx) && (await fsp.stat(idx)).isFile()) return idx;
      }
    } catch {
      // Fallback: serve /assets/* directly from repo assets/ when serving build/web/
      if (rel.startsWith('assets/')) {
        const assetRel = rel.slice('assets/'.length);
        const assetCand = path.resolve(resolvedAssetsDir, assetRel);
        if (isInsideRoot(resolvedAssetsDir, assetCand)) {
          try {
            if ((await fsp.stat(assetCand)).isFile()) return assetCand;
          } catch {
            // ignore
          }
        }
      }
    }

    // SPA fallback only for extensionless navigation routes
    if (!path.extname(rel)) {
      const idx = path.resolve(resolvedWebDir, 'index.html');
      try {
        if ((await fsp.stat(idx)).isFile()) return idx;
      } catch {
        // ignore
      }
    }
    return null;
  }

  return http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const rawPathname = (req.url || '/').split('?')[0];
    if (rawPathname === '/__health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true, pid: process.pid, webDir, time: new Date().toISOString() }));
      return;
    }

    let cleanPath;
    try {
      cleanPath = decodeURIComponent(rawPathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const filePath = await resolveFile(cleanPath);
    if (!filePath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const baseName = path.basename(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    const normalizedPath = filePath.replace(/\\/g, '/').toLowerCase();
    const isImmutable =
      normalizedPath.includes('/assets/') && !normalizedPath.includes('/assets/robots/') && IMMUTABLE_CHUNK_REGEX.test(baseName);
    const isMustRevalidateDoc =
      baseName === 'index.html' ||
      normalizedPath.endsWith('/assets/manifest.json');
    const isI18nAsset = normalizedPath.includes('/assets/i18n/') && (ext === '.json' || ext === '.txt');
    const isRobotScript = normalizedPath.includes('/assets/robots/') && ext === '.js';

    let cacheControl = 'public, max-age=3600';
    if (isMustRevalidateDoc) {
      cacheControl = 'no-cache, must-revalidate';
    } else if (isI18nAsset || isRobotScript) {
      cacheControl = 'public, max-age=0, must-revalidate';
    } else if (isImmutable) {
      cacheControl = 'public, max-age=31536000, immutable';
    }

    try {
      const stat = await fsp.stat(filePath);
      // Skip uncached live Brotli/gzip on loopback where bandwidth is local memory speed;
      // use fast gzip only for remote LAN peers, keeping HEAD and GET headers consistent.
      const loopback = isLoopbackAddress(req.socket?.remoteAddress);
      const isCompressible = !loopback && COMPRESSIBLE_EXTS.has(ext) && stat.size >= COMPRESS_MIN_BYTES;
      const encoding = isCompressible && negotiateEncoding(req.headers['accept-encoding']) ? 'gzip' : null;
      const etag = isImmutable ? null : `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;

      if (
        etag &&
        (req.method === 'GET' || req.method === 'HEAD') &&
        matchesIfNoneMatch(req.headers['if-none-match'], etag)
      ) {
        const headers304 = {
          'Cache-Control': cacheControl,
          'Last-Modified': stat.mtime.toUTCString(),
          ETag: etag,
        };
        if (isCompressible) {
          headers304.Vary = 'Accept-Encoding';
        }
        res.writeHead(304, headers304);
        res.end();
        return;
      }

      const headers = {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        'Last-Modified': stat.mtime.toUTCString(),
      };
      if (etag) {
        headers.ETag = etag;
      }
      if (isCompressible) {
        headers.Vary = 'Accept-Encoding';
      }

      if (encoding) {
        headers['Content-Encoding'] = encoding;
        res.writeHead(200, headers);
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        pipeline(fs.createReadStream(filePath), zlib.createGzip({ level: 6 }), res, () => {});
        return;
      }

      headers['Content-Length'] = stat.size;
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      pipeline(fs.createReadStream(filePath), res, () => {});
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Internal Error: ${err.message}`);
    }
  });
}

function runCli() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[SimMaster Preview Server] ${err.message}`);
    process.exit(2);
  }
  if (opts.showHelp) {
    console.log(
      'Usage: node scripts/preview-server.mjs [--port <port>] [--dir <path>] [--host <addr>] [--lan] [--open | --no-open]\n' +
        `  Default host: 127.0.0.1 (pass --lan or --host 0.0.0.0 for LAN access)\n` +
        `  Default port: ${DEFAULT_PORT} (auto-fallback ${DEFAULT_PORT + 1}..${DEFAULT_PORT + AUTO_PORT_MAX_OFFSET} if occupied)\n` +
        '  Root order:   --dir / SIMMASTER_PREVIEW_DIR -> build/web/ -> newest release/unpacked/SimMaster-Web-<ver>/\n' +
        `  Resolved dir: ${opts.webDir} (${opts.webDirSource})`,
    );
    process.exit(0);
  }

  const basePort = Number.isFinite(opts.port) ? opts.port : DEFAULT_PORT;
  const server = createPreviewServer({ webDir: opts.webDir });

  function listenWithFallback(targetPort, attempt = 0) {
    const onError = (err) => {
      if (err && err.code === 'EADDRINUSE' && !opts.explicitPort && targetPort > 0 && attempt < AUTO_PORT_MAX_OFFSET) {
        const nextPort = targetPort + 1;
        console.warn(`[SimMaster Preview Server] Port ${targetPort} is occupied, trying ${nextPort}...`);
        listenWithFallback(nextPort, attempt + 1);
        return;
      }
      console.error(`[SimMaster Preview Server] Failed to bind ${opts.host}:${targetPort}: ${err?.message || err}`);
      process.exit(1);
    };

    server.once('error', onError);
    server.listen(targetPort, opts.host, () => {
      server.off('error', onError);
      const actualPort = server.address().port;
      const localUrl = `http://localhost:${actualPort}`;
      console.log(`[SimMaster Preview Server] Listening on http://${opts.host}:${actualPort} (PID ${process.pid})`);
      console.log(`  Local: ${localUrl}`);
      if (opts.host === '0.0.0.0' || opts.host === '::') {
        for (const ip of getLanAddresses()) {
          console.log(`  LAN:   http://${ip}:${actualPort}`);
        }
      }
      console.log(`  Root:  ${opts.webDir} (${opts.webDirSource})`);
      if (opts.openBrowser) {
        openBrowserUrl(localUrl);
      }
    });
  }

  listenWithFallback(basePort);
}

if (isMainModule(import.meta.url)) {
  runCli();
}
