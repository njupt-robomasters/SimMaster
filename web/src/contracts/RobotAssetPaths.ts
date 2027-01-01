export const LOCAL_ECU_PATH = 'local/ecu.json';
export const MAX_ASSET_BYTES = 25 * 1024 * 1024;

export interface RobotBodyPaths {
  visualPath: string;
  materialsPath: string;
  physicsPath: string;
}

export function isRobotProfileId(value: unknown): value is string {
  return typeof value === 'string' && value.toLowerCase() !== 'shared' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export function isSafeRelativePath(path: string): boolean {
  if (!path || path.includes('\\') || path.includes(':') || /[\u0000-\u001f]/.test(path)) return false;
  if (path.startsWith('/')) return false;
  const parts = path.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false;
    if (part !== part.replace(/[ .]+$/, '')) return false;
  }
  return true;
}

export function isLocalFirmwarePath(path: unknown): path is string {
  return isAssetPath(path) && /^local\/firmware\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.elf$/.test(path);
}

// Match Engine checkPath + validateRelative after stripping the optional, localized ZIP wrapper.
const ROBOT_FILE_EXTENSION = /\.(?:json|xml|glb|webp|png|jpg|hdr|stl|obj|elf|bin|svg|txt|md|js)$/i;
const DEVICE_NAME = /^(?:com\d|lpt\d|con|prn|aux|nul)(?:\.|$)/i;

function isAssetPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 260 || /[^A-Za-z0-9_./-]/.test(path) ||
      path.startsWith('imports/') || !ROBOT_FILE_EXTENSION.test(path)) return false;
  return path.split('/').every(part => part.length > 0 && part.length <= 128 &&
    !part.startsWith('.') && !part.endsWith('.') && !DEVICE_NAME.test(part));
}

/** Existing flat ECU layouts must never become ordinary files in a shared body. */
export function isRobotBodyPath(path: unknown): path is string {
  return isAssetPath(path) && !/\.js$/i.test(path) &&
    !/(?:^|\/)(?:(?:local|firmware)(?:\/|$)|(?:ecu|motors|supercaps)\.json$)|(?:\.elf|\.board\.json)$/i.test(path);
}

/** All robot asset paths are relative to the profile root, including board firmwarePath. */
export function isRobotLocalPath(path: unknown): path is string {
  if (!isAssetPath(path) || !path.startsWith('local/')) return false;
  if (/\.js$/i.test(path)) return path === 'local/controller.js' || /^local\/drivers\/[\w-][\w.-]*\.js$/.test(path);
  return (/^local\/firmware\//i.test(path) || /\.elf$/i.test(path)) ? isLocalFirmwarePath(path) : true;
}
