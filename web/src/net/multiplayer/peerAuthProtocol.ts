import type {
  ArenaId,
  DataChannelIndex,
  IdentityChallenge,
  LobbyRules,
  PeerConnectionPath,
  RoomMemberView,
  SignedIdentityResponse,
} from '@/contracts';
import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import type { IdentityService, LocalIdentityRecord } from '@/identity/IdentityService';
import {
  APP_VERSION,
  HelloRejectCode,
  JoinRejectCode,
  PACKED_ROBOT_POSE_BYTES,
  decodeEnvelope,
  decodePackedRobotPose,
  encodeEnvelope,
  getEnvelopePayloadKind,
  validateHelloReq,
  validateHelloResp,
  type DecodedNetEnvelope,
  type MatchTickMsg,
  type NetEnvelopePayload,
  type PropPoseStateMsg,
  type RobotParametersStateMsg,
  type RoomCommandMsg,
  type RoomMetaMsg,
  type SeatRejectedMsg,
  type UpdateConfigMsg,
  type WorldFrameMsg,
} from '../ProtoCodec';
import { arenaIdToWireMapId } from '../sync/ArenaMapCodec';
import type {
  NormalizedRemoteRobotPose,
  RemoteRobotSyncAdapter,
  RemoteSyncSource,
} from '../RemoteRobotSyncAdapter';
import { tryDecodeMigrationFrame, type MigrationControlMessage } from '../migration/migrationFrames';
import {
  WebRtcRoomTransport,
  type PeerPathDiagnosis,
  type WebRtcRoomTransportOptions,
} from '../WebRtcRoomTransport';
import { LanWsClient } from '../LanWsClient';
import type { InboundRoomMetaMember } from './multiplayerStateSync';

const AUTH_CHALLENGE_TTL_MS = 30_000;
const MAX_PENDING_AUTH_CHALLENGES = 64;

/** 4-byte ASCII prefix (`SMA1`) for Ch3 cryptographic identity handshake packets. */
const AUTH_FRAME_MAGIC = new Uint8Array([0x53, 0x4d, 0x41, 0x31]);

export type AuthFrameMessage =
  | { type: 'auth.challenge'; challenge: IdentityChallenge }
  | { type: 'auth.response'; response: SignedIdentityResponse };

export interface PeerAuthContext {
  isHost: boolean;
  transportKind: 'none' | 'webrtc' | 'lan-ws';
  roomId: string | null;
  roomCode: string | null;
  allowDirectControl: boolean;
  allowJoin: boolean;
  maxMembers: number;
  members: readonly RoomMemberView[];
  actingHostPeerId: string | null;
  originalHostPublicId: string | null;
  isPeerStale?: (peerId: string) => boolean;
  onEvictStaleDuplicatePeer?: (stalePeerId: string) => void;
  sendCh3Bytes: (bytes: Uint8Array, peerId?: string) => void;
  updateMembersAndError: (patch: { members?: RoomMemberView[]; lastError?: string | null }) => void;
  onHostPeerAccepted: (peerId: string) => void;
  onHostPeerVerified: (peerId: string) => void;
}

export interface InboundTransportDispatchContext {
  isHost: boolean;
  transportKind: 'none' | 'webrtc' | 'lan-ws';
  localArenaId: ArenaId;
  authorityEpoch: number;
  engineConnected: boolean;
  relayToEngine: (peerId: string, channel: DataChannelIndex, bytes: Uint8Array) => void;
  handleMigrationControl: (peerId: string, msg: MigrationControlMessage) => Promise<void>;
  getPeerAuthContext: () => PeerAuthContext;
  remoteSync: RemoteRobotSyncAdapter;
  acceptMatchTick: (tick: MatchTickMsg) => boolean;
  mergePropState: (prop: PropPoseStateMsg) => void;
  acceptRoomMeta: (meta: RoomMetaMsg, authorityEpoch?: number) => {
    accepted: boolean;
    arenaChanged?: boolean;
    metaRevision?: number;
    arenaEpoch?: number;
    roomName?: string;
    arenaId?: ArenaId;
    format?: string;
    maxMembers?: number;
    hasPassword?: boolean;
    allowJoin?: boolean;
    publicVisible?: boolean;
    robotParameters?: RobotParametersStateMsg;
    rules?: LobbyRules;
    members?: InboundRoomMetaMember[];
  };
  applyRoomMeta?: (patch: {
    arenaChanged?: boolean;
    metaRevision?: number;
    arenaEpoch?: number;
    roomName?: string;
    arenaId?: ArenaId;
    format?: string;
    maxMembers?: number;
    hasPassword?: boolean;
    allowJoin?: boolean;
    publicVisible?: boolean;
    rules?: LobbyRules;
    robotParameters?: RobotParametersStateMsg;
    members?: RoomMemberView[];
  }) => void;
  applyRobotParameters: (params: RobotParametersStateMsg) => void;
  applyLobbyRules: (rules: LobbyRules) => void;
  onHandshakeAccepted?: (hostPeerId: string, assignedPeerId?: string) => void;
  onRoomCommand?: (senderPeerId: string, cmd: RoomCommandMsg) => void;
  onUpdateConfig?: (senderPeerId: string, cfg: UpdateConfigMsg) => void;
  onSeatRejected?: (rejected: SeatRejectedMsg) => void;
  setHandshakeError: (reason: string) => void;
  onMembershipEnded?: (code: number) => void;
  onWorldFrame: (frame: WorldFrameMsg, robots: NormalizedRemoteRobotPose[], source: RemoteSyncSource, peerId: string) => void;
  onMatchTick: (tick: MatchTickMsg, peerId: string) => void;
  onEnvelope: (peerId: string, channel: DataChannelIndex, envelope: DecodedNetEnvelope) => void;
}

export function encodeAuthFrame(msg: AuthFrameMessage): Uint8Array {
  const body = utf8ToBytes(JSON.stringify(msg));
  const out = new Uint8Array(AUTH_FRAME_MAGIC.length + body.length);
  out.set(AUTH_FRAME_MAGIC, 0);
  out.set(body, AUTH_FRAME_MAGIC.length);
  return out;
}

export function tryDecodeAuthFrame(bytes: Uint8Array): AuthFrameMessage | null {
  if (bytes.byteLength <= AUTH_FRAME_MAGIC.length) return null;
  for (let i = 0; i < AUTH_FRAME_MAGIC.length; i++) {
    if (bytes[i] !== AUTH_FRAME_MAGIC[i]) return null;
  }
  try {
    const parsed = JSON.parse(bytesToUtf8(bytes.slice(AUTH_FRAME_MAGIC.length))) as AuthFrameMessage;
    return parsed && (parsed.type === 'auth.challenge' || parsed.type === 'auth.response') ? parsed : null;
  } catch {
    return null;
  }
}

export function buildHelloReqPayload(
  identity: LocalIdentityRecord,
  roomCode: string,
  localEngineConnected: boolean,
  platformId: string,
): NetEnvelopePayload {
  return {
    helloReq: {
      appVersion: APP_VERSION,
      accountId: identity.publicPlayerId,
      displayName: identity.displayName,
      platformKind: localEngineConnected ? 'desktop' : 'web',
      platformId,
      roomCode,
    },
  };
}

export function createPendingPeerMember(peerId: string, allowDirectControl: boolean): RoomMemberView {
  return {
    peerId,
    publicPlayerId: '',
    displayName: `Peer ${peerId.slice(0, 6)}`,
    role: allowDirectControl ? 0 : 1,
    robotId: 0,
    profileId: 'wheel_leg',
    isReady: false,
    isOwner: false,
    isOriginalOwner: false,
    isActingHost: false,
    isAdmin: false,
    isOnline: true,
    isVerifiedIdentity: false,
    connectionPath: 'connecting',
    rttMs: -1,
    hasLocalEngine: false,
  };
}

export async function openWebRtcRoomTransport(params: {
  roomCode: string;
  password?: string;
  iceServers: RTCIceServer[];
  mqttRelayUrls: string[];
  nostrRelayUrls: string[];
  strategyLoader?: WebRtcRoomTransportOptions['strategyLoader'];
  mqttWebSocketImpl?: WebRtcRoomTransportOptions['mqttWebSocketImpl'];
  rtcPeerConnectionCtor?: WebRtcRoomTransportOptions['rtcPeerConnectionCtor'];
  onMqttRelayHealthChange?: WebRtcRoomTransportOptions['onMqttRelayHealthChange'];
  onAssign: (transport: WebRtcRoomTransport | null) => void;
  onSelfIdReady?: (selfId: string) => void;
  onPeerJoin: (peerId: string) => void;
  onPeerLeave: (peerId: string) => void;
  onMessage: (peerId: string, ch: DataChannelIndex, bytes: Uint8Array) => void;
  onPeerPathUpdated: (peerId: string, diagnosis: PeerPathDiagnosis) => void;
}): Promise<WebRtcRoomTransport> {
  const transport = new WebRtcRoomTransport(
    {
      roomCode: params.roomCode,
      password: params.password,
      iceServers: params.iceServers,
      mqttRelayUrls: params.mqttRelayUrls,
      nostrRelayUrls: params.nostrRelayUrls,
      strategyLoader: params.strategyLoader,
      mqttWebSocketImpl: params.mqttWebSocketImpl,
      rtcPeerConnectionCtor: params.rtcPeerConnectionCtor,
      onMqttRelayHealthChange: params.onMqttRelayHealthChange,
    },
    {
      onSelfIdReady: params.onSelfIdReady,
      onPeerJoin: params.onPeerJoin,
      onPeerLeave: params.onPeerLeave,
      onMessage: params.onMessage,
      onPeerPathUpdated: params.onPeerPathUpdated,
    },
  );
  params.onAssign(transport);
  try {
    await transport.connect();
  } catch (err) {
    params.onAssign(null);
    throw err;
  }
  return transport;
}

export async function openLanWsClient(params: {
  lanAddress: string;
  lanPort: number;
  wsPath?: string;
  autoReconnect?: boolean;
  identity: LocalIdentityRecord;
  roomCode: string;
  localEngineConnected: boolean;
  clientId: string;
  onChannelFrame: (channel: DataChannelIndex, payload: Uint8Array) => void;
  onRttUpdate: (rttMs: number) => void;
  onReconnected?: (client: LanWsClient) => void;
  onDisconnected: (client: LanWsClient, err?: string) => void;
}): Promise<LanWsClient> {
  const lanClient = new LanWsClient(
    {
      ...(params.wsPath ? { wsPath: params.wsPath } : {}),
      ...(params.autoReconnect ? { autoReconnect: true } : {}),
    },
    {
      onChannelFrame: params.onChannelFrame,
      onRttUpdate: params.onRttUpdate,
      onReconnected: () => {
        lanClient.sendControl('lan.join', { roomCode: params.roomCode });
        lanClient.sendEnvelope(
          buildHelloReqPayload(params.identity, params.roomCode, params.localEngineConnected, params.clientId),
          3,
        );
        params.onReconnected?.(lanClient);
      },
      onStateChange: (state, err) => {
        if (state === 'disconnected') params.onDisconnected(lanClient, err);
      },
    },
  );
  await lanClient.connect(params.lanAddress, params.lanPort);
  lanClient.sendControl('lan.join', { roomCode: params.roomCode });
  lanClient.sendEnvelope(
    buildHelloReqPayload(params.identity, params.roomCode, params.localEngineConnected, params.clientId),
    3,
  );
  return lanClient;
}

/**
 * Manages Ch3 `HelloReq/HelloResp` handshake validation, `SMA1` anti-impersonation auth,
 * and inbound transport frame routing across Ch0..Ch3.
 */
interface PendingReauthHelloMeta {
  accountId: string;
  displayName: string;
  hasLocalEngine: boolean;
}

export class PeerAuthProtocol {
  private readonly pendingChallenges = new Map<string, IdentityChallenge>();
  private readonly pendingReauthHello = new Map<string, PendingReauthHelloMeta>();
  private readonly rejectedPeers = new Set<string>();

  constructor(private readonly identity: IdentityService) {}

  clear(): void {
    this.pendingChallenges.clear();
    this.pendingReauthHello.clear();
    this.rejectedPeers.clear();
  }

  handlePeerLeave(peerId: string): void {
    this.pendingChallenges.delete(peerId);
    this.pendingReauthHello.delete(peerId);
    this.rejectedPeers.delete(peerId);
  }

  isRejectedPeer(peerId: string): boolean {
    return this.rejectedPeers.has(peerId);
  }

  private isAuthoritativeHostSender(
    ctx: InboundTransportDispatchContext,
    authCtx: PeerAuthContext,
    peerId: string,
  ): boolean {
    if (ctx.isHost) return false;
    if (ctx.transportKind === 'lan-ws') return peerId === 'lan-host';
    return Boolean(authCtx.actingHostPeerId && peerId === authCtx.actingHostPeerId);
  }

  private isHandshakeHostSender(
    ctx: InboundTransportDispatchContext,
    authCtx: PeerAuthContext,
    peerId: string,
  ): boolean {
    if (ctx.isHost) return false;
    if (ctx.transportKind === 'lan-ws') return peerId === 'lan-host';
    // Before an acting host is established, accept initial handshake rejection/response from the responding peer;
    // once an acting host is established, strictly reject forged responses from non-host peers.
    return !authCtx.actingHostPeerId || peerId === authCtx.actingHostPeerId;
  }

  private findDuplicateLiveIdentity(
    members: readonly RoomMemberView[],
    peerId: string,
    publicPlayerId: string | undefined,
  ): RoomMemberView | undefined {
    if (!publicPlayerId) return undefined;
    return members.find(
      (m) => m.peerId !== peerId && m.isOnline && m.isVerifiedIdentity && m.publicPlayerId === publicPlayerId,
    );
  }

  private hasDuplicateLiveIdentity(
    ctx: PeerAuthContext,
    members: readonly RoomMemberView[],
    peerId: string,
    publicPlayerId: string | undefined,
    evictIfStale = false,
  ): boolean {
    const dup = this.findDuplicateLiveIdentity(members, peerId, publicPlayerId);
    if (!dup) return false;
    if (ctx.isPeerStale && ctx.isPeerStale(dup.peerId)) {
      if (evictIfStale) {
        ctx.onEvictStaleDuplicatePeer?.(dup.peerId);
      }
      return false;
    }
    return true;
  }

  private isVerifiedPeer(authCtx: PeerAuthContext, peerId: string): boolean {
    return authCtx.members.some((m) => m.peerId === peerId && m.isVerifiedIdentity);
  }

  async dispatchInboundBytes(
    ctx: InboundTransportDispatchContext,
    peerId: string,
    channel: DataChannelIndex,
    bytes: Uint8Array,
  ): Promise<void> {
    const authCtx = ctx.getPeerAuthContext();
    const isRejected = this.rejectedPeers.has(peerId);

    if (channel === 3) {
      const authMsg = tryDecodeAuthFrame(bytes);
      if (authMsg) {
        // Rejected peers may ONLY finish a pending re-challenge (`auth.response`) issued after a valid helloReq.
        if (isRejected && !(ctx.isHost && authMsg.type === 'auth.response' && this.pendingChallenges.has(peerId))) {
          return;
        }
        await this.handleAuthFrame(() => ctx.getPeerAuthContext(), peerId, authMsg);
        return;
      }
    }

    if (channel === 1 || channel === 3) {
      const migrationMsg = tryDecodeMigrationFrame(bytes);
      if (migrationMsg) {
        if (isRejected) return;
        await ctx.handleMigrationControl(peerId, migrationMsg);
        return;
      }
    }

    let envelope: DecodedNetEnvelope;
    try {
      envelope = decodeEnvelope(bytes);
    } catch {
      return;
    }

    const payloadKind = getEnvelopePayloadKind(envelope);
    if (!payloadKind) return;
    if (isRejected && payloadKind !== 'helloReq') return;

    const isVerified = !isRejected && this.isVerifiedPeer(authCtx, peerId);
    const syncSource: RemoteSyncSource = ctx.transportKind === 'lan-ws' ? 'lan-ws' : 'webrtc';

    // Validate ClientFrame seat ownership BEFORE relaying to Desktop Engine or ingesting into remoteSync:
    // a peer may ONLY update the exact combat robotId it CURRENTLY owns in room.members!
    // Prevents delayed/out-of-order ClientFrames after a seat switch or spectator logout from creating ghost robots.
    if (envelope.clientFrame) {
      if (!ctx.isHost || !isVerified) return;
      const packed = envelope.clientFrame.packedRobot;
      if (!packed || packed.byteLength !== PACKED_ROBOT_POSE_BYTES) return;
      let poseRobotId = 0;
      try {
        poseRobotId = decodePackedRobotPose(packed, 0).robotId;
      } catch {
        return;
      }
      const ownerMember = authCtx.members.find(
        (m) =>
          m.peerId === peerId &&
          m.isVerifiedIdentity &&
          m.isOnline &&
          m.role === 0 &&
          m.robotId === poseRobotId,
      );
      if (!ownerMember) return;
      if (ctx.engineConnected) {
        ctx.relayToEngine(peerId, channel, bytes);
      }
      if (!ctx.remoteSync.ingestClientFrame(envelope.clientFrame, Date.now(), syncSource, peerId)) return;
      ctx.onEnvelope(peerId, channel, envelope);
      return;
    }

    if (ctx.isHost && ctx.engineConnected && isVerified) {
      ctx.relayToEngine(peerId, channel, bytes);
    }

    if (envelope.worldFrame) {
      if (!this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
      const frameMapId = envelope.worldFrame.mapId ?? 0;
      if (frameMapId !== arenaIdToWireMapId(ctx.localArenaId)) return;
      const res = ctx.remoteSync.ingestWorldFrameChecked(envelope.worldFrame, Date.now(), syncSource, peerId);
      if (!res.accepted) return;
      ctx.onWorldFrame(envelope.worldFrame, res.robots, syncSource, peerId);
    } else if (envelope.matchTick) {
      if (!this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
      if (!ctx.acceptMatchTick(envelope.matchTick)) return;
      ctx.onMatchTick(envelope.matchTick, peerId);
    } else if (envelope.propOverride?.state) {
      if (ctx.isHost) {
        // Verified Admin prop override intent -> forwarded via onEnvelope to Host authority handler.
        if (!isVerified) return;
      } else {
        if (!this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
        ctx.mergePropState(envelope.propOverride.state);
      }
    } else if (envelope.helloReq) {
      if (!ctx.isHost) return;
      this.handleInboundHelloReq(authCtx, peerId, envelope);
    } else if (envelope.helloResp) {
      if (!this.isHandshakeHostSender(ctx, authCtx, peerId)) return;
      const check = validateHelloResp(envelope.helloResp);
      if (!check.ok) {
        ctx.setHandshakeError(check.reason ?? 'Handshake rejected');
      } else {
        // Bind actingHostPeerId immediately on Ch3 BEFORE initial host_checkpoint / roomMeta arrive!
        const assignedPeerId =
          typeof envelope.helloResp.assignedPeerId === 'string' &&
          envelope.helloResp.assignedPeerId.trim().length > 0
            ? envelope.helloResp.assignedPeerId.trim()
            : undefined;
        ctx.onHandshakeAccepted?.(peerId, assignedPeerId);
      }
    } else if (envelope.joinRejected) {
      if (!this.isHandshakeHostSender(ctx, authCtx, peerId)) return;
      const code = envelope.joinRejected.code ?? JoinRejectCode.ROOM_LOCKED;
      const reason =
        code === JoinRejectCode.WRONG_PASSWORD
          ? 'JOIN_REJECTED_WRONG_PASSWORD'
          : code === JoinRejectCode.ROOM_LOCKED
            ? 'JOIN_REJECTED_ROOM_LOCKED'
            : `JOIN_REJECTED_${code}`;
      ctx.setHandshakeError(reason);
    } else if (envelope.membershipEnded) {
      if (!this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
      ctx.onMembershipEnded?.(envelope.membershipEnded.code ?? 0);
    } else if (envelope.roomCommand) {
      if (!ctx.isHost || !isVerified) return;
      ctx.onRoomCommand?.(peerId, envelope.roomCommand);
    } else if (envelope.updateConfig) {
      if (!ctx.isHost || !isVerified) return;
      ctx.onUpdateConfig?.(peerId, envelope.updateConfig);
    } else if (envelope.seatRejected) {
      if (!this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
      ctx.onSeatRejected?.(envelope.seatRejected);
    } else if (envelope.roomMeta) {
      if (!this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
      const metaRes = ctx.acceptRoomMeta(envelope.roomMeta, ctx.authorityEpoch);
      if (!metaRes.accepted) return;
      const mergedMembers = metaRes.members
        ? mergeRoomMetaMembers(authCtx.members, metaRes.members, ctx.transportKind === 'lan-ws')
        : undefined;
      ctx.applyRoomMeta?.({
        ...(metaRes.arenaChanged !== undefined ? { arenaChanged: metaRes.arenaChanged } : {}),
        ...(metaRes.metaRevision !== undefined ? { metaRevision: metaRes.metaRevision } : {}),
        ...(metaRes.arenaEpoch !== undefined ? { arenaEpoch: metaRes.arenaEpoch } : {}),
        ...(metaRes.roomName ? { roomName: metaRes.roomName } : {}),
        ...(metaRes.arenaId ? { arenaId: metaRes.arenaId } : {}),
        ...(metaRes.format ? { format: metaRes.format } : {}),
        ...(metaRes.maxMembers !== undefined ? { maxMembers: metaRes.maxMembers } : {}),
        ...(metaRes.hasPassword !== undefined ? { hasPassword: metaRes.hasPassword } : {}),
        ...(metaRes.allowJoin !== undefined ? { allowJoin: metaRes.allowJoin } : {}),
        ...(metaRes.publicVisible !== undefined ? { publicVisible: metaRes.publicVisible } : {}),
        ...(metaRes.rules ? { rules: metaRes.rules } : {}),
        ...(metaRes.robotParameters ? { robotParameters: metaRes.robotParameters } : {}),
        ...(mergedMembers ? { members: mergedMembers } : {}),
      });
    }

    ctx.onEnvelope(peerId, channel, envelope);
  }

  handleInboundHelloReq(ctx: PeerAuthContext, peerId: string, envelope: DecodedNetEnvelope): void {
    const req = envelope.helloReq;
    const versionCheck = validateHelloReq(req);
    if (!versionCheck.ok) {
      this.rejectHello(ctx, peerId, versionCheck.rejectCode, `Rejected peer ${peerId}: ${versionCheck.reason ?? 'APP_VERSION_MISMATCH'}`);
      return;
    }
    if (ctx.roomCode && req?.roomCode && req.roomCode !== ctx.roomCode) {
      this.rejectHello(ctx, peerId, HelloRejectCode.ROOM_CODE_MISMATCH, `Rejected peer ${peerId}: ROOM_CODE_MISMATCH`);
      return;
    }

    const existingVerified = ctx.members.some((m) => m.peerId === peerId && m.isVerifiedIdentity);
    if (!existingVerified) {
      if (!ctx.allowJoin) {
        this.rejectJoinLocked(ctx, peerId, `Rejected peer ${peerId}: ROOM_LOCKED`);
        return;
      }
      const verifiedCount = ctx.members.filter((m) => m.isVerifiedIdentity && m.isOnline).length;
      if (ctx.maxMembers > 0 && verifiedCount >= ctx.maxMembers) {
        this.rejectJoinLocked(ctx, peerId, `Rejected peer ${peerId}: ROOM_FULL`);
        return;
      }
    }

    if (this.hasDuplicateLiveIdentity(ctx, ctx.members, peerId, req?.accountId, false)) {
      this.rejectHello(ctx, peerId, HelloRejectCode.DUPLICATE_IDENTITY, `Rejected peer ${peerId}: DUPLICATE_IDENTITY`);
      return;
    }

    const hasLocalEngine = req?.platformKind === 'desktop';
    const allowCombat = ctx.allowDirectControl || hasLocalEngine;
    const wasRejected = this.rejectedPeers.has(peerId);

    const now = Date.now();
    for (const [k, existingChallenge] of this.pendingChallenges.entries()) {
      if (now - existingChallenge.issuedAtMs > AUTH_CHALLENGE_TTL_MS) {
        this.pendingChallenges.delete(k);
        this.pendingReauthHello.delete(k);
      }
    }
    if (!this.pendingChallenges.has(peerId) && this.pendingChallenges.size >= MAX_PENDING_AUTH_CHALLENGES) {
      const oldestKey = this.pendingChallenges.keys().next().value;
      if (oldestKey) {
        this.pendingChallenges.delete(oldestKey);
        this.pendingReauthHello.delete(oldestKey);
      }
    }

    // Do NOT clear `rejectedPeers` until cryptographic auth verification succeeds.
    // Issue a clean re-challenge while keeping all non-auth packets blocked.
    if (wasRejected) {
      this.pendingReauthHello.set(peerId, {
        accountId: req?.accountId ?? '',
        displayName: req?.displayName || `Peer ${peerId.slice(0, 6)}`,
        hasLocalEngine,
      });
      const challenge = this.identity.createChallenge(ctx.roomId ?? 'room');
      this.pendingChallenges.set(peerId, challenge);
      ctx.sendCh3Bytes(encodeAuthFrame({ type: 'auth.challenge', challenge }), peerId);
      return;
    }

    const existingMember = ctx.members.find((m) => m.peerId === peerId);
    const updatedMembers: RoomMemberView[] = existingMember
      ? ctx.members.map((m) =>
          m.peerId === peerId
            ? {
                ...m,
                publicPlayerId: req?.accountId ?? m.publicPlayerId,
                displayName: req?.displayName || m.displayName,
                hasLocalEngine,
                role: allowCombat ? m.role : 1,
                robotId: allowCombat ? m.robotId : 0,
              }
            : m,
        )
      : [
          ...ctx.members,
          {
            peerId,
            publicPlayerId: req?.accountId ?? '',
            displayName: req?.displayName || `Peer ${peerId.slice(0, 6)}`,
            role: allowCombat ? 0 : 1,
            robotId: 0,
            profileId: 'wheel_leg',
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
    ctx.updateMembersAndError({ members: updatedMembers });

    // Send Ch3 HelloResp FIRST so client binds actingHostPeerId immediately BEFORE host_checkpoint/roomMeta!
    ctx.sendCh3Bytes(
      encodeEnvelope({
        helloResp: { accepted: true, serverAppVersion: APP_VERSION, rejectCode: HelloRejectCode.NONE, assignedPeerId: peerId },
      }),
      peerId,
    );
    ctx.onHostPeerAccepted(peerId);

    const challenge = this.identity.createChallenge(ctx.roomId ?? 'room');
    this.pendingChallenges.set(peerId, challenge);
    ctx.sendCh3Bytes(encodeAuthFrame({ type: 'auth.challenge', challenge }), peerId);
  }

  async handleAuthFrame(
    ctxOrGetter: PeerAuthContext | (() => PeerAuthContext),
    peerId: string,
    msg: AuthFrameMessage,
  ): Promise<void> {
    const getCtx = typeof ctxOrGetter === 'function' ? ctxOrGetter : () => ctxOrGetter;
    const ctx = getCtx();

    if (msg.type === 'auth.challenge' && !ctx.isHost) {
      if (
        !msg.challenge ||
        typeof msg.challenge.nonce !== 'string' ||
        msg.challenge.nonce.length === 0 ||
        msg.challenge.nonce.includes(':owner-return:')
      ) {
        return;
      }
      if (ctx.transportKind === 'webrtc' && ctx.actingHostPeerId && peerId !== ctx.actingHostPeerId) return;
      const id = this.identity.getIdentity();
      if (!id) return;
      const response = await this.identity.signChallenge(id, msg.challenge);
      const freshCtx = getCtx();
      if (freshCtx.isHost) return;
      freshCtx.sendCh3Bytes(encodeAuthFrame({ type: 'auth.response', response }), peerId);
      return;
    }

    if (msg.type === 'auth.response' && ctx.isHost) {
      const expected = this.pendingChallenges.get(peerId);
      if (!expected) return;
      this.pendingChallenges.delete(peerId);
      const reauthMeta = this.pendingReauthHello.get(peerId);
      this.pendingReauthHello.delete(peerId);

      if (Date.now() - expected.issuedAtMs > AUTH_CHALLENGE_TTL_MS) {
        this.rejectedPeers.add(peerId);
        const freshCtx = getCtx();
        freshCtx.updateMembersAndError({
          members: freshCtx.members.filter((m) => m.peerId !== peerId),
          lastError: `Rejected peer ${peerId}: identity challenge expired`,
        });
        return;
      }

      const verification = await this.identity.verifyChallengeSignatureDetailed(msg.response, expected.nonce);
      const freshCtx = getCtx();
      if (!freshCtx.isHost) return;

      if (!verification.valid) {
        this.rejectedPeers.add(peerId);
        freshCtx.updateMembersAndError({
          members: freshCtx.members.filter((m) => m.peerId !== peerId),
          lastError: `Rejected peer ${peerId}: identity signature verification failed (${verification.reason ?? 'UNKNOWN'})`,
        });
        return;
      }

      const verifiedPublicId = msg.response.proof.publicPlayerId;
      if (this.hasDuplicateLiveIdentity(freshCtx, freshCtx.members, peerId, verifiedPublicId, true)) {
        this.rejectHello(freshCtx, peerId, HelloRejectCode.DUPLICATE_IDENTITY, `Rejected peer ${peerId}: DUPLICATE_IDENTITY`);
        return;
      }
      // Clean up any leftover offline/stale duplicate entries for the same publicPlayerId
      // so reconnecting under a new peerId never leaves behind a zombie seat entry in room.members.
      const offlineDups = getCtx().members.filter(
        (m) => m.peerId !== peerId && m.publicPlayerId === verifiedPublicId && !m.isOnline,
      );
      for (const dup of offlineDups) {
        getCtx().onEvictStaleDuplicatePeer?.(dup.peerId);
      }
      const postEvictCtx = getCtx();

      const wasRejected = this.rejectedPeers.delete(peerId);
      const hasMember = postEvictCtx.members.some((m) => m.peerId === peerId);
      const verifiedDisplayName = msg.response.proof.displayName || reauthMeta?.displayName || `Peer ${peerId.slice(0, 6)}`;
      const hasLocalEngine = reauthMeta?.hasLocalEngine ?? false;
      const allowCombat = postEvictCtx.allowDirectControl || hasLocalEngine;

      const updatedMembers: RoomMemberView[] = hasMember
        ? postEvictCtx.members.map((m) =>
            m.peerId === peerId
              ? {
                  ...m,
                  publicPlayerId: verifiedPublicId,
                  displayName: msg.response.proof.displayName || m.displayName,
                  isVerifiedIdentity: true,
                  isOriginalOwner: verifiedPublicId === postEvictCtx.originalHostPublicId,
                }
              : m,
          )
        : [
            ...postEvictCtx.members,
            {
              peerId,
              publicPlayerId: verifiedPublicId,
              displayName: verifiedDisplayName,
              role: allowCombat ? 0 : 1,
              robotId: 0,
              profileId: 'wheel_leg',
              isReady: false,
              isOwner: false,
              isOriginalOwner: verifiedPublicId === postEvictCtx.originalHostPublicId,
              isActingHost: false,
              isAdmin: false,
              isOnline: true,
              isVerifiedIdentity: true,
              connectionPath: 'connecting' as PeerConnectionPath,
              rttMs: -1,
              hasLocalEngine,
            },
          ];

      postEvictCtx.updateMembersAndError({ members: updatedMembers });
      if (wasRejected) {
        postEvictCtx.sendCh3Bytes(
          encodeEnvelope({
            helloResp: { accepted: true, serverAppVersion: APP_VERSION, rejectCode: HelloRejectCode.NONE, assignedPeerId: peerId },
          }),
          peerId,
        );
        postEvictCtx.onHostPeerAccepted(peerId);
      }
      postEvictCtx.onHostPeerVerified(peerId);
    }
  }

  private rejectHello(ctx: PeerAuthContext, peerId: string, rejectCode: number, lastError: string): void {
    this.rejectedPeers.add(peerId);
    this.pendingChallenges.delete(peerId);
    this.pendingReauthHello.delete(peerId);
    ctx.sendCh3Bytes(
      encodeEnvelope({ helloResp: { accepted: false, serverAppVersion: APP_VERSION, rejectCode, assignedPeerId: '' } }),
      peerId,
    );
    ctx.updateMembersAndError({ members: ctx.members.filter((m) => m.peerId !== peerId), lastError });
  }

  private rejectJoinLocked(ctx: PeerAuthContext, peerId: string, lastError: string): void {
    this.rejectedPeers.add(peerId);
    this.pendingChallenges.delete(peerId);
    this.pendingReauthHello.delete(peerId);
    ctx.sendCh3Bytes(encodeEnvelope({ joinRejected: { code: JoinRejectCode.ROOM_LOCKED } }), peerId);
    ctx.updateMembersAndError({ members: ctx.members.filter((m) => m.peerId !== peerId), lastError });
  }
}

function mergeRoomMetaMembers(
  existing: readonly RoomMemberView[],
  incoming: readonly InboundRoomMetaMember[],
  isLanWs: boolean,
): RoomMemberView[] {
  const byPeer = new Map<string, RoomMemberView>();
  const byPublicId = new Map<string, RoomMemberView>();
  for (const m of existing) {
    byPeer.set(m.peerId, m);
    if (m.publicPlayerId) byPublicId.set(m.publicPlayerId, m);
  }
  return incoming.map((m) => {
    const prev =
      byPeer.get(m.peerId) ?? (m.publicPlayerId ? byPublicId.get(m.publicPlayerId) : undefined);
    const resolvedProfileId =
      typeof m.profileId === 'string' && m.profileId.trim().length > 0
        ? m.profileId.trim()
        : prev?.profileId || 'wheel_leg';
    if (!prev) {
      return {
        ...m,
        profileId: resolvedProfileId,
      };
    }
    return {
      ...prev,
      ...m,
      profileId: resolvedProfileId,
      connectionPath: isLanWs ? m.connectionPath : prev.connectionPath,
      rttMs: prev.rttMs >= 0 ? prev.rttMs : m.rttMs,
      isOriginalOwner: prev.isOriginalOwner ?? m.isOriginalOwner,
      isActingHost: m.isActingHost,
    };
  });
}
