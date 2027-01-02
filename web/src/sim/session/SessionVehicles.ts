import type { CameraMode } from '@/contracts';
import { yawFromQuat } from '../math3d';
import type { RemoteRobotMotionTarget, RobotSpawnPose } from '../physics/KinematicFallbackWorld';
import type { PhysicsBridge } from '../physics/PhysicsBridge';
import type { CustomPhysicsAssets } from '../physics/PhysicsSceneAssets';
import { getRosterForArena } from '../referee/RuleSet2027';
import type { RobotManifestRegistry } from '../RobotManifestRegistry';
import type { LoadedRobotZipPackage } from '../RobotZipLoader';
import type { PhysicsRobotState, RobotManifest } from '../types';
import type { SessionRoster } from './SessionRoster';

interface SceneActivation {
  /** Reusing the active scene must stay synchronous. Only a real reload yields to the event loop. */
  readonly pending?: Promise<void>;
  activate(): void;
}

interface PeerVehicle {
  robotId: number;
  manifest: RobotManifest;
  state: PhysicsRobotState;
}

function transferredState(id: number, pose?: RemoteRobotMotionTarget) {
  if (pose?.robotId !== id || !pose.position || !pose.orientation) return undefined;
  return { ...pose, position: pose.position, orientation: pose.orientation };
}

/** Vehicle package lifetime and scene changes share one generation across seat and arena requests. */
export class SessionVehicles {
  private readonly packages = new Map<string, { assets: CustomPhysicsAssets; dispose(): void }>();
  private generation = 0;
  private closed = false;

  constructor(
    private readonly registry: RobotManifestRegistry,
    private readonly physics: PhysicsBridge,
    private readonly roster: SessionRoster,
    private readonly useWorker: boolean,
    private readonly usingMcu: () => boolean,
  ) {}

  get token() { return this.generation; }
  get disposed() { return this.closed; }

  advanceGeneration(): number { return ++this.generation; }

  close(): void { this.closed = true; }

  /** The session retains only the geometry, optional direct controller source, and the handle for releasing URLs. */
  private install({ profileId, manifest, robotXml, collisionMeshes, controllerSource, dispose }: LoadedRobotZipPackage): void {
    if (manifest.profileId !== profileId) throw new Error('Package and robot.json profileId must match.');
    this.registry.register(manifest);
    this.packages.set(profileId, {
      assets: {
        robotXml,
        collisionMeshes,
        ...(controllerSource !== undefined ? { controllerSource } : {}),
      },
      dispose,
    });
  }

  register(pkg: LoadedRobotZipPackage): void {
    const existing = this.packages.get(pkg.profileId);
    this.install(pkg);
    if (existing && existing.dispose !== pkg.dispose) existing.dispose();
  }

  /** Keep the old manifest and its blob URLs valid until the replacement scene is active. */
  async replace(
    pkg: LoadedRobotZipPackage, mode: CameraMode, activate: (seat: number, id: string, mode: CameraMode) => Promise<void>,
  ): Promise<void> {
    const id = pkg.profileId;
    const seat = this.roster.localRobotId;
    const previous = this.packages.get(id);
    const manifest = this.registry.getSync(id);
    this.install(pkg);
    try {
      await activate(seat, id, mode);
    } catch (error) {
      if (previous) this.packages.set(id, previous);
      else this.packages.delete(id);
      this.registry.register(manifest);
      if (!this.closed && this.roster.localRobotId === seat && this.roster.localProfileId === id) {
        await activate(seat, id, mode);
      }
      throw error;
    }
    if (previous && previous.dispose !== pkg.dispose) previous.dispose();
  }

  livePose(id: number): RobotSpawnPose | null {
    if (this.closed || this.roster.isSpectator || this.roster.localRobotId !== id) return null;
    const robot = this.physics.getRobotState(id);
    return robot ? { position: { ...robot.position }, yawRad: yawFromQuat(robot.orientation) } : null;
  }

  seatProfile(id: number, requested?: string, roomProfile?: string): string {
    const sameSeat = id > 0 && !this.roster.isSpectator && this.roster.localRobotId === id;
    return roomProfile || (sameSeat && requested?.trim()) || this.roster.seatProfile(id);
  }

  prepareArena(manifest: RobotManifest): SceneActivation {
    const { localRobotId, arenaId, referee } = this.roster;
    const seats = getRosterForArena(arenaId);
    const primary = localRobotId > 0 ? localRobotId : seats[0]?.robotId ?? 3;
    const additional: Array<{ robotId: number; manifest: RobotManifest }> = [];
    if (localRobotId > 0 && !this.useWorker) {
      for (const { robotId } of seats) {
        if (robotId === primary) continue;
        const profile = referee.getRobotInternal(robotId)?.profileId ?? manifest.profileId;
        additional.push({ robotId, manifest: this.registry.getSync(profile) });
      }
    }
    const assets = this.packages.get(manifest.profileId)?.assets;
    return {
      pending: this.physics.loadArena(arenaId, primary, manifest, additional, assets),
      activate: () => {
        this.physics.setExternalLocalPose(null, this.usingMcu());
        if (this.roster.isSpectator) {
          this.physics.getFallbackWorld().removeRobot(primary);
        } else {
          this.roster.place(localRobotId, false);
          for (const extra of additional) this.roster.place(extra.robotId, false);
        }
      },
    };
  }

  /** Preserve the previous local pose on a profile change, or the transferred pose on a room handoff. */
  prepareSeat(id: number, manifest: RobotManifest, transfer?: RemoteRobotMotionTarget): SceneActivation {
    const { arenaId, localRobotId: previous, isSpectator } = this.roster;
    const bodies = this.physics.getAllRobotStates();
    const inherited = transferredState(id, transfer);
    const existing = inherited ?? (previous === id && !isSpectator ? this.physics.getRobotState(id) : null);
    this.roster.changeSeat(id, manifest.profileId);
    const spawn: RobotSpawnPose = existing
      ? {
          position: { ...existing.position },
          yawRad: yawFromQuat(existing.orientation),
          gimbalWorldYawRad: existing.gimbalWorldYawRad,
          gimbalPitchRad: existing.gimbalPitchRad,
        }
      : this.roster.spawnPose(id, true);

    const assets = this.packages.get(manifest.profileId)?.assets;
    const reload = !this.physics.matchesLoadedScene(arenaId, manifest, assets);
    const peers = reload ? bodies
      .filter(r => r.robotId !== id && r.robotId !== previous && this.roster.referee.getRobotInternal(r.robotId)?.isOnline)
      .map(state => ({ robotId: state.robotId, manifest: this.registry.getSync(state.profileId), state })) : [];
    const pending = reload ? this.physics.loadArena(arenaId, id, manifest,
      peers.map(({ robotId, manifest }) => ({ robotId, manifest })), assets) : undefined;
    return {
      pending,
      activate: () => {
        if (reload) {
          this.physics.spawnRobot(id, manifest, spawn);
          this.restorePeers(peers);
        } else {
          this.physics.activateLocalRobot(id, manifest, spawn);
        }
        this.physics.setExternalLocalPose(null, this.usingMcu());
        if (inherited) {
          this.physics.getFallbackWorld().setRobotPoseDirect(id, inherited.position, inherited.orientation,
            inherited.joints, inherited.linearVelocity, inherited.angularVelocity);
        }
      },
    };
  }

  private restorePeers(peers: PeerVehicle[]): void {
    const world = this.physics.getFallbackWorld();
    for (const { robotId, state } of peers) {
      world.setRobotPoseDirect(robotId, state.position, state.orientation, state.joints,
        state.linearVelocity, state.angularVelocity, {
          isGrounded: state.isGrounded, isFolded: state.isFolded, legHeightM: state.legHeightM,
        });
    }
  }

  stop(): void {
    this.physics.dispose();
    const world = this.physics.getFallbackWorld();
    for (const { robotId } of world.getAllRobotStates()) world.removeRobot(robotId);
  }

  disposePackages(): void {
    for (const pkg of this.packages.values()) pkg.dispose();
    this.packages.clear();
  }
}
