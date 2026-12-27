import { Unzip, UnzipInflate, unzipSync } from 'fflate';
import type { RobotManifest } from './types';

export interface RobotZipValidationIssue {
  stage: string;
  severity: 'error' | 'warning';
  message: string;
}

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

const MAX_ARCHIVE_FILES = 256;
const MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024; // 128 MiB zip-bomb guard
const STREAM_PUSH_CHUNK_BYTES = 4096;
const PROFILE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

class ZipArchiveLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipArchiveLimitError';
  }
}

/**
 * Unpacks a ZIP archive with two-stage ZIP-bomb defense:
 * 1) Zero-allocation central-directory pre-flight validating EOCD, file count, paths, and declared sizes.
 * 2) Streaming `fflate.Unzip` + `UnzipInflate` fed in 4 KiB slices with a live emitted-byte cap so
 *    forged-header ZIP bombs abort immediately before allocating more than `maxUncompressedBytes`.
 */
function unzipWithSafetyLimits(
  zipBytes: Uint8Array,
  maxFiles = MAX_ARCHIVE_FILES,
  maxUncompressedBytes = MAX_UNCOMPRESSED_BYTES,
): Record<string, Uint8Array> {
  const limitMiB = Math.round(maxUncompressedBytes / (1024 * 1024));
  let declaredFiles = 0;
  let declaredBytes = 0;

  unzipSync(zipBytes, {
    filter(info) {
      if (info.name.endsWith('/')) return false;
      declaredFiles += 1;
      if (declaredFiles > maxFiles) {
        throw new ZipArchiveLimitError(`Zip archive exceeds maximum file limit (${maxFiles}).`);
      }
      if (!isSafeRelativePath(info.name)) {
        throw new ZipArchiveLimitError(`Unsafe file path in zip: '${info.name}'.`);
      }
      declaredBytes += info.originalSize;
      if (declaredBytes > maxUncompressedBytes) {
        throw new ZipArchiveLimitError(`Uncompressed zip size exceeds safety limit (${limitMiB} MiB).`);
      }
      return false;
    },
  });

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

  return entries;
}
const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_JSON_CHUNK = 0x4e4f534a; // "JSON"
const GLB_BIN_CHUNK = 0x004e4942; // "BIN\0"

function isFiniteNumber(v: unknown, min = -Infinity, max = Infinity): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isVec3Array(v: unknown): v is [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    isFiniteNumber(v[0]) &&
    isFiniteNumber(v[1]) &&
    isFiniteNumber(v[2])
  );
}

function vec3LengthSq(v: [number, number, number]): number {
  return v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
}

function isSafeRelativePath(path: string): boolean {
  if (!path || path.includes('\\') || path.includes(':') || path.includes('\0')) return false;
  if (path.startsWith('/')) return false;
  const parts = path.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false;
    if (part !== part.replace(/[ .]+$/, '')) return false;
  }
  return true;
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

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function parseJsonStrict(bytes: Uint8Array, stage: string, errors: RobotZipValidationIssue[]): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(decodeUtf8(bytes)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push({ stage, severity: 'error', message: `${stage} must be a JSON object.` });
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    errors.push({
      stage,
      severity: 'error',
      message: `Invalid JSON in ${stage}: ${err instanceof Error ? err.message : String(err)}`,
    });
    return null;
  }
}

interface ParsedXmlSummary {
  bodies: Set<string>;
  joints: Map<string, { type: string; parentBody: string | null }>;
  actuators: Set<string>;
  tendons: Set<string>;
  meshFiles: string[];
  hasMujocoRoot: boolean;
  hasInclude: boolean;
  baseLinkFound: boolean;
  rootFreeCount: number;
  baseLinkHasRootFree: boolean;
  invalidJointType: string | null;
}

/**
 * Lightweight, dependency-free MJCF XML structural parser that works identically
 * in browsers, Web Workers, and Node/Vitest without relying on DOMParser.
 */
function inspectMujocoXml(xml: string): ParsedXmlSummary {
  const bodies = new Set<string>();
  const joints = new Map<string, { type: string; parentBody: string | null }>();
  const actuators = new Set<string>();
  const tendons = new Set<string>();
  const meshFiles: string[] = [];

  // Strip XML comments
  const cleaned = xml.replace(/<!--[\s\S]*?-->/g, '');
  const hasMujocoRoot = /<mujoco[\s>]/i.test(cleaned) && /<\/mujoco>/i.test(cleaned);
  const hasInclude = /<include[\s/>]/i.test(cleaned);

  let baseLinkFound = false;
  let rootFreeCount = 0;
  let baseLinkHasRootFree = false;
  let invalidJointType: string | null = null;

  const bodyStack: string[] = [];
  let inActuator = false;
  let inTendon = false;
  let inAsset = false;

  const tokenRegex = /<\/?([a-zA-Z_][\w:-]*)([^>]*?)(\/?)>/g;
  let match: RegExpExecArray | null;

  const getAttr = (attrs: string, name: string): string | null => {
    const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    const m = re.exec(attrs);
    return m ? (m[1] ?? m[2] ?? '') : null;
  };

  while ((match = tokenRegex.exec(cleaned)) !== null) {
    const full = match[0];
    const tag = match[1].toLowerCase();
    const attrs = match[2] ?? '';
    const selfClosing = match[3] === '/';
    const isClosing = full.startsWith('</');

    if (isClosing) {
      if (tag === 'body' && bodyStack.length > 0) bodyStack.pop();
      else if (tag === 'actuator') inActuator = false;
      else if (tag === 'tendon') inTendon = false;
      else if (tag === 'asset') inAsset = false;
      continue;
    }

    if (tag === 'actuator' && !selfClosing) {
      inActuator = true;
      continue;
    }
    if (tag === 'tendon' && !selfClosing) {
      inTendon = true;
      continue;
    }
    if (tag === 'asset' && !selfClosing) {
      inAsset = true;
      continue;
    }

    if (tag === 'body') {
      const name = getAttr(attrs, 'name') ?? '';
      if (name) {
        bodies.add(name);
        if (name === 'base_link') baseLinkFound = true;
      }
      if (!selfClosing) bodyStack.push(name);
      continue;
    }

    if (tag === 'freejoint') {
      rootFreeCount++;
      const name = getAttr(attrs, 'name');
      const currentBody = bodyStack[bodyStack.length - 1] ?? null;
      if (currentBody === 'base_link' && name === 'root_free') {
        baseLinkHasRootFree = true;
      }
      continue;
    }

    if (tag === 'joint' && bodyStack.length > 0) {
      const name = getAttr(attrs, 'name');
      const jType = getAttr(attrs, 'type') ?? 'hinge';
      if (jType !== 'hinge' && jType !== 'slide') {
        invalidJointType = jType;
      }
      if (name) {
        joints.set(name, { type: jType, parentBody: bodyStack[bodyStack.length - 1] ?? null });
      }
      continue;
    }

    if (inActuator) {
      const jName = getAttr(attrs, 'joint');
      if (jName) actuators.add(jName);
      continue;
    }

    if (inTendon && tag === 'spatial') {
      const tName = getAttr(attrs, 'name');
      if (tName) tendons.add(tName);
      continue;
    }

    if (inAsset && tag === 'mesh') {
      const file = getAttr(attrs, 'file');
      if (file) meshFiles.push(file);
    }
  }

  return {
    bodies,
    joints,
    actuators,
    tendons,
    meshFiles,
    hasMujocoRoot,
    hasInclude,
    baseLinkFound,
    rootFreeCount,
    baseLinkHasRootFree,
    invalidJointType,
  };
}

interface ParsedGlbSummary {
  nodes: Set<string>;
  nodeCount: number;
  materials: string[];
}

// EXT_meshopt_compression reserves a virtual buffer for decoded data. Its bytes
// live in the GLB's single BIN chunk, just like the uncompressed buffer views.
function hasMeshoptFallback(gltf: Record<string, unknown>, buffers: unknown[]): boolean {
  const ext = 'EXT_meshopt_compression';
  if (buffers.length !== 2 || !Array.isArray(gltf.extensionsRequired) || !gltf.extensionsRequired.includes(ext)) {
    return false;
  }
  const fallback = buffers[1] as { byteLength?: number; extensions?: Record<string, { fallback?: boolean }> };
  if (!fallback || typeof fallback !== 'object' || 'uri' in fallback || fallback.extensions?.[ext]?.fallback !== true ||
      !isFiniteNumber(fallback.byteLength, 1, MAX_UNCOMPRESSED_BYTES)) return false;
  if (!Array.isArray(gltf.bufferViews)) return false;
  const views = gltf.bufferViews.filter((view) => view?.buffer === 1);
  return views.length > 0 && views.every((view) => view.extensions?.[ext]?.buffer === 0);
}

function inspectGlb(bytes: Uint8Array, errors: RobotZipValidationIssue[]): ParsedGlbSummary | null {
  const stage = 'model/robot.glb';
  if (bytes.byteLength < 28) {
    errors.push({ stage, severity: 'error', message: 'GLB file is too short to contain valid header and chunks.' });
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const totalLength = view.getUint32(8, true);
  if (magic !== GLB_MAGIC || version !== 2 || totalLength !== bytes.byteLength) {
    errors.push({ stage, severity: 'error', message: 'Invalid GLB header magic, version, or byte length.' });
    return null;
  }

  const jsonChunkLen = view.getUint32(12, true);
  const jsonChunkType = view.getUint32(16, true);
  if (jsonChunkLen <= 0 || jsonChunkLen > bytes.byteLength - 28 || jsonChunkType !== GLB_JSON_CHUNK) {
    errors.push({ stage, severity: 'error', message: 'Invalid GLB JSON chunk.' });
    return null;
  }

  const jsonBytes = bytes.subarray(20, 20 + jsonChunkLen);
  const gltf = parseJsonStrict(jsonBytes, `${stage} (JSON chunk)`, errors);
  if (!gltf) return null;

  const buffers = gltf.buffers;
  if (!Array.isArray(buffers) || !buffers[0] || typeof buffers[0] !== 'object' ||
      (buffers.length !== 1 && !hasMeshoptFallback(gltf, buffers))) {
    errors.push({ stage, severity: 'error', message: 'GLB must declare exactly one embedded buffer.' });
    return null;
  }
  const buffer0 = buffers[0] as Record<string, unknown>;
  if ('uri' in buffer0) {
    errors.push({ stage, severity: 'error', message: 'GLB buffers must be embedded (no external uri).' });
    return null;
  }

  const binOffset = 20 + jsonChunkLen;
  if (binOffset + 8 > bytes.byteLength) {
    errors.push({ stage, severity: 'error', message: 'Missing GLB binary chunk header.' });
    return null;
  }
  const binChunkLen = view.getUint32(binOffset, true);
  const binChunkType = view.getUint32(binOffset + 4, true);
  const declaredBinLen = typeof buffer0.byteLength === 'number' ? buffer0.byteLength : -1;
  if (
    binChunkType !== GLB_BIN_CHUNK ||
    bytes.byteLength - (binOffset + 8) !== binChunkLen ||
    declaredBinLen < 0 ||
    binChunkLen < declaredBinLen ||
    binChunkLen - declaredBinLen > 3
  ) {
    errors.push({ stage, severity: 'error', message: 'Invalid GLB binary chunk length or type.' });
    return null;
  }

  const rawNodes = Array.isArray(gltf.nodes) ? gltf.nodes : [];
  const nodes = new Set<string>();
  for (const n of rawNodes) {
    if (n && typeof n === 'object' && isNonEmptyString((n as Record<string, unknown>).name)) {
      nodes.add((n as Record<string, unknown>).name as string);
    }
  }
  if (!nodes.has('base_link') || rawNodes.length > 28) {
    errors.push({
      stage,
      severity: 'error',
      message: 'GLB must contain a base_link node and at most 28 nodes.',
    });
  }

  const rawMats = Array.isArray(gltf.materials) ? gltf.materials : [];
  const materials: string[] = [];
  for (const m of rawMats) {
    if (m && typeof m === 'object' && isNonEmptyString((m as Record<string, unknown>).name)) {
      materials.push((m as Record<string, unknown>).name as string);
    }
  }

  return { nodes, nodeCount: rawNodes.length, materials };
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
    totalBytes += rawEntries[name].byteLength;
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
  for (const name of rawNames) {
    const rel = prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
    if (!isSafeRelativePath(rel)) {
      errors.push({ stage: 'archive', severity: 'error', message: `Invalid normalized path '${rel}'.` });
      continue;
    }
    files.set(rel, rawEntries[name]);
  }

  return { files, rootFolderName };
}

function validateManifestSchema(
  raw: Record<string, unknown>,
  errors: RobotZipValidationIssue[],
): RobotManifest | null {
  const stage = 'robot.json';
  const req = (cond: boolean, msg: string) => {
    if (!cond) errors.push({ stage, severity: 'error', message: msg });
  };

  req(raw.schemaVersion === 4, 'expected schemaVersion 4');
  req(raw.coordinateConvention === 'mujoco_z_up', 'expected coordinateConvention mujoco_z_up');
  req(
    isNonEmptyString(raw.profileId) && PROFILE_ID_REGEX.test(raw.profileId),
    'invalid profileId (must match ^[A-Za-z0-9_-]{1,64}$)',
  );
  req(isNonEmptyString(raw.displayNameKey), 'missing displayNameKey');
  req(isNonEmptyString(raw.visualPath) && isSafeRelativePath(raw.visualPath), 'invalid visualPath');
  req(isNonEmptyString(raw.materialsPath) && isSafeRelativePath(raw.materialsPath), 'invalid materialsPath');
  req(isNonEmptyString(raw.physicsPath) && isSafeRelativePath(raw.physicsPath), 'invalid physicsPath');

  const syncJoints = raw.syncJoints;
  req(
    Array.isArray(syncJoints) &&
      syncJoints.length > 0 &&
      syncJoints.length <= 64 &&
      syncJoints.every((x) => isNonEmptyString(x)) &&
      new Set(syncJoints).size === syncJoints.length,
    'syncJoints must contain 1..64 unique non-empty names',
  );

  const standing = raw.standingPose as Record<string, unknown> | undefined;
  req(
    Boolean(
      standing &&
        typeof standing === 'object' &&
        isFiniteNumber(standing.baseHeightM, 0) &&
        isFiniteNumber(standing.wheelRadiusM, 1e-6) &&
        isFiniteNumber(standing.collisionRadiusM, 1e-6) &&
        isFiniteNumber(standing.collisionHeightM, 1e-6) &&
        isFiniteNumber(standing.bodyHeightM, 1e-6),
    ),
    'invalid standingPose dimensions',
  );

  const joints = raw.joints as Record<string, Record<string, unknown>> | undefined;
  const gYaw = joints?.gimbalYaw;
  const gPitch = joints?.gimbalPitch;
  req(
    Boolean(gYaw && isNonEmptyString(gYaw.joint) && isNonEmptyString(gYaw.link)),
    'missing joints.gimbalYaw',
  );
  req(
    Boolean(
      gPitch &&
        isNonEmptyString(gPitch.joint) &&
        isNonEmptyString(gPitch.link) &&
        isFiniteNumber(gPitch.minDeg, -180, 180) &&
        isFiniteNumber(gPitch.maxDeg, (gPitch.minDeg as number) ?? -180, 180),
    ),
    'invalid joints.gimbalPitch',
  );

  const directDrive = raw.directDrive as Record<string, unknown> | undefined;
  req(
    Boolean(
      directDrive &&
        isFiniteNumber(directDrive.maxSpeedMps, 1e-6) &&
        isFiniteNumber(directDrive.accelMps2, 1e-6) &&
        isFiniteNumber(directDrive.stopDecelMps2, 1e-6) &&
        isFiniteNumber(directDrive.spinTopAccelRadS2, 1e-6) &&
        isFiniteNumber(directDrive.jumpVelocityMps, 0),
    ),
    'invalid directDrive limits',
  );

  const kin = raw.kinematics as Record<string, unknown> | undefined;
  req(
    Boolean(
      kin &&
        Array.isArray(kin.wheelJoints) &&
        kin.wheelJoints.length >= 2 &&
        typeof kin.canStrafe === 'boolean' &&
        typeof kin.canJump === 'boolean',
    ),
    'invalid kinematics definition',
  );

  const mounts = raw.mounts as Record<string, unknown> | undefined;
  const armor = mounts?.armor;
  if (!Array.isArray(armor) || armor.length === 0) {
    req(false, 'missing mounts.armor');
  } else {
    armor.forEach((a, index) => {
      const item = a as Record<string, unknown>;
      req(
        item.id === index &&
          item.parentLink === 'base_link' &&
          isVec3Array(item.localPosMj) &&
          isVec3Array(item.outwardNormalMj) &&
          vec3LengthSq(item.outwardNormalMj) > 1e-8,
        `mounts.armor[${index}] requires consecutive id on base_link with non-zero outwardNormalMj`,
      );
    });
  }

  const muzzle = mounts?.muzzle as Record<string, unknown> | undefined;
  const muzzlePose = muzzle?.localPose as Record<string, unknown> | undefined;
  req(
    Boolean(
      muzzle &&
        isNonEmptyString(muzzle.mountLink) &&
        muzzlePose &&
        isVec3Array(muzzlePose.xyz) &&
        vec3LengthSq(muzzlePose.xyz) > 1e-8,
    ),
    'mounts.muzzle requires mountLink and non-zero localPose.xyz',
  );

  const fpv = mounts?.fpv as Record<string, unknown> | undefined;
  req(
    Boolean(
      fpv &&
        isNonEmptyString(fpv.mountLink) &&
        isFiniteNumber(fpv.fovDeg, 1, 179) &&
        fpv.localPose &&
        isVec3Array((fpv.localPose as Record<string, unknown>).xyz),
    ),
    'invalid mounts.fpv',
  );

  if (gPitch && muzzle && fpv) {
    req(
      muzzle.mountLink === gPitch.link && fpv.mountLink === gPitch.link,
      'muzzle and fpv must mount to gimbalPitch.link',
    );
  }

  const tpv = mounts?.tpv as Record<string, unknown> | undefined;
  req(
    Boolean(
      tpv &&
        isNonEmptyString(tpv.mountLink) &&
        isFiniteNumber(tpv.distanceM, 1e-6) &&
        isFiniteNumber(tpv.fovDeg, 1, 179),
    ),
    'invalid mounts.tpv',
  );

  if (errors.length > 0) return null;
  return raw as unknown as RobotManifest;
}

/**
 * Inspects, validates, and unpacks a drag-and-dropped custom robot `.zip` package
 * using `fflate` (`unzipSync`), creating blob URLs ready for immediate 3D rendering and driving.
 */
export async function loadRobotZipPackage(
  source: Uint8Array | ArrayBuffer | Blob,
): Promise<RobotZipValidationResult> {
  const bytes =
    source instanceof Uint8Array
      ? source
      : source instanceof ArrayBuffer
        ? new Uint8Array(source)
        : new Uint8Array(await source.arrayBuffer());
  return loadRobotZipPackageSync(bytes);
}

export function loadRobotZipPackageSync(zipBytes: Uint8Array): RobotZipValidationResult {
  const errors: RobotZipValidationIssue[] = [];
  const warnings: RobotZipValidationIssue[] = [];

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
    return { valid: false, errors, warnings };
  }

  const { files, rootFolderName } = normalizeArchiveEntries(unzipped, errors);
  if (errors.length > 0) return { valid: false, errors, warnings };

  const manifestBytes = files.get('robot.json');
  if (!manifestBytes) {
    errors.push({ stage: 'robot.json', severity: 'error', message: 'Missing required robot.json manifest.' });
    return { valid: false, errors, warnings };
  }

  const rawManifest = parseJsonStrict(manifestBytes, 'robot.json', errors);
  if (!rawManifest) return { valid: false, errors, warnings };

  const manifest = validateManifestSchema(rawManifest, errors);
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

  // Validate MJCF physics XML
  const robotXml = decodeUtf8(physicsBytes);
  const xmlInfo = inspectMujocoXml(robotXml);
  if (!xmlInfo.hasMujocoRoot || xmlInfo.hasInclude) {
    errors.push({
      stage: 'physicsPath',
      severity: 'error',
      message: 'Expected a self-contained <mujoco> XML without <include> tags.',
    });
  }
  if (!xmlInfo.baseLinkFound || !xmlInfo.baseLinkHasRootFree || xmlInfo.rootFreeCount !== 1) {
    errors.push({
      stage: 'physicsPath',
      severity: 'error',
      message: 'Expected a single base_link body with a root_free freejoint.',
    });
  }
  if (xmlInfo.invalidJointType) {
    errors.push({
      stage: 'physicsPath',
      severity: 'error',
      message: `Unsupported joint type '${xmlInfo.invalidJointType}' below base_link.`,
    });
  }

  for (const jointName of manifest.syncJoints) {
    if (!xmlInfo.joints.has(jointName)) {
      errors.push({
        stage: 'physicsPath',
        severity: 'error',
        message: `syncJoints references missing XML joint '${jointName}'.`,
      });
    }
  }

  const requiredMotors = new Set<string>([
    manifest.joints.gimbalYaw.joint,
    manifest.joints.gimbalPitch.joint,
    ...manifest.kinematics.wheelJoints,
  ]);
  if (manifest.kinematics.fold) {
    requiredMotors.add(manifest.kinematics.fold.smallYawJoint);
    requiredMotors.add(manifest.kinematics.fold.pitchJoint);
  }
  for (const motor of requiredMotors) {
    if (!xmlInfo.actuators.has(motor)) {
      errors.push({
        stage: 'physicsPath',
        severity: 'error',
        message: `Missing actuator for synchronized joint '${motor}'.`,
      });
    }
  }

  // Check mountLinks exist in physics bodies
  const mountLinks = [
    manifest.mounts.muzzle.mountLink,
    manifest.mounts.fpv.mountLink,
    manifest.mounts.tpv.mountLink,
    ...(manifest.mounts.industrialCameras ?? []).map((s) => s.mountLink),
    ...(manifest.mounts.lidars ?? []).map((s) => s.mountLink),
  ];
  if (manifest.mounts.rearLed) mountLinks.push(manifest.mounts.rearLed.mountLink);
  for (const link of mountLinks) {
    if (!xmlInfo.bodies.has(link)) {
      errors.push({
        stage: 'physicsPath',
        severity: 'error',
        message: `Missing physics body for mountLink '${link}'.`,
      });
    }
  }

  // Check referenced collision STL meshes exist in archive
  const physicsDir = manifest.physicsPath.includes('/')
    ? manifest.physicsPath.slice(0, manifest.physicsPath.lastIndexOf('/'))
    : '';
  const collisionMeshes: Array<{ relativePath: string; bytes: Uint8Array }> = [];
  for (const meshRel of xmlInfo.meshFiles) {
    if (!isSafeRelativePath(meshRel)) {
      errors.push({ stage: 'physicsPath', severity: 'error', message: `Unsafe mesh path '${meshRel}'.` });
      continue;
    }
    const zipKey = physicsDir ? `${physicsDir}/${meshRel}` : meshRel;
    const meshBytes = files.get(zipKey);
    if (!meshBytes) {
      errors.push({
        stage: 'physicsPath',
        severity: 'error',
        message: `Missing referenced collision mesh '${zipKey}'.`,
      });
    } else {
      collisionMeshes.push({ relativePath: meshRel, bytes: meshBytes });
    }
  }

  // Validate GLB & materials.json
  const glbInfo = inspectGlb(visualBytes, errors);
  const materialsJson = parseJsonStrict(materialsBytes, 'materialsPath', errors);
  if (materialsJson && glbInfo) {
    if (materialsJson.schemaVersion !== 2) {
      errors.push({ stage: 'materialsPath', severity: 'error', message: 'Expected materials schemaVersion 2.' });
    }
    const links = materialsJson.links as Record<string, Record<string, unknown>> | undefined;
    const mappedJoints = new Set<string>();
    if (!links || typeof links !== 'object') {
      errors.push({ stage: 'materialsPath', severity: 'error', message: 'Missing links mapping in materials.json.' });
    } else {
      for (const [linkName, binding] of Object.entries(links)) {
        const jName = binding?.joint;
        const axis = binding?.axis;
        if (
          !isNonEmptyString(jName) ||
          !xmlInfo.bodies.has(linkName) ||
          !glbInfo.nodes.has(linkName) ||
          !manifest.syncJoints.includes(jName) ||
          !isVec3Array(axis) ||
          vec3LengthSq(axis) <= 0
        ) {
          errors.push({
            stage: 'materialsPath',
            severity: 'error',
            message: `Invalid link binding '${linkName}' -> '${String(jName)}'.`,
          });
        } else {
          mappedJoints.add(jName);
        }
      }
      for (const sj of manifest.syncJoints) {
        if (!mappedJoints.has(sj)) {
          errors.push({
            stage: 'materialsPath',
            severity: 'error',
            message: `materials.json links must cover syncJoint '${sj}'.`,
          });
        }
      }
    }

    const matMap = materialsJson.materials as Record<string, unknown> | undefined;
    if (!matMap || typeof matMap !== 'object') {
      errors.push({ stage: 'materialsPath', severity: 'error', message: 'Missing materials dictionary.' });
    } else {
      for (const matName of glbInfo.materials) {
        if (!(matName in matMap)) {
          errors.push({
            stage: 'materialsPath',
            severity: 'error',
            message: `GLB material '${matName}' is missing from materials.json.`,
          });
        }
      }
    }
  }

  // Validate optional ecu.json
  let ecuJson: Record<string, unknown> | undefined;
  const ecuBytes = files.get('ecu.json');
  if (ecuBytes) {
    const parsedEcu = parseJsonStrict(ecuBytes, 'ecu.json', errors);
    if (parsedEcu) {
      if (parsedEcu.schemaVersion !== 2) {
        errors.push({ stage: 'ecu.json', severity: 'error', message: 'Expected ecu.json schemaVersion 2.' });
      }
      const boards = parsedEcu.boards;
      if (!Array.isArray(boards) || boards.length === 0 || boards.length > 32) {
        errors.push({ stage: 'ecu.json', severity: 'error', message: 'ecu.json requires 1..32 boards.' });
      } else {
        const seenIds = new Set<string>();
        for (const b of boards) {
          const board = b as Record<string, unknown>;
          const id = board.boardId;
          const mountLink = board.mountLink;
          const fw = board.firmwarePath;
          if (!isNonEmptyString(id) || !PROFILE_ID_REGEX.test(id) || seenIds.has(id.toLowerCase())) {
            errors.push({ stage: 'ecu.json', severity: 'error', message: `Invalid or duplicate boardId '${String(id)}'.` });
          } else {
            seenIds.add(id.toLowerCase());
          }
          if (!isNonEmptyString(mountLink) || !xmlInfo.bodies.has(mountLink)) {
            errors.push({
              stage: 'ecu.json',
              severity: 'error',
              message: `Invalid mountLink '${String(mountLink)}' in ecu.json.`,
            });
          }
          if (!isNonEmptyString(fw) || !isSafeRelativePath(fw)) {
            errors.push({
              stage: 'ecu.json',
              severity: 'error',
              message: `Invalid firmwarePath '${String(fw)}' in ecu.json.`,
            });
          } else if (!files.has(fw)) {
            warnings.push({
              stage: 'ecu.json',
              severity: 'warning',
              message: `Referenced firmware file '${fw}' not bundled inside zip.`,
            });
          }
        }
      }
      ecuJson = parsedEcu;
    }
  }

  if (errors.length > 0 || !materialsJson) {
    return { valid: false, errors, warnings };
  }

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
    manifest,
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

  return { valid: true, package: pkg, errors, warnings };
}
