import { inspectRobotGlb, type ParsedGlbSummary } from '../robotGlb';
import type { RobotManifest } from '../types';
import { MAX_UNCOMPRESSED_BYTES } from './archive';
import { isNonEmptyString, isVec3Array, parseJsonStrict, vec3LengthSq, type RobotZipValidationIssue } from './validation';

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_JSON_CHUNK = 0x4e4f534a; // "JSON"
const GLB_BIN_CHUNK = 0x004e4942; // "BIN\0"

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

  const binOffset = 20 + jsonChunkLen;
  if (binOffset + 8 > bytes.byteLength) {
    errors.push({ stage, severity: 'error', message: 'Missing GLB binary chunk header.' });
    return null;
  }
  const binChunkLen = view.getUint32(binOffset, true);
  const binChunkType = view.getUint32(binOffset + 4, true);
  if (binChunkType !== GLB_BIN_CHUNK || bytes.byteLength - (binOffset + 8) !== binChunkLen) {
    errors.push({ stage, severity: 'error', message: 'Invalid GLB binary chunk length or type.' });
    return null;
  }
  const result = inspectRobotGlb(gltf, binChunkLen, MAX_UNCOMPRESSED_BYTES);
  if (typeof result === 'string') {
    errors.push({ stage, severity: 'error', message: result });
    return null;
  }
  return result;
}

export function readRobotMaterials(
  visualBytes: Uint8Array,
  materialsBytes: Uint8Array,
  manifest: RobotManifest,
  bodies: ReadonlySet<string>,
  errors: RobotZipValidationIssue[],
): Record<string, unknown> | null {
  const glbInfo = inspectGlb(visualBytes, errors);
  const materialsJson = parseJsonStrict(materialsBytes, 'materialsPath', errors);
  if (!materialsJson || !glbInfo) return null;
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
        !bodies.has(linkName) ||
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
      if (!Object.hasOwn(matMap, matName)) {
        errors.push({
          stage: 'materialsPath',
          severity: 'error',
          message: `GLB material '${matName}' is missing from materials.json.`,
        });
      }
    }
  }
  return materialsJson;
}
