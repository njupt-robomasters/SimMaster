import type { ArenaId, VenueId } from './ISimulationSession';

export type PeerConnectionPath =
  | 'local-host'
  | 'lan-direct'
  | 'ipv6-direct'
  | 'ipv4-stun'
  | 'turn-relay'
  | 'offline-lan'
  | 'connecting';

export type DataChannelIndex = 0 | 1 | 2 | 3;

export type RoomSourceKind = 'webrtc-public' | 'mdns-offline' | 'lan-ws';

export interface RoomDirectoryEntry {
  roomId: string;
  roomCode: string; // 6-digit code
  roomName: string;
  hostName: string;
  arenaId: ArenaId;
  venueId: VenueId;
  format: string; // '7V7' | '3V3' | '1V1' | 'LAB'
  memberCount: number;
  maxMembers: number;
  hasPassword: boolean;
  allowDirectControl: boolean;
  source: RoomSourceKind;
  /** Optional direct LAN host address for offline mDNS or LAN WS rooms */
  lanAddress?: string;
  lanPort?: number;
  rttMs?: number;
  lastSeenMs: number;
}

export interface RoomMemberView {
  peerId: string;
  publicPlayerId: string;
  displayName: string;
  role: number; // 0=player, 1=spectator
  robotId: number;
  profileId: string;
  isReady: boolean;
  isOwner: boolean;
  isAdmin: boolean;
  isOnline: boolean;
  isVerifiedIdentity: boolean;
  connectionPath: PeerConnectionPath;
  rttMs: number;
  /** True if peer's client has local engine / MCU capability */
  hasLocalEngine: boolean;
}

export interface RelayEndpointConfig {
  id: string;
  kind: 'mqtt' | 'nostr';
  url: string;
  enabled: boolean;
  latencyMs: number | null;
  status: 'unknown' | 'online' | 'offline' | 'checking';
}

export interface TurnConfig {
  mode: 'none' | 'cf-functions' | 'host-local-secret';
  /** Mode 1: Cloudflare Pages Function endpoint (e.g. /api/turn-credentials) */
  cfEndpointUrl: string;
  /** Mode 2: Coturn URLs + static-auth-secret signed locally via WebCrypto HMAC-SHA1 */
  turnUrls: string[];
  sharedSecret: string;
  ttlSeconds: number;
  stunUrls: string[];
}

export interface LobbyRules {
  allowDirectControl: boolean;
  allowExtraCameras: boolean;
  allowManualSentryControl: boolean;
  allowRobotUpright: boolean;
  allowDebugMode: boolean;
  minimapVisibility: number; // 0=official, 1=team, 2=all
  allowOverheadHealthBars: boolean;
  showEnemyInfo: boolean;
  allowReturnToSpawn: boolean;
  followHostRobotParams: boolean;
}

export const DEFAULT_LOBBY_RULES: LobbyRules = {
  allowDirectControl: true,
  allowExtraCameras: true,
  allowManualSentryControl: true,
  allowRobotUpright: true,
  allowDebugMode: false,
  minimapVisibility: 0,
  allowOverheadHealthBars: true,
  showEnemyInfo: false,
  allowReturnToSpawn: true,
  followHostRobotParams: true,
};
