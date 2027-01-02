import type { RobotControllerActionSpec } from '@/contracts';
import { LOCAL_ECU_PATH } from '@/contracts/RobotAssetPaths';
import { EcuManifestError, readEcuManifest } from '../ecuManifest';
import {
  DirectControllerError,
  inspectDirectControllerActions,
} from '../physics/controllerRuntime';
import type { RobotLocalMetadata, RobotManifest } from '../types';
import { parseJsonStrict, type RobotZipValidationIssue } from './validation';

export const LOCAL_CONTROLLER_PATH = 'local/controller.js';

export interface RobotLocalInspection {
  local?: RobotLocalMetadata;
  controllerSource?: string;
  controllerActions: readonly RobotControllerActionSpec[];
}

/**
 * Supports all four valid local layouts:
 * 1. Body-only (no `local/`)
 * 2. `local/controller.js` only (custom direct controller, no MCU/ECU)
 * 3. `local/ecu.json` (+ firmware/drivers) only (uses fallback `default_body.js` for direct drive)
 * 4. Both `local/ecu.json` and `local/controller.js`
 * Any other `local/` files without `local/ecu.json` remain an error.
 */
export function readRobotLocalExtension(
  files: ReadonlyMap<string, Uint8Array>,
  manifest: RobotManifest,
  bodies: ReadonlySet<string>,
  errors: RobotZipValidationIssue[],
): RobotLocalInspection {
  if (!files.size) return { controllerActions: [] };

  let controllerSource: string | undefined;
  let controllerActions: RobotControllerActionSpec[] = [];
  const controllerBytes = files.get(LOCAL_CONTROLLER_PATH);
  if (controllerBytes) {
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(controllerBytes);
      controllerActions = inspectDirectControllerActions(decoded);
      controllerSource = decoded;
    } catch (error) {
      const message =
        error instanceof DirectControllerError
          ? error.message
          : `Invalid ${LOCAL_CONTROLLER_PATH}: ${error instanceof Error ? error.message : String(error)}`;
      errors.push({ stage: LOCAL_CONTROLLER_PATH, severity: 'error', message });
    }
  }

  const hasNonControllerLocal = Array.from(files.keys()).some((p) => p !== LOCAL_CONTROLLER_PATH);
  if (!hasNonControllerLocal) {
    return { controllerSource, controllerActions };
  }

  const ecuBytes = files.get(LOCAL_ECU_PATH);
  if (!ecuBytes) {
    errors.push({ stage: LOCAL_ECU_PATH, severity: 'error', message: 'Missing local/ecu.json.' });
    return { controllerSource, controllerActions };
  }
  const ecu = parseJsonStrict(ecuBytes, LOCAL_ECU_PATH, errors);
  if (!ecu) return { controllerSource, controllerActions };
  try {
    const local = readEcuManifest(ecu, { manifest, bodies, files });
    return { local, controllerSource, controllerActions };
  } catch (error) {
    if (!(error instanceof EcuManifestError)) throw error;
    for (const message of error.issues) {
      errors.push({ stage: LOCAL_ECU_PATH, severity: 'error', message });
    }
    return { controllerSource, controllerActions };
  }
}

/** Legacy helper alias retained for callers expecting only ECU metadata. */
export function readRobotEcu(
  files: ReadonlyMap<string, Uint8Array>,
  manifest: RobotManifest,
  bodies: ReadonlySet<string>,
  errors: RobotZipValidationIssue[],
): RobotLocalMetadata | undefined {
  return readRobotLocalExtension(files, manifest, bodies, errors).local;
}
