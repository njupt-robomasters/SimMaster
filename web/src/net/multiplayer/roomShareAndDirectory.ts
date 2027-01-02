import { DEFAULT_VENUE_ID, createDefaultMatchFormations, getDefaultLobbyRulesForMode, type ArenaId, type VenueId,
  type EngineCapabilities, type LobbyRules, type MatchStartingFormations, type RoomDirectoryEntry,
  type RoomMemberView, type MatchStage, type PeerConnectionPath } from '@/contracts';
import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
import type { IdentityService } from '@/identity/IdentityService';
import { base64UrlToBytes, bytesToBase64Url, bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import type { SeatVehicles } from '@/sim/seatVehicles';
import type { PropPoseStateMsg } from '../ProtoCodec';
import { isValidRelayWebSocketUrl, type RelayPool } from '../RelayPool';
import type { LocalEngineClient } from '../LocalEngineClient';
import type { NatTypeDetector } from '../NatTypeDetector';
import type { ILobbyDirectory } from '../ILobbyDirectory';
import type { IRoomTransport, RoomTransportOptions } from '../IRoomTransport';

export interface SeatEligibility {
  canJoinCombatSeat: boolean;
  forcedRole: 0 | 1;
  lockReason: 'DIRECT_CONTROL_DISABLED' | null;
  guidanceAction: 'none' | 'connect-local-engine-or-download-desktop';
  guidanceMessage: string | null;
}

export type MultiplayerStatus = 'idle' | 'hosting' | 'joining' | 'connected' | 'error';

export interface MultiplayerSnapshot {
  status: MultiplayerStatus;
  connectionNotice: RoomConnectionNotice | null;
  isHost: boolean;
  hostUid: string | null;
  ownerUid: string | null;
  epoch: number;
  roomCode: string | null;
  roomName: string;
  shareCode: string | null;
  arenaId: ArenaId;
  venueId: VenueId;
  format: string;
  hasPassword: boolean;
  allowJoin: boolean;
  publicVisible: boolean;
  rules: LobbyRules;
  seatEligibility: SeatEligibility;
  members: RoomMemberView[];
  directory: RoomDirectoryEntry[];
  localConnectionPath: PeerConnectionPath;
  lastError: string | null;
  metaRevision: number;
  arenaEpoch: number;
  startingFormations: MatchStartingFormations;
  propStates: PropPoseStateMsg[];
}

export interface HostRoomOptions {
  slotVehicles?: SeatVehicles;
  roomName?: string;
  arenaId: ArenaId;
  venueId: VenueId;
  password?: string;
  allowJoin?: boolean;
  rules?: Partial<LobbyRules>;
  startingFormations?: MatchStartingFormations;
  broadcastInLobby?: boolean;
  roomCode?: string;
  customRelays?: CustomRelayHints;
  role?: 0 | 1;
  robotId?: number;
  profileId?: string;
}

export interface JoinRoomOptions {
  password?: string;
  pwdHash?: string;
  preferredRobotId?: number;
  profileId?: string;
}

export interface NetworkProvider {
  directory(urls: string[]): ILobbyDirectory;
  room(options: RoomTransportOptions): IRoomTransport;
  prefetch(): void;
}

export interface UnifiedMultiplayerOptions {
  isRoomEntryPending?: () => boolean;
  audioCursorMs?: (stage: MatchStage) => number | null;
  identityService?: IdentityService;
  localEngineClient?: LocalEngineClient;
  relayPool?: RelayPool;
  network?: NetworkProvider;
  natDetector?: NatTypeDetector;
  nowFn?: () => number;
}

export const ROOM_SHARE_CODE_PREFIX = 'SMROOM-';
export const MAX_SHARE_CODE_LENGTH = 1024;
export const MAX_SHARE_CODE_RELAYS = 4;
export interface CustomRelayHints { mqtt?: string[] }
export interface ParsedRoomShareCode { roomCode: string; customMqttRelays: string[]; rawShareCode: string }

export function encodeRoomShareCode(roomCode: string, custom?: CustomRelayHints): string {
  if (!/^\d{6}$/.test(roomCode)) throw new Error('房间号应为六位数字');
  const urls = [...new Set(custom?.mqtt?.filter(isValidRelayWebSocketUrl))].slice(0, MAX_SHARE_CODE_RELAYS);
  const suffix = urls.length ? '-' + bytesToBase64Url(utf8ToBytes(JSON.stringify(urls))) : '';
  return ROOM_SHARE_CODE_PREFIX + roomCode + suffix;
}

export function parseRoomShareCode(input: string): ParsedRoomShareCode | null {
  const trimmed = input.trim();
  if (trimmed.length > MAX_SHARE_CODE_LENGTH) return null;
  const match = /^(?:SMROOM-)?(\d{6})(?:-([\w-]+))?$/i.exec(trimmed);
  if (!match) return null;
  try {
    const [, roomCode, suffix] = match;
    const urls = suffix ? JSON.parse(bytesToUtf8(base64UrlToBytes(suffix))) : [];
    if (!Array.isArray(urls) || urls.length > MAX_SHARE_CODE_RELAYS || !urls.every(isValidRelayWebSocketUrl)) return null;
    const unique = [...new Set(urls)];
    return { roomCode, customMqttRelays: unique, rawShareCode: encodeRoomShareCode(roomCode, { mqtt: unique }) };
  } catch { return null; }
}

export function evaluateSeatEligibility(rules: Pick<LobbyRules, 'allowDirectControl'>, caps: EngineCapabilities): SeatEligibility {
  const allowed = rules.allowDirectControl || (caps.localEngineConnected && caps.availableMcuBackends.length > 0);
  return {
    canJoinCombatSeat: allowed, forcedRole: allowed ? 0 : 1, lockReason: allowed ? null : 'DIRECT_CONTROL_DISABLED',
    guidanceAction: allowed ? 'none' : 'connect-local-engine-or-download-desktop',
    guidanceMessage: allowed ? null : '房间已关闭直控。连接本地引擎后可参战。',
  };
}

export function initialRoom(caps: EngineCapabilities, directory: RoomDirectoryEntry[] = []): MultiplayerSnapshot {
  const rules = getDefaultLobbyRulesForMode('rmuc2027_7v7', true);
  return {
    status: 'idle', connectionNotice: null, isHost: false, hostUid: null, ownerUid: null, epoch: 0,
    roomCode: null, roomName: '', shareCode: null, arenaId: 'rmuc2027_7v7', venueId: DEFAULT_VENUE_ID,
    format: '7V7', hasPassword: false, allowJoin: true, publicVisible: false, rules,
    seatEligibility: evaluateSeatEligibility(rules, caps), members: [], directory,
    localConnectionPath: 'connecting', lastError: null, metaRevision: 0, arenaEpoch: 0,
    startingFormations: createDefaultMatchFormations(), propStates: [],
  };
}
