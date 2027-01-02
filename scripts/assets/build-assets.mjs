#!/usr/bin/env node
/**
 * Declarative, reproducible SimMaster asset compression & manifest builder.
 * - Compresses GLB models with Meshopt (14-bit position quantization -> zero armor/arc distortion) + WebP textures.
 * - Converts heavy standalone PBR PNGs to WebP (configurable in asset-pipeline.config.json).
 * - Preserves all physics MJCF/STL, ELF firmware, i18n JSON, stickers, SVG, audio, HDR.
 * - By default, omits unshipped `nir905` calibration fields from production `materials.json` / `manifest.json`;
 *   pass `--nir-calibration <path>` explicitly to merge optional Livox MID-360 905 nm calibration overlays.
 * - Enforces the 25 MiB per-file limit and writes `assets/manifest.json` (SHA-256).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { encodeWebp, createModelIO, compressGlb, readGlbJson } from './asset-media.mjs';
import { collectRobotBundles, robotBundleId } from './robot-layers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const CONFIG_PATH = path.join(__dirname, 'asset-pipeline.config.json');
const DEFAULT_NIR905_PATH = path.join(REPO_ROOT, 'experiments', 'calibration', 'mid360-905nm', 'nir905-materials.json');

const MIME_MAP = {
  '.glb': 'model/gltf-binary',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.js': 'text/javascript',
  '.xml': 'application/xml',
  '.stl': 'model/stl',
  '.mp3': 'audio/mpeg',
  '.hdr': 'image/vnd.radiance',
  '.elf': 'application/octet-stream',
  '.txt': 'text/plain',
};

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function classifyFile(relPath, { bundles, venues }) {
  const [dir, id, subdir] = relPath.split('/');
  let bundleId = 'core';
  if (dir === 'arenas' && id === 'shared') {
    bundleId = 'shared_arena_textures';
  } else if (dir === 'robots' && id !== 'shared') {
    bundleId = robotBundleId(id, subdir === 'local');
  } else if (dir === 'environments') {
    // The geometry-free option owns its probe. The corresponding hall depends on it.
    const probe = venues.find(v => !v.assetPath && v.envPath === relPath);
    bundleId = 'venue_' + (probe?.id ?? id);
    if (bundles[bundleId]?.kind !== 'venue') throw new Error('Undeclared venue: ' + relPath);
  } else if (dir === 'arenas') {
    bundleId = 'arena_' + id;
    if (!bundles[bundleId]) {
      bundles[bundleId] = { kind: 'arena', labelKey: id, stage: 1, dependencies: ['core', 'shared_arena_textures'] };
    }
  } else if (dir === 'audio' && id === 'bgm') {
    if (subdir === 'robot_heart.mp3') bundleId = 'audio_menu';
    else if (['countdown_5s.mp3', 'match_end.mp3'].includes(subdir)) bundleId = 'audio_sfx_combat';
    else bundleId = 'audio_bgm';
  } else if (dir === 'audio' && id === 'sfx') {
    bundleId = 'audio_sfx_combat';
  }
  const stage = dir === 'arenas' && subdir === 'props' ? 2 : bundles[bundleId].stage;
  return { bundleId, stage };
}

async function walkFiles(dir, baseDir = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Asset path is a link: ' + fullPath);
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

function parseNirCalibrationFlag(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--nir-calibration') {
      const next = args[i + 1];
      return next && !next.startsWith('-') ? next : DEFAULT_NIR905_PATH;
    }
    if (args[i].startsWith('--nir-calibration=')) {
      return args[i].slice('--nir-calibration='.length) || DEFAULT_NIR905_PATH;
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
  if (overridePath && path.resolve(overridePath) !== path.resolve(defaultPath)) {
    await applyFile(path.resolve(overridePath), true);
  } else if (overridePath && !loadedAny) {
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
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(profileId)) throw new Error('Invalid material profile: ' + profileId);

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
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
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
  return Buffer.from(JSON.stringify(json, null, 2) + '\n', 'utf8');
}

function stripNir905Calibration(relPosix, rawBuf) {
  if (!relPosix.endsWith('materials.json')) return rawBuf;
  const json = JSON.parse(rawBuf.toString('utf8'));
  let changed = false;
  if (json.materials && typeof json.materials === 'object') {
    for (const matEntry of Object.values(json.materials)) {
      if (matEntry && typeof matEntry === 'object' && 'nir905' in matEntry) {
        delete matEntry.nir905;
        changed = true;
      }
    }
  }
  if ('nir905CalibrationApplied' in json) {
    delete json.nir905CalibrationApplied;
    changed = true;
  }
  if ('nir905Calibration' in json) {
    delete json.nir905Calibration;
    changed = true;
  }
  if (!changed) return rawBuf;
  return Buffer.from(JSON.stringify(json, null, 2) + '\n', 'utf8');
}

function validateCatalog(catalog, paths) {
  for (const key of ['arenas', 'venues']) {
    const seen = new Set();
    if (!Array.isArray(catalog[key]) || !catalog[key].length) throw new Error('Missing catalog: ' + key);
    for (const scene of catalog[key]) {
      if (!scene.id || seen.has(scene.id)) throw new Error('Invalid scene id: ' + scene.id);
      seen.add(scene.id);
      if ((key === 'arenas' || scene.assetPath) && !paths.has(scene.assetPath)) {
        throw new Error('Missing scene model: ' + scene.assetPath);
      }
      if (scene.envPath && !paths.has(scene.envPath)) throw new Error('Missing environment: ' + scene.envPath);
    }
  }
}

function buildBundleIndex(files, config, includeNirCalibration = false) {
  const bundles = {};
  for (const [id, spec] of Object.entries(config.bundles)) {
    const entries = files.filter((file) => file.bundleId === id);
    const floorNir = includeNirCalibration ? entries.find((file) => file.path.endsWith('/floor-nir905.png')) : null;
    bundles[id] = {
      id, labelKey: spec.labelKey, stage: spec.stage, kind: spec.kind,
      totalBytes: entries.reduce((sum, file) => sum + file.sizeBytes, 0),
      fileCount: entries.length, dependencies: spec.dependencies,
      ...(floorNir && { floorNir905Path: floorNir.path }),
    };
  }
  return bundles;
}

async function renderAssets(srcDir, stageDir, catalog, config, calibrationOverride) {
  const items = (await walkFiles(srcDir)).filter((file) => file.relPath !== 'manifest.json');
  Object.assign(config.bundles, await collectRobotBundles(items));
  const previous = new Map(catalog.files?.map((entry) => [entry.path, entry]));
  const calibration = calibrationOverride
    ? await loadNir905Calibration(DEFAULT_NIR905_PATH, calibrationOverride)
    : null;
  const calibrationDir = path.resolve(REPO_ROOT, config.calibrationDir);
  const io = await createModelIO();
  const textures = config.standaloneTextureWebp;
  const converted = new Set();
  const paths = new Set();
  const displayMaps = new Map();
  const files = [];
  // Resolve generated texture names before patching external image references in GLBs.
  const order = (name) => name.endsWith('.glb') ? 2 : Number(name.endsWith('.webp'));
  items.sort((a, b) => order(a.relPath) - order(b.relPath) || a.relPath.localeCompare(b.relPath));
  let calibrated = false;
  for (const item of items) {
    const { relPath, fullPath } = item;
    if (paths.has(relPath) && converted.has(relPath.replace(/[.]webp$/i, '.png'))) continue;
    const raw = await fs.readFile(fullPath);
    const ext = path.extname(relPath).toLowerCase();
    const unchanged = previous.get(relPath)?.sha256 === sha256Buffer(raw);
    let filePath = relPath;
    let bytes = raw;
    let compression = ext === '.webp' ? 'webp' : 'none';
    if (/^robots\/[^/]+\/local\//.test(relPath)) {
      // Firmware and algorithm resources are byte-for-byte inputs to the local runtime.
      compression = 'none';
    } else if (ext === '.glb') {
      ({ bytes, compression } = await compressGlb(io, item, raw, config.glbCompression, converted, unchanged));
      const gltf = readGlbJson(bytes, relPath);
      if (relPath.startsWith('environments/') && gltf.materials?.some(m => m.extras?.screen)) {
        displayMaps.set(path.posix.dirname(relPath), new Set(gltf.images.map(img => img.uri)));
      }
      for (const { uri } of [...(gltf.images ?? []), ...(gltf.buffers ?? [])]) {
        if (!uri || uri.startsWith('data:')) continue;
        const resolved = path.posix.join(path.posix.dirname(relPath), decodeURIComponent(uri));
        if (relPath.startsWith('environments/') && !resolved.startsWith(relPath.split('/').slice(0, 2).join('/') + '/')) {
          throw new Error('Venue texture outside its directory: ' + relPath + ': ' + uri);
        }
        if (/^robots\/[^/]+\/local\//.test(resolved)) throw new Error('GLB requires private asset: ' + resolved);
        if (!paths.has(resolved)) throw new Error('Missing texture for ' + relPath + ': ' + uri);
      }
    } else if (ext === '.png' && textures.enabled && raw.length >= textures.minBytesToConvert &&
        textures.includePrefixes.some((prefix) => relPath.startsWith(prefix)) &&
        !(calibration ? /(floor-print|floor-nir905|armor-matrix)[.]png$/ : /(floor-print|armor-matrix)[.]png$/).test(relPath)) {
      const encoded = await encodeWebp(raw, textures.quality, 2048);
      if (encoded && encoded.length < raw.length) {
        converted.add(relPath);
        filePath = relPath.replace(/[.]png$/i, '.webp');
        compression = 'webp';
        bytes = encoded;
      }
    } else if (relPath.endsWith('/materials.json')) {
      if (calibration) {
        bytes = await maybeMergeNir905Calibration(relPath, raw, calibrationDir, calibration);
        calibrated ||= bytes !== raw;
      } else {
        bytes = stripNir905Calibration(relPath, raw);
      }
    }
    if (bytes.byteLength > config.maxSingleFileBytes) throw new Error('Asset exceeds 25 MiB: ' + filePath);
    if (paths.has(filePath)) throw new Error('Duplicate asset path: ' + filePath);
    paths.add(filePath);
    const target = path.join(stageDir, filePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
    files.push({
      path: filePath, sizeBytes: bytes.byteLength, sha256: sha256Buffer(bytes),
      contentType: MIME_MAP[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      ...classifyFile(filePath, config), compression,
    });
  }
  // Partial CAD overlays may collapse several previously distinct display feeds into one.
  // Only the generated screen-* namespace belongs to this binding table.
  for (const [folder, names] of displayMaps) {
    for (let i = files.length - 1; i >= 0; --i) {
      const name = path.posix.basename(files[i].path);
      if (path.posix.dirname(files[i].path) !== folder || !/^screen-[a-z0-9-]+[.]webp$/.test(name) || names.has(name)) continue;
      await fs.unlink(path.join(stageDir, files[i].path));
      paths.delete(files[i].path);
      files.splice(i, 1);
    }
  }
  const arenas = catalog.arenas.map((arena) => {
    const frame = config.arenaFrames?.[arena.id];
    return frame ? { ...arena, ...frame } : arena;
  });
  validateCatalog({ arenas, venues: config.venues }, paths);
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const manifest = {
    schemaVersion: config.schemaVersion,
    appVersion: JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')).version,
    generatedAtIso: catalog.generatedAtIso,
    maxSingleFileBytes: Math.max(...files.map((f) => f.sizeBytes)),
    totalBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
    arenas,
    venues: config.venues,
    bundles: buildBundleIndex(files, config, Boolean(calibration)),
    files,
  };
  if (calibration && calibrated) {
    manifest.nir905Calibration = {
      schemaVersion: calibration.schemaVersion, sensorModel: calibration.sensorModel,
      wavelengthNm: calibration.wavelengthNm, venueProfile: calibration.venueProfile,
      presetCount: Object.keys(calibration.presets).length, configSha256: calibration.configSha256,
    };
  }
  if (!manifest.generatedAtIso || JSON.stringify(manifest) !== JSON.stringify(catalog)) {
    manifest.generatedAtIso = new Date().toISOString();
  }
  await fs.writeFile(path.join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

export async function buildAssets(srcDir, outDir, calibrationOverride) {
  const config = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8'));
  const src = path.resolve(REPO_ROOT, srcDir ?? config.defaultSourceDir);
  const out = path.resolve(REPO_ROOT, outDir ?? config.outputDir);
  const inside = (root, child) => {
    const relative = path.relative(root, child);
    return relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
  };
  if (path.relative(src, out) && (inside(src, out) || inside(out, src))) {
    throw new Error('Overlapping source and output trees');
  }

  // Keep the previous directory available throughout generation, including in-place CAD rebuilds.
  const staging = out + '.building';
  const next = path.join(staging, 'next');
  const backup = path.join(staging, 'previous');
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.mkdir(staging);
  try {
    const output = await fs.lstat(out).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (output && !output.isDirectory()) throw new Error('Invalid asset directory: ' + out);
    const hasAssets = output && (await fs.readdir(out)).length > 0;
    if (hasAssets) await fs.access(path.join(out, 'manifest.json'));
    let source = src;
    const manifestText = await fs.readFile(path.join(src, 'manifest.json'), 'utf8').catch(async (err) => {
      // A standalone CAD export contains only regenerated files. Overlay it on the published set.
      if (err.code !== 'ENOENT' || !hasAssets) throw err;
      source = path.join(staging, 'source');
      await fs.cp(out, source, { recursive: true });
      await fs.cp(src, source, { recursive: true });
      return fs.readFile(path.join(source, 'manifest.json'), 'utf8');
    });
    const manifest = await renderAssets(source, next, JSON.parse(manifestText), config, calibrationOverride);
    if (src === out && manifestText === await fs.readFile(path.join(next, 'manifest.json'), 'utf8')) return manifest;
    if (output) await fs.rename(out, backup);
    try {
      await fs.rename(next, out);
    } catch (err) {
      if (output) await fs.rename(backup, out);
      throw err;
    }
    if (output) await fs.rm(backup, { recursive: true });
    return manifest;
  } finally {
    // Never remove the last good tree if a file lock prevented rollback.
    if (!(await fs.readdir(staging)).includes('previous')) await fs.rm(staging, { recursive: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const override = parseFlagValue(args, '--src');
  const src = override ? path.resolve(override) : process.env.SIMMASTER_ASSETS_SRC;
  const manifest = await buildAssets(src, undefined, parseNirCalibrationFlag(args));
  console.log('[assets:build] %d files, %d bytes, largest %d bytes',
    manifest.files.length, manifest.totalBytes, manifest.maxSingleFileBytes);
}

if (process.argv[1] && !path.relative(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
