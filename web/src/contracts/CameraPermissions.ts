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

/**
 * Spectators ignore `assistInfoEnhanced` and always see 3D overhead HP bars (when locally enabled).
 * Seated players — including seated host/admin — strictly obey the room's `assistInfoEnhanced` switch.
 */
export function shouldShowOverheadHealthBars(params: {
  isSpectator: boolean;
  renderQualityEnabled: boolean;
  assistInfoEnhanced: boolean;
}): boolean {
  if (!params.renderQualityEnabled) return false;
  return params.isSpectator || params.assistInfoEnhanced;
}
