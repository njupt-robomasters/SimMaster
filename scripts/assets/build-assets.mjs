#!/usr/bin/env node
/**
 * Declarative, reproducible SimMaster asset compression & manifest builder.
 * - Compresses GLB models with Meshopt (14-bit position quantization -> zero armor/arc distortion) + WebP textures.
 * - Converts heavy standalone PBR PNGs to WebP (configurable in asset-pipeline.config.json).
 * - Preserves all physics MJCF/STL, ELF firmware, i18n JSON, UI icons, stickers, SVG, audio, HDR.
 * - Merges optional `nir905` calibration overlays from `scripts/assets/calibration/` into `materials.json`
 *   and detects optional `floor-nir905.png` arena maps for future Livox MID-360 calibration.
 * - Verifies every output file is strictly < 25 MiB (CF Pages limit) and writes `assets/manifest.json` (SHA-256).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NodeIO, PropertyType } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTTextureWebP } from '@gltf-transform/extensions';
import { dedup, prune, quantize, meshopt, weld } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const CONFIG_PATH = path.join(__dirname, 'asset-pipeline.config.json');
const DEFAULT_NIR905_PATH = path.join(__dirname, 'nir905-materials.json');
const WEBP_WORKER_PY = path.join(__dirname, 'webp_worker.py');

const MIME_MAP = {
  '.glb': 'model/gltf-binary',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.stl': 'model/stl',
  '.mp3': 'audio/mpeg',
  '.hdr': 'image/vnd.radiance',
  '.elf': 'application/octet-stream',
  '.txt': 'text/plain',
};

class WebpWorkerClient {
  constructor() {
    this.proc = null;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.ready = false;
  }

  start() {
    try {
      this.proc = spawn(process.platform === 'win32' ? 'python' : 'python3', [WEBP_WORKER_PY], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.ready = true;
      this.proc.stdout.on('data', (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this.drain();
      });
      this.proc.on('error', () => {
        this.ready = false;
        while (this.pending.length) this.pending.shift().resolve(null);
      });
      this.proc.on('exit', () => {
        this.ready = false;
        while (this.pending.length) this.pending.shift().resolve(null);
      });
    } catch {
      this.ready = false;
    }
  }

  drain() {
    while (this.pending.length > 0) {
      if (this.buffer.length < 8) return;
      const status = this.buffer.readUInt32LE(0);
      const len = this.buffer.readUInt32LE(4);
      if (this.buffer.length < 8 + len) return;
      const payload = this.buffer.subarray(8, 8 + len);
      this.buffer = this.buffer.subarray(8 + len);
      const item = this.pending.shift();
      item.resolve(status === 0 && len > 0 ? Buffer.from(payload) : null);
    }
  }

  encode(inputBuf, quality, maxSize = 0) {
    if (!this.ready || !this.proc) return Promise.resolve(null);
    return new Promise((resolve) => {
      const hdr = Buffer.alloc(12);
      hdr.writeUInt32LE(quality, 0);
      hdr.writeUInt32LE(maxSize, 4);
      hdr.writeUInt32LE(inputBuf.byteLength, 8);
      this.pending.push({ resolve });
      this.proc.stdin.write(hdr);
      this.proc.stdin.write(inputBuf);
    });
  }

  close() {
    if (this.proc) {
      try {
        this.proc.stdin.end();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function classifyFile(relPosix) {
  if (relPosix.startsWith('audio/')) {
    if (
      relPosix.startsWith('audio/sfx/') ||
      relPosix.endsWith('countdown_5s.mp3') ||
      relPosix.endsWith('match_end.mp3')
    ) {
      return { bundleId: 'core', stage: 0 };
    }
    return { bundleId: 'audio_bgm', stage: 3 };
  }
  if (
    relPosix.startsWith('i18n/') ||
    relPosix.startsWith('images/') ||
    relPosix === 'arenas/manifest.json' ||
    relPosix.startsWith('robots/common/')
  ) {
    return { bundleId: 'core', stage: 0 };
  }
  if (relPosix.startsWith('arenas/lab_flat/')) return { bundleId: 'arena_lab_flat', stage: 1 };
  if (relPosix.startsWith('arenas/rmul2027_1v1/')) return { bundleId: 'arena_rmul2027_1v1', stage: 1 };
  if (relPosix.startsWith('arenas/rmul2027_3v3/')) return { bundleId: 'arena_rmul2027_3v3', stage: 1 };
  if (relPosix.startsWith('arenas/rmuc2027_7v7/textures/')) {
    return { bundleId: 'shared_arena_textures', stage: 1 };
  }
  if (relPosix.startsWith('arenas/rmuc2027_7v7/')) {
    const isProp = relPosix.includes('/props/');
    return { bundleId: 'arena_rmuc2027_7v7', stage: isProp ? 2 : 1 };
  }
  if (relPosix.startsWith('venues/default_studio/')) return { bundleId: 'venue_default_studio', stage: 1 };
  if (relPosix.startsWith('robots/wheel_leg/')) return { bundleId: 'robot_wheel_leg', stage: 1 };
  if (relPosix.startsWith('robots/tunnel_sentry/')) return { bundleId: 'robot_tunnel_sentry', stage: 1 };
  return { bundleId: 'core', stage: 1 };
}

async function walkFiles(dir, baseDir = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkFiles(fullPath, baseDir)));
    } else if (entry.isFile()) {
      results.push({ fullPath, relPath: toPosix(path.relative(baseDir, fullPath)) });
    }
  }
  return results;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function compressEmbeddedTexturesWebp(document, webpClient, quality, maxSize) {
  const textures = document.getRoot().listTextures();
  if (textures.length === 0) return false;
  let convertedAny = false;
  for (const tex of textures) {
    const img = tex.getImage();
    if (!img || img.byteLength === 0) continue;
    const webpBuf = await webpClient.encode(Buffer.from(img), quality, maxSize);
    if (webpBuf && webpBuf.byteLength < img.byteLength) {
      tex.setImage(new Uint8Array(webpBuf));
      tex.setMimeType('image/webp');
      convertedAny = true;
    }
  }
  if (convertedAny) {
    document.createExtension(EXTTextureWebP).setRequired(true);
  }
  return convertedAny;
}

function rewriteSmallGlbExternalPngUris(buf, convertedPngSet, glbRelPosix) {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) return buf;
  const jsonLen = buf.readUInt32LE(12);
  if (buf.readUInt32LE(16) !== 0x4e4f534a) return buf;
  const jsonObj = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  let changed = false;
  const glbDir = path.posix.dirname(glbRelPosix);
  if (Array.isArray(jsonObj.images)) {
    for (const img of jsonObj.images) {
      if (typeof img.uri === 'string' && img.uri.toLowerCase().endsWith('.png')) {
        const resolved = path.posix.normalize(path.posix.join(glbDir, img.uri));
        if (convertedPngSet.has(resolved)) {
          img.uri = img.uri.replace(/\.png$/i, '.webp');
          img.mimeType = 'image/webp';
          changed = true;
        }
      }
    }
  }
  if (!changed) return buf;
  const newJsonRaw = Buffer.from(JSON.stringify(jsonObj), 'utf8');
  const pad = (4 - (newJsonRaw.length % 4)) % 4;
  const newJsonPadded = Buffer.concat([newJsonRaw, Buffer.alloc(pad, 0x20)]);
  const rest = buf.subarray(20 + jsonLen);
  const totalLen = 12 + 8 + newJsonPadded.length + rest.length;
  const out = Buffer.alloc(totalLen);
  buf.copy(out, 0, 0, 12);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(newJsonPadded.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  newJsonPadded.copy(out, 20);
  rest.copy(out, 20 + newJsonPadded.length);
  return out;
}

async function compressGlb(io, webpClient, srcPath, dstPath, cfg, convertedPngSet, relPosix) {
  const srcStat = await fs.stat(srcPath);
  // Small GLBs (< 512 KB) often reference external textures; keep lightweight and rewrite converted PNG URIs to WebP
  if (srcStat.size < 512 * 1024) {
    await fs.mkdir(path.dirname(dstPath), { recursive: true });
    const raw = await fs.readFile(srcPath);
    const patched = rewriteSmallGlbExternalPngUris(raw, convertedPngSet, relPosix);
    await fs.writeFile(dstPath, patched);
    return { srcBytes: srcStat.size, outBytes: patched.byteLength, compression: 'none' };
  }

  const document = await io.read(srcPath);
  await document.transform(
    dedup({ propertyTypes: [PropertyType.ACCESSOR, PropertyType.MESH, PropertyType.TEXTURE] }),
    prune({ keepSolidTextures: true, keepAttributes: true, keepExtras: true }),
    quantize({
      quantizePosition: cfg.quantizePositionBits,
      quantizeNormal: cfg.quantizeNormalBits,
      quantizeTexcoord: cfg.quantizeTexcoordBits,
    }),
    meshopt({ encoder: MeshoptEncoder, level: cfg.meshoptLevel }),
  );
  const usedWebp = await compressEmbeddedTexturesWebp(document, webpClient, cfg.embeddedTextureQuality, cfg.maxTextureSize);
  let outBytes = await io.writeBinary(document);

  if (outBytes.byteLength > cfg.aggressiveSizeThresholdBytes) {
    const doc2 = await io.read(srcPath);
    await doc2.transform(
      weld({ tolerance: 0.0001 }),
      dedup({ propertyTypes: [PropertyType.ACCESSOR, PropertyType.MESH, PropertyType.TEXTURE] }),
      prune({ keepSolidTextures: true, keepAttributes: true, keepExtras: true }),
      quantize({
        quantizePosition: 13,
        quantizeNormal: 9,
        quantizeTexcoord: 11,
      }),
      meshopt({ encoder: MeshoptEncoder, level: 'high' }),
    );
    await compressEmbeddedTexturesWebp(doc2, webpClient, 78, 1024);
    outBytes = await io.writeBinary(doc2);
  }

  await fs.mkdir(path.dirname(dstPath), { recursive: true });
  if (outBytes.byteLength >= srcStat.size && srcStat.size < cfg.aggressiveSizeThresholdBytes) {
    await fs.copyFile(srcPath, dstPath);
    return { srcBytes: srcStat.size, outBytes: srcStat.size, compression: 'none' };
  }
  await fs.writeFile(dstPath, outBytes);
  return {
    srcBytes: srcStat.size,
    outBytes: outBytes.byteLength,
    compression: usedWebp ? 'meshopt+webp' : 'meshopt',
  };
}

function validateNir905ParamBlock(label, params) {
  if (!params || typeof params !== 'object') {
    throw new Error(`[assets:build] Invalid nir905 block for "${label}": expected object`);
  }
  const bounds = {
    rho_d: [0, 1],
    k_s: [0, 255],
    sigma_s: [0.005, 1.0],
    alpha: [0.1, 3.0],
    g_retro: [0, 1],
    t_glass: [0, 1],
  };
  const out = {};
  for (const [key, [min, max]] of Object.entries(bounds)) {
    const val = params[key];
    if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
      throw new Error(
        `[assets:build] Invalid nir905.${key} for "${label}": ${String(val)} outside [${min}, ${max}]`
      );
    }
    out[key] = val;
  }
  if (params.ior !== undefined) {
    if (typeof params.ior !== 'number' || !Number.isFinite(params.ior) || params.ior < 1.0 || params.ior > 2.5) {
      throw new Error(`[assets:build] Invalid nir905.ior for "${label}": ${String(params.ior)} outside [1, 2.5]`);
    }
    out.ior = params.ior;
  }
  return out;
}

function parseFlagValue(args, flagName) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flagName && i + 1 < args.length) {
      return args[i + 1];
    }
    if (args[i].startsWith(`${flagName}=`)) {
      return args[i].slice(flagName.length + 1);
    }
  }
  return null;
}

export async function loadNir905Calibration(defaultPath = DEFAULT_NIR905_PATH, overridePath = null) {
  let merged = {
    schemaVersion: 1,
    sensorModel: 'livox_mid360_905nm',
    wavelengthNm: 905,
    venueProfile: 'rmuc2027_default',
    presets: {},
    materialGroupDefaults: {},
    profiles: {},
  };
  let loadedAny = false;
  const sources = [];

  const applyFile = async (filePath, required) => {
    let raw;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if (required) {
        throw new Error(`[assets:build] Failed to read --nir-calibration file "${filePath}": ${err.message}`);
      }
      return;
    }
    const parsed = JSON.parse(raw);
    loadedAny = true;
    sources.push(path.basename(filePath));
    if (typeof parsed.venueProfile === 'string' && parsed.venueProfile.trim()) {
      merged.venueProfile = parsed.venueProfile.trim();
    }
    if (parsed.presets && typeof parsed.presets === 'object') {
      for (const [presetId, patch] of Object.entries(parsed.presets)) {
        const base = merged.presets[presetId] ?? {
          rho_d: 0.35,
          k_s: 0,
          sigma_s: 0.1,
          alpha: 0.82,
          g_retro: 0,
          t_glass: 0,
        };
        merged.presets[presetId] = validateNir905ParamBlock(`presets.${presetId}`, { ...base, ...patch });
      }
    }
    if (parsed.materialGroupDefaults && typeof parsed.materialGroupDefaults === 'object') {
      merged.materialGroupDefaults = {
        ...merged.materialGroupDefaults,
        ...parsed.materialGroupDefaults,
      };
    }
    if (parsed.profiles && typeof parsed.profiles === 'object') {
      for (const [profileId, entries] of Object.entries(parsed.profiles)) {
        merged.profiles[profileId] = {
          ...(merged.profiles[profileId] ?? {}),
          ...entries,
        };
      }
    }
  };

  await applyFile(defaultPath, false);
  if (overridePath) {
    await applyFile(path.resolve(overridePath), true);
  }

  if (!loadedAny) return null;
  const canonicalJson = JSON.stringify(merged);
  return {
    ...merged,
    sources,
    configSha256: sha256Buffer(Buffer.from(canonicalJson, 'utf8')),
  };
}

function resolveNirEntry(entry, presets, label) {
  if (typeof entry === 'string') {
    const preset = presets[entry];
    if (!preset) {
      throw new Error(`[assets:build] Unknown nir905 preset "${entry}" referenced by ${label}`);
    }
    return { ...preset, presetId: entry };
  }
  return validateNir905ParamBlock(label, entry);
}

export async function maybeMergeNir905Calibration(relPosix, rawBuf, calibrationDir, nirCalibration = null) {
  if (!relPosix.endsWith('materials.json')) return rawBuf;
  const json = JSON.parse(rawBuf.toString('utf8'));
  const profileId = json.profileId;
  if (!profileId || !json.materials || typeof json.materials !== 'object') return rawBuf;

  let appliedCount = 0;

  // 1. Declarative baseline from nir905-materials.json / --nir-calibration
  if (nirCalibration) {
    const presets = nirCalibration.presets ?? {};
    const groupDefaults = nirCalibration.materialGroupDefaults ?? {};
    const profileOverrides = nirCalibration.profiles?.[profileId] ?? {};

    for (const [matKey, matEntry] of Object.entries(json.materials)) {
      if (!matEntry || typeof matEntry !== 'object') continue;
      if (profileOverrides[matKey] !== undefined) {
        matEntry.nir905 = resolveNirEntry(profileOverrides[matKey], presets, `${profileId}.${matKey}`);
        appliedCount++;
      } else if (typeof matEntry.materialGroup === 'string' && groupDefaults[matEntry.materialGroup]) {
        const presetName = groupDefaults[matEntry.materialGroup];
        matEntry.nir905 = resolveNirEntry(presetName, presets, `${profileId}.${matKey}(group=${matEntry.materialGroup})`);
        appliedCount++;
      }
    }
  }

  // 2. Highest-precedence per-profile file in scripts/assets/calibration/<profileId>.nir905.json
  const calPath = path.join(calibrationDir, `${profileId}.nir905.json`);
  try {
    const calRaw = await fs.readFile(calPath, 'utf8');
    const cal = JSON.parse(calRaw);
    if (cal.materials && typeof cal.materials === 'object') {
      for (const [matKey, nirParams] of Object.entries(cal.materials)) {
        if (json.materials[matKey]) {
          json.materials[matKey].nir905 = resolveNirEntry(
            nirParams,
            nirCalibration?.presets ?? {},
            `${profileId}.calibration.${matKey}`
          );
          appliedCount++;
        }
      }
    }
  } catch {
    // Optional per-profile file not present
  }

  if (appliedCount === 0) return rawBuf;
  json.nir905CalibrationApplied = true;
  if (nirCalibration) {
    json.nir905Calibration = {
      schemaVersion: nirCalibration.schemaVersion,
      venueProfile: nirCalibration.venueProfile,
      configSha256: nirCalibration.configSha256,
    };
  }
  return Buffer.from(JSON.stringify(json, null, 2), 'utf8');
}

async function main() {
  const args = process.argv.slice(2);
  const srcOverride = parseFlagValue(args, '--src');
  const nirCalibrationOverride = parseFlagValue(args, '--nir-calibration');
  const config = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8'));

  const srcDir = srcOverride
    ? path.resolve(srcOverride)
    : path.resolve(REPO_ROOT, process.env.SIMMASTER_ASSETS_SRC || config.defaultSourceDir);
  const outDir = path.resolve(REPO_ROOT, config.outputDir);
  const calibrationDir = path.resolve(REPO_ROOT, config.calibrationDir);
  const nirCalibration = await loadNir905Calibration(DEFAULT_NIR905_PATH, nirCalibrationOverride);

  await MeshoptEncoder.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
    'meshopt.encoder': MeshoptEncoder,
  });

  const webpClient = new WebpWorkerClient();
  webpClient.start();

  try {
    console.log(`[assets:build] Source: ${srcDir}`);
    console.log(`[assets:build] Output: ${outDir}`);
    if (nirCalibration) {
      console.log(
        `[assets:build] NIR-905 calibration: profile=${nirCalibration.venueProfile} (${Object.keys(nirCalibration.presets).length} presets, sources=${nirCalibration.sources.join(' + ')})`
      );
    }
    await fs.rm(outDir, { recursive: true, force: true });
    await fs.mkdir(outDir, { recursive: true });

    const allFiles = await walkFiles(srcDir);
    // Process non-GLB files first so we know exact PNG -> WebP conversions before patching small GLB URIs
    allFiles.sort((a, b) => {
      const aGlb = a.relPath.endsWith('.glb') ? 1 : 0;
      const bGlb = b.relPath.endsWith('.glb') ? 1 : 0;
      return aGlb - bGlb || a.relPath.localeCompare(b.relPath);
    });
    const convertedPngSet = new Set();
    const manifestFiles = [];
    let totalSrcBytes = 0;
    let totalOutBytes = 0;
    let maxSingleFileBytes = 0;

    for (const item of allFiles) {
      const ext = path.extname(item.relPath).toLowerCase();
      const { bundleId, stage } = classifyFile(item.relPath);
      let outRelPosix = item.relPath;
      let compression = 'none';
      let outBuf;

      if (ext === '.glb') {
        const dstPath = path.join(outDir, outRelPosix);
        const res = await compressGlb(io, webpClient, item.fullPath, dstPath, config.glbCompression, convertedPngSet, item.relPath);
        totalSrcBytes += res.srcBytes;
        compression = res.compression;
        outBuf = await fs.readFile(dstPath);
        console.log(
          `  [GLB] ${outRelPosix}: ${(res.srcBytes / 1048576).toFixed(2)} MB -> ${(res.outBytes / 1048576).toFixed(2)} MB (-${(
            (1 - res.outBytes / Math.max(1, res.srcBytes)) *
            100
          ).toFixed(1)}%)`
        );
      } else if (
        ext === '.png' &&
        config.standaloneTextureWebp.enabled &&
        config.standaloneTextureWebp.includePrefixes.some((p) => item.relPath.startsWith(p))
      ) {
        const rawBuf = await fs.readFile(item.fullPath);
        totalSrcBytes += rawBuf.byteLength;
        // 4-channel linear mathematical SDF/coverage atlases (floor-print.png, floor-nir905.png)
        // MUST remain strictly lossless PNG; lossy YUV 4:2:0/DCT WebP leaks RGB channel noise into
        // blank pixels and corrupts signed-distance anti-aliasing.
        const isLosslessDataPng =
          item.relPath.endsWith('floor-print.png') || item.relPath.endsWith('floor-nir905.png');
        let webpBuf = null;
        if (!isLosslessDataPng && rawBuf.byteLength >= config.standaloneTextureWebp.minBytesToConvert) {
          webpBuf = await webpClient.encode(rawBuf, config.standaloneTextureWebp.quality, 2048);
        }
        if (webpBuf && webpBuf.byteLength < rawBuf.byteLength) {
          convertedPngSet.add(item.relPath);
          outRelPosix = item.relPath.replace(/\.png$/i, '.webp');
          outBuf = webpBuf;
          compression = 'webp';
          console.log(
            `  [IMG] ${item.relPath} -> ${outRelPosix}: ${(rawBuf.byteLength / 1048576).toFixed(2)} MB -> ${(
              outBuf.byteLength / 1048576
            ).toFixed(2)} MB`
          );
        } else {
          outBuf = rawBuf;
          if (isLosslessDataPng) {
            console.log(
              `  [IMG] ${item.relPath}: ${(rawBuf.byteLength / 1048576).toFixed(2)} MB (preserved lossless PNG)`
            );
          }
        }
        const dstPath = path.join(outDir, outRelPosix);
        await fs.mkdir(path.dirname(dstPath), { recursive: true });
        await fs.writeFile(dstPath, outBuf);
      } else {
        const rawBuf = await fs.readFile(item.fullPath);
        totalSrcBytes += rawBuf.byteLength;
        outBuf = await maybeMergeNir905Calibration(item.relPath, rawBuf, calibrationDir, nirCalibration);
        const dstPath = path.join(outDir, outRelPosix);
        await fs.mkdir(path.dirname(dstPath), { recursive: true });
        await fs.writeFile(dstPath, outBuf);
      }

      const sizeBytes = outBuf.byteLength;
      totalOutBytes += sizeBytes;
      if (sizeBytes > maxSingleFileBytes) maxSingleFileBytes = sizeBytes;

      if (sizeBytes >= config.maxSingleFileBytes) {
        throw new Error(
          `[assets:build] FATAL: ${outRelPosix} is ${(sizeBytes / 1048576).toFixed(2)} MiB, exceeding 25 MiB Cloudflare Pages limit!`
        );
      }

      const outExt = path.extname(outRelPosix).toLowerCase();
      manifestFiles.push({
        path: outRelPosix,
        sizeBytes,
        sha256: sha256Buffer(outBuf),
        contentType: MIME_MAP[outExt] || 'application/octet-stream',
        bundleId,
        stage,
        compression,
      });
    }

    manifestFiles.sort((a, b) => a.path.localeCompare(b.path));

    const bundlesOut = {};
    for (const [bundleId, bCfg] of Object.entries(config.bundles)) {
      const bFiles = manifestFiles.filter((f) => f.bundleId === bundleId);
      const floorNir = bFiles.find((f) => f.path.endsWith('floor-nir905.png'))?.path;
      bundlesOut[bundleId] = {
        id: bundleId,
        labelKey: bCfg.labelKey,
        stage: bCfg.stage,
        kind: bCfg.kind,
        totalBytes: bFiles.reduce((acc, f) => acc + f.sizeBytes, 0),
        fileCount: bFiles.length,
        dependencies: bCfg.dependencies,
        ...(floorNir ? { floorNir905Path: floorNir } : {}),
      };
    }

    const manifest = {
      schemaVersion: 1,
      appVersion: config.appVersion,
      generatedAtIso: new Date().toISOString(),
      maxSingleFileBytes,
      totalBytes: totalOutBytes,
      ...(nirCalibration
        ? {
            nir905Calibration: {
              schemaVersion: nirCalibration.schemaVersion,
              sensorModel: nirCalibration.sensorModel,
              wavelengthNm: nirCalibration.wavelengthNm,
              venueProfile: nirCalibration.venueProfile,
              presetCount: Object.keys(nirCalibration.presets).length,
              configSha256: nirCalibration.configSha256,
            },
          }
        : {}),
      bundles: bundlesOut,
      files: manifestFiles,
    };

    const manifestPath = path.join(outDir, 'manifest.json');
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    console.log(`\n[assets:build] DONE!`);
    console.log(`  Files: ${manifestFiles.length}`);
    console.log(`  Source total: ${(totalSrcBytes / 1048576).toFixed(2)} MB`);
    console.log(
      `  Output total: ${(totalOutBytes / 1048576).toFixed(2)} MB (-${(
        (1 - totalOutBytes / Math.max(1, totalSrcBytes)) *
        100
      ).toFixed(1)}%)`
    );
    console.log(`  Largest file: ${(maxSingleFileBytes / 1048576).toFixed(2)} MiB (limit 25.00 MiB)`);
    console.log(`  Manifest: ${manifestPath}`);
  } finally {
    webpClient.close();
  }
}

const isDirectInvocation =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectInvocation) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
