import * as THREE from 'three';
import { isSharedBitmap, releaseSharedBitmap, retainSharedBitmap } from '../DecodedAssetPool';
import type { AssetSource } from './AssetSource';

export function canUseImageBitmapDecode(): boolean {
  if (typeof createImageBitmap !== 'function') return false;
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent || '';
    const isSafari = /^((?!chrome|android).)*safari/i.test(ua);
    if (isSafari) {
      const m = ua.match(/Version\/(\d+)/);
      if (m && Number.parseInt(m[1], 10) < 17) return false;
    }
    if (ua.includes('Firefox')) {
      const m = ua.match(/Firefox\/(\d+)\./);
      if (m && Number.parseInt(m[1], 10) < 98) return false;
    }
  }
  return true;
}

export function hashBufferContentKey(buffer: ArrayBuffer | Uint8Array, mimeType: string): string {
  const len = buffer.byteLength;
  const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let h1 = 0x811c9dc5 ^ len;
  let h2 = 0x01000193 ^ (len >>> 1);
  const wordCount = len >>> 2;
  if (wordCount > 0) {
    const view = new DataView(u8.buffer, u8.byteOffset, len);
    for (let i = 0; i < wordCount; i += 1) {
      const w = view.getUint32(i << 2, true);
      h1 = Math.imul(h1 ^ w, 0x01000193);
      h2 = Math.imul(h2 ^ ((w << 13) | (w >>> 19)), 0x85ebca6b);
    }
  }
  for (let i = wordCount << 2; i < len; i += 1) {
    const b = u8[i];
    h1 = Math.imul(h1 ^ b, 0x01000193);
    h2 = Math.imul(h2 ^ (b + i), 0x85ebca6b);
  }
  return `buf:${mimeType}:${len}:${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

export async function decodeBlobToBitmapTexture(
  blob: Blob,
  bitmapOptions?: ImageBitmapOptions,
): Promise<THREE.Texture> {
  const bitmap = await createImageBitmap(blob, {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
    ...bitmapOptions,
  });
  const tex = new THREE.Texture(bitmap);
  tex.needsUpdate = true;
  return tex;
}

function disposeTextureAndBitmap(tex: THREE.Texture): void {
  const img = tex.image as { close?: () => void } | undefined;
  tex.dispose();
  if (!img) return;
  if (isSharedBitmap(img)) {
    releaseSharedBitmap(img);
  } else if (typeof img.close === 'function') {
    try {
      img.close();
    } catch { /* intentionally ignored: already-closed ImageBitmap */ }
  }
}

// Own the base textures for one device. GLB samplers and standalone textures
// use clones so disposing wrappers never closes a shared bitmap prematurely.
export class DecodedImageCache {
  private readonly sharedDecodedImageCache = new Map<string, Promise<THREE.Texture>>();
  private readonly resolvedSharedImages = new Set<THREE.Texture>();
  private disposed = false;

  constructor(private readonly source: AssetSource) {}

  evictUri(path: string): void {
    this.sharedDecodedImageCache.delete(`uri:${path}`);
  }

  getOrDecode(
    cacheKey: string,
    decodeBaseTexture: () => Promise<THREE.Texture>,
    bypassCache = false,
  ): Promise<THREE.Texture> {
    if (bypassCache) {
      this.sharedDecodedImageCache.delete(cacheKey);
    } else {
      const existing = this.sharedDecodedImageCache.get(cacheKey);
      if (existing) return existing;
    }

    const bitmapPool = this.source.decodedAssets;
    const key = cacheKey.replace(/^uri:/, '').replace(/:flipY$/, '');
    const digest = bitmapPool && cacheKey.startsWith('uri:')
      ? this.source.manifestFile(key)?.sha256
      : undefined;
    const content = digest ? digest + (cacheKey.endsWith(':flipY') ? ':flipY' : '')
      : cacheKey.startsWith('buf:') ? cacheKey : null;
    const decoded = bitmapPool && content && !bypassCache && canUseImageBitmapDecode()
      ? bitmapPool.image(content, async () => {
          const texture = await decodeBaseTexture();
          const image = texture.image as ImageBitmap;
          texture.dispose();
          return image;
        }).then(image => {
          retainSharedBitmap(image);
          const texture = new THREE.Texture(image);
          texture.needsUpdate = true;
          return texture;
        })
      : decodeBaseTexture();
    const promise = decoded.then((tex) => {
      if (this.disposed) {
        disposeTextureAndBitmap(tex);
        return tex;
      }
      this.resolvedSharedImages.add(tex);
      return tex;
    });

    if (!this.disposed) {
      this.sharedDecodedImageCache.set(cacheKey, promise);
    }
    promise.catch(() => {
      if (this.sharedDecodedImageCache.get(cacheKey) === promise) {
        this.sharedDecodedImageCache.delete(cacheKey);
      }
    });
    return promise;
  }

  dispose(): void {
    this.disposed = true;
    for (const sharedTex of this.resolvedSharedImages) disposeTextureAndBitmap(sharedTex);
    this.resolvedSharedImages.clear();
    this.sharedDecodedImageCache.clear();
  }
}
