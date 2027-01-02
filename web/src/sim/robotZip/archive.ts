import { Unzip, UnzipInflate, unzipSync, zipSync } from 'fflate';
import { isRobotBodyPath, isRobotLocalPath, isSafeRelativePath, MAX_ASSET_BYTES } from '@/contracts/RobotAssetPaths';
import type { RobotZipValidationIssue } from './validation';

const MAX_ARCHIVE_FILES = 256;
export const MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024; // 128 MiB zip-bomb guard
const STREAM_PUSH_CHUNK_BYTES = 4096;

class ZipArchiveLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipArchiveLimitError';
  }
}

/**
 * Unpacks a ZIP archive with two-stage ZIP-bomb defense:
 * 1) Check the central directory, entry count, paths, and declared sizes without inflating any data.
 * 2) Streaming `fflate.Unzip` + `UnzipInflate` fed in 4 KiB slices with a live emitted-byte cap so
 *    forged-header ZIP bombs abort immediately before allocating more than `maxUncompressedBytes`.
 */
function unzipWithSafetyLimits(
  zipBytes: Uint8Array,
  maxFiles = MAX_ARCHIVE_FILES,
  maxUncompressedBytes = MAX_UNCOMPRESSED_BYTES,
): Record<string, Uint8Array> {
  const limitMiB = Math.round(maxUncompressedBytes / (1024 * 1024));
  let declaredEntries = 0;
  let declaredBytes = 0;
  const declaredPaths = new Set<string>();
  const encoder = new TextEncoder();
  if (zipBytes.length > maxUncompressedBytes) {
    throw new ZipArchiveLimitError(`Zip archive exceeds maximum size (${limitMiB} MiB).`);
  }

  unzipSync(zipBytes, {
    filter(info) {
      if (++declaredEntries > maxFiles) {
        throw new ZipArchiveLimitError(`Zip archive exceeds maximum file limit (${maxFiles}).`);
      }
      const directory = info.name.endsWith('/');
      if (((info.attrs >>> 16) & 0xf000) === 0xa000 || encoder.encode(info.name).length > 512 ||
          !isSafeRelativePath(directory ? info.name.slice(0, -1) : info.name)) {
        throw new ZipArchiveLimitError(`Unsafe file path in zip: '${info.name}'.`);
      }
      if (directory) return false;
      if (info.originalSize > MAX_ASSET_BYTES) {
        throw new ZipArchiveLimitError(`File exceeds 25 MiB: '${info.name}'.`);
      }
      if (declaredPaths.has(info.name)) throw new ZipArchiveLimitError(`Duplicate file '${info.name}'.`);
      declaredPaths.add(info.name);
      declaredBytes += info.originalSize;
      if (declaredBytes > maxUncompressedBytes) {
        throw new ZipArchiveLimitError(`Uncompressed zip size exceeds safety limit (${limitMiB} MiB).`);
      }
      return false;
    },
  });
  const declaredFiles = declaredPaths.size;

  const entries: Record<string, Uint8Array> = Object.create(null);
  let streamFiles = 0;
  let streamBytes = 0;
  let abortError: Error | null = null;

  const unzipper = new Unzip((file) => {
    if (abortError) return;
    if (file.name.endsWith('/')) return;

    streamFiles += 1;
    if (streamFiles > maxFiles) {
      abortError = new ZipArchiveLimitError(`Zip archive exceeds maximum file limit (${maxFiles}).`);
      return;
    }
    if (!isSafeRelativePath(file.name)) {
      abortError = new ZipArchiveLimitError(`Unsafe file path in zip: '${file.name}'.`);
      return;
    }
    if (!declaredPaths.delete(file.name)) {
      abortError = new ZipArchiveLimitError(`Inconsistent ZIP entry '${file.name}'.`);
      return;
    }
    if (file.compression !== 0 && file.compression !== 8) {
      abortError = new Error(`Unsupported zip compression method ${file.compression} for '${file.name}'.`);
      return;
    }
    if (
      typeof file.originalSize === 'number' &&
      Number.isFinite(file.originalSize) &&
      streamBytes + file.originalSize > maxUncompressedBytes
    ) {
      abortError = new ZipArchiveLimitError(
        `Uncompressed zip size exceeds safety limit (${limitMiB} MiB).`,
      );
      return;
    }

    const chunks: Uint8Array[] = [];
    let fileBytes = 0;

    file.ondata = (err, data, final) => {
      if (abortError) return;
      if (err) {
        abortError = err;
        chunks.length = 0;
        return;
      }
      if (data && data.byteLength > 0) {
        if (fileBytes + data.byteLength > MAX_ASSET_BYTES) {
          abortError = new ZipArchiveLimitError(`File exceeds 25 MiB: '${file.name}'.`);
          chunks.length = 0;
          file.terminate();
          return;
        }
        streamBytes += data.byteLength;
        if (streamBytes > maxUncompressedBytes) {
          abortError = new ZipArchiveLimitError(
            `Uncompressed zip size exceeds safety limit (${limitMiB} MiB).`,
          );
          chunks.length = 0;
          file.terminate();
          return;
        }
        chunks.push(data.slice());
        fileBytes += data.byteLength;
      }
      if (final) {
        if (chunks.length === 0) {
          entries[file.name] = new Uint8Array(0);
        } else if (chunks.length === 1) {
          entries[file.name] = chunks[0];
        } else {
          const merged = new Uint8Array(fileBytes);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          entries[file.name] = merged;
        }
        chunks.length = 0;
      }
    };

    try {
      file.start();
    } catch (err) {
      abortError = err instanceof Error ? err : new Error(String(err));
    }
  });
  unzipper.register(UnzipInflate);

  for (let offset = 0; offset < zipBytes.byteLength; offset += STREAM_PUSH_CHUNK_BYTES) {
    const end = Math.min(zipBytes.byteLength, offset + STREAM_PUSH_CHUNK_BYTES);
    const isFinal = end >= zipBytes.byteLength;
    unzipper.push(zipBytes.subarray(offset, end), isFinal);
    if (abortError) {
      throw abortError;
    }
  }
  if (abortError) {
    throw abortError;
  }

  if (declaredPaths.size || Object.keys(entries).length !== declaredFiles) {
    throw new ZipArchiveLimitError('Incomplete ZIP entries.');
  }
  return entries;
}

function normalizeArchiveEntries(
  rawEntries: Record<string, Uint8Array>,
  errors: RobotZipValidationIssue[],
): { files: Map<string, Uint8Array>; rootFolderName: string | null } {
  const files = new Map<string, Uint8Array>();
  const rawNames = Object.keys(rawEntries).filter((k) => !k.endsWith('/'));

  if (rawNames.length === 0) {
    errors.push({ stage: 'archive', severity: 'error', message: 'Zip archive contains no files.' });
    return { files, rootFolderName: null };
  }
  if (rawNames.length > MAX_ARCHIVE_FILES) {
    errors.push({
      stage: 'archive',
      severity: 'error',
      message: `Zip archive exceeds maximum file limit (${MAX_ARCHIVE_FILES}).`,
    });
    return { files, rootFolderName: null };
  }

  let totalBytes = 0;
  for (const name of rawNames) {
    if (!isSafeRelativePath(name)) {
      errors.push({ stage: 'archive', severity: 'error', message: `Unsafe file path in zip: '${name}'.` });
      return { files: new Map(), rootFolderName: null };
    }
    const size = rawEntries[name].byteLength;
    if (size > MAX_ASSET_BYTES) {
      errors.push({ stage: 'archive', severity: 'error', message: `File exceeds 25 MiB: '${name}'.` });
      return { files: new Map(), rootFolderName: null };
    }
    totalBytes += size;
    if (totalBytes > MAX_UNCOMPRESSED_BYTES) {
      errors.push({
        stage: 'archive',
        severity: 'error',
        message: 'Uncompressed zip size exceeds safety limit (128 MiB).',
      });
      return { files: new Map(), rootFolderName: null };
    }
  }

  // Detect optional single top-level wrapper folder (e.g. "my_robot/robot.json")
  let rootFolderName: string | null = null;
  const hasTopLevelManifest = rawNames.includes('robot.json');
  if (!hasTopLevelManifest) {
    const firstSegments = new Set(rawNames.map((n) => n.split('/')[0]));
    if (firstSegments.size === 1) {
      const folder = Array.from(firstSegments)[0];
      if (rawNames.includes(`${folder}/robot.json`)) {
        rootFolderName = folder;
      }
    }
  }

  const prefix = rootFolderName ? `${rootFolderName}/` : '';
  const normalized = new Set<string>();
  for (const name of rawNames) {
    const rel = prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
    const key = rel.toLowerCase();
    if (!isSafeRelativePath(rel) || normalized.has(key) || key.endsWith('/robot.json')) {
      errors.push({ stage: 'archive', severity: 'error', message: `Invalid normalized path '${rel}'.` });
      continue;
    }
    normalized.add(key);
    files.set(rel, rawEntries[name]);
  }

  return { files, rootFolderName };
}

export function readRobotArchive(zipBytes: Uint8Array, errors: RobotZipValidationIssue[]) {
  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipWithSafetyLimits(zipBytes);
  } catch (err) {
    errors.push({
      stage: 'archive',
      severity: 'error',
      message:
        err instanceof ZipArchiveLimitError
          ? err.message
          : `Failed to unzip package: ${err instanceof Error ? err.message : String(err)}`,
    });
    return null;
  }
  const archive = normalizeArchiveEntries(unzipped, errors);
  const bodyFiles = new Map<string, Uint8Array>();
  const localFiles = new Map<string, Uint8Array>();
  for (const [path, bytes] of archive.files) {
    if (isRobotLocalPath(path)) {
      localFiles.set(path, bytes);
    } else if (isRobotBodyPath(path)) {
      bodyFiles.set(path, bytes);
    } else {
      errors.push({ stage: 'archive', severity: 'error', message: `Invalid robot asset path: '${path}'.` });
    }
  }
  return errors.length ? null : { ...archive, bodyFiles, localFiles };
}

/** Strip wrapper, ZIP metadata and all local files. Identical bodies yield identical archives. */
export function packRobotBody(bodyFiles: ReadonlyMap<string, Uint8Array>): Blob {
  const ordered = Array.from(bodyFiles.keys()).sort().map(path => [path, bodyFiles.get(path)!]);
  const bytes = zipSync(Object.fromEntries(ordered), { level: 6, mtime: new Date(1980, 0, 1) });
  return new Blob([new Uint8Array(bytes)], { type: 'application/zip' });
}
