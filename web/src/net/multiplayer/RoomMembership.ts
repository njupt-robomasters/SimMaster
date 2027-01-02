import { getDefaultLobbyRulesForMode, normalizeRoomName, resolveRoomName, type RoomMemberView, type MatchStartingFormations,
  type EngineCapabilities, type LobbyRules } from '@/contracts';
import type { NatType } from '@/contracts/NatTypes';
import type { LocalIdentityRecord } from '@/identity/IdentityService';
import { defaultSeatProfile, readSeatVehicles } from '@/sim/seatVehicles';
import { profileName } from '../sync/roomSeats';
import { arenaIdToFormat, decodeWireMapIdDefaultZero, isRobotSeatAvailableInArena, isValidArenaId, isValidVenueId } from '../sync/ArenaMapCodec';
import { sanitizeStartingFormations } from '../sync/StartingFormations';
import { APP_VERSION, type RoomMetaMsg, type UpdateConfigMsg } from '../ProtoCodec';
import { evaluateSeatEligibility, type HostRoomOptions, type MultiplayerSnapshot } from './roomShareAndDirectory';

export function sanitizeLobbyRules(raw: Partial<LobbyRules>, fallback = getDefaultLobbyRulesForMode('rmul2027_3v3', true)) {
  const result = { ...fallback };
  for (const key of Object.keys(result) as (keyof LobbyRules)[]) {
    const value = raw[key];
    if (key === 'minimapVisibility') {
      if (value === 0 || value === 1 || value === 2) result[key] = value;
    } else if (typeof value === 'boolean') result[key] = value;
  }
  return result;
}

export function extractLobbyRulesFromMeta(raw: NonNullable<RoomMetaMsg['rules']>) {
  return sanitizeLobbyRules(raw, {
    allowDirectControl: false, allowManualSentryControl: false, allowRobotUpright: false,
    allowExtraCameras: false, showEnemyInfo: false, allowOverheadHealthBars: false,
    allowDebugMode: false, minimapVisibility: 0,
  });
}

export function mergeFormations(current: MatchStartingFormations, next: MatchStartingFormations, team?: 'red' | 'blue') {
  const safe = sanitizeStartingFormations(next, current);
  if (!team) return safe;
  return team === 'red' ? { ...current, red: safe.red, red3v3: safe.red3v3 } :
    { ...current, blue: safe.blue, blue3v3: safe.blue3v3 };
}

export function configurationPatch(s: MultiplayerSnapshot, cfg: UpdateConfigMsg, hasPassword: boolean,
  sender?: RoomMemberView): Partial<MultiplayerSnapshot> | null {
  const arenaId = decodeWireMapIdDefaultZero(cfg.mapId);
  if (!arenaId || (arenaId !== s.arenaId && !cfg.changeMap)) return null;
  if (sender && !sender.isAdmin) {
    if (!cfg.startingFormations || !sender.robotId || arenaId !== s.arenaId) return null;
    const team = sender.robotId < 100 ? 'red' : 'blue';
    return { startingFormations: mergeFormations(s.startingFormations, cfg.startingFormations, team) };
  }
  const changed = arenaId !== s.arenaId;
  const allowJoin = (!sender && cfg.acceptsNewConnections !== undefined) ? cfg.acceptsNewConnections : s.allowJoin;
  const publicVisible = allowJoin && (!sender ? cfg.broadcastInLobby ?? s.publicVisible : s.publicVisible);
  const rules = cfg.rules
    ? sanitizeLobbyRules(cfg.rules, changed ? getDefaultLobbyRulesForMode(arenaId, !!s.roomCode) : s.rules)
    : changed
      ? getDefaultLobbyRulesForMode(arenaId, !!s.roomCode)
      : s.rules;
  const nextMembers = s.members.map(m => m.robotId && ((!rules.allowDirectControl && !m.hasLocalEngine) ||
    !isRobotSeatAvailableInArena(arenaId, m.robotId, rules)) ? { ...m, robotId: 0, role: 1, isReady: false } : m);
  const members = nextMembers.some((m, i) => m !== s.members[i]) ? nextMembers : s.members;
  const venueId = isValidVenueId(cfg.venueId) ? cfg.venueId : s.venueId;
  const startingFormations = cfg.startingFormations
    ? sanitizeStartingFormations(cfg.startingFormations, s.startingFormations)
    : s.startingFormations;
  return {
    members, rules, arenaId, venueId,
    format: arenaIdToFormat(arenaId), arenaEpoch: s.arenaEpoch + Number(changed), allowJoin, publicVisible,
    startingFormations, hasPassword,
  };
}

export function participant(uid: string, displayName: string, joinSeq: number): RoomMemberView {
  return { uid, displayName, role: 1, robotId: 0, profileId: '', joinSeq,
    isReady: false, isAdmin: false, isOnline: true, isVerifiedIdentity: true,
    connectionPath: 'connecting', rttMs: 0, hasLocalEngine: false };
}

export function hostPatch(id: LocalIdentityRecord, options: HostRoomOptions, caps: EngineCapabilities, natType: NatType = 'unknown') {
  const { arenaId, venueId, roomName = '', allowJoin = true, broadcastInLobby = true } = options;
  const rules = sanitizeLobbyRules(options.rules ?? {}, getDefaultLobbyRulesForMode(arenaId, true));
  const seatEligibility = evaluateSeatEligibility(rules, caps);
  const seat = options.robotId ?? 3;
  const robotId = seatEligibility.canJoinCombatSeat && options.role !== 1 &&
    isRobotSeatAvailableInArena(arenaId, seat, rules) ? seat : 0;
  const uid = id.publicPlayerId;
  const member: RoomMemberView = {
    ...participant(uid, id.displayName, 1), natType, robotId, role: robotId ? 0 : 1, isReady: true,
    profileId: profileName(options.profileId) ?? profileName(options.slotVehicles?.[robotId]) ?? defaultSeatProfile(robotId),
    connectionPath: 'local-host', hasLocalEngine: caps.localEngineConnected && caps.availableMcuBackends.length > 0,
  };
  return {
    status: 'hosting', isHost: true, hostUid: uid, ownerUid: uid, epoch: 1, metaRevision: 1,
    roomName: resolveRoomName(roomName, id.displayName), arenaId, venueId, format: arenaIdToFormat(arenaId), rules, seatEligibility, allowJoin,
    publicVisible: allowJoin && broadcastInLobby, members: [member], localConnectionPath: 'local-host',
    startingFormations: sanitizeStartingFormations(options.startingFormations),
  } satisfies Partial<MultiplayerSnapshot>;
}

export function lobbyEntry(s: MultiplayerSnapshot) {
  if (!s.roomCode || !s.publicVisible || !s.allowJoin || !s.isHost) return null;
  return { roomCode: s.roomCode, protocolVersion: APP_VERSION, roomName: s.roomName, format: s.format,
    hasPassword: s.hasPassword, memberCount: s.members.filter(m => m.isOnline).length };
}

export class RoomMembership {
  vehicles: Record<string, string> = {};
  kicked = new Set<string>();
  private shots = new Map<number, number>();
  joinSeq = 1;

  lastShot(join: number): number { return this.shots.get(join) ?? 0; }

  recordShot(join: number | undefined, shotId: number): void {
    if (!join || (shotId >>> 16) !== (join & 0xffff)) return;
    const seq = shotId & 0xffff;
    const prev = this.lastShot(join);
    // Ch2 is unordered. Compare forward distance on the 1..65535 ring, skipping zero.
    if (seq && (!prev || (seq - prev + 0xffff) % 0xffff <= 0x7fff)) this.shots.set(join, seq);
  }

  meta(s: MultiplayerSnapshot, bgmEpochUnixMs: number): RoomMetaMsg {
    for (const m of s.members) if (m.robotId) this.vehicles[m.robotId] = m.profileId;
    return {
      roomCode: s.roomCode!, hostUid: s.hostUid!, ownerUid: s.ownerUid!, epoch: s.epoch,
      roomName: s.roomName, mapId: s.arenaId, venueId: s.venueId, arenaEpoch: s.arenaEpoch,
      revision: s.metaRevision, rules: s.rules, startingFormations: s.startingFormations, bgmEpochUnixMs,
      slotVehicles: this.vehicles, kicked: [...this.kicked],
      hasPassword: s.hasPassword, acceptsNewConnections: s.allowJoin, broadcastInLobby: s.publicVisible,
      members: s.members.map(({ profileId, isVerifiedIdentity, ...m }) => ({
        ...m, rttMs: Math.round(m.rttMs), lastShot: this.lastShot(m.joinSeq),
      })),
    };
  }

  apply(s: MultiplayerSnapshot, meta: RoomMetaMsg, self: string): Partial<MultiplayerSnapshot> | null {
    const { mapId, venueId, hostUid, ownerUid, epoch, revision, arenaEpoch = 0 } = meta;
    if (!epoch || !revision || !hostUid || !ownerUid || !meta.rules || meta.roomCode !== s.roomCode ||
        !isValidArenaId(mapId) || !isValidVenueId(venueId) || epoch < s.epoch || arenaEpoch < s.arenaEpoch ||
        (epoch === s.epoch && (revision < s.metaRevision || ownerUid !== s.ownerUid))) return null;
    if (!meta.roomName || meta.roomName !== normalizeRoomName(meta.roomName)) return null;
    if (!meta.members?.some(m => m.uid === self && m.isOnline) || !meta.members.some(m => m.uid === hostUid)) return null;
    const rules = extractLobbyRulesFromMeta(meta.rules);
    this.kicked = new Set(meta.kicked);
    this.vehicles = readSeatVehicles(meta.slotVehicles);
    const localHostLink = s.members.find(peer => peer.uid === hostUid);
    const members = meta.members.map(({ lastShot, ...m }) => {
      this.joinSeq = Math.max(this.joinSeq, m.joinSeq);
      if (lastShot) this.recordShot(m.joinSeq, (m.joinSeq << 16) | lastShot);
      const link = m.uid === self ? { connectionPath: 'local-host' as const, rttMs: 0 } :
        m.uid === hostUid ? { connectionPath: localHostLink?.connectionPath ?? 'connecting' as const, rttMs: localHostLink?.rttMs ?? 0 } : {};
      return { ...m, ...link, profileId: this.vehicles[m.robotId] || defaultSeatProfile(m.robotId), isVerifiedIdentity: true };
    });
    return {
      members, hostUid, ownerUid, epoch, metaRevision: revision, arenaEpoch, roomName: meta.roomName,
      arenaId: mapId, venueId, format: arenaIdToFormat(mapId), rules,
      hasPassword: !!meta.hasPassword, allowJoin: !!meta.acceptsNewConnections, publicVisible: !!meta.broadcastInLobby,
      startingFormations: sanitizeStartingFormations(meta.startingFormations),
    };
  }
}
