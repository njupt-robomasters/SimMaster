import type { ArenaId, MatchStartingFormations } from '@/contracts';
import { isRobotProfileId } from '@/contracts/RobotAssetPaths';
import type { MatchTickMsg } from '@/net/ProtoCodec';
import type { PhysicsBridge } from '../physics/PhysicsBridge';
import type { RobotManifestRegistry } from '../RobotManifestRegistry';
import { MATCH_STAGE, RefereeEngine2027 } from '../referee/RefereeEngine2027';
import { getRosterForArena, isReservedAerialSeat } from '../referee/RuleSet2027';
import { defaultSeatProfile, type SeatVehicles } from '../seatVehicles';
import { collectOnlineRobotPositions, resolveNonOverlappingSpawnPose, resolveSessionSpawnPose } from '../sessionFrameAssembler';
import { resolveWeaponAmmoType } from '../launcherSettings';
import type { FormationPlan } from './FormationPlan';
import type { SessionAuthority } from './SessionAuthority';
import type { WebLocalSessionOptions } from './SessionRuntime';
import { reconcileRoomSeats, syncTickBodies, type RoomSeatRoster } from './roomPresence';

/** Keep referee, physics bodies and the host's cached presence in sync for each seat. */
export class SessionRoster {
  private readonly pilots = new Set<number>();
  private activeReferee: RefereeEngine2027;
  private localId: number;
  private profile: string;
  private spectating: boolean;
  private started = false;

  constructor(
    options: WebLocalSessionOptions,
    private readonly rng: () => number,
    private readonly registry: RobotManifestRegistry,
    private readonly physics: PhysicsBridge,
    private readonly authority: SessionAuthority,
    private readonly formations: FormationPlan,
    private readonly waitingForPose: () => boolean,
  ) {
    const { initialRobotId: id } = options;
    this.activeReferee = this.createReferee(options.initialArenaId ?? 'rmuc2027_7v7');
    this.profile = options.initialProfileId ?? defaultSeatProfile(id ?? 0);
    this.spectating = id !== undefined && (id <= 0 || isReservedAerialSeat(id));
    this.localId = this.spectating ? 0 : id ?? 3;
    if (id !== undefined && this.localId > 0) this.joinLocal(this.localId, this.profile);
  }

  get referee() { return this.activeReferee; }
  get arenaId() { return this.referee.arenaId; }
  get localRobotId() { return this.localId; }
  get localProfileId() { return this.profile; }
  get isSpectator() { return this.spectating; }
  get hasStarted() { return this.started; }
  get localOnlineId() { return !this.spectating && this.pilots.has(this.localId) ? this.localId : 0; }

  private createReferee(arenaId: ArenaId, initialResetSequence?: number) {
    return new RefereeEngine2027(arenaId, this.rng, { defaultRobotsOffline: true, initialResetSequence });
  }

  start(
    arenaId: ArenaId, sequence: number, robotId: number, profileId: string, manifestProfileId: string,
    vehicles?: SeatVehicles,
  ): void {
    this.started = true;
    this.pilots.clear();
    this.spectating = robotId <= 0;
    this.localId = robotId > 0 ? robotId : 0;
    this.profile = profileId;
    this.activeReferee = this.createReferee(arenaId, sequence);
    for (const [id, profile] of Object.entries(vehicles ?? {})) {
      if (this.registry.has(profile)) this.referee.setRobotProfile(Number(id), profile);
    }
    if (this.localId > 0) this.joinLocal(this.localId, manifestProfileId);
  }

  stop(): void {
    this.spectating = true;
    this.localId = 0;
    this.pilots.clear();
  }

  setSpectator(spectator: boolean): void {
    this.spectating = spectator;
  }

  private joinLocal(id: number, profileId: string): void {
    this.pilots.add(id);
    this.referee.setRobotProfile(id, profileId);
    if (!this.referee.getRobotInternal(id)?.isOnline) this.referee.setRobotOnline(id, true);
  }

  changeSeat(nextId: number, profileId: string): void {
    if (this.localId > 0 && this.localId !== nextId) {
      this.referee.clearRecordedShotSpeeds(this.localId);
      this.leave(this.localId);
    }
    this.spectating = nextId <= 0;
    this.localId = nextId;
    this.profile = profileId;
    if (nextId > 0) {
      this.joinLocal(nextId, profileId);
      this.authority.updatePresence(nextId, true, true);
    }
  }

  onlineForCamera(id: number): boolean {
    if (!Number.isInteger(id) || id <= 0) return false;
    const entry = this.authority.robot(id);
    return Boolean(entry ? entry.online : this.referee.getRobotInternal(id)?.isOnline);
  }

  seatProfile(id: number): string {
    if (id <= 0) return this.profile;
    return this.referee.getRobotInternal(id)?.profileId || defaultSeatProfile(id);
  }

  vehicles(): Record<string, string> {
    const vehicles: Record<string, string> = {};
    for (const { robotId } of getRosterForArena(this.arenaId)) {
      const profile = this.seatProfile(robotId);
      if (profile !== defaultSeatProfile(robotId)) vehicles[robotId] = profile;
    }
    return vehicles;
  }

  launcher(id = this.localId, profileId?: string) {
    const profile = profileId ?? (id === this.localId ? this.profile : this.seatProfile(id));
    return resolveWeaponAmmoType(id, this.registry.getSyncOrFallback(profile));
  }

  syncColliders(): void {
    this.physics.setCollidableRobotIds(this.referee.getCollidableRobotIds());
  }

  syncPositions(): void {
    this.syncColliders();
    const positions = collectOnlineRobotPositions(this.physics.getAllRobotStates(), this.referee);
    if (this.waitingForPose()) positions.delete(this.localId);
    this.referee.updateField(positions);
  }

  spawnPose(id: number, avoidOverlap: boolean) {
    return resolveNonOverlappingSpawnPose(
      this.arenaId, id, this.formations.spawn(this.arenaId, id), avoidOverlap,
      this.physics.getAllRobotStates(), this.referee,
    );
  }

  place(id: number, avoidOverlap: boolean): void {
    this.syncColliders();
    const pose = this.spawnPose(id, avoidOverlap);
    this.physics.spawnRobot(id, this.registry.getSyncOrFallback(this.seatProfile(id)), pose);
  }

  reposition(previous: MatchStartingFormations): boolean {
    if (!this.started || this.referee.currentStage !== MATCH_STAGE.NotStarted) return false;
    let moved = false;
    for (const { robotId, isOnline } of this.referee.getSnapshot().robots) {
      if (!isOnline) continue;
      const old = resolveSessionSpawnPose(this.arenaId, robotId, previous);
      const next = this.formations.spawn(this.arenaId, robotId);
      if (Math.hypot(old.position.x - next.position.x, old.position.y - next.position.y) > 1e-4 ||
          Math.abs(old.yawRad - next.yawRad) > 1e-4) {
        this.place(robotId, false);
        moved = true;
      }
    }
    if (moved) this.syncPositions();
    return moved;
  }

  resetRobot(id: number): void {
    this.referee.resetRobot(id, { isPilotedPlayer: this.pilots.has(id) });
    if (!this.referee.getRobotInternal(id)?.isOnline) this.physics.getFallbackWorld().removeRobot(id);
    else this.place(id, false);
    this.syncPositions();
  }

  resetMatch(online: ReadonlySet<number> | null): number {
    if (online) {
      this.pilots.clear();
      for (const id of online) if (Number.isInteger(id) && id > 0) this.pilots.add(id);
    }
    const profiles = new Map<number, string>();
    for (const id of this.pilots) {
      const profile = this.referee.getRobotInternal(id)?.profileId;
      if (profile) profiles.set(id, profile);
    }
    this.referee.resetMatch(this.pilots);
    const sequence = this.authority.resetSequence(this.referee);
    this.authority.acceptReset(this.referee, sequence);
    for (const [id, profile] of profiles) this.referee.setRobotProfile(id, profile);
    return sequence;
  }

  respawnOnline(): void {
    const world = this.physics.getFallbackWorld();
    for (const { robotId } of this.physics.getAllRobotStates()) {
      if (!this.referee.getRobotInternal(robotId)?.isOnline) world.removeRobot(robotId);
    }
    for (const { isOnline, robotId } of this.referee.getSnapshot().robots) {
      if (isOnline) this.place(robotId, false);
    }
    this.syncPositions();
  }

  private leave(id: number, options?: { forceUnjoined?: boolean }): void {
    this.pilots.delete(id);
    this.referee.setRobotOnline(id, false, options);
    this.physics.getFallbackWorld().removeRobot(id);
    this.authority.updatePresence(id, false, Boolean(this.referee.getRobotInternal(id)?.participated));
  }

  setRemote(id: number, online: boolean, profileId?: string, options?: { forceUnjoined?: boolean }): boolean {
    if (!Number.isInteger(id) || id <= 0 || (online && isReservedAerialSeat(id))) return false;
    if (online) {
      this.pilots.add(id);
      if (isRobotProfileId(profileId)) this.referee.setRobotProfile(id, profileId);
      this.referee.setRobotOnline(id, true);
      this.place(id, true);
      this.authority.updatePresence(id, true, true);
    } else {
      this.leave(id, options);
    }
    this.syncPositions();
    return true;
  }

  updateRemoteProfile(id: number, profileId: string): boolean {
    if (!Number.isInteger(id) || id <= 0 || (!this.spectating && id === this.localId)) return false;
    const clean = typeof profileId === 'string' ? profileId.trim() : '';
    if (!isRobotProfileId(clean)) return false;
    const manifest = this.registry.getSyncOrFallback(clean);
    this.referee.setRobotProfile(id, this.registry.has(clean) ? manifest.profileId : clean);
    const world = this.physics.getFallbackWorld();
    if (world.hasRobot(id) && world.getRobotState(id)?.profileId !== manifest.profileId) {
      world.setRobotManifest(id, manifest);
    }
    return true;
  }

  private presence() {
    return {
      referee: this.referee, physics: this.physics, pilots: this.pilots,
      localId: this.spectating ? 0 : this.localId,
    };
  }

  applyTickPresence(tick: MatchTickMsg, join: (id: number, profileId?: string) => void): void {
    if (syncTickBodies(this.presence(), tick, join)) this.syncPositions();
  }

  reconcile(seats: RoomSeatRoster, changeProfile: (id: number, profile: string) => void) {
    const result = reconcileRoomSeats(this.presence(), this.authority, seats, id => this.place(id, true), changeProfile);
    if (result.changed) this.syncPositions();
    return result;
  }
}
