/**
 * Single authoritative application version enforced during room handshake.
 * Matches `proto/common.proto` and `proto/README.md`.
 */
export const APP_VERSION = '0.13.0';

/** Upper bound on a single serialized `simmaster.NetEnvelope` wire packet (2 MiB DoS guard). */
export const MAX_ENVELOPE_BYTES = 2 * 1024 * 1024;
/** Upper bound on packed robot poses inside a single `WorldFrame` (7v7 is 14; 64 gives ample margin). */
export const MAX_PACKED_ROBOTS = 64;
/** Upper bound on articulated joint floats per robot frame. */
export const MAX_JOINT_ANGLES = 128;
/** Upper bound on ore entries in a single `WorldFrame` / `ClientFrame`. */
export const MAX_ORES_PER_FRAME = 256;

export class ProtoCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtoCodecError';
  }
}

export class ProtoVersionMismatchError extends ProtoCodecError {
  readonly actualVersion: string;
  readonly expectedVersion: string;

  constructor(actualVersion: string, expectedVersion = APP_VERSION) {
    super(`App version mismatch: expected "${expectedVersion}", got "${actualVersion}"`);
    this.name = 'ProtoVersionMismatchError';
    this.actualVersion = actualVersion;
    this.expectedVersion = expectedVersion;
  }
}

export type VersionMismatchErrorCode =
  | 'VERSION_LOCAL_OUTDATED'
  | 'VERSION_REMOTE_OUTDATED'
  | 'APP_VERSION_MISMATCH';

/**
 * Compares two semantic version strings (`major.minor.patch`).
 * Returns `-1` if `localVersion < remoteVersion`, `1` if `localVersion > remoteVersion`,
 * `0` if numerically equal, or `null` if either string cannot be parsed.
 */
export function compareSemver(localVersion: string, remoteVersion: string): -1 | 0 | 1 | null {
  const parse = (raw: string): [number, number, number] | null => {
    const clean = raw.trim().replace(/^v/i, '').split(/[-+]/)[0] ?? '';
    const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(clean);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), m[3] !== undefined ? Number(m[3]) : 0];
  };
  const a = parse(localVersion);
  const b = parse(remoteVersion);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

export function classifyVersionMismatch(
  localVersion: string,
  remoteVersion: string | undefined | null,
): VersionMismatchErrorCode {
  if (!remoteVersion || typeof remoteVersion !== 'string') {
    return 'VERSION_REMOTE_OUTDATED';
  }
  const cmp = compareSemver(localVersion, remoteVersion);
  if (cmp === -1) return 'VERSION_LOCAL_OUTDATED';
  if (cmp === 1) return 'VERSION_REMOTE_OUTDATED';
  return 'APP_VERSION_MISMATCH';
}

export function validateAppVersion(version: string | undefined | null): boolean {
  return typeof version === 'string' && version === APP_VERSION;
}
