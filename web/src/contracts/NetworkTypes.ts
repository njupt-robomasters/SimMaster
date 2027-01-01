import type { NatType } from './NatTypes';
import type { ArenaId } from './ISimulationSession';

export type PeerConnectionPath = 'local-host' | 'lan' | 'ipv4' | 'ipv6' | 'relay' | 'steam-sdr' | 'connecting';
export type DataChannelIndex = 0 | 1 | 2 | 3;

export const ROOM_NAME_MAX_LENGTH = 48;

/** A room title is a single line. Count Unicode characters without splitting surrogate pairs. */
export function normalizeRoomName(roomName: string): string {
  const line = roomName.replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  return Array.from(line).slice(0, ROOM_NAME_MAX_LENGTH).join('').trimEnd();
}

export function resolveRoomName(roomName: string, displayName: string, language: 'zh-CN' | 'en-US' = 'zh-CN'): string {
  return normalizeRoomName(roomName) || normalizeRoomName(displayName + (language === 'en-US' ? "'s Room" : '的房间'));
}

/** Version and room code come exclusively from the topic. */
export interface RoomDirectoryEntry {
  protocolVersion: string;
  roomCode: string;
  roomName: string;
  format: string;
  memberCount: number;
  hasPassword: boolean;
}

export interface RoomMemberView {
  uid: string;
  displayName: string;
  role: number; // 0 = driver, 1 = spectator
  robotId: number;
  profileId: string;
  isReady: boolean;
  isAdmin: boolean;
  isOnline: boolean;
  isVerifiedIdentity: boolean;
  joinSeq: number;
  connectionPath: PeerConnectionPath;
  natType?: NatType;
  rttMs: number;
  hasLocalEngine: boolean;
}

export function canReceiveHostTransfer(member: RoomMemberView, selfUid: string): boolean {
  return !!member.uid && member.uid !== selfUid && member.isOnline && member.isVerifiedIdentity;
}

export interface RelayEndpointConfig {
  id: string;
  kind: 'mqtt';
  url: string;
  enabled: boolean;
}

export const DEFAULT_RELAY_ENDPOINTS: readonly RelayEndpointConfig[] = [
  { id: 'mqtt-emqx', kind: 'mqtt', url: 'wss://broker.emqx.io:8084/mqtt', enabled: true },
  { id: 'mqtt-hivemq', kind: 'mqtt', url: 'wss://broker.hivemq.com:8884/mqtt', enabled: true },
];

/** LobbyRulesState.minimap_visibility (field 6), defined in room.proto. */
export enum MinimapVisibilityMode {
  Off = 0,
  TeamOnly = 1,
  Both = 2,
}

export interface LobbyRules {
  allowDirectControl: boolean;
  allowExtraCameras: boolean;
  allowManualSentryControl: boolean;
  allowRobotUpright: boolean;
  allowDebugMode: boolean;
  minimapVisibility: MinimapVisibilityMode;
  allowOverheadHealthBars: boolean;
  showEnemyInfo: boolean;
}

export function getDefaultLobbyRulesForMode(_arenaId: ArenaId, _isMultiplayer: boolean): LobbyRules {
  return {
    allowDirectControl: true,
    allowExtraCameras: true,
    allowManualSentryControl: true,
    allowRobotUpright: true,
    allowDebugMode: false,
    minimapVisibility: MinimapVisibilityMode.Both,
    allowOverheadHealthBars: true,
    showEnemyInfo: true,
  };
}

export const DEFAULT_LOBBY_RULES: LobbyRules = getDefaultLobbyRulesForMode('rmuc2027_7v7', false);
