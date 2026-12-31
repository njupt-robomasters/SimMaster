import type { MatchStartingFormations, PeerConnectionPath } from '@/contracts';
import type { MatchTickMsg } from './matchMessages';
import type { PropPoseStateMsg } from './gameplayMessages';

export const JoinRejectCode = {
  NONE: 0,
  ROOM_LOCKED: 1,
  WRONG_PASSWORD: 2,
  MEMBERSHIP_ENDED: 3,
  INVALID_IDENTITY: 4,
  VERSION_MISMATCH: 5,
} as const;
export type JoinRejectCodeValue = (typeof JoinRejectCode)[keyof typeof JoinRejectCode];

export const SeatRejectCode = {
  NONE: 0,
  UNAVAILABLE: 1,
  OCCUPIED: 2,
} as const;
export type SeatRejectCodeValue = (typeof SeatRejectCode)[keyof typeof SeatRejectCode];

export const MembershipEndCode = {
  UNKNOWN: 0,
  HOST_CLOSED: 1,
  KICKED: 2,
  SESSION_REPLACED: 4,
} as const;
export type MembershipEndCodeValue = (typeof MembershipEndCode)[keyof typeof MembershipEndCode];

export const RoomCommandKind = {
  NONE: 0,
  SEAT_UPDATE: 1,
  RENAME_MEMBER: 2,
  SET_READY: 3,
  KICK_MEMBER: 5,
  SET_ADMIN: 8,
  REVOKE_ADMINS: 9,
  SELECT_VEHICLE: 10,
  TRANSFER_HOST: 11,
  RECLAIM_HOST: 12,
  LEAVE: 13,
  REQUEST_STATE: 14,
  HEARTBEAT: 15,
} as const;
export type RoomCommandKindValue = (typeof RoomCommandKind)[keyof typeof RoomCommandKind];

export interface JoinMsg {
  appVersion: string;
  pubKey: string;
  name: string;
  pwdHash: string;
  sig: string;
}

export interface WelcomeMsg {
  epoch: number;
  roomMeta: RoomMetaMsg;
  matchTick?: MatchTickMsg;
  props?: PropPoseStateMsg[];
}

export interface RoomMemberMsg {
  uid: string;
  displayName: string;
  role: number;
  robotId: number;
  isReady: boolean;
  joinSeq: number;
  isAdmin: boolean;
  isOnline: boolean;
  hasLocalEngine: boolean;
  connectionPath: PeerConnectionPath;
  rttMs: number;
  lastShot?: number;
}

export interface LobbyRulesStateMsg {
  allowExtraCameras?: boolean;
  allowManualSentryControl?: boolean;
  allowDirectControl?: boolean;
  allowRobotUpright?: boolean;
  allowDebugMode?: boolean;
  minimapVisibility?: number;
  allowOverheadHealthBars?: boolean;
  showEnemyInfo?: boolean;
  allowReturnToSpawn?: boolean;
  followHostRobotParams?: boolean;
}

export interface RobotParametersStateMsg {
  directControlMoveSpeedMps?: number;
  directControlSpinRateRadS?: number;
  jumpHeightM?: number;
  wheelFriction?: number;
  superCapEnabled?: boolean;
  chassisUnlimitedPower?: boolean;
  projectileMuzzleSpeedMps?: number;
  directControlFireRateHz?: number;
  projectileSpeedRangeMps?: number;
  heavyMuzzleSpeedMps?: number;
  heavySpeedRangeMps?: number;
  dispersionDistanceM?: number;
  directControlHeatProtectionEnabled?: boolean;
  autoAimMode?: number;
  autoAimFovDeg?: number;
  supplyVoltage?: number;
  batteryResistanceMilliOhm?: number;
  directControlMoveAccelMps2?: number;
  directControlSpinAccelRadS2?: number;
}

export interface RoomMetaMsg {
  roomName?: string;
  mapId?: string;
  rules?: LobbyRulesStateMsg;
  members?: RoomMemberMsg[];
  revision?: number;
  hasPassword?: boolean;
  acceptsNewConnections?: boolean;
  roomCode?: string;
  broadcastInLobby?: boolean;
  bgmEpochUnixMs?: number;
  robotParameters?: RobotParametersStateMsg;
  hostUid?: string;
  ownerUid?: string;
  epoch?: number;
  arenaEpoch?: number;
  venueId?: string;
  startingFormations?: MatchStartingFormations;
  slotVehicles?: Record<string, string>;
  kicked?: string[];
}

export interface JoinRejectedMsg {
  code?: number;
}

export interface RoomCommandMsg {
  kind?: number;
  targetUid?: string;
  value?: number;
  flag?: boolean;
  text?: string;
}

export interface SeatRejectedMsg {
  robotId?: number;
  code?: number;
}

export interface UpdateConfigMsg {
  mapId?: number;
  changeMap?: boolean;
  rules?: LobbyRulesStateMsg;
  pwdHash?: string;
  acceptsNewConnections?: boolean;
  broadcastInLobby?: boolean;
  venueId?: string;
  startingFormations?: MatchStartingFormations;
  robotParameters?: RobotParametersStateMsg;
}

export interface MembershipEndedMsg {
  code?: number;
}
