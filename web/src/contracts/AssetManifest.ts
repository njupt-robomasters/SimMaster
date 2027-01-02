/**
 * Declarative Asset Manifest & 4-Stage Lazy Loader Contract.
 * Root `assets/manifest.json` MUST be served with `Cache-Control: no-cache`.
 */

export type AssetStage = 0 | 1 | 2 | 3;

/**
 * Optional 905 nm Near-Infrared reflectivity calibration parameters (for future Livox MID-360 calibration).
 * Stored inside robot/arena `materials.json` without breaking backward compatibility.
 */
export interface Nir905MaterialParams {
  /** Diffuse Lambertian reflectivity at 905 nm (0.0..1.0, maps to Livox 0..150) */
  rhoD: number;
  /** Specular metal highlight gain */
  ks: number;
  /** Specular angular lobe width */
  sigmaS: number;
  /** Modified Lambertian / Oren-Nayar incidence exponent (typically 0.75..0.85) */
  alpha: number;
  /** Retro-reflector gain (0 = non-retro, >0 maps into Livox 151..255 band) */
  gRetro: number;
  /** Acrylic/glass transmission probability (0 = opaque, 0..1 transparent fence) */
  tGlass: number;
}

export interface AssetFileEntry {
  /** Relative path under `assets/`, always POSIX forward slashes */
  path: string;
  /** Exact size in bytes (strictly < 26,214,400 = 25 MiB for CF Pages) */
  sizeBytes: number;
  /** Lowercase hex SHA-256 hash used for IndexedDB freshness validation */
  sha256: string;
  /** MIME type hint */
  contentType: string;
  /** Logical bundle id this file belongs to */
  bundleId: string;
  /** 0=Core UI, 1=On demand, 2=Scene props/combat cues/optional firmware, 3=Idle match music */
  stage: AssetStage;
  /** Optional compression format metadata */
  compression?: 'none' | 'meshopt' | 'webp' | 'meshopt+webp';
}

export interface AssetBundleInfo {
  id: string;
  labelKey: string;
  stage: AssetStage;
  kind: 'core' | 'arena' | 'venue' | 'robot' | 'robot-local' | 'audio';
  totalBytes: number;
  fileCount: number;
  dependencies: string[];
  /** Optional 2D top-down 905 nm floor reflectivity lookup texture path */
  floorNir905Path?: string;
}

export interface AssetManifest {
  schemaVersion: 1;
  appVersion: string;
  generatedAtIso: string;
  maxSingleFileBytes: number;
  totalBytes: number;
  bundles: Record<string, AssetBundleInfo>;
  files: AssetFileEntry[];
  /** Older file-only indexes omit the scene catalog. */
  arenas?: Array<{
    id: string;
    labelKey: string;
    enabled: boolean;
    assetPath: string;
    originMode?: 'red-bottom-left' | 'center';
    sizeM?: [number, number];
    bounds?: { minX: number; maxX: number; minY: number; maxY: number };
  }>;
  venues?: Array<{ id: string; labelKey: string; assetPath?: string; envPath?: string }>;
}

export interface AssetLoadProgress {
  phaseLabel: string;
  bundleId: string;
  currentFile: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number; // 0..100
  speedBytesPerSec: number;
  cachedFileCount: number;
  /** Files successfully transferred and verified during this load, excluding cache hits. */
  downloadedFileCount?: number;
  totalFileCount: number;
  /** Number of files refreshed because remote SHA-256 changed */
  updatedFileCount: number;
  isBlocking: boolean;
  canCancel: boolean;
  error: string | null;
}

export interface AssetCacheSummary {
  totalCachedBytes: number;
  totalCachedFiles: number;
  bundles: Array<{
    bundleId: string;
    cachedFiles: number;
    totalFiles: number;
    cachedBytes: number;
    totalBytes: number;
    isComplete: boolean;
  }>;
}
