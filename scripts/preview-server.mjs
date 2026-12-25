#!/usr/bin/env node
/**
 * Persistent staging preview web server (fixed port 18080, LAN accessible, non-HTTPS compatible).
 * Serves `dist-preview/web/` with strict cache rules:
 * - `index.html` and `assets/asset-manifest.json`: `Cache-Control: no-cache`
 * - Hashed JS/CSS chunks: `Cache-Control: public, max-age=31536000, immutable`
 * - CORS + Private Network Access headers so LAN browsers and local engine work seamlessly.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const dirIdx = args.indexOf('--dir');
const PORT = portIdx >= 0 ? Number(args[portIdx + 1]) : Number(process.env.PREVIEW_PORT || 18080);
const WEB_DIR = dirIdx >= 0 ? path.resolve(args[dirIdx + 1]) : path.join(REPO_ROOT, 'dist-preview', 'web');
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

  // Check primary dist-preview/web/
  let candidate = path.join(WEB_DIR, rel || 'index.html');
  try {
    const st = await fsp.stat(candidate);
    if (st.isFile()) return candidate;
    if (st.isDirectory()) {
      const idx = path.join(candidate, 'index.html');
      if ((await fsp.stat(idx)).isFile()) return idx;
    }
  } catch {
    // Fallback: serve /assets/* directly from repo assets/ if not copied into dist-preview/web/assets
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

  let cacheControl = 'public, max-age=3600';
  if (baseName === 'index.html' || baseName === 'asset-manifest.json') {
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

server.listen(PORT, '0.0.0.0', () => {
  const actualPort = server.address().port;
  console.log(`[SimMaster Preview Server] Listening on http://0.0.0.0:${actualPort} (PID ${process.pid})`);
  console.log(`  Local: http://localhost:${actualPort}`);
  for (const ip of getLanAddresses()) {
    console.log(`  LAN:   http://${ip}:${actualPort}`);
  }
  console.log(`  Root:  ${WEB_DIR}`);
});
