#!/usr/bin/env node
/**
 * Local and LAN preview static web server (default port 8080 with automatic 8081..8089 fallback, non-HTTPS compatible).
 * Serves `tmp/preview/web/` by default (override via `--dir <path>`) with cache headers:
 * - `index.html` and `assets/manifest.json`: `Cache-Control: no-cache, no-store, must-revalidate`
 * - Hashed JS/CSS chunks: `Cache-Control: public, max-age=31536000, immutable`
 * - CORS + Private Network Access headers for LAN browsers and local engine connections.
 *
 * Usage:
 *   node scripts/preview-server.mjs [--port <port>] [--dir <path>] [--host <addr>]
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PORT = 8080;
const AUTO_PORT_MAX_OFFSET = 9; // 8080..8089

function parseArgs(argv) {
  let port = process.env.PREVIEW_PORT ? Number(process.env.PREVIEW_PORT) : DEFAULT_PORT;
  let explicitPort = Boolean(process.env.PREVIEW_PORT);
  let host = process.env.PREVIEW_HOST || '0.0.0.0';
  let webDir = process.env.PREVIEW_DIR
    ? path.resolve(process.env.PREVIEW_DIR)
    : path.join(REPO_ROOT, 'tmp', 'preview', 'web');
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--port' && i + 1 < argv.length) {
      port = Number(argv[++i]);
      explicitPort = true;
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
      explicitPort = true;
    } else if (arg === '--dir' && i + 1 < argv.length) {
      webDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--dir=')) {
      webDir = path.resolve(arg.slice('--dir='.length));
    } else if (arg === '--host' && i + 1 < argv.length) {
      host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
    }
  }
  return { port, explicitPort, host, webDir, showHelp };
}

const opts = parseArgs(process.argv.slice(2));
if (opts.showHelp) {
  console.log(
    'Usage: node scripts/preview-server.mjs [--port <port>] [--dir <path>] [--host <addr>]\n' +
      `  Default port: ${DEFAULT_PORT} (auto-fallback ${DEFAULT_PORT + 1}..${DEFAULT_PORT + AUTO_PORT_MAX_OFFSET} if occupied)\n` +
      `  Default dir:  ${path.join(REPO_ROOT, 'tmp', 'preview', 'web')}`,
  );
  process.exit(0);
}

const BASE_PORT = Number.isFinite(opts.port) ? opts.port : DEFAULT_PORT;
const EXPLICIT_PORT = opts.explicitPort;
const HOST = opts.host;
const WEB_DIR = opts.webDir;
const FALLBACK_ASSETS_DIR = path.join(REPO_ROOT, 'assets');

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

async function resolveFile(urlPath) {
  const cleanPath = decodeURIComponent(urlPath.split('?')[0]);
  const safePath = path.normalize(cleanPath).replace(/^(\.\.[/\\])+/, '');
  const rel = safePath.replace(/^[/\\]+/, '');

  // Check primary preview web root
  const candidate = path.join(WEB_DIR, rel || 'index.html');
  try {
    const st = await fsp.stat(candidate);
    if (st.isFile()) return candidate;
    if (st.isDirectory()) {
      const idx = path.join(candidate, 'index.html');
      if ((await fsp.stat(idx)).isFile()) return idx;
    }
  } catch {
    // Fallback: serve /assets/* directly from repo assets/ if not copied into preview web root
    if (rel.startsWith('assets/') || rel.startsWith('assets\\')) {
      const assetRel = rel.slice('assets/'.length);
      const assetCand = path.join(FALLBACK_ASSETS_DIR, assetRel);
      try {
        if ((await fsp.stat(assetCand)).isFile()) return assetCand;
      } catch {
        // ignore
      }
    }
  }

  // SPA fallback only for extensionless navigation routes
  if (!path.extname(rel)) {
    const idx = path.join(WEB_DIR, 'index.html');
    try {
      if ((await fsp.stat(idx)).isFile()) return idx;
    } catch {
      // ignore
    }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.url === '/__health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify({ ok: true, pid: process.pid, webDir: WEB_DIR, time: new Date().toISOString() }));
    return;
  }

  const filePath = await resolveFile(req.url || '/');
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  const normalizedPath = filePath.replace(/\\/g, '/').toLowerCase();
  let cacheControl = 'public, max-age=3600';
  if (baseName === 'index.html' || normalizedPath.endsWith('/assets/manifest.json')) {
    cacheControl = 'no-cache, no-store, must-revalidate';
  } else if (filePath.includes(`${path.sep}assets${path.sep}`) && /\.[a-f0-9]{8,}\.(js|css)$/i.test(baseName)) {
    cacheControl = 'public, max-age=31536000, immutable';
  }

  try {
    const stat = await fsp.stat(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Cache-Control': cacheControl,
      'Last-Modified': stat.mtime.toUTCString(),
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Internal Error: ${err.message}`);
  }
});

function listenWithFallback(targetPort, attempt = 0) {
  const onError = (err) => {
    if (err && err.code === 'EADDRINUSE' && !EXPLICIT_PORT && targetPort > 0 && attempt < AUTO_PORT_MAX_OFFSET) {
      const nextPort = targetPort + 1;
      console.warn(`[SimMaster Preview Server] Port ${targetPort} is occupied, trying ${nextPort}...`);
      listenWithFallback(nextPort, attempt + 1);
      return;
    }
    console.error(`[SimMaster Preview Server] Failed to bind ${HOST}:${targetPort}: ${err?.message || err}`);
    process.exit(1);
  };

  server.once('error', onError);
  server.listen(targetPort, HOST, () => {
    server.off('error', onError);
    const actualPort = server.address().port;
    console.log(`[SimMaster Preview Server] Listening on http://${HOST}:${actualPort} (PID ${process.pid})`);
    console.log(`  Local: http://localhost:${actualPort}`);
    for (const ip of getLanAddresses()) {
      console.log(`  LAN:   http://${ip}:${actualPort}`);
    }
    console.log(`  Root:  ${WEB_DIR}`);
  });
}

listenWithFallback(BASE_PORT);
