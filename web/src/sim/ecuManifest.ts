import { isLocalFirmwarePath, isRobotLocalPath } from '@/contracts/RobotAssetPaths';
import { isArmFirmware } from './robotZip/firmware';
import { isFiniteNumber, isNonEmptyString, isRecord } from './robotZip/validation';
import type { FirmwareControlLabel, FirmwareControls, FirmwareRemoteControl, RobotLocalMetadata, RobotManifest } from './types';

const remoteControls: readonly FirmwareRemoteControl[] = [
  'C', 'N', 'S', 'pause', 'fn1', 'fn2', 'trigger', 'wheel', 'leftStick', 'rightStick',
];

function caption(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 24;
}

function label(value: unknown): value is FirmwareControlLabel {
  return isRecord(value) && caption(value['zh-CN']) && caption(value['en-US']);
}

function isFirmwareControls(value: unknown): value is FirmwareControls {
  if (!isRecord(value) || !isRecord(value.vt13) || !Array.isArray(value.keyboard)) return false;
  const keys = new Set<string>();
  return Object.entries(value.vt13).every(([id, text]) =>
    remoteControls.includes(id as FirmwareRemoteControl) && label(text),
  ) && value.keyboard.length <= 19 && value.keyboard.every((binding: unknown) => {
    if (!isRecord(binding) || !label(binding.label)) return false;
    const key = binding.key;
    if (!caption(key) && !label(key)) return false;
    const name = typeof key === 'string' ? key : key['en-US'];
    if (keys.has(name)) return false;
    keys.add(name);
    return true;
  });
}

export class EcuManifestError extends Error {
  constructor(readonly issues: string[]) {
    super(issues.join(' '));
  }
}

interface LocalContext {
  readonly manifest: RobotManifest;
  readonly bodies?: ReadonlySet<string>;
  readonly files?: ReadonlyMap<string, Uint8Array>;
}

function validateBoards(raw: unknown, context: LocalContext | undefined, issues: string[]): number {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32) {
    issues.push('ecu.json requires 1..32 boards.');
    return 0;
  }
  const seenIds = new Set<string>();
  const declared = new Set<string>();
  for (const board of raw) {
    if (!isRecord(board)) {
      issues.push('Invalid board in ecu.json.');
      continue;
    }
    const { boardId, type, mountLink, firmwarePath } = board;
    if (!isNonEmptyString(boardId) || !/^[A-Za-z0-9_-]{1,64}$/.test(boardId) || seenIds.has(boardId.toLowerCase())) {
      issues.push(`Invalid or duplicate boardId '${String(boardId)}'.`);
    } else {
      seenIds.add(boardId.toLowerCase());
    }
    if (!isNonEmptyString(type)) issues.push('Missing board type in ecu.json.');
    if (!isFiniteNumber(board.clockMHz, 1, 1000) || !Number.isInteger(board.clockMHz)) {
      issues.push('Invalid board clockMHz in ecu.json.');
    }
    if (board.mips !== undefined && (!isFiniteNumber(board.mips) || board.mips <= 0)) {
      issues.push('Invalid board mips in ecu.json.');
    }
    if (!isNonEmptyString(mountLink) || (context?.bodies && !context.bodies.has(mountLink))) {
      issues.push(`Invalid mountLink '${String(mountLink)}' in ecu.json.`);
    }
    if (!isLocalFirmwarePath(firmwarePath)) {
      issues.push(`Invalid firmwarePath '${String(firmwarePath)}' in ecu.json.`);
    } else if (context?.files) {
      declared.add(firmwarePath);
      const bytes = context.files.get(firmwarePath);
      if (!bytes) issues.push(`Referenced firmware file '${firmwarePath}' not bundled inside zip.`);
      else if (!isArmFirmware(bytes)) issues.push(`Invalid ARM ELF32 firmware '${firmwarePath}'.`);
    }
  }
  for (const path of context?.files?.keys() ?? []) {
    if (isLocalFirmwarePath(path) && !declared.has(path)) issues.push(`Undeclared firmware '${path}'.`);
  }
  return raw.length;
}

function isLauncher(value: unknown, motors: ReadonlySet<string>): value is NonNullable<RobotLocalMetadata['launcher']> {
  if (!isRecord(value) || Object.keys(value).length !== 3) return false;
  const names = [value.left, value.right, value.feeder];
  return new Set(names).size === 3 && names.every(id => isNonEmptyString(id) && motors.has(id));
}

function validateDriver(binding: unknown, context: LocalContext | undefined, issues: string[]) {
  const driver = isRecord(binding) && binding.driver;
  if (!isNonEmptyString(driver) || !/^(local|shared)\/drivers\/[\w-][\w.-]*\.js$/.test(driver) ||
      !isRobotLocalPath(driver.replace(/^shared\//, 'local/'))) {
    issues.push('Expected local/drivers/*.js or shared/drivers/*.js in ecu.json.');
  } else if (driver.startsWith('local/') && context?.files && !context.files.has(driver)) {
    issues.push(`Missing driver '${driver}' in local package.`);
  }
}

/** Match declared inputs to actuators, and ordered outputs to the body. */
function validateBindings(ecu: Record<string, unknown>, context: LocalContext | undefined, issues: string[]) {
  const manifest = context?.manifest;
  if (ecu.superCap != null) validateDriver(ecu.superCap, context, issues);
  if (isRecord(ecu.referee) && ecu.referee.type === 'can_relay') validateDriver(ecu.referee, context, issues);
  const motors = new Set<string>();
  const inputs = new Map<string, Set<string>>();
  if (ecu.actuators !== undefined && !Array.isArray(ecu.actuators)) issues.push('Invalid ecu.json actuators.');
  for (const actuator of Array.isArray(ecu.actuators) ? ecu.actuators : []) {
    if (!isRecord(actuator) || !isNonEmptyString(actuator.name) || motors.has(actuator.name)) {
      issues.push('Invalid or duplicate actuator name in ecu.json.');
      continue;
    }
    motors.add(actuator.name);
    validateDriver(actuator, context, issues);
    const { transmission, transmissionInput } = actuator;
    if (transmission === undefined && transmissionInput === undefined) continue;
    if (!isNonEmptyString(transmission) || !isNonEmptyString(transmissionInput)) {
      issues.push('Invalid transmission input in ecu.json.');
      continue;
    }
    const bound = inputs.get(transmission) ?? new Set<string>();
    if (bound.has(transmissionInput)) issues.push(`Repeated input '${transmissionInput}' for transmission '${transmission}'.`);
    bound.add(transmissionInput);
    inputs.set(transmission, bound);
  }

  if (ecu.transmissions !== undefined && !Array.isArray(ecu.transmissions)) issues.push('Invalid ecu.json transmissions.');
  for (const drive of Array.isArray(ecu.transmissions) ? ecu.transmissions : []) {
    if (!isRecord(drive) || !isNonEmptyString(drive.name)) {
      issues.push('Missing ecu.json transmission name.');
      continue;
    }
    validateDriver(drive, context, issues);
    const bound = inputs.get(drive.name);
    if (!bound || !Array.isArray(drive.inputs) || drive.inputs.length !== bound.size ||
        new Set(drive.inputs).size !== bound.size || !drive.inputs.every(name => bound.has(name))) {
      issues.push(`Missing inputs for transmission '${drive.name}'.`);
    }
    inputs.delete(drive.name);
    if (manifest) {
      const transmissions = manifest.transmissions;
      const body = transmissions && Object.hasOwn(transmissions, drive.name) ? transmissions[drive.name] : undefined;
      if (!body || body.mirror !== drive.mirror || !Array.isArray(drive.joints) ||
          body.joints.length !== drive.joints.length || drive.joints.some((joint, i) => joint !== body.joints[i])) {
        issues.push(`Transmission '${drive.name}' does not match robot.json.`);
      }
    }
  }
  for (const name of inputs.keys()) issues.push(`Unknown transmission '${name}' in ecu.json.`);
  return motors;
}

/** Only project metadata needed by local controls. Keep ECU wiring and firmware out of robot.json. */
export function readEcuManifest(ecu: unknown, context?: LocalContext): RobotLocalMetadata {
  if (!isRecord(ecu)) throw new EcuManifestError(['Expected a local/ecu.json object.']);
  const issues: string[] = [];
  if (ecu.schemaVersion !== 2) issues.push('Expected ecu.json schemaVersion 2.');
  const boardCount = validateBoards(ecu.boards, context, issues);
  const motors = validateBindings(ecu, context, issues);
  const firmwareControls = isFirmwareControls(ecu.firmwareControls) ? ecu.firmwareControls : undefined;
  if (ecu.firmwareControls !== undefined && !firmwareControls) {
    issues.push('Invalid ecu.json firmwareControls. Expected VT13 labels and unique keyboard bindings in zh-CN and en-US.');
  }
  const launcher = isLauncher(ecu.launcher, motors) ? ecu.launcher : undefined;
  if (ecu.launcher !== undefined && (!launcher || (context && !context.manifest.launcher))) {
    issues.push('Invalid ecu.json launcher. Expected three distinct actuator IDs and robot.json launcher geometry.');
  }
  if (issues.length) throw new EcuManifestError(issues);
  return { boardCount, firmwareControls, launcher };
}
