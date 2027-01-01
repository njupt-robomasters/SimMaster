import { bytesToHex, sha256 } from '@/identity/cryptoPrimitives';
import type { RobotManifest } from './types';
import { readRobotArchive } from './robotZip/archive';
import { readRobotEcu, readRobotManifest } from './robotZip/manifest';
import { readRobotPhysics } from './robotZip/physics';
import type { RobotZipValidationIssue } from './robotZip/validation';
import { readRobotMaterials } from './robotZip/visual';

export type { RobotZipValidationIssue } from './robotZip/validation';

export interface LoadedRobotZipPackage {
  profileId: string;
  manifest: RobotManifest;
  materialsJson: Record<string, unknown>;
  ecuJson?: Record<string, unknown>;
  robotXml: string;
  visualBytes: Uint8Array;
  collisionMeshes: Array<{ relativePath: string; bytes: Uint8Array }>;
  manifestBlobUrl?: string;
  visualBlobUrl: string;
  materialsBlobUrl: string;
  physicsBlobUrl: string;
  meshBlobUrls: Record<string, string>;
  warnings: RobotZipValidationIssue[];
  dispose(): void;
}

export interface RobotZipValidationResult {
  valid: boolean;
  package?: LoadedRobotZipPackage;
  errors: RobotZipValidationIssue[];
  warnings: RobotZipValidationIssue[];
}

function createSafeBlobUrl(bytes: Uint8Array, mimeType: string, revokeList: string[]): string {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: mimeType }));
    revokeList.push(url);
    return url;
  }
  return `memory://${mimeType}/${bytes.byteLength}`;
}

// Only fully validated packages acquire blob URLs. Hash normalized paths for MCU reuse.
export async function loadRobotZipPackage(
  source: Uint8Array | ArrayBuffer | Blob,
): Promise<RobotZipValidationResult & { fileHashes: ReadonlyMap<string, string> }> {
  const bytes =
    source instanceof Uint8Array
      ? source
      : source instanceof ArrayBuffer
        ? new Uint8Array(source)
        : new Uint8Array(await source.arrayBuffer());
  const { files, ...result } = inspectPackage(bytes);
  // The same files may be packed under another wrapper or with new ZIP timestamps.
  // Compare normalized entries (including firmware) to avoid interrupting a running MCU.
  const fileHashes = new Map<string, string>();
  try {
    if (files) {
      for (const [path, data] of files) fileHashes.set(path, bytesToHex(await sha256(data)));
    }
    return { ...result, fileHashes };
  } catch (error) {
    result.package?.dispose();
    throw error;
  }
}

export function loadRobotZipPackageSync(zipBytes: Uint8Array): RobotZipValidationResult {
  const { files: _files, ...result } = inspectPackage(zipBytes);
  return result;
}

function inspectPackage(zipBytes: Uint8Array): RobotZipValidationResult & { files?: Map<string, Uint8Array> } {
  const errors: RobotZipValidationIssue[] = [];
  const warnings: RobotZipValidationIssue[] = [];
  const archive = readRobotArchive(zipBytes, errors);
  if (!archive) return { valid: false, errors, warnings };
  const { files, rootFolderName } = archive;

  const manifestBytes = files.get('robot.json');
  if (!manifestBytes) {
    errors.push({ stage: 'robot.json', severity: 'error', message: 'Missing required robot.json manifest.' });
    return { valid: false, errors, warnings };
  }
  const manifest = readRobotManifest(manifestBytes, errors);
  if (!manifest) return { valid: false, errors, warnings };

  if (rootFolderName && rootFolderName !== manifest.profileId) {
    warnings.push({
      stage: 'archive',
      severity: 'warning',
      message: `Top-level folder '${rootFolderName}' differs from profileId '${manifest.profileId}'.`,
    });
  }

  // Check required files exist
  const visualBytes = files.get(manifest.visualPath);
  const materialsBytes = files.get(manifest.materialsPath);
  const physicsBytes = files.get(manifest.physicsPath);

  if (!visualBytes) {
    errors.push({ stage: 'visualPath', severity: 'error', message: `Missing visual file '${manifest.visualPath}'.` });
  }
  if (!materialsBytes) {
    errors.push({
      stage: 'materialsPath',
      severity: 'error',
      message: `Missing materials file '${manifest.materialsPath}'.`,
    });
  }
  if (!physicsBytes) {
    errors.push({
      stage: 'physicsPath',
      severity: 'error',
      message: `Missing physics file '${manifest.physicsPath}'.`,
    });
  }
  if (errors.length > 0 || !visualBytes || !materialsBytes || !physicsBytes) {
    return { valid: false, errors, warnings };
  }

  const { robotXml, bodies, collisionMeshes } = readRobotPhysics(physicsBytes, manifest, files, errors);
  const materialsJson = readRobotMaterials(visualBytes, materialsBytes, manifest, bodies, errors);
  const ecu = readRobotEcu(files, bodies, errors, warnings);
  if (errors.length > 0 || !materialsJson || !ecu) {
    return { valid: false, errors, warnings };
  }
  const { ecuJson, ecuMetadata } = ecu;

  const revokeList: string[] = [];
  const manifestBlobUrl = createSafeBlobUrl(manifestBytes, 'application/json', revokeList);
  const visualBlobUrl = createSafeBlobUrl(visualBytes, 'model/gltf-binary', revokeList);
  const materialsBlobUrl = createSafeBlobUrl(materialsBytes, 'application/json', revokeList);
  const physicsBlobUrl = createSafeBlobUrl(physicsBytes, 'application/xml', revokeList);
  const meshBlobUrls: Record<string, string> = {};
  for (const m of collisionMeshes) {
    meshBlobUrls[m.relativePath] = createSafeBlobUrl(m.bytes, 'model/stl', revokeList);
  }

  const pkg: LoadedRobotZipPackage = {
    profileId: manifest.profileId,
    manifest: { ...manifest, ...ecuMetadata },
    materialsJson,
    ecuJson,
    robotXml,
    visualBytes,
    collisionMeshes,
    manifestBlobUrl,
    visualBlobUrl,
    materialsBlobUrl,
    physicsBlobUrl,
    meshBlobUrls,
    warnings,
    dispose: () => {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        for (const url of revokeList) {
          URL.revokeObjectURL(url);
        }
      }
      revokeList.length = 0;
    },
  };

  return { valid: true, package: pkg, errors, warnings, files };
}
