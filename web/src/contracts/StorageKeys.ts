/** IndexedDB database name for the active asset cache. */
export const ASSET_CACHE_DB_NAME = 'simmaster-assets';

/** Thrown when a downloaded or cached asset fails size, MIME, or SHA-256 verification. */
export class AssetIntegrityError extends Error {}
