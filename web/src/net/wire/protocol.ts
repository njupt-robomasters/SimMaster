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

export function validateAppVersion(version: string | undefined | null): boolean {
  return typeof version === 'string' && version === APP_VERSION;
}
