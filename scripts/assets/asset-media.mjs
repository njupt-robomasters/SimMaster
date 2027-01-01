import path from 'node:path';
import sharp from 'sharp';
import { NodeIO, PropertyType } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression, EXTTextureWebP } from '@gltf-transform/extensions';
import { dedup, prune, quantize, meshopt, weld } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';

export async function encodeWebp(input, quality, maxSize = 0) {
  const image = sharp(input);
  if (maxSize > 0) {
    image.resize({ width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' });
  }
  return image.webp({ quality, effort: 4 }).toBuffer();
}

async function compressEmbeddedTexturesWebp(document, quality, maxSize) {
  const textures = document.getRoot().listTextures();
  let usesWebp = false;
  for (const tex of textures) {
    const img = tex.getImage();
    if (!img || img.byteLength === 0) continue;
    if (tex.getMimeType() === 'image/webp') {
      usesWebp = true;
      continue;
    }
    const webpBuf = await encodeWebp(Buffer.from(img), quality, maxSize);
    if (webpBuf && webpBuf.byteLength < img.byteLength) {
      tex.setImage(new Uint8Array(webpBuf));
      tex.setMimeType('image/webp');
      usesWebp = true;
    }
  }
  if (usesWebp) {
    document.createExtension(EXTTextureWebP).setRequired(true);
  }
}

function fixTexturePaths(buf, jsonObj, convertedPngSet, glbRelPosix, binaryChunk) {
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
  if (!changed && !binaryChunk) return buf;
  const newJsonRaw = Buffer.from(JSON.stringify(jsonObj), 'utf8');
  const pad = (4 - (newJsonRaw.length % 4)) % 4;
  const newJsonPadded = Buffer.concat([newJsonRaw, Buffer.alloc(pad, 0x20)]);
  const rest = binaryChunk ?? buf.subarray(20 + buf.readUInt32LE(12));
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

// writeBinary embeds shared images again. Keep their relative URIs and pack only
// the compressed geometry, retaining the original scene scale and vertex precision.
async function packExternalTextureModel(io, item, raw, convertedPngSet) {
  const document = await io.read(item.fullPath);
  document.createExtension(EXTMeshoptCompression).setRequired(true);
  if (document.getRoot().listTextures().some((tex) => tex.getMimeType() === 'image/webp')) {
    document.createExtension(EXTTextureWebP).setRequired(true);
  }
  const { json, resources } = await io.writeJSON(document);
  const geometry = resources[json.buffers[0].uri];
  delete json.buffers[0].uri;
  const binaryChunk = Buffer.alloc(8 + Math.ceil(geometry.byteLength / 4) * 4);
  binaryChunk.writeUInt32LE(binaryChunk.length - 8, 0);
  binaryChunk.writeUInt32LE(0x004e4942, 4);
  binaryChunk.set(geometry, 8);
  return fixTexturePaths(raw, json, convertedPngSet, item.relPath, binaryChunk);
}

export async function createModelIO() {
  await MeshoptEncoder.ready;
  return new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
    'meshopt.encoder': MeshoptEncoder,
  });
}

export function readGlbJson(buf, name) {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67 || buf.readUInt32LE(8) !== buf.length ||
      buf.readUInt32LE(16) !== 0x4e4f534a) {
    throw new Error('Invalid GLB: ' + name);
  }
  return JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString('utf8'));
}

export async function compressGlb(io, item, raw, cfg, convertedPngSet, unchanged) {
  const json = readGlbJson(raw, item.relPath);
  const extensions = json.extensionsUsed ?? [];
  const packed = extensions.includes('EXT_meshopt_compression');
  const patched = fixTexturePaths(raw, json, convertedPngSet, item.relPath);
  const externalTextures = json.images?.length && json.images.every(({ uri }) => uri && !uri.startsWith('data:'));
  if (packed || raw.length < 512 * 1024 || (unchanged && !externalTextures)) {
    const format = extensions.includes('EXT_texture_webp') ? 'meshopt+webp' : 'meshopt';
    return { bytes: patched, compression: packed ? format : 'none' };
  }
  if (externalTextures) {
    const bytes = await packExternalTextureModel(io, item, raw, convertedPngSet);
    if (bytes.length >= raw.length) return { bytes: patched, compression: 'none' };
    const webp = readGlbJson(bytes, item.relPath).extensionsUsed?.includes('EXT_texture_webp');
    return { bytes, compression: webp ? 'meshopt+webp' : 'meshopt' };
  }

  const document = await io.read(item.fullPath);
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
  await compressEmbeddedTexturesWebp(document, cfg.embeddedTextureQuality, cfg.maxTextureSize);
  let outBytes = await io.writeBinary(document);

  if (outBytes.byteLength > cfg.aggressiveSizeThresholdBytes) {
    const doc2 = await io.read(item.fullPath);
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
    await compressEmbeddedTexturesWebp(doc2, 78, 1024);
    outBytes = await io.writeBinary(doc2);
  }

  if (outBytes.byteLength >= raw.byteLength && raw.byteLength < cfg.aggressiveSizeThresholdBytes) {
    return { bytes: patched, compression: 'none' };
  }
  const bytes = Buffer.from(outBytes);
  const webp = readGlbJson(bytes, item.relPath).extensionsUsed?.includes('EXT_texture_webp');
  return { bytes, compression: webp ? 'meshopt+webp' : 'meshopt' };
}
