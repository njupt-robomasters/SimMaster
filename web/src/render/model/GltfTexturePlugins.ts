import * as THREE from 'three';
import type { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { inferContentType, isBlobUrl, normalizeAssetPath, type AssetSource } from './AssetSource';
import {
  canUseImageBitmapDecode, decodeBlobToBitmapTexture, hashBufferContentKey, type DecodedImageCache,
} from './DecodedImageCache';

const GLTF_FILTERS: Record<number, THREE.TextureFilter> = {
  9728: THREE.NearestFilter,
  9729: THREE.LinearFilter,
  9984: THREE.NearestMipmapNearestFilter,
  9985: THREE.LinearMipmapNearestFilter,
  9986: THREE.NearestMipmapLinearFilter,
  9987: THREE.LinearMipmapLinearFilter,
};

const GLTF_WRAPPINGS: Record<number, THREE.Wrapping> = {
  33071: THREE.ClampToEdgeWrapping,
  33648: THREE.MirroredRepeatWrapping,
  10497: THREE.RepeatWrapping,
};

let cachedWebpSupportPromise: Promise<boolean> | null = null;

/**
 * Single shared WebP capability probe across all `GLTFLoader` parses, eliminating the
 * 7+ duplicate `1x1 data:image/webp` `Image` probes created by per-GLB `new GLTFLoader()`.
 */
export function detectWebpSupportOnce(): Promise<boolean> {
  if (!cachedWebpSupportPromise) {
    if (typeof Image === 'undefined') {
      cachedWebpSupportPromise = Promise.resolve(true);
    } else {
      cachedWebpSupportPromise = new Promise<boolean>((resolve) => {
        const image = new Image();
        image.onload = image.onerror = () => {
          resolve(image.height === 1);
        };
        image.src =
          'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
      });
    }
  }
  return cachedWebpSupportPromise;
}

interface GltfTexture {
  name?: string;
  source?: number;
  sampler?: number;
  extensions?: Record<string, { source?: number }>;
}

interface GltfImage {
  name?: string;
  uri?: string;
  bufferView?: number;
  mimeType?: string;
  extras?: Record<string, unknown>;
}

interface GltfParserLike {
  json: {
    textures?: GltfTexture[];
    images?: GltfImage[];
    samplers?: Record<number, { magFilter?: number; minFilter?: number; wrapS?: number; wrapT?: number }>;
    extensionsRequired?: string[];
  };
  options?: { manager?: THREE.LoadingManager };
  textureLoader: THREE.Loader;
  textureCache?: Record<string, Promise<THREE.Texture | null>>;
  associations?: { set(texture: THREE.Texture, ref: { textures: number }): unknown };
  getDependency(type: string, index: number): Promise<unknown>;
  loadTexture(textureIndex: number): Promise<THREE.Texture | null>;
  loadTextureImage(textureIndex: number, sourceIndex: number, loader: THREE.Loader): Promise<THREE.Texture | null>;
  loadImageSource(sourceIndex: number, loader: THREE.Loader): Promise<THREE.Texture | null>;
}

export interface GlbParseTextureContext {
  glbDir: string;
  forceOriginExternal: boolean;
  loadedMainFromCache?: boolean;
  externalTargets: Map<string, { effectiveKey: string; url: string }>;
  trackedBlobExternals: Set<string>;
}

// The decoded image is shared, but glTF sampler state and metadata belong to
// the material's own texture wrapper.
function cloneTexture(
  baseTex: THREE.Texture, textureDef: GltfTexture, sourceDef: GltfImage, json: GltfParserLike['json'],
): THREE.Texture {
  const texture = baseTex.clone();
  texture.flipY = false;
  texture.name =
    textureDef.name ||
    sourceDef.name ||
    (typeof sourceDef.uri === 'string' && !sourceDef.uri.startsWith('data:image/')
      ? sourceDef.uri
      : '');

  const samplers = json.samplers || {};
  const sampler =
    (textureDef.sampler !== undefined ? samplers[textureDef.sampler] : undefined) || {};
  texture.magFilter =
    (GLTF_FILTERS[sampler.magFilter ?? 0] as THREE.MagnificationTextureFilter) ||
    THREE.LinearFilter;
  texture.minFilter =
    (GLTF_FILTERS[sampler.minFilter ?? 0] as THREE.MinificationTextureFilter) ||
    THREE.LinearMipmapLinearFilter;
  texture.wrapS = GLTF_WRAPPINGS[sampler.wrapS ?? 0] || THREE.RepeatWrapping;
  texture.wrapT = GLTF_WRAPPINGS[sampler.wrapT ?? 0] || THREE.RepeatWrapping;
  texture.generateMipmaps =
    !(texture as THREE.CompressedTexture).isCompressedTexture &&
    texture.minFilter !== THREE.NearestFilter &&
    texture.minFilter !== THREE.LinearFilter;
  texture.needsUpdate = true;

  if (sourceDef.extras !== undefined) {
    texture.userData = { ...sourceDef.extras };
  }
  texture.userData.mimeType =
    sourceDef.mimeType ||
    (typeof sourceDef.uri === 'string' ? inferContentType(sourceDef.uri) : 'image/webp');
  return texture;
}

export class GltfTexturePlugins {
  constructor(private readonly source: AssetSource, private readonly images: DecodedImageCache) {}

  private async decodeExternal(
    effectiveKey: string, resolvedUrl: string | undefined, ctx: GlbParseTextureContext,
  ): Promise<THREE.Texture> {
    if (!ctx.forceOriginExternal) {
      const blob = await this.source.tryReadDirectBlob(effectiveKey);
      if (blob) {
        ctx.trackedBlobExternals.add(effectiveKey);
        return decodeBlobToBitmapTexture(blob);
      }
    }

    const targetUrl = resolvedUrl || (ctx.forceOriginExternal
      ? this.source.getDirectOriginUrl(effectiveKey)
      : (await this.source.resolveTextureTarget(effectiveKey)).url);
    if (!ctx.forceOriginExternal && isBlobUrl(targetUrl)) ctx.trackedBlobExternals.add(effectiveKey);
    const resp = await fetch(targetUrl, ctx.forceOriginExternal ? { cache: 'no-store' } : undefined);
    if (!resp.ok) throw new Error(`Failed to fetch external GLB texture '${effectiveKey}' (${resp.status})`);
    return decodeBlobToBitmapTexture(await resp.blob());
  }

  private loadCachedGltfTexture(
    parser: GltfParserLike,
    textureIndex: number,
    sourceIndex: number,
    ctx: GlbParseTextureContext,
  ): Promise<THREE.Texture | null> | null {
    const json = parser.json;
    const textureDef = json.textures?.[textureIndex];
    const sourceDef = json.images?.[sourceIndex];
    if (!textureDef || !sourceDef) return null;

    const parseCacheKey = `${sourceDef.uri ?? sourceDef.bufferView}:${textureDef.sampler ?? ''}`;
    if (parser.textureCache?.[parseCacheKey]) {
      return parser.textureCache[parseCacheKey];
    }

    const canBitmap = canUseImageBitmapDecode();

    const promise = (async (): Promise<THREE.Texture | null> => {
      let baseTex: THREE.Texture;

      if (sourceDef.bufferView !== undefined) {
        const bufferView = (await parser.getDependency(
          'bufferView',
          sourceDef.bufferView,
        )) as ArrayBuffer;
        const mimeType = sourceDef.mimeType || 'image/webp';
        const contentKey = hashBufferContentKey(bufferView, mimeType);
        baseTex = await this.images.getOrDecode(
          contentKey,
          async () => {
            if (canBitmap) {
              const blob = new Blob([bufferView], { type: mimeType });
              return decodeBlobToBitmapTexture(blob);
            }
            const loaded = await parser.loadImageSource(sourceIndex, parser.textureLoader);
            if (!loaded) throw new Error(`Failed to decode embedded image ${sourceIndex}`);
            return loaded;
          },
          ctx.forceOriginExternal,
        );
      } else if (typeof sourceDef.uri === 'string') {
        const rawUri = sourceDef.uri;
        if (rawUri.startsWith('data:')) {
          return parser.loadTextureImage(textureIndex, sourceIndex, parser.textureLoader);
        }
        const extInfo = ctx.externalTargets.get(rawUri);
        const effectiveKey =
          extInfo?.effectiveKey ??
          normalizeAssetPath(ctx.glbDir ? `${ctx.glbDir}/${rawUri}` : rawUri);
        const sharedKey = `uri:${effectiveKey}`;

        baseTex = await this.images.getOrDecode(
          sharedKey,
          async () => {
            if (canBitmap) return this.decodeExternal(effectiveKey, extInfo?.url, ctx);
            const handler = parser.options?.manager?.getHandler?.(rawUri);
            const loaded = await parser.loadImageSource(sourceIndex, handler ?? parser.textureLoader);
            if (!loaded) throw new Error(`Failed to load external image '${effectiveKey}'`);
            return loaded;
          },
          ctx.forceOriginExternal,
        );
      } else {
        return null;
      }

      const texture = cloneTexture(baseTex, textureDef, sourceDef, json);
      parser.associations?.set?.(texture, { textures: textureIndex });
      return texture;
    })().catch((err) => {
      // Surface corrupt embedded GLB textures and any cached-blob decode failures so
      // GlbAssets.loadWithRepair() evicts & repairs the bad cache entry instead of rendering white models.
      if (
        sourceDef.bufferView !== undefined ||
        (!ctx.forceOriginExternal && (ctx.loadedMainFromCache || ctx.trackedBlobExternals.size > 0))
      ) {
        throw err;
      }
      return null;
    });

    if (parser.textureCache) {
      parser.textureCache[parseCacheKey] = promise;
    }
    return promise;
  }

  register(loader: GLTFLoader, ctx: GlbParseTextureContext): void {
    // 1. Override built-in EXT_texture_webp with module-singleton WebP probe + shared decoded cache
    loader.register((rawParser) => {
      const parser: GltfParserLike = rawParser;
      return {
        name: 'EXT_texture_webp',
        loadTexture: (textureIndex: number) => {
          const textureDef = parser.json.textures?.[textureIndex];
          const ext = textureDef?.extensions?.EXT_texture_webp;
          if (!ext || typeof ext.source !== 'number') return null;
          const sourceIndex = ext.source;
          return detectWebpSupportOnce().then((isSupported) => {
            if (isSupported) {
              return this.loadCachedGltfTexture(parser, textureIndex, sourceIndex, ctx);
            }
            if (parser.json.extensionsRequired?.includes('EXT_texture_webp')) {
              throw new Error('THREE.GLTFLoader: WebP required by asset but unsupported.');
            }
            return parser.loadTexture(textureIndex);
          }) as Promise<THREE.Texture>;
        },
      };
    });

    // 2. Deduplicate standard non-WebP GLB textures (e.g. stadium.glb / perimeter.glb shared textures)
    loader.register((rawParser) => {
      const parser: GltfParserLike = rawParser;
      return {
        name: 'SIMMASTER_shared_texture_cache',
        loadTexture: (textureIndex: number) => {
          const textureDef = parser.json.textures?.[textureIndex];
          if (!textureDef || typeof textureDef.source !== 'number') return null;
          const exts = textureDef.extensions;
          if (
            exts &&
            (exts.EXT_texture_webp || exts.KHR_texture_basisu || exts.EXT_texture_avif)
          ) {
            return null;
          }
          return this.loadCachedGltfTexture(
            parser,
            textureIndex,
            textureDef.source,
            ctx,
          ) as Promise<THREE.Texture> | null;
        },
      };
    });
  }
}
