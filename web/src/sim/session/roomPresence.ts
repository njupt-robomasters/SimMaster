import type { MatchTickMsg } from '@/net/ProtoCodec';
import type { PhysicsBridge } from '../physics/PhysicsBridge';
import { MATCH_STAGE, type RefereeEngine2027 } from '../referee/RefereeEngine2027';
import type { SessionAuthority } from './SessionAuthority';

export interface RoomSeatRoster {
  onlineSeatIds: ReadonlySet<number>;
  offlineSeatIds: ReadonlySet<number>;
  knownMatchParticipantSeatIds?: ReadonlySet<number>;
  profileByRobotId?: ReadonlyMap<number, string | undefined>;
  vacantSeatProfile?: (robotId: number) => string | undefined;
  preserveForcedLogin?: boolean;
  forceResetToOnlineOnly?: boolean;
}

interface PresenceContext {
  referee: RefereeEngine2027;
  physics: PhysicsBridge;
  pilots: Set<number>;
  localId: number;
}

/** Tick hydration already updated the referee. Only add missing bodies and retire departed peers. */
export function syncTickBodies(
  { referee, physics, pilots, localId }: PresenceContext,
  tick: MatchTickMsg, join: (id: number, profileId?: string) => void,
): boolean {
  const world = physics.getFallbackWorld();
  let removed = false;
  for (const robot of tick.robots ?? []) {
    const id = robot.robotId ?? 0;
    if (id <= 0 || id === localId) continue;
    const hasBody = world.hasRobot(id);
    if (robot.online) {
      if (!hasBody || !pilots.has(id)) {
        join(id, physics.getRobotState(id)?.profileId || referee.getRobotInternal(id)?.profileId);
      }
    } else if (hasBody || pilots.has(id)) {
      pilots.delete(id);
      world.removeRobot(id);
      removed = true;
    }
  }
  return removed;
}

/** Only known participants retain offline history, including during settlement. */
export function retainOfflineSeat(
  seats: RoomSeatRoster, id: number, active: boolean, participated: boolean,
): boolean {
  return active && !seats.forceResetToOnlineOnly && participated &&
    (seats.offlineSeatIds.has(id) || !!seats.knownMatchParticipantSeatIds?.has(id));
}

export function reconcileRoomSeats(
  { referee, physics, pilots, localId }: PresenceContext, authority: SessionAuthority,
  seats: RoomSeatRoster, place: (id: number) => void, changeProfile: (id: number, profile: string) => void,
) {
  const active = referee.isInMatch || referee.currentStage === MATCH_STAGE.Settlement;
  const world = physics.getFallbackWorld();
  const candidates = new Set<number>();
  for (const r of referee.getSnapshot().robots) candidates.add(r.robotId);
  for (const r of physics.getAllRobotStates()) candidates.add(r.robotId);
  for (const id of pilots) candidates.add(id);
  for (const id of seats.onlineSeatIds) candidates.add(id);
  const removedRobotIds: number[] = [];
  const spawnedRobotIds: number[] = [];
  let changed = false;

  for (const id of candidates) {
    if (!Number.isInteger(id) || id <= 0 || id === localId) continue;
    const robot = referee.getRobotInternal(id);
    const online = seats.onlineSeatIds.has(id);
    const forced = seats.preserveForcedLogin && !seats.forceResetToOnlineOnly && robot?.forcedLogin;
    const profile = online ? seats.profileByRobotId?.get(id) : seats.vacantSeatProfile?.(id);
    if (online || forced) {
      if (online) pilots.add(id);
      if (!robot?.isOnline || !world.hasRobot(id)) {
        if (profile) referee.setRobotProfile(id, profile);
        if (!robot?.isOnline) referee.setRobotOnline(id, true);
        place(id);
        authority.updatePresence(id, true, true);
        changed = true;
        spawnedRobotIds.push(id);
      } else if (profile && robot.profileId !== profile) {
        changeProfile(id, profile);
        changed = true;
      }
      continue;
    }

    if (profile && robot && profile !== robot.profileId) {
      referee.setRobotProfile(id, profile);
      changed = true;
    }
    const keep = retainOfflineSeat(seats, id, active, !!robot?.participated);
    const wasPiloted = pilots.delete(id);
    const hadBody = world.hasRobot(id);
    if (hadBody) world.removeRobot(id);
    const tick = authority.robot(id);
    const staleTick = tick && (tick.online || Boolean(tick.hasEverJoined) !== keep);
    const clear = robot && (robot.isOnline || (!keep && (robot.participated || robot.forcedLogin)));
    if (clear) referee.setRobotOnline(id, false, { forceUnjoined: !keep });
    authority.updatePresence(id, false, keep);
    if (clear || wasPiloted || hadBody || staleTick) {
      changed = true;
      removedRobotIds.push(id);
    }
  }
  return { changed, removedRobotIds, spawnedRobotIds };
}
