import type { FirmwareControlLabel, FirmwareControls, FirmwareRemoteControl, RobotManifest } from './types';

const remoteControls: readonly FirmwareRemoteControl[] = [
  'C', 'N', 'S', 'pause', 'fn1', 'fn2', 'trigger', 'wheel', 'leftStick', 'rightStick',
];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function caption(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 24;
}

function label(value: unknown): value is FirmwareControlLabel {
  return record(value) && caption(value['zh-CN']) && caption(value['en-US']);
}

function isFirmwareControls(value: unknown): value is FirmwareControls {
  if (!record(value) || !record(value.vt13) || !Array.isArray(value.keyboard)) return false;
  const keys = new Set<string>();
  return Object.entries(value.vt13).every(([id, text]) =>
    remoteControls.includes(id as FirmwareRemoteControl) && label(text),
  ) && value.keyboard.length <= 19 && value.keyboard.every((binding: unknown) => {
    if (!record(binding) || !label(binding.label)) return false;
    const key = binding.key;
    if (!caption(key) && !label(key)) return false;
    const name = typeof key === 'string' ? key : key['en-US'];
    if (keys.has(name)) return false;
    keys.add(name);
    return true;
  });
}

function isLauncher(value: unknown): value is NonNullable<RobotManifest['launcher']> {
  return record(value) &&
    [value.left, value.right, value.feeder].every(id => typeof id === 'string' && id.trim()) &&
    typeof value.wheelRadiusM === 'number' && Number.isFinite(value.wheelRadiusM) && value.wheelRadiusM > 0 &&
    typeof value.shotsPerRev === 'number' && Number.isFinite(value.shotsPerRev) && value.shotsPerRev > 0;
}

/** Built-ins and imported vehicles use exactly the same ECU projection. */
export function readEcuManifest(ecu?: Record<string, unknown>): Pick<RobotManifest, 'firmwareControls' | 'launcher'> {
  const firmwareControls = ecu?.firmwareControls;
  if (firmwareControls !== undefined && !isFirmwareControls(firmwareControls)) {
    throw new Error('Invalid ecu.json firmwareControls. Expected VT13 labels and unique keyboard bindings in zh-CN and en-US.');
  }
  const launcher = ecu?.launcher;
  if (launcher !== undefined && !isLauncher(launcher)) {
    throw new Error('Invalid ecu.json launcher. Expected motor IDs, positive wheelRadiusM and shotsPerRev.');
  }
  return { firmwareControls, launcher };
}
