import type { ArenaId, VenueId } from './ISimulationSession';
import type { NatSummary, NatType } from './NatTypes';

export type PeerConnectionPath =
  | 'local-host'
  | 'lan-direct'
  | 'ipv6-direct'
  | 'ipv4-stun'
  | 'turn-relay'
  | 'connecting';

export type DataChannelIndex = 0 | 1 | 2 | 3;

export type RoomSourceKind = 'webrtc-public';

export interface RoomDirectoryEntry {
  roomId: string;
  /** The handshake protocol version. Older lobby beacons may omit it. */
  protocolVersion?: string;
  roomCode: string; // 6-digit code
  roomName: string;
  hostName: string;
  arenaId: ArenaId;
  venueId: VenueId;
  format: string; // '7V7' | '3V3' | '1V1' | 'LAB'
  memberCount: number;
  natSummary?: NatSummary;
  maxMembers: number;
  hasPassword: boolean;
  allowDirectControl: boolean;
  source: RoomSourceKind;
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
  /** Assigned by the room authority after identity verification. */
  joinSeq?: number;
  natType?: NatType;
  connectionPath: PeerConnectionPath;
  rttMs: number;
  /** True if peer's client has local engine / MCU capability */
  hasLocalEngine: boolean;
  /** Owns the room permanently, including while a temporary host is serving. */
  isOriginalOwner?: boolean;
  /** True if this member is currently serving as the authoritative acting host */
  isActingHost?: boolean;
}

export function canReceiveHostTransfer(member: RoomMemberView, selfPeerId: string): boolean {
  return Boolean(
    member.peerId && member.peerId !== selfPeerId && member.publicPlayerId &&
    member.isOnline && member.isVerifiedIdentity &&
    !member.isOwner && !member.isActingHost && !member.isOriginalOwner,
  );
}

export type HostMigrationStatus =
  | 'normal'
  | 'electing'
  | 'migrated'
  | 'returning-to-owner'
  | 'degraded-partial-mesh';

export interface HostMigrationSnapshot {
  /** Permanent owner's publicPlayerId. Only the permanent owner can transfer this role. */
  originalHostPublicId: string | null;
  /** Verified WebRTC peerId of the permanent owner when connected. */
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
  | 'host-transferred'
  | 'degraded-partial-mesh'
  | 'owner-return-started'
  | 'owner-return-completed'
  | 'owner-return-rejected'
  | 'ice-restart-requested';

export interface HostMigrationEvent {
  kind: HostMigrationEventKind;
  previousHostPeerId?: string;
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

/** Shared by the relay pool and the UI before saved settings load. */
export const DEFAULT_RELAY_ENDPOINTS: readonly RelayEndpointConfig[] = [
  { id: 'mqtt-emqx', kind: 'mqtt', url: 'wss://broker.emqx.io:8084/mqtt', enabled: true, latencyMs: null, status: 'unknown' },
  { id: 'mqtt-hivemq', kind: 'mqtt', url: 'wss://broker.hivemq.com:8884/mqtt', enabled: true, latencyMs: null, status: 'unknown' },
  { id: 'nostr-noslol', kind: 'nostr', url: 'wss://nos.lol', enabled: true, latencyMs: null, status: 'unknown' },
  { id: 'nostr-yabu', kind: 'nostr', url: 'wss://yabu.me/v2', enabled: true, latencyMs: null, status: 'unknown' },
  { id: 'nostr-primal', kind: 'nostr', url: 'wss://relay.primal.net', enabled: true, latencyMs: null, status: 'unknown' },
];

export const LOBBY_STALE_MS = 45_000;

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

/** LobbyRulesState.minimap_visibility (field 6), shared with SimMaster.Core. */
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
  allowReturnToSpawn: boolean;
  followHostRobotParams: boolean;
}

export function getDefaultLobbyRulesForMode(arenaId: ArenaId, isMultiplayer: boolean): LobbyRules {
  const solo = !isMultiplayer;
  const minimapVisibility = solo
    ? MinimapVisibilityMode.Both
    : arenaId === 'rmuc2027_7v7'
      ? MinimapVisibilityMode.TeamOnly
      : MinimapVisibilityMode.Off;
  return {
    allowDirectControl: true,
    allowExtraCameras: solo,
    allowManualSentryControl: true,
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
