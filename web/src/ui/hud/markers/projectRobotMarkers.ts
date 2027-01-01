import { simMasterRuntime } from '@/app/SimMasterRuntime';
import {
  getManifestSync,
  resolveMarkerWorldPose,
  toVec3,
  type LiveRobotPoseContext,
} from '@/ui/panels/oscilloscope/markerSelectionStore';
import type {
  ProjectedRobotMarker,
  QuatLike,
  RobotMarkerItem,
  Vec3Like,
} from '@/ui/panels/oscilloscope/oscilloscopeTypes';
import { layoutMarkerWireframes, type ProjectedMarkerWireframe } from './markerLayout';
import { createCameraBasis, type MarkerViewport } from './perspective';

export interface ProjectRobotMarkersParams extends MarkerViewport {
  cameraPos: Vec3Like;
  cameraLookAt: Vec3Like;
  cameraUp?: Vec3Like;
  robotWorldPos: Vec3Like;
  robotYaw: number;
  profileId?: string;
  /** Full chassis rotation when the robot is tilted. */
  robotOrientation?: QuatLike;
  /** Live gimbal yaw in world radians and pitch in radians. */
  gimbalYawRad?: number;
  gimbalPitchRad?: number;
  joints?: Record<string, number>;
  markers: readonly RobotMarkerItem[];
}

/** Right-handed Z-up HUD projection using the supplied profile or the local robot's manifest. */
export function projectRobotMarkersTo2D(
  params: ProjectRobotMarkersParams,
): ProjectedRobotMarker[] {
  const wireframes = projectRobotMarkerWireframesTo2D(params);
  return wireframes.map((w) => ({
    marker: w.marker,
    worldXyz: w.worldXyz,
    worldRpyDeg: w.worldRpyDeg,
    screenX: w.anchorX,
    screenY: w.anchorY,
    depthM: w.depthM,
    labelX: w.labelX,
    labelY: w.labelY,
    alignRight: w.alignRight,
  }));
}

export function projectRobotMarkerWireframesTo2D(
  params: ProjectRobotMarkersParams,
): ProjectedMarkerWireframe[] {
  if (params.markers.length === 0) return [];
  const cam = createCameraBasis(
    toVec3(params.cameraPos),
    toVec3(params.cameraLookAt),
    toVec3(params.cameraUp ?? [0, 0, 1]),
    params,
  );
  if (!cam) return [];

  const manifest = getManifestSync(params.profileId ?? simMasterRuntime.session.getLocalProfileId());
  const robotCtx: LiveRobotPoseContext = {
    position: params.robotWorldPos,
    yawRad: params.robotYaw,
    orientation: params.robotOrientation,
    gimbalYawRad: params.gimbalYawRad,
    gimbalPitchRad: params.gimbalPitchRad,
    joints: params.joints,
  };
  return layoutMarkerWireframes(cam, params.markers, (marker) =>
    resolveMarkerWorldPose(marker, manifest, robotCtx),
  );
}
