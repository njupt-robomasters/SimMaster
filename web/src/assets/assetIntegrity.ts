import { AssetIntegrityError, type AssetFileEntry } from '@/contracts';
import { MAX_ASSET_BYTES } from '@/contracts/RobotAssetPaths';
import { bytesToHex, sha256Sync } from '@/contracts/cryptoPrimitives';
import type { CachedAssetMeta, CachedAssetRecord } from './assetDb';

export { AssetIntegrityError };

const aliases: Record<string, readonly string[]> = {
  'text/javascript': ['application/javascript'],
  'application/json': ['text/json', 'text/plain'],
  'application/xml': ['text/xml', 'text/plain'],
  'image/vnd.radiance': ['image/x-hdr', 'image/hdr', 'image/x-radiance'],
  'audio/mpeg': ['audio/mp3', 'audio/x-mp3', 'audio/mpeg3'],
  'model/gltf-binary': ['application/gltf-buffer', 'model/gltf+binary'],
  'model/stl': ['application/sla', 'application/vnd.ms-pki.stl', 'application/x-navistyle'],
  'application/octet-stream': ['application/x-elf', 'application/x-executable', 'application/x-object'],
};

type IntegrityEntry = Pick<AssetFileEntry, 'path' | 'contentType' | 'sizeBytes' | 'sha256'>;

function mime(type: string): string {
  return type.split(';', 1)[0].trim().toLowerCase();
}

function matchesMime(expected: string, actual?: string | null): boolean {
  // Some static hosts do not know GLB, HDR or firmware extensions. Exact size and digest
  // remain mandatory even when a server supplies a generic binary type or no type at all.
  if (!actual) return true;
  const value = mime(actual);
  const kind = mime(expected);
  return value === kind || value === 'application/octet-stream' || value === 'binary/octet-stream' ||
    Boolean(aliases[kind]?.includes(value));
}

export function matchesAsset(meta: CachedAssetMeta | undefined, entry: AssetFileEntry): boolean {
  return Boolean(meta && meta.sha256 === entry.sha256 && meta.sizeBytes === entry.sizeBytes &&
    meta.contentType && matchesMime(entry.contentType, meta.contentType));
}

/** Server MIME aliases are allowed on download. A renamed local file must match the declared type. */
export function sameAssetContent(meta: IntegrityEntry, entry: AssetFileEntry): boolean {
  return meta.sha256 === entry.sha256 && meta.sizeBytes === entry.sizeBytes &&
    mime(meta.contentType) === mime(entry.contentType);
}

export function validateEntry(entry: IntegrityEntry, maxBytes = MAX_ASSET_BYTES): void {
  if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0 || entry.sizeBytes > Math.min(MAX_ASSET_BYTES, maxBytes)) {
    throw new AssetIntegrityError('Invalid asset size: ' + entry.path);
  }
  if (!/^[0-9a-f]{64}$/.test(entry.sha256)) throw new AssetIntegrityError('Invalid SHA-256: ' + entry.path);
  if (typeof entry.contentType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(mime(entry.contentType)) ||
      mime(entry.contentType) === 'text/html') {
    throw new AssetIntegrityError('Invalid MIME type: ' + entry.path);
  }
}

export async function verifyBytes(entry: IntegrityEntry, bytes: ArrayBuffer, contentType?: string | null): Promise<void> {
  if (!matchesMime(entry.contentType, contentType)) throw new AssetIntegrityError('MIME mismatch for ' + entry.path + ': ' + contentType);
  if (bytes.byteLength !== entry.sizeBytes) throw new AssetIntegrityError('Size mismatch for ' + entry.path);
  const digest = typeof globalThis.crypto?.subtle?.digest === 'function'
    ? new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    : sha256Sync(new Uint8Array(bytes));
  if (bytesToHex(digest) !== entry.sha256) throw new AssetIntegrityError('SHA-256 mismatch for ' + entry.path);
}

/**
 * Fast metadata-only validation for schema v3 persisted records.
 * Every v3 write is SHA-256 verified before entering IndexedDB; startup scans and reads
 * check metadata + blob size/MIME without rehashing hundreds of MiB of Blobs.
 * Decode failures still trigger single-entry self-heal (`decodeWithSelfHeal`).
 */
export function validStoredAssetMeta(record: CachedAssetRecord | null | undefined): boolean {
  if (!record || typeof record !== 'object' || typeof record.path !== 'string' || !record.path) {
    return false;
  }
  try {
    validateEntry(record);
    const blob = record.blob as Partial<Blob> | null | undefined;
    if (!blob || typeof blob !== 'object' || blob.size !== record.sizeBytes) {
      return false;
    }
    return matchesMime(record.contentType, blob.type);
  } catch {
    return false;
  }
}

/** Deep content verification (re-hashes the full Blob). Reserved for explicit verification paths. */
export async function validStoredAsset(record: CachedAssetRecord): Promise<boolean> {
  try {
    if (!validStoredAssetMeta(record)) return false;
    await verifyBytes(record, await record.blob.arrayBuffer(), record.blob.type);
    return true;
  } catch {
    return false;
  }
}

/** The Fetch body is already decompressed. Bound the stream by the manifest, not Content-Length. */
export async function readAssetResponse(
  entry: AssetFileEntry,
  response: Response,
  signal?: AbortSignal,
  onChunk?: (bytes: number) => void,
): Promise<ArrayBuffer> {
  const type = response.headers.get('Content-Type');
  if (!matchesMime(entry.contentType, type)) {
    await response.body?.cancel().catch(() => {});
    throw new AssetIntegrityError('MIME mismatch for ' + entry.path + ': ' + type);
  }
  const reader = response.body?.getReader?.();
  let bytes: ArrayBuffer;
  if (reader) {
    const data = new Uint8Array(entry.sizeBytes);
    let offset = 0;
    try {
      while (true) {
        signal?.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        if (offset + value.byteLength > data.byteLength) throw new AssetIntegrityError('Size mismatch for ' + entry.path);
        data.set(value, offset);
        offset += value.byteLength;
        onChunk?.(value.byteLength);
      }
      if (offset !== data.byteLength) throw new AssetIntegrityError('Size mismatch for ' + entry.path);
      bytes = data.buffer;
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  } else {
    bytes = await response.arrayBuffer();
    onChunk?.(bytes.byteLength);
  }
  await verifyBytes(entry, bytes);
  signal?.throwIfAborted();
  return bytes;
}
