import {
  DEFAULT_LOBBY_RULES,
  createDefaultMatchFormations,
  type ArenaId,
  type EngineCapabilities,
  type HostMigrationSnapshot,
  type LobbyRules,
  type MatchStartingFormations,
  type PeerConnectionPath,
  type RoomDirectoryEntry,
  type RoomMemberView,
  type RoomSourceKind,
  type VenueId,
} from '@/contracts';
import { base64UrlToBytes, bytesToBase64Url, bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import type { IdentityService, LocalIdentityRecord } from '@/identity/IdentityService';
import type { PropPoseStateMsg, RobotParametersStateMsg } from '../ProtoCodec';
import type { HostMigrationControllerOptions } from '../HostMigrationController';
import type { ResolvedIceConfig, TurnCredentialResolver } from '../TurnCredentialResolver';
import { normalizeRelayUrl, type RelayPool } from '../RelayPool';
import type {
  MqttLobbyWebSocketConstructorLike,
  WebRtcRoomTransportOptions,
} from '../WebRtcRoomTransport';
import type { BroadcastChannelConstructorLike } from '../BroadcastChannelRoomTransport';
import type { LocalEngineClient } from '../LocalEngineClient';

export const ROOM_SHARE_CODE_PREFIX = 'SMROOM-';

export interface ParsedRoomShareCode {
  roomCode: string;
  customMqttRelays: string[];
  customNostrRelays: string[];
  rawShareCode: string;
}

export interface CustomRelayHints {
  mqtt?: string[];
  nostr?: string[];
}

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
  isHost: boolean;
  transportKind: 'none' | 'webrtc' | 'lan-ws';
  roomId: string | null;
  roomCode: string | null;
  roomName: string;
  shareCode: string | null;
  arenaId: ArenaId;
  venueId: VenueId;
  format: string;
  maxMembers: number;
  hasPassword: boolean;
  allowJoin: boolean;
  publicVisible: boolean;
  rules: LobbyRules;
  seatEligibility: SeatEligibility;
  members: RoomMemberView[];
  directory: RoomDirectoryEntry[];
  activeIceConfig: ResolvedIceConfig | null;
  localConnectionPath: PeerConnectionPath;
  lastError: string | null;
  hostMigration: HostMigrationSnapshot;
  robotParameters: RobotParametersStateMsg | null;
  metaRevision: number;
  arenaEpoch: number;
  startingFormations: MatchStartingFormations;
  propStates: PropPoseStateMsg[];
}

export interface HostRoomOptions {
  roomName: string;
  arenaId: ArenaId;
  venueId: VenueId;
  format?: string;
  maxMembers?: number;
  password?: string;
  allowJoin?: boolean;
  rules?: Partial<LobbyRules>;
  robotParameters?: RobotParametersStateMsg;
  startingFormations?: MatchStartingFormations;
  broadcastInLobby?: boolean;
  roomCode?: string;
  customRelays?: CustomRelayHints;
  /** Optional initial host seat role (0=player, 1=spectator). */
  role?: 0 | 1;
  /** Optional initial host combat robotId (0 for spectator). */
  robotId?: number;
  /** Optional initial host vehicle profileId (e.g. 'wheel_leg', 'tunnel_sentry'). */
  profileId?: string;
}

export interface JoinRoomOptions {
  password?: string;
  preferredRobotId?: number;
  profileId?: string;
  initialRoomMeta?: {
    roomName?: string;
    arenaId?: ArenaId;
    venueId?: VenueId;
    format?: string;
    hasPassword?: boolean;
    rules?: LobbyRules;
  };
}

export interface UnifiedMultiplayerOptions {
  identityService?: IdentityService;
  relayPool?: RelayPool;
  turnResolver?: TurnCredentialResolver;
  localEngineClient?: LocalEngineClient;
  webrtcStrategyLoader?: WebRtcRoomTransportOptions['strategyLoader'];
  /** Enables same-origin BroadcastChannel local transport. Defaults to `true` when `webrtcStrategyLoader` is omitted. */
  enableBroadcastChannel?: boolean;
  broadcastChannelName?: string;
  BroadcastChannelImpl?: BroadcastChannelConstructorLike;
  mqttWebSocketImpl?: MqttLobbyWebSocketConstructorLike;
  rtcPeerConnectionCtor?: typeof RTCPeerConnection;
  /** Watchdog timeout (ms) while a joining guest awaits Host handshake. Default: 12000. */
  joinTimeoutMs?: number;
  hostMigrationConfig?: Partial<
    Pick<
      HostMigrationControllerOptions,
      | 'gossipIntervalMs' | 'heartbeatIntervalMs' | 'hostTimeoutMs'
      | 'checkpointIntervalMs' | 'ownerChallengeTtlMs' | 'electionClaimGraceMs'
      | 'enableTimers' | 'nowFn'
    >
  >;
}

export interface MergeDirectoryOptions {
  nowMs?: number;
  staleMs?: number;
  preferOfflineLan?: boolean;
}

const SOURCE_PRIORITY: Record<RoomSourceKind, number> = {
  'mdns-offline': 0,
  'lan-ws': 1,
  'webrtc-public': 2,
};

/** Generates a 1-click room share code (`SMROOM-<6digit>` or `SMROOM-<6digit>-<relayBase64Url>`). */
export function encodeRoomShareCode(roomCode: string, customRelays?: CustomRelayHints): string {
  const digits = roomCode.trim();
  if (!/^\d{6}$/.test(digits)) throw new Error(`Room code must be exactly 6 digits, received "${roomCode}"`);
  const mqtt = normalizeRelayList(customRelays?.mqtt);
  const nostr = normalizeRelayList(customRelays?.nostr);
  if (mqtt.length === 0 && nostr.length === 0) return `${ROOM_SHARE_CODE_PREFIX}${digits}`;

  const hintPayload: { m?: string[]; n?: string[] } = {};
  if (mqtt.length > 0) hintPayload.m = Array.from(new Set(mqtt));
  if (nostr.length > 0) hintPayload.n = Array.from(new Set(nostr));
  return `${ROOM_SHARE_CODE_PREFIX}${digits}-${bytesToBase64Url(utf8ToBytes(JSON.stringify(hintPayload)))}`;
}

/** Parses a 1-click room share code (`SMROOM-<6digit>-<optionalRelayBase64>`) or bare 6-digit code. */
export function parseRoomShareCode(input: string): ParsedRoomShareCode | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^\d{6}$/.test(trimmed)) {
    return { roomCode: trimmed, customMqttRelays: [], customNostrRelays: [], rawShareCode: `${ROOM_SHARE_CODE_PREFIX}${trimmed}` };
  }
  if (!trimmed.toUpperCase().startsWith(ROOM_SHARE_CODE_PREFIX.toUpperCase())) return null;

  const rest = trimmed.slice(ROOM_SHARE_CODE_PREFIX.length);
  const dashIdx = rest.indexOf('-');
  const roomCode = dashIdx >= 0 ? rest.slice(0, dashIdx) : rest;
  const relayB64 = dashIdx >= 0 ? rest.slice(dashIdx + 1) : '';
  if (!/^\d{6}$/.test(roomCode)) return null;

  const customMqttRelays: string[] = [];
  const customNostrRelays: string[] = [];
  if (relayB64.length > 0) {
    try {
      const parsed = JSON.parse(bytesToUtf8(base64UrlToBytes(relayB64))) as { m?: unknown; n?: unknown };
      if (Array.isArray(parsed.m)) {
        customMqttRelays.push(...normalizeRelayList(parsed.m.filter((v): v is string => typeof v === 'string')));
      }
      if (Array.isArray(parsed.n)) {
        customNostrRelays.push(...normalizeRelayList(parsed.n.filter((v): v is string => typeof v === 'string')));
      }
    } catch {
      return null;
    }
  }

  const uniqueMqtt = Array.from(new Set(customMqttRelays));
  const uniqueNostr = Array.from(new Set(customNostrRelays));
  return {
    roomCode,
    customMqttRelays: uniqueMqtt,
    customNostrRelays: uniqueNostr,
    rawShareCode: encodeRoomShareCode(roomCode, { mqtt: uniqueMqtt, nostr: uniqueNostr }),
  };
}

/** Merges WebRTC public rooms, mDNS offline rooms, and LAN WS rooms into a deduplicated directory. */
export function mergeRoomDirectories(
  entries: readonly RoomDirectoryEntry[],
  options: MergeDirectoryOptions = {},
): RoomDirectoryEntry[] {
  const nowMs = options.nowMs ?? Date.now();
  const staleMs = options.staleMs ?? 20_000;
  const preferOfflineLan = options.preferOfflineLan ?? true;

  const byKey = new Map<string, RoomDirectoryEntry>();
  const keyByRoomCode = new Map<string, string>();
  const isMergeableCode = (c: string | undefined): c is string => typeof c === 'string' && /^[1-9]\d{5}$/.test(c);
  const isSyntheticLanId = (id: string): boolean => id.startsWith('lan-') || id.startsWith('mdns-') || id.startsWith('mdns_');

  for (const entry of entries) {
    if (!entry || typeof entry.roomId !== 'string' || !entry.roomId) continue;
    if (typeof entry.lastSeenMs !== 'number' || !Number.isFinite(entry.lastSeenMs)) continue;
    if (staleMs > 0 && nowMs - entry.lastSeenMs > staleMs) continue;

    let mergeKey = entry.roomId;
    if (!byKey.has(mergeKey) && isMergeableCode(entry.roomCode)) {
      const mapped = keyByRoomCode.get(entry.roomCode);
      if (mapped && byKey.has(mapped)) mergeKey = mapped;
    }

    const existing = byKey.get(mergeKey);
    if (!existing) {
      byKey.set(mergeKey, { ...entry });
      if (isMergeableCode(entry.roomCode)) keyByRoomCode.set(entry.roomCode, mergeKey);
      continue;
    }

    const fresher = entry.lastSeenMs >= existing.lastSeenMs ? entry : existing;
    const older = fresher === entry ? existing : entry;
    const preferredSource: RoomSourceKind = preferOfflineLan
      ? SOURCE_PRIORITY[entry.source] <= SOURCE_PRIORITY[existing.source]
        ? entry.source
        : existing.source
      : entry.source === 'lan-ws' || existing.source === 'lan-ws'
        ? 'lan-ws'
        : fresher.source;

    const validRtts = [existing.rttMs, entry.rttMs].filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0,
    );
    const canonicalRoomId =
      existing.roomId === entry.roomId
        ? existing.roomId
        : !isSyntheticLanId(fresher.roomId)
          ? fresher.roomId
          : !isSyntheticLanId(older.roomId)
            ? older.roomId
            : fresher.roomId;

    byKey.set(mergeKey, {
      ...older,
      ...fresher,
      roomId: canonicalRoomId,
      source: preferredSource,
      lanAddress: fresher.lanAddress ?? older.lanAddress,
      lanPort: fresher.lanPort ?? older.lanPort,
      rttMs: validRtts.length > 0 ? Math.min(...validRtts) : undefined,
      lastSeenMs: Math.max(existing.lastSeenMs, entry.lastSeenMs),
    });
    if (isMergeableCode(fresher.roomCode)) keyByRoomCode.set(fresher.roomCode, mergeKey);
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const srcDiff = SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
    if (srcDiff !== 0) return srcDiff;
    const rttA = typeof a.rttMs === 'number' && Number.isFinite(a.rttMs) && a.rttMs >= 0 ? a.rttMs : Number.MAX_SAFE_INTEGER;
    const rttB = typeof b.rttMs === 'number' && Number.isFinite(b.rttMs) && b.rttMs >= 0 ? b.rttMs : Number.MAX_SAFE_INTEGER;
    if (rttA !== rttB) return rttA - rttB;
    if (b.lastSeenMs !== a.lastSeenMs) return b.lastSeenMs - a.lastSeenMs;
    return a.roomName.localeCompare(b.roomName);
  });
}

/** Evaluates combat seat eligibility strictly from room rules and `EngineCapabilities`. */
export function evaluateSeatEligibility(
  rules: Pick<LobbyRules, 'allowDirectControl'>,
  capabilities: EngineCapabilities,
): SeatEligibility {
  if (rules.allowDirectControl || (capabilities.localEngineConnected && capabilities.canRunRenodeMcu)) {
    return { canJoinCombatSeat: true, forcedRole: 0, lockReason: null, guidanceAction: 'none', guidanceMessage: null };
  }
  return {
    canJoinCombatSeat: false,
    forcedRole: 1,
    lockReason: 'DIRECT_CONTROL_DISABLED',
    guidanceAction: 'connect-local-engine-or-download-desktop',
    guidanceMessage:
      '该房间已关闭游戏直控，仅允许通过桌面端运行单片机控制参战；当前可观战，或启动桌面端后加入参战席位。',
  };
}

export function createHostMember(
  id: LocalIdentityRecord,
  seatEligibility: SeatEligibility,
  hasLocalEngine: boolean,
  initialSeat?: { role?: 0 | 1; robotId?: number; profileId?: string },
): RoomMemberView {
  const hasExplicitSeat =
    initialSeat?.role !== undefined || initialSeat?.robotId !== undefined;
  const wantSpectator =
    !seatEligibility.canJoinCombatSeat ||
    (hasExplicitSeat
      ? initialSeat?.role === 1 ||
        (initialSeat?.robotId !== undefined && initialSeat.robotId <= 0)
      : seatEligibility.forcedRole === 1);
  const role: 0 | 1 = wantSpectator ? 1 : 0;
  const robotId = wantSpectator
    ? 0
    : initialSeat?.robotId !== undefined && initialSeat.robotId > 0
      ? Math.floor(initialSeat.robotId)
      : 3;
  const profileId =
    typeof initialSeat?.profileId === 'string' && initialSeat.profileId.trim().length > 0
      ? initialSeat.profileId.trim()
      : 'wheel_leg';

  return {
    peerId: 'host',
    publicPlayerId: id.publicPlayerId,
    displayName: id.displayName,
    role,
    robotId,
    profileId,
    isReady: true,
    isOwner: true,
    isOriginalOwner: true,
    isActingHost: true,
    isAdmin: true,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: 'local-host',
    rttMs: 0,
    hasLocalEngine,
  };
}

export function createLanHostMember(entry: RoomDirectoryEntry): RoomMemberView {
  return {
    peerId: 'lan-host',
    publicPlayerId: '',
    displayName: entry.hostName || entry.lanAddress || 'lan-host',
    role: 0,
    robotId: 0,
    profileId: 'wheel_leg',
    isReady: true,
    isOwner: true,
    isOriginalOwner: true,
    isActingHost: true,
    isAdmin: true,
    isOnline: true,
    isVerifiedIdentity: false,
    connectionPath: 'offline-lan',
    rttMs: typeof entry.rttMs === 'number' && Number.isFinite(entry.rttMs) && entry.rttMs >= 0 ? entry.rttMs : -1,
    hasLocalEngine: true,
  };
}

export function createFallbackLanRoomEntry(
  lanAddress: string,
  lanPort: number,
  rttMs?: number | null,
): RoomDirectoryEntry {
  return {
    roomId: `lan-${lanAddress}:${lanPort}`,
    roomCode: '000000',
    roomName: `LAN ${lanAddress}:${lanPort}`,
    hostName: lanAddress,
    arenaId: 'rmul2027_3v3',
    venueId: 'default_studio',
    format: '3V3',
    memberCount: 1,
    maxMembers: 14,
    hasPassword: false,
    allowDirectControl: true,
    source: 'lan-ws',
    lanAddress,
    lanPort,
    rttMs: rttMs ?? undefined,
    lastSeenMs: Date.now(),
  };
}

export function createInitialMultiplayerSnapshot(
  mdnsRooms: readonly RoomDirectoryEntry[],
  caps: EngineCapabilities,
  hostMigration: HostMigrationSnapshot,
): MultiplayerSnapshot {
  const rules: LobbyRules = { ...DEFAULT_LOBBY_RULES };
  return {
    status: 'idle',
    isHost: false,
    transportKind: 'none',
    roomId: null,
    roomCode: null,
    roomName: '',
    shareCode: null,
    arenaId: 'rmul2027_3v3',
    venueId: 'default_studio',
    format: '3V3',
    maxMembers: 6,
    hasPassword: false,
    allowJoin: true,
    publicVisible: false,
    rules,
    seatEligibility: evaluateSeatEligibility(rules, caps),
    members: [],
    directory: mergeRoomDirectories(mdnsRooms, { preferOfflineLan: caps.canOfflineLanMdns }),
    activeIceConfig: null,
    localConnectionPath: 'connecting',
    lastError: null,
    hostMigration,
    robotParameters: null,
    metaRevision: 0,
    arenaEpoch: 0,
    startingFormations: createDefaultMatchFormations(),
    propStates: [],
  };
}

export function cloneMultiplayerSnapshot(snap: MultiplayerSnapshot): MultiplayerSnapshot {
  return {
    ...snap,
    rules: { ...snap.rules },
    seatEligibility: { ...snap.seatEligibility },
    members: snap.members.map((m) => ({ ...m })),
    directory: snap.directory.map((d) => ({ ...d })),
    hostMigration: { ...snap.hostMigration, unreachablePeerIds: [...snap.hostMigration.unreachablePeerIds] },
    robotParameters: snap.robotParameters ? { ...snap.robotParameters } : null,
    startingFormations: {
      red: { ...snap.startingFormations.red },
      blue: { ...snap.startingFormations.blue },
      ...(snap.startingFormations.red3v3 ? { red3v3: { ...snap.startingFormations.red3v3 } } : {}),
      ...(snap.startingFormations.blue3v3 ? { blue3v3: { ...snap.startingFormations.blue3v3 } } : {}),
    },
    propStates: snap.propStates.map((p) => ({ ...p })),
  };
}

export function resolveCombinedRelays(
  customRelays: CustomRelayHints | undefined,
  relays: RelayPool,
): { mqttRelayUrls: string[]; nostrRelayUrls: string[] } {
  return {
    mqttRelayUrls: Array.from(new Set([...(customRelays?.mqtt ?? []), ...relays.getEnabledUrls('mqtt')])),
    nostrRelayUrls: Array.from(new Set([...(customRelays?.nostr ?? []), ...relays.getEnabledUrls('nostr')])),
  };
}

export function saveMultiplayerLastSession(
  identity: IdentityService,
  params: Parameters<IdentityService['saveLastSession']>[0],
): void {
  identity.saveLastSession(params);
}

export function safeNotifyListeners<T>(listeners: ReadonlySet<T>, invoke: (listener: T) => void): void {
  for (const listener of listeners) {
    try { invoke(listener); } catch { /* isolate subscriber errors */ }
  }
}

export function hasSeatEligibilityChanged(a: SeatEligibility, b: SeatEligibility): boolean {
  return (
    a.canJoinCombatSeat !== b.canJoinCombatSeat ||
    a.forcedRole !== b.forcedRole ||
    a.lockReason !== b.lockReason
  );
}

export function updateMemberDiagnosisList(
  members: readonly RoomMemberView[],
  peerId: string,
  path: PeerConnectionPath,
  rttMs: number,
): RoomMemberView[] {
  return members.map((m) => (m.peerId === peerId ? { ...m, connectionPath: path, rttMs } : m));
}

function normalizeRelayList(urls?: readonly string[]): string[] {
  const out: string[] = [];
  for (const u of urls ?? []) {
    try {
      out.push(normalizeRelayUrl(u));
    } catch {
      // Skip invalid relay URL
    }
  }
  return out;
}
