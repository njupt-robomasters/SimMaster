import type { CameraMode } from './IRenderBackend';

interface CameraPermissions {
  isSpectator: boolean;
  hasSpectatorTarget: boolean;
  allowExtraCameras: boolean;
}

export function isCameraModeAllowed(
  mode: CameraMode,
  { isSpectator, hasSpectatorTarget, allowExtraCameras }: CameraPermissions,
): boolean {
  if (isSpectator) return mode >= 3 || hasSpectatorTarget;
  return mode === 1 || allowExtraCameras;
}
