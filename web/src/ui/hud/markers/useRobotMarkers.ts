import { useMemo } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { yawFromQuat } from '@/sim/math3d';
import {
  createRobotOriginMarker,
  useManifestMarkers,
  ROBOT_ORIGIN_MARKER_ID,
  toVec3,
  useSelected3dMarkers,
  type LiveRobotPoseContext,
} from '@/ui/panels/oscilloscope/markerSelectionStore';
import type { RobotMarkerItem, Vec3Like } from '@/ui/panels/oscilloscope/oscilloscopeTypes';
import { projectRobotMarkerWireframesTo2D, type ProjectRobotMarkersParams } from './projectRobotMarkers';

export interface MarkerOverlayInput extends Omit<ProjectRobotMarkersParams, 'joints' | 'markers'> {
  profileId: string;
  /** Exact robot ID when available (bypasses fuzzy pose search). */
  robotId?: number;
  /** Optional override for testing/SSR. Defaults to the reactive marker selection. */
  selectedMarkerIds?: ReadonlySet<string>;
}

function readLiveRobots() {
  try {
    return simMasterRuntime?.session?.getLatestRenderFrame?.()?.robots;
  } catch {
    // During session teardown the optional live frame can be unavailable.
    return undefined;
  }
}

/** Prefer exact robotId lookup; fall back to pose match only when robotId is omitted (isolated tests). */
function tryReadMatchingLivePose(
  profileId: string,
  robotWorldPos: Vec3Like,
  robotYaw: number,
  robotId?: number,
): Pick<LiveRobotPoseContext, 'orientation' | 'gimbalYawRad' | 'gimbalPitchRad' | 'joints'> | null {
  const robots = readLiveRobots();
  if (!robots?.length) return null;
  if (robotId !== undefined && robotId > 0) {
    const exact = robots.find((r) => r.robotId === robotId);
    if (!exact) return null;
    const { orientation, gimbalYawRad, gimbalPitchRad, joints } = exact;
    return { orientation, gimbalYawRad, gimbalPitchRad, joints };
  }
  const target = toVec3(robotWorldPos);
  for (const robot of robots) {
    if (robot.profileId !== profileId) continue;
    const dist = Math.hypot(
      robot.position.x - target.x,
      robot.position.y - target.y,
      robot.position.z - target.z,
    );
    if (dist > 0.03) continue;
    const yaw = yawFromQuat(robot.orientation);
    const yawDiff = Math.abs(Math.atan2(Math.sin(yaw - robotYaw), Math.cos(yaw - robotYaw)));
    if (yawDiff > 0.04) continue;
    const { orientation, gimbalYawRad, gimbalPitchRad, joints } = robot;
    return { orientation, gimbalYawRad, gimbalPitchRad, joints };
  }
  return null;
}

export function useActiveMarkers(profileId: string, selectedMarkerIds?: ReadonlySet<string>) {
  const storeSelected = useSelected3dMarkers();
  const activeIds = selectedMarkerIds ?? storeSelected;

  const allMarkers = useManifestMarkers(profileId);
  const originMarker = useMemo(() => createRobotOriginMarker(), []);

  return useMemo(() => {
    if (activeIds.size === 0) return [];
    const list: RobotMarkerItem[] = [];
    if (activeIds.has(ROBOT_ORIGIN_MARKER_ID)) {
      list.push(originMarker);
    }
    for (const m of allMarkers) {
      if (activeIds.has(m.id)) list.push(m);
    }
    return list;
  }, [allMarkers, originMarker, activeIds]);
}

export function useRobotMarkers({
  cameraPos,
  cameraLookAt,
  cameraUp,
  fovDeg,
  viewportWidth,
  viewportHeight,
  robotWorldPos,
  robotYaw,
  profileId,
  robotId,
  robotOrientation,
  gimbalYawRad,
  gimbalPitchRad,
  selectedMarkerIds,
}: MarkerOverlayInput) {
  const activeMarkers = useActiveMarkers(profileId, selectedMarkerIds);
  const enrichedLive = useMemo(() => {
    if (
      robotOrientation !== undefined ||
      gimbalYawRad !== undefined ||
      gimbalPitchRad !== undefined
    ) {
      return {
        orientation: robotOrientation,
        gimbalYawRad,
        gimbalPitchRad,
        joints: undefined,
      };
    }
    return tryReadMatchingLivePose(profileId, robotWorldPos, robotYaw, robotId);
  }, [robotOrientation, gimbalYawRad, gimbalPitchRad, profileId, robotWorldPos, robotYaw, robotId]);

  return useMemo(
    () =>
      projectRobotMarkerWireframesTo2D({
        cameraPos,
        cameraLookAt,
        cameraUp,
        fovDeg,
        viewportWidth,
        viewportHeight,
        robotWorldPos,
        robotYaw,
        profileId,
        robotOrientation: enrichedLive?.orientation,
        gimbalYawRad: enrichedLive?.gimbalYawRad,
        gimbalPitchRad: enrichedLive?.gimbalPitchRad,
        joints: enrichedLive?.joints,
        markers: activeMarkers,
      }),
    [
      cameraPos,
      cameraLookAt,
      cameraUp,
      fovDeg,
      viewportWidth,
      viewportHeight,
      robotWorldPos,
      robotYaw,
      profileId,
      enrichedLive,
      activeMarkers,
    ],
  );
}
