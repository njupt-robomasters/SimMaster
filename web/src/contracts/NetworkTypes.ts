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
  /** True if this member is the immutable original room creator (bound to publicPlayerId) */
  isOriginalOwner?: boolean;
  /** True if this member is currently serving as the authoritative acting host */
  isActingHost?: boolean;
}

export type HostMigrationStatus =
  | 'normal'
  | 'electing'
  | 'migrated'
  | 'returning-to-owner'
  | 'degraded-partial-mesh';

export interface HostMigrationSnapshot {
  /** Immutable cryptographic publicPlayerId of the player who created the room */
  originalHostPublicId: string | null;
  /** Current or last-known WebRTC peerId of the original room creator */
  originalHostPeerId: string | null;
  /** WebRTC peerId of the peer currently serving as authoritative host */
  actingHostPeerId: string | null;
  /** Cryptographic publicPlayerId of the current acting host */
  actingHostPublicId: string | null;
  /** Monotonically increasing authority epoch incremented on every handover */
  authorityEpoch: number;
  status: HostMigrationStatus;
  /** Peers unreachable from the elected acting host under degraded partial-mesh topology */
  unreachablePeerIds: string[];
  /** Latest human-readable host migration / handover diagnostic message */
  lastEventMessage: string | null;
  lastTransitionAtMs: number;
}

export type HostMigrationEventKind =
  | 'election-started'
  | 'host-migrated'
  | 'degraded-partial-mesh'
  | 'owner-return-started'
  | 'owner-return-completed'
  | 'owner-return-rejected'
  | 'ice-restart-requested';

export interface HostMigrationEvent {
  kind: HostMigrationEventKind;
  authorityEpoch: number;
  actingHostPeerId: string | null;
  actingHostPublicId: string | null;
  originalHostPublicId: string | null;
  unreachablePeerIds: string[];
  status: HostMigrationStatus;
  message: string;
  timestampMs: number;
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

export function getDefaultLobbyRulesForMode(arenaId: ArenaId, isMultiplayer: boolean): LobbyRules {
  const solo = !isMultiplayer;
  const minimapVisibility = solo
    ? 2
    : arenaId === 'rmuc2027_7v7'
      ? 1
      : 0;
  return {
    allowDirectControl: true,
    allowExtraCameras: solo,
    allowManualSentryControl: solo,
    allowRobotUpright: solo,
    allowDebugMode: false,
    minimapVisibility,
    allowOverheadHealthBars: solo,
    showEnemyInfo: solo,
    allowReturnToSpawn: solo,
    followHostRobotParams: false,
  };
}

export const DEFAULT_LOBBY_RULES: LobbyRules = getDefaultLobbyRulesForMode('rmuc2027_7v7', false);
