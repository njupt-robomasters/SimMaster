import { LOCAL_ECU_PATH } from '@/contracts/RobotAssetPaths';
import { EcuManifestError, readEcuManifest } from '../ecuManifest';
import type { RobotLocalMetadata, RobotManifest } from '../types';
import { parseJsonStrict, type RobotZipValidationIssue } from './validation';

/** No extension is valid. A partial extension must not offer nonfunctional MCU controls. */
export function readRobotEcu(
  files: ReadonlyMap<string, Uint8Array>,
  manifest: RobotManifest,
  bodies: ReadonlySet<string>,
  errors: RobotZipValidationIssue[],
): RobotLocalMetadata | undefined {
  if (!files.size) return;
  const bytes = files.get(LOCAL_ECU_PATH);
  if (!bytes) {
    errors.push({ stage: LOCAL_ECU_PATH, severity: 'error', message: 'Missing local/ecu.json.' });
    return;
  }
  const ecu = parseJsonStrict(bytes, LOCAL_ECU_PATH, errors);
  if (!ecu) return;
  try {
    return readEcuManifest(ecu, { manifest, bodies, files });
  } catch (error) {
    if (!(error instanceof EcuManifestError)) throw error;
    for (const message of error.issues) {
      errors.push({ stage: LOCAL_ECU_PATH, severity: 'error', message });
    }
  }
}
