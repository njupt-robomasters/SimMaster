import {
  DEFAULT_LOBBY_RULES,
  DEFAULT_WEB_CAPABILITIES,
  type ArenaId,
  type DataChannelIndex,
  type EngineCapabilities,
  type IdentityChallenge,
  type LobbyRules,
  type PeerConnectionPath,
  type RoomDirectoryEntry,
  type RoomMemberView,
  type RoomSourceKind,
  type SignedIdentityResponse,
  type VenueId,
} from '@/contracts';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToUtf8,
  utf8ToBytes,
} from '@/identity/cryptoPrimitives';
import {
  IdentityService,
  identityService as defaultIdentityService,
  type LocalIdentityRecord,
} from '@/identity/IdentityService';
import {
  APP_VERSION,
  HelloRejectCode,
  decodeEnvelope,
  encodeEnvelope,
  getChannelForEnvelope,
  getEnvelopePayloadKind,
  validateHelloReq,
  validateHelloResp,
  type DecodedNetEnvelope,
  type NetEnvelopePayload,
} from './ProtoCodec';
import {
  TurnCredentialResolver,
  turnCredentialResolver as defaultTurnResolver,
  type ResolvedIceConfig,
} from './TurnCredentialResolver';
import {
  RelayPool,
  normalizeRelayUrl,
  relayPool as defaultRelayPool,
} from './RelayPool';
import {
  WebRtcLobbyDirectory,
  WebRtcRoomTransport,
  generateRoomCode,
  type PeerPathDiagnosis,
  type WebRtcRoomTransportOptions,
} from './WebRtcRoomTransport';
import {
  LocalEngineClient,
  localEngineClient as defaultLocalEngineClient,
} from './LocalEngineClient';
import { LanWsClient, probeLanServer } from './LanWsClient';

export const ROOM_SHARE_CODE_PREFIX = 'SMROOM-';

/** 4-byte ASCII prefix (`SMA1`) for Ch3 cryptographic identity handshake packets. */
const AUTH_FRAME_MAGIC = new Uint8Array([0x53, 0x4d, 0x41, 0x31]);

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
  /** 0 = player combat seat allowed, 1 = locked to spectator */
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
  rules: LobbyRules;
  seatEligibility: SeatEligibility;
  members: RoomMemberView[];
  directory: RoomDirectoryEntry[];
  activeIceConfig: ResolvedIceConfig | null;
  localConnectionPath: PeerConnectionPath;
  lastError: string | null;
}

export interface HostRoomOptions {
  roomName: string;
  arenaId: ArenaId;
  venueId: VenueId;
  format?: string;
  maxMembers?: number;
  password?: string;
  rules?: Partial<LobbyRules>;
  broadcastInLobby?: boolean;
  roomCode?: string;
  customRelays?: CustomRelayHints;
}

export interface JoinRoomOptions {
  password?: string;
  preferredRobotId?: number;
  profileId?: string;
}

export interface UnifiedMultiplayerOptions {
  identityService?: IdentityService;
  relayPool?: RelayPool;
  turnResolver?: TurnCredentialResolver;
  localEngineClient?: LocalEngineClient;
  /** Optional custom Trystero signaling strategy loader (primarily for headless testing). */
  webrtcStrategyLoader?: WebRtcRoomTransportOptions['strategyLoader'];
}

// ============================================================================
// Pure Testable Helpers: Share Codes, Room Deduplication & Rule Gate
// ============================================================================

/**
 * Generates a 1-click room share code (`SMROOM-<6digit>` or `SMROOM-<6digit>-<relayBase64Url>`).
 */
export function encodeRoomShareCode(
  roomCode: string,
  customRelays?: CustomRelayHints
): string {
  const digits = roomCode.trim();
  if (!/^\d{6}$/.test(digits)) {
    throw new Error(`Room code must be exactly 6 digits, received "${roomCode}"`);
  }

  const mqtt = (customRelays?.mqtt ?? [])
    .map((u) => {
      try {
        return normalizeRelayUrl(u);
      } catch {
        return null;
      }
    })
    .filter((u): u is string => u !== null);

  const nostr = (customRelays?.nostr ?? [])
    .map((u) => {
      try {
        return normalizeRelayUrl(u);
      } catch {
        return null;
      }
    })
    .filter((u): u is string => u !== null);

  if (mqtt.length === 0 && nostr.length === 0) {
    return `${ROOM_SHARE_CODE_PREFIX}${digits}`;
  }

  const hintPayload: { m?: string[]; n?: string[] } = {};
  if (mqtt.length > 0) hintPayload.m = Array.from(new Set(mqtt));
  if (nostr.length > 0) hintPayload.n = Array.from(new Set(nostr));

  const encoded = bytesToBase64Url(utf8ToBytes(JSON.stringify(hintPayload)));
  return `${ROOM_SHARE_CODE_PREFIX}${digits}-${encoded}`;
}

/**
 * Parses a 1-click room share code (`SMROOM-<6digit>-<optionalRelayBase64>`)
 * or bare 6-digit room code.
 */
export function parseRoomShareCode(input: string): ParsedRoomShareCode | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (/^\d{6}$/.test(trimmed)) {
    return {
      roomCode: trimmed,
      customMqttRelays: [],
      customNostrRelays: [],
      rawShareCode: `${ROOM_SHARE_CODE_PREFIX}${trimmed}`,
    };
  }

  const upperPrefix = ROOM_SHARE_CODE_PREFIX.toUpperCase();
  if (!trimmed.toUpperCase().startsWith(upperPrefix)) {
    return null;
  }

  const rest = trimmed.slice(ROOM_SHARE_CODE_PREFIX.length);
  const dashIdx = rest.indexOf('-');
  const roomCode = dashIdx >= 0 ? rest.slice(0, dashIdx) : rest;
  const relayB64 = dashIdx >= 0 ? rest.slice(dashIdx + 1) : '';

  if (!/^\d{6}$/.test(roomCode)) {
    return null;
  }

  const customMqttRelays: string[] = [];
  const customNostrRelays: string[] = [];

  if (relayB64.length > 0) {
    try {
      const jsonText = bytesToUtf8(base64UrlToBytes(relayB64));
      const parsed = JSON.parse(jsonText) as { m?: unknown; n?: unknown };
      if (Array.isArray(parsed.m)) {
        for (const item of parsed.m) {
          if (typeof item === 'string') {
            try {
              customMqttRelays.push(normalizeRelayUrl(item));
            } catch {
              // Skip invalid relay URL.
            }
          }
        }
      }
      if (Array.isArray(parsed.n)) {
        for (const item of parsed.n) {
          if (typeof item === 'string') {
            try {
              customNostrRelays.push(normalizeRelayUrl(item));
            } catch {
              // Skip invalid relay URL.
            }
          }
        }
      }
    } catch {
      return null;
    }
  }

  return {
    roomCode,
    customMqttRelays: Array.from(new Set(customMqttRelays)),
    customNostrRelays: Array.from(new Set(customNostrRelays)),
    rawShareCode: encodeRoomShareCode(roomCode, {
      mqtt: customMqttRelays,
      nostr: customNostrRelays,
    }),
  };
}

const SOURCE_PRIORITY: Record<RoomSourceKind, number> = {
  'mdns-offline': 0,
  'lan-ws': 1,
  'webrtc-public': 2,
};

export interface MergeDirectoryOptions {
  nowMs?: number;
  staleMs?: number;
  preferOfflineLan?: boolean;
}

/**
 * Merges WebRTC public rooms, local engine mDNS offline rooms, and LAN WS rooms
 * into a single unified lobby directory, strictly deduplicated by `roomId`.
 */
export function mergeRoomDirectories(
  entries: readonly RoomDirectoryEntry[],
  options: MergeDirectoryOptions = {}
): RoomDirectoryEntry[] {
  const nowMs = options.nowMs ?? Date.now();
  const staleMs = options.staleMs ?? 20_000;
  const preferOfflineLan = options.preferOfflineLan ?? true;

  const byRoomId = new Map<string, RoomDirectoryEntry>();

  for (const entry of entries) {
    if (!entry || typeof entry.roomId !== 'string' || entry.roomId.length === 0) {
      continue;
    }
    if (staleMs > 0 && nowMs - entry.lastSeenMs > staleMs) {
      continue;
    }

    const existing = byRoomId.get(entry.roomId);
    if (!existing) {
      byRoomId.set(entry.roomId, { ...entry });
      continue;
    }

    const fresher = entry.lastSeenMs >= existing.lastSeenMs ? entry : existing;
    const older = fresher === entry ? existing : entry;

    let preferredSource: RoomSourceKind;
    if (preferOfflineLan) {
      preferredSource =
        SOURCE_PRIORITY[entry.source] <= SOURCE_PRIORITY[existing.source]
          ? entry.source
          : existing.source;
    } else {
      preferredSource =
        entry.source === 'lan-ws' || existing.source === 'lan-ws'
          ? 'lan-ws'
          : fresher.source;
    }

    const validRtts = [existing.rttMs, entry.rttMs].filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
    );
    const bestRtt = validRtts.length > 0 ? Math.min(...validRtts) : undefined;

    byRoomId.set(entry.roomId, {
      ...older,
      ...fresher,
      source: preferredSource,
      lanAddress: fresher.lanAddress ?? older.lanAddress,
      lanPort: fresher.lanPort ?? older.lanPort,
      rttMs: bestRtt,
      lastSeenMs: Math.max(existing.lastSeenMs, entry.lastSeenMs),
    });
  }

  return Array.from(byRoomId.values()).sort((a, b) => {
    const srcDiff = SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
    if (srcDiff !== 0) return srcDiff;
    const rttA = typeof a.rttMs === 'number' && a.rttMs >= 0 ? a.rttMs : Number.MAX_SAFE_INTEGER;
    const rttB = typeof b.rttMs === 'number' && b.rttMs >= 0 ? b.rttMs : Number.MAX_SAFE_INTEGER;
    if (rttA !== rttB) return rttA - rttB;
    if (b.lastSeenMs !== a.lastSeenMs) return b.lastSeenMs - a.lastSeenMs;
    return a.roomName.localeCompare(b.roomName);
  });
}

/**
 * Evaluates combat seat eligibility strictly from room rules and `EngineCapabilities`.
 * When `allowDirectControl === false`, clients without local Renode MCU capability
 * are locked out of combat seats and routed to spectator mode with capability guidance.
 */
export function evaluateSeatEligibility(
  rules: Pick<LobbyRules, 'allowDirectControl'>,
  capabilities: EngineCapabilities
): SeatEligibility {
  if (rules.allowDirectControl) {
    return {
      canJoinCombatSeat: true,
      forcedRole: 0,
      lockReason: null,
      guidanceAction: 'none',
      guidanceMessage: null,
    };
  }

  const hasMcuCapability = capabilities.localEngineConnected && capabilities.canRunRenodeMcu;
  if (hasMcuCapability) {
    return {
      canJoinCombatSeat: true,
      forcedRole: 0,
      lockReason: null,
      guidanceAction: 'none',
      guidanceMessage: null,
    };
  }

  return {
    canJoinCombatSeat: false,
    forcedRole: 1,
    lockReason: 'DIRECT_CONTROL_DISABLED',
    guidanceAction: 'connect-local-engine-or-download-desktop',
    guidanceMessage:
      '该房间已关闭游戏直控，仅允许连接本地引擎运行单片机控制参战；当前可观战，或连接本地 SimMaster 引擎 / 启动桌面版后加入参战席位。',
  };
}

// ============================================================================
// Ch3 Identity Auth Frame Codec (`SMA1` prefix)
// ============================================================================

type AuthFrameMessage =
  | { type: 'auth.challenge'; challenge: IdentityChallenge }
  | { type: 'auth.response'; response: SignedIdentityResponse };

function encodeAuthFrame(msg: AuthFrameMessage): Uint8Array {
  const body = utf8ToBytes(JSON.stringify(msg));
  const out = new Uint8Array(AUTH_FRAME_MAGIC.length + body.length);
  out.set(AUTH_FRAME_MAGIC, 0);
  out.set(body, AUTH_FRAME_MAGIC.length);
  return out;
}

function tryDecodeAuthFrame(bytes: Uint8Array): AuthFrameMessage | null {
  if (bytes.byteLength <= AUTH_FRAME_MAGIC.length) return null;
  for (let i = 0; i < AUTH_FRAME_MAGIC.length; i++) {
    if (bytes[i] !== AUTH_FRAME_MAGIC[i]) return null;
  }
  try {
    const parsed = JSON.parse(bytesToUtf8(bytes.slice(AUTH_FRAME_MAGIC.length))) as AuthFrameMessage;
    if (parsed && (parsed.type === 'auth.challenge' || parsed.type === 'auth.response')) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

// ============================================================================
// Unified Multiplayer Manager
// ============================================================================

export class UnifiedMultiplayerManager {
  private readonly identity: IdentityService;
  private readonly relays: RelayPool;
  private readonly turn: TurnCredentialResolver;
  private readonly engine: LocalEngineClient;
  private readonly webrtcStrategyLoader?: WebRtcRoomTransportOptions['strategyLoader'];

  private webrtcTransport: WebRtcRoomTransport | null = null;
  private lobbyDirectory: WebRtcLobbyDirectory | null = null;
  private lanClient: LanWsClient | null = null;

  private webrtcRooms: RoomDirectoryEntry[] = [];
  private mdnsRooms: RoomDirectoryEntry[] = [];
  private lanWsRooms: RoomDirectoryEntry[] = [];

  private pendingChallenges = new Map<string, IdentityChallenge>();
  private snapshot: MultiplayerSnapshot;

  private readonly stateListeners = new Set<(snap: MultiplayerSnapshot) => void>();
  private readonly envelopeListeners = new Set<
    (peerId: string, channel: DataChannelIndex, envelope: DecodedNetEnvelope) => void
  >();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: UnifiedMultiplayerOptions = {}) {
    this.identity = options.identityService ?? defaultIdentityService;
    this.relays = options.relayPool ?? defaultRelayPool;
    this.turn = options.turnResolver ?? defaultTurnResolver;
    this.engine = options.localEngineClient ?? defaultLocalEngineClient;
    this.webrtcStrategyLoader = options.webrtcStrategyLoader;

    const caps = this.engine.getCapabilities();
    const rules: LobbyRules = { ...DEFAULT_LOBBY_RULES };

    this.snapshot = {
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
      rules,
      seatEligibility: evaluateSeatEligibility(rules, caps),
      members: [],
      directory: [],
      activeIceConfig: null,
      localConnectionPath: 'connecting',
      lastError: null,
    };

    // Reactively re-merge mDNS rooms and re-evaluate rule gate whenever LocalEngineClient updates.
    this.unsubscribers.push(
      this.engine.subscribe((engineSnap) => {
        this.mdnsRooms = engineSnap.lanRooms;
        this.recomputeSeatEligibility(engineSnap.capabilities);
        this.rebuildDirectory();
      })
    );

    this.unsubscribers.push(
      this.engine.onLanRooms((rooms) => {
        this.mdnsRooms = rooms;
        this.rebuildDirectory();
      })
    );

    // Bridge outbound frames from LocalEngine back out over WebRTC when desktop host uses browser WebRTC.
    this.unsubscribers.push(
      this.engine.onNetRelay((ev) => {
        this.webrtcTransport?.send(ev.channel, ev.data, ev.peerId);
      })
    );
  }

  getSnapshot(): MultiplayerSnapshot {
    return {
      ...this.snapshot,
      rules: { ...this.snapshot.rules },
      seatEligibility: { ...this.snapshot.seatEligibility },
      members: this.snapshot.members.map((m) => ({ ...m })),
      directory: this.snapshot.directory.map((d) => ({ ...d })),
    };
  }

  subscribe(listener: (snap: MultiplayerSnapshot) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onEnvelope(
    listener: (peerId: string, channel: DataChannelIndex, envelope: DecodedNetEnvelope) => void
  ): () => void {
    this.envelopeListeners.add(listener);
    return () => {
      this.envelopeListeners.delete(listener);
    };
  }

  /**
   * Checks whether a player identity exists without silently creating one.
   */
  getActiveIdentity(): LocalIdentityRecord | null {
    return this.identity.getIdentity();
  }

  async startLobbyDiscovery(): Promise<void> {
    if (!this.lobbyDirectory) {
      const iceConfig = await this.turn.resolve({
        peerId: this.identity.getIdentity()?.publicPlayerId ?? 'lobby',
      });
      this.lobbyDirectory = new WebRtcLobbyDirectory({
        iceServers: iceConfig.iceServers,
        mqttRelayUrls: this.relays.getEnabledUrls('mqtt'),
        nostrRelayUrls: this.relays.getEnabledUrls('nostr'),
        strategyLoader: this.webrtcStrategyLoader,
      });
      this.lobbyDirectory.subscribe((rooms) => {
        this.webrtcRooms = rooms;
        this.rebuildDirectory();
      });
      await this.lobbyDirectory.start();
    }

    if (this.engine.isConnected()) {
      void this.engine.requestLanDiscovery().catch(() => {});
    }
  }

  async stopLobbyDiscovery(): Promise<void> {
    if (this.lobbyDirectory) {
      await this.lobbyDirectory.stop();
      this.lobbyDirectory = null;
    }
    this.webrtcRooms = [];
    this.rebuildDirectory();
  }

  /**
   * Manually probes a LAN Web Server host and registers any discovered room in the unified directory.
   */
  async probeManualLanHost(lanAddress: string, lanPort: number): Promise<RoomDirectoryEntry | null> {
    const res = await probeLanServer(lanAddress, lanPort);
    if (!res.reachable) return null;

    const entry: RoomDirectoryEntry = res.roomEntry ?? {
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
      rttMs: res.rttMs ?? undefined,
      lastSeenMs: Date.now(),
    };

    this.lanWsRooms = [
      ...this.lanWsRooms.filter((r) => r.roomId !== entry.roomId),
      entry,
    ];
    this.rebuildDirectory();
    return entry;
  }

  async hostRoom(options: HostRoomOptions): Promise<MultiplayerSnapshot> {
    const id = this.requireIdentity();
    await this.leaveRoom();

    const roomCode = options.roomCode ?? generateRoomCode();
    const roomId = `room_${roomCode}_${Date.now().toString(36)}`;
    const rules: LobbyRules = { ...DEFAULT_LOBBY_RULES, ...options.rules };
    const format = options.format ?? '3V3';
    const maxMembers = options.maxMembers ?? (format === '7V7' ? 14 : format === '3V3' ? 6 : 2);
    const shareCode = encodeRoomShareCode(roomCode, options.customRelays);

    const iceConfig = await this.turn.resolve({ peerId: id.publicPlayerId });
    const mqttRelayUrls = Array.from(
      new Set([...(options.customRelays?.mqtt ?? []), ...this.relays.getEnabledUrls('mqtt')])
    );
    const nostrRelayUrls = Array.from(
      new Set([...(options.customRelays?.nostr ?? []), ...this.relays.getEnabledUrls('nostr')])
    );

    const caps = this.engine.getCapabilities();
    const seatEligibility = evaluateSeatEligibility(rules, caps);

    const hostMember: RoomMemberView = {
      peerId: 'host',
      publicPlayerId: id.publicPlayerId,
      displayName: id.displayName,
      role: seatEligibility.forcedRole,
      robotId: seatEligibility.canJoinCombatSeat ? 3 : 0,
      profileId: 'standard_infantry',
      isReady: true,
      isOwner: true,
      isAdmin: true,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'local-host',
      rttMs: 0,
      hasLocalEngine: caps.localEngineConnected,
    };

    this.updateSnapshot({
      status: 'hosting',
      isHost: true,
      transportKind: 'webrtc',
      roomId,
      roomCode,
      roomName: options.roomName,
      shareCode,
      arenaId: options.arenaId,
      venueId: options.venueId,
      format,
      rules,
      seatEligibility,
      members: [hostMember],
      activeIceConfig: iceConfig,
      localConnectionPath: 'local-host',
      lastError: null,
    });

    const transport = new WebRtcRoomTransport(
      {
        roomCode,
        password: options.password,
        iceServers: iceConfig.iceServers,
        mqttRelayUrls,
        nostrRelayUrls,
        strategyLoader: this.webrtcStrategyLoader,
      },
      {
        onPeerJoin: (peerId) => this.handleHostPeerJoin(peerId),
        onPeerLeave: (peerId) => this.handlePeerLeave(peerId),
        onMessage: (peerId, ch, bytes) => {
          void this.handleTransportBytes(peerId, ch, bytes);
        },
        onPeerPathUpdated: (peerId, diagnosis) => this.updatePeerDiagnosis(peerId, diagnosis),
      }
    );

    this.webrtcTransport = transport;
    try {
      await transport.connect();
    } catch (err) {
      if (this.webrtcTransport === transport) {
        this.webrtcTransport = null;
      }
      throw err;
    }

    if (options.broadcastInLobby !== false) {
      if (!this.lobbyDirectory) {
        await this.startLobbyDiscovery();
      }
      this.lobbyDirectory?.setHostedRoom({
        roomId,
        roomCode,
        roomName: options.roomName,
        hostName: id.displayName,
        arenaId: options.arenaId,
        venueId: options.venueId,
        format,
        memberCount: 1,
        maxMembers,
        hasPassword: Boolean(options.password),
        allowDirectControl: rules.allowDirectControl,
        source: 'webrtc-public',
        lastSeenMs: Date.now(),
      });
    }

    this.identity.saveLastSession({
      roomId,
      roomCode,
      roomName: options.roomName,
      role: hostMember.role,
      robotId: hostMember.robotId,
      profileId: hostMember.profileId,
      source: 'webrtc-public',
    });

    this.updateSnapshot({ status: 'connected' });
    return this.getSnapshot();
  }

  async joinRoomByCode(
    codeOrShareCode: string,
    options: JoinRoomOptions = {}
  ): Promise<MultiplayerSnapshot> {
    const id = this.requireIdentity();
    const parsed = parseRoomShareCode(codeOrShareCode);
    if (!parsed) {
      throw new Error(`Invalid room code or share code: "${codeOrShareCode}"`);
    }

    await this.leaveRoom();

    const iceConfig = await this.turn.resolve({ peerId: id.publicPlayerId });
    const mqttRelayUrls = Array.from(
      new Set([...parsed.customMqttRelays, ...this.relays.getEnabledUrls('mqtt')])
    );
    const nostrRelayUrls = Array.from(
      new Set([...parsed.customNostrRelays, ...this.relays.getEnabledUrls('nostr')])
    );

    this.updateSnapshot({
      status: 'joining',
      isHost: false,
      transportKind: 'webrtc',
      roomId: `room_${parsed.roomCode}`,
      roomCode: parsed.roomCode,
      shareCode: parsed.rawShareCode,
      activeIceConfig: iceConfig,
      localConnectionPath: 'connecting',
      lastError: null,
    });

    const transport = new WebRtcRoomTransport(
      {
        roomCode: parsed.roomCode,
        password: options.password,
        iceServers: iceConfig.iceServers,
        mqttRelayUrls,
        nostrRelayUrls,
        strategyLoader: this.webrtcStrategyLoader,
      },
      {
        onPeerJoin: (peerId) => {
          this.sendHelloToHost(peerId, parsed.roomCode, id);
        },
        onPeerLeave: (peerId) => this.handlePeerLeave(peerId),
        onMessage: (peerId, ch, bytes) => {
          void this.handleTransportBytes(peerId, ch, bytes);
        },
        onPeerPathUpdated: (peerId, diagnosis) => {
          this.updatePeerDiagnosis(peerId, diagnosis);
          this.updateSnapshot({ localConnectionPath: diagnosis.path });
        },
      }
    );

    this.webrtcTransport = transport;
    try {
      await transport.connect();
    } catch (err) {
      if (this.webrtcTransport === transport) {
        this.webrtcTransport = null;
      }
      throw err;
    }

    this.identity.saveLastSession({
      roomId: `room_${parsed.roomCode}`,
      roomCode: parsed.roomCode,
      roomName: this.snapshot.roomName || `Room ${parsed.roomCode}`,
      role: this.snapshot.seatEligibility.forcedRole,
      robotId: this.snapshot.seatEligibility.canJoinCombatSeat
        ? (options.preferredRobotId ?? 0)
        : 0,
      profileId: options.profileId ?? 'standard_infantry',
      source: 'webrtc-public',
    });

    this.updateSnapshot({ status: 'connected' });
    return this.getSnapshot();
  }

  async joinDirectoryRoom(
    entry: RoomDirectoryEntry,
    options: JoinRoomOptions = {}
  ): Promise<MultiplayerSnapshot> {
    const id = this.requireIdentity();

    // Pre-apply known room rule gate immediately before joining.
    const nextRules: LobbyRules = {
      ...this.snapshot.rules,
      allowDirectControl: entry.allowDirectControl,
    };
    const seatEligibility = evaluateSeatEligibility(nextRules, this.engine.getCapabilities());

    if ((entry.source === 'lan-ws' || entry.source === 'mdns-offline') && entry.lanAddress && entry.lanPort) {
      await this.leaveRoom();
      this.updateSnapshot({
        status: 'joining',
        isHost: false,
        transportKind: 'lan-ws',
        roomId: entry.roomId,
        roomCode: entry.roomCode,
        roomName: entry.roomName,
        shareCode: /^\d{6}$/.test(entry.roomCode) ? encodeRoomShareCode(entry.roomCode) : null,
        arenaId: entry.arenaId,
        venueId: entry.venueId,
        format: entry.format,
        rules: nextRules,
        seatEligibility,
        localConnectionPath: 'offline-lan',
        lastError: null,
      });

      const lanClient = new LanWsClient(
        {},
        {
          onChannelFrame: (channel, payload) => {
            void this.handleTransportBytes('lan-host', channel, payload);
          },
          onStateChange: (state, err) => {
            if (state === 'disconnected' && this.lanClient === lanClient) {
              this.updateSnapshot({ status: 'idle', lastError: err ?? null });
            }
          },
        }
      );

      await lanClient.connect(entry.lanAddress, entry.lanPort);
      this.lanClient = lanClient;
      this.sendHelloViaLanWs(entry.roomCode, id);

      this.identity.saveLastSession({
        roomId: entry.roomId,
        roomCode: entry.roomCode,
        roomName: entry.roomName,
        role: seatEligibility.forcedRole,
        robotId: seatEligibility.canJoinCombatSeat ? (options.preferredRobotId ?? 0) : 0,
        profileId: options.profileId ?? 'standard_infantry',
        source: entry.source,
        lanAddress: entry.lanAddress,
        lanPort: entry.lanPort,
      });

      this.updateSnapshot({ status: 'connected' });
      return this.getSnapshot();
    }

    this.updateSnapshot({
      roomName: entry.roomName,
      arenaId: entry.arenaId,
      venueId: entry.venueId,
      format: entry.format,
      rules: nextRules,
      seatEligibility,
    });

    return this.joinRoomByCode(entry.roomCode, options);
  }

  /**
   * Updates lobby rules (host or receiving authoritative RoomMeta) and enforces
   * the `allowDirectControl` seat gate immediately.
   */
  applyLobbyRules(rules: Partial<LobbyRules>): SeatEligibility {
    const merged: LobbyRules = { ...this.snapshot.rules, ...rules };
    const eligibility = evaluateSeatEligibility(merged, this.engine.getCapabilities());

    const selfId = this.identity.getIdentity()?.publicPlayerId;
    const updatedMembers = this.snapshot.members.map((member) => {
      if (
        !merged.allowDirectControl &&
        !member.hasLocalEngine &&
        member.role === 0 &&
        (!selfId || member.publicPlayerId === selfId || this.snapshot.isHost)
      ) {
        return { ...member, role: 1, robotId: 0, isReady: false };
      }
      return member;
    });

    this.updateSnapshot({
      rules: merged,
      seatEligibility: eligibility,
      members: updatedMembers,
    });
    return eligibility;
  }

  /**
   * Encodes and transmits a `simmaster.NetEnvelope` over its canonical channel (Ch0..Ch3).
   */
  sendEnvelope(payload: NetEnvelopePayload, targetPeerId?: string): boolean {
    const bytes = encodeEnvelope(payload);
    const kind = getEnvelopePayloadKind(payload);
    const channel = getChannelForEnvelope(kind);

    if (this.snapshot.transportKind === 'lan-ws' && this.lanClient) {
      return this.lanClient.sendChannel(channel, bytes);
    }
    if (this.webrtcTransport) {
      this.webrtcTransport.send(channel, bytes, targetPeerId);
      return true;
    }
    return false;
  }

  async leaveRoom(): Promise<void> {
    this.pendingChallenges.clear();

    if (this.lobbyDirectory && this.snapshot.isHost) {
      this.lobbyDirectory.setHostedRoom(null);
    }

    if (this.webrtcTransport) {
      await this.webrtcTransport.close();
      this.webrtcTransport = null;
    }
    if (this.lanClient) {
      this.lanClient.disconnect();
      this.lanClient = null;
    }

    this.updateSnapshot({
      status: 'idle',
      isHost: false,
      transportKind: 'none',
      roomId: null,
      roomCode: null,
      shareCode: null,
      members: [],
      localConnectionPath: 'connecting',
    });
  }

  async dispose(): Promise<void> {
    await this.leaveRoom();
    await this.stopLobbyDiscovery();
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.stateListeners.clear();
    this.envelopeListeners.clear();
  }

  private requireIdentity(): LocalIdentityRecord {
    const existing = this.identity.getIdentity();
    if (!existing) {
      throw new Error('PLAYER_IDENTITY_REQUIRED');
    }
    return existing;
  }

  private sendHelloToHost(
    peerId: string,
    roomCode: string,
    identity: LocalIdentityRecord
  ): void {
    const bytes = encodeEnvelope({
      helloReq: {
        appVersion: APP_VERSION,
        accountId: identity.publicPlayerId,
        displayName: identity.displayName,
        platformKind: this.engine.getCapabilities().localEngineConnected ? 'desktop' : 'web',
        platformId: this.engine.clientId,
        roomCode,
      },
    });
    this.webrtcTransport?.send(3, bytes, peerId);
  }

  private sendHelloViaLanWs(roomCode: string, identity: LocalIdentityRecord): void {
    this.lanClient?.sendEnvelope(
      {
        helloReq: {
          appVersion: APP_VERSION,
          accountId: identity.publicPlayerId,
          displayName: identity.displayName,
          platformKind: this.engine.getCapabilities().localEngineConnected ? 'desktop' : 'web',
          platformId: this.engine.clientId,
          roomCode,
        },
      },
      3
    );
  }

  private handleHostPeerJoin(peerId: string): void {
    const existing = this.snapshot.members.find((m) => m.peerId === peerId);
    if (existing) return;

    const placeholder: RoomMemberView = {
      peerId,
      publicPlayerId: '',
      displayName: `Peer ${peerId.slice(0, 6)}`,
      role: this.snapshot.rules.allowDirectControl ? 0 : 1,
      robotId: 0,
      profileId: 'standard_infantry',
      isReady: false,
      isOwner: false,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: false,
      connectionPath: 'connecting',
      rttMs: -1,
      hasLocalEngine: false,
    };

    this.updateSnapshot({
      members: [...this.snapshot.members, placeholder],
    });
  }

  private handlePeerLeave(peerId: string): void {
    this.pendingChallenges.delete(peerId);
    const nextMembers = this.snapshot.members.filter((m) => m.peerId !== peerId);
    if (nextMembers.length !== this.snapshot.members.length) {
      this.updateSnapshot({ members: nextMembers });
    }
  }

  private updatePeerDiagnosis(peerId: string, diagnosis: PeerPathDiagnosis): void {
    const updated = this.snapshot.members.map((m) =>
      m.peerId === peerId
        ? { ...m, connectionPath: diagnosis.path, rttMs: diagnosis.rttMs }
        : m
    );
    this.updateSnapshot({ members: updated });
  }

  private async handleTransportBytes(
    peerId: string,
    channel: DataChannelIndex,
    bytes: Uint8Array
  ): Promise<void> {
    // Forward raw WebRTC frames into local .NET engine when acting as desktop authoritative host.
    if (this.snapshot.isHost && this.engine.isConnected()) {
      this.engine.relayWebRtcFrame(peerId, channel, bytes);
    }

    if (channel === 3) {
      const authMsg = tryDecodeAuthFrame(bytes);
      if (authMsg) {
        await this.handleAuthFrame(peerId, authMsg);
        return;
      }
    }

    let envelope: DecodedNetEnvelope;
    try {
      envelope = decodeEnvelope(bytes);
    } catch {
      return;
    }

    if (envelope.helloReq && this.snapshot.isHost) {
      this.handleInboundHelloReq(peerId, envelope);
    } else if (envelope.helloResp && !this.snapshot.isHost) {
      const check = validateHelloResp(envelope.helloResp);
      if (!check.ok) {
        this.updateSnapshot({ status: 'error', lastError: check.reason ?? 'Handshake rejected' });
      }
    } else if (envelope.roomMeta?.rules) {
      this.applyLobbyRules({
        allowDirectControl: envelope.roomMeta.rules.allowDirectControl ?? true,
        allowExtraCameras: envelope.roomMeta.rules.allowExtraCameras ?? true,
        allowManualSentryControl: envelope.roomMeta.rules.allowManualSentryControl ?? true,
        allowRobotUpright: envelope.roomMeta.rules.allowRobotUpright ?? true,
        allowDebugMode: envelope.roomMeta.rules.allowDebugMode ?? false,
        minimapVisibility: envelope.roomMeta.rules.minimapVisibility ?? 0,
        allowOverheadHealthBars: envelope.roomMeta.rules.allowOverheadHealthBars ?? true,
        showEnemyInfo: envelope.roomMeta.rules.showEnemyInfo ?? false,
        allowReturnToSpawn: envelope.roomMeta.rules.allowReturnToSpawn ?? true,
        followHostRobotParams: envelope.roomMeta.rules.followHostRobotParams ?? true,
      });
    }

    for (const listener of this.envelopeListeners) {
      try {
        listener(peerId, channel, envelope);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private handleInboundHelloReq(peerId: string, envelope: DecodedNetEnvelope): void {
    const req = envelope.helloReq;
    const versionCheck = validateHelloReq(req);

    if (!versionCheck.ok) {
      const rejectBytes = encodeEnvelope({
        helloResp: {
          accepted: false,
          serverAppVersion: APP_VERSION,
          rejectCode: versionCheck.rejectCode,
          assignedPeerId: '',
        },
      });
      this.webrtcTransport?.send(3, rejectBytes, peerId);
      return;
    }

    if (this.snapshot.roomCode && req?.roomCode && req.roomCode !== this.snapshot.roomCode) {
      const rejectBytes = encodeEnvelope({
        helloResp: {
          accepted: false,
          serverAppVersion: APP_VERSION,
          rejectCode: HelloRejectCode.ROOM_CODE_MISMATCH,
          assignedPeerId: '',
        },
      });
      this.webrtcTransport?.send(3, rejectBytes, peerId);
      return;
    }

    const hasLocalEngine = req?.platformKind === 'desktop';
    const allowCombat = this.snapshot.rules.allowDirectControl || hasLocalEngine;

    const existingMember = this.snapshot.members.find((m) => m.peerId === peerId);
    const updatedMembers = existingMember
      ? this.snapshot.members.map((m) =>
          m.peerId === peerId
            ? {
                ...m,
                publicPlayerId: req?.accountId ?? m.publicPlayerId,
                displayName: req?.displayName || m.displayName,
                hasLocalEngine,
                role: allowCombat ? m.role : 1,
                robotId: allowCombat ? m.robotId : 0,
              }
            : m
        )
      : [
          ...this.snapshot.members,
          {
            peerId,
            publicPlayerId: req?.accountId ?? '',
            displayName: req?.displayName || `Peer ${peerId.slice(0, 6)}`,
            role: allowCombat ? 0 : 1,
            robotId: 0,
            profileId: 'standard_infantry',
            isReady: false,
            isOwner: false,
            isAdmin: false,
            isOnline: true,
            isVerifiedIdentity: false,
            connectionPath: 'connecting' as PeerConnectionPath,
            rttMs: -1,
            hasLocalEngine,
          },
        ];
    this.updateSnapshot({ members: updatedMembers });

    const acceptBytes = encodeEnvelope({
      helloResp: {
        accepted: true,
        serverAppVersion: APP_VERSION,
        rejectCode: HelloRejectCode.NONE,
        assignedPeerId: peerId,
      },
    });
    this.webrtcTransport?.send(3, acceptBytes, peerId);

    // Issue cryptographic anti-impersonation challenge immediately after HelloResp.
    const challenge = this.identity.createChallenge(this.snapshot.roomId ?? 'room');
    this.pendingChallenges.set(peerId, challenge);
    this.webrtcTransport?.send(3, encodeAuthFrame({ type: 'auth.challenge', challenge }), peerId);
  }

  private async handleAuthFrame(peerId: string, msg: AuthFrameMessage): Promise<void> {
    if (msg.type === 'auth.challenge' && !this.snapshot.isHost) {
      const id = this.identity.getIdentity();
      if (!id) return;
      const response = await this.identity.signChallenge(id, msg.challenge);
      const encoded = encodeAuthFrame({ type: 'auth.response', response });
      if (this.snapshot.transportKind === 'lan-ws') {
        this.lanClient?.sendChannel(3, encoded);
      } else {
        this.webrtcTransport?.send(3, encoded, peerId);
      }
      return;
    }

    if (msg.type === 'auth.response' && this.snapshot.isHost) {
      const expected = this.pendingChallenges.get(peerId);
      if (!expected) return;
      this.pendingChallenges.delete(peerId);

      const verification = await this.identity.verifyChallengeSignatureDetailed(
        msg.response,
        expected.nonce
      );
      if (!verification.valid) {
        this.updateSnapshot({
          members: this.snapshot.members.filter((m) => m.peerId !== peerId),
          lastError: `Rejected peer ${peerId}: identity signature verification failed (${
            verification.reason ?? 'UNKNOWN'
          })`,
        });
        return;
      }

      const updatedMembers = this.snapshot.members.map((m) =>
        m.peerId === peerId
          ? {
              ...m,
              publicPlayerId: msg.response.proof.publicPlayerId,
              displayName: msg.response.proof.displayName || m.displayName,
              isVerifiedIdentity: true,
            }
          : m
      );
      this.updateSnapshot({ members: updatedMembers });
    }
  }

  private recomputeSeatEligibility(capabilities: EngineCapabilities): void {
    const nextEligibility = evaluateSeatEligibility(this.snapshot.rules, capabilities);
    if (
      nextEligibility.canJoinCombatSeat !== this.snapshot.seatEligibility.canJoinCombatSeat ||
      nextEligibility.forcedRole !== this.snapshot.seatEligibility.forcedRole ||
      nextEligibility.lockReason !== this.snapshot.seatEligibility.lockReason
    ) {
      this.updateSnapshot({ seatEligibility: nextEligibility });
    }
  }

  private rebuildDirectory(): void {
    const merged = mergeRoomDirectories(
      [...this.webrtcRooms, ...this.mdnsRooms, ...this.lanWsRooms],
      { preferOfflineLan: this.engine.getCapabilities().canOfflineLanMdns }
    );
    this.updateSnapshot({ directory: merged });
  }

  private updateSnapshot(patch: Partial<MultiplayerSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    const snap = this.getSnapshot();
    for (const listener of this.stateListeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}

export const unifiedMultiplayerManager = new UnifiedMultiplayerManager();
