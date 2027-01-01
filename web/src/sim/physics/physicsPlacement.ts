import type { ArenaId } from '@/contracts';
import { quatFromAxisAngle, yawFromQuat } from '../math3d';
import type { PhysicsRobotState, RobotManifest } from '../types';
import {
  getDefaultSpawnPose,
  sampleArenaFloorZ,
  type KinematicFallbackWorld,
  type RobotSpawnPose,
} from './KinematicFallbackWorld';
import type { WorkerLoadSceneRequest } from './mujocoWorkerTypes';

export type ScenePlacement = Pick<WorkerLoadSceneRequest, 'spawnPosition' | 'spawnYawRad' | 'remoteObstacles'>;

/** An explicit spawn resets motion now and is replayed once a compiling Worker becomes ready. */
export function placeAtSpawn(
  world: KinematicFallbackWorld,
  arenaId: ArenaId | undefined,
  robotId: number,
  pose: RobotSpawnPose,
  localManifest: RobotManifest | null,
): RobotSpawnPose {
  const floorZ = arenaId
    ? sampleArenaFloorZ(arenaId, pose.position.x, pose.position.y)
    : 0;
  const baseHeight = localManifest?.standingPose.baseHeightM ?? 0.2;
  const worldZ = pose.position.z > 0 ? pose.position.z : floorZ + baseHeight;
  const recordedPose: RobotSpawnPose = {
    position: { x: pose.position.x, y: pose.position.y, z: worldZ },
    yawRad: pose.yawRad,
  };

  if (world.hasRobot(robotId)) {
    world.setRobotPoseDirect(
      robotId,
      recordedPose.position,
      quatFromAxisAngle({ x: 0, y: 0, z: 1 }, recordedPose.yawRad),
      undefined,
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      { resetJoints: true, isGrounded: true },
    );
    world.setGimbalAngles(robotId, recordedPose.yawRad, 0);
  }
  return recordedPose;
}

export function recordedSpawn(spawn: RobotSpawnPose, current: PhysicsRobotState | null): RobotSpawnPose {
  return {
    position: current ? { ...current.position } : { ...spawn.position },
    yawRad: spawn.yawRad,
    ...(spawn.gimbalWorldYawRad !== undefined
      ? { gimbalWorldYawRad: spawn.gimbalWorldYawRad }
      : current
        ? { gimbalWorldYawRad: current.gimbalWorldYawRad }
        : {}),
    ...(spawn.gimbalPitchRad !== undefined
      ? { gimbalPitchRad: spawn.gimbalPitchRad }
      : current
        ? { gimbalPitchRad: current.gimbalPitchRad }
        : {}),
  };
}

export function scenePlacement(
  world: KinematicFallbackWorld,
  arenaId: ArenaId,
  activeRobotId: number,
  manifest: RobotManifest,
  pendingSpawn: RobotSpawnPose | undefined,
  authoritativeRemoteIds: ReadonlySet<number>,
): ScenePlacement {
  const currentRobot = world.getRobotState(activeRobotId);
  const fallbackSpawn = getDefaultSpawnPose(arenaId, activeRobotId);
  const spawnX =
    pendingSpawn?.position.x ?? currentRobot?.position.x ?? fallbackSpawn.position.x;
  const spawnY =
    pendingSpawn?.position.y ?? currentRobot?.position.y ?? fallbackSpawn.position.y;
  const floorZ = sampleArenaFloorZ(arenaId, spawnX, spawnY);
  const spawnYawRad =
    pendingSpawn?.yawRad ??
    (currentRobot ? yawFromQuat(currentRobot.orientation) : fallbackSpawn.yawRad);
  return {
    spawnPosition: {
      x: spawnX,
      y: spawnY,
      z: floorZ + manifest.standingPose.baseHeightM,
    },
    spawnYawRad,
    remoteObstacles: world.getAllActiveObstacles(activeRobotId, authoritativeRemoteIds),
  };
}
