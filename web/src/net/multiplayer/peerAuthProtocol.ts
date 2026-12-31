import type {
  ArenaId,
  DataChannelIndex,
  IdentityChallenge,
  LobbyRules,
  PeerConnectionPath,
  RoomMemberView,
  SignedIdentityResponse,
} from '@/contracts';
import type { NatType } from '@/contracts/NatTypes';
import { defaultSeatProfile } from '@/sim/seatVehicles';
import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import type { IdentityService, LocalIdentityRecord } from '@/identity/IdentityService';
import {
  APP_VERSION,
  HelloRejectCode,
  JoinIntent, MembershipEndCode, type JoinIntentValue,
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
  type PasswordRotationMsg,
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
import type { InboundRoomMetaMember } from './multiplayerStateSync';
import { checkAdmission, type RoomMembership } from './RoomMembership';
import { matchesSessionChallenge, bindSessionChallenge, targetsSession, type JoinAttempt } from './SessionTakeover';
import { bindPasswordChallenge, isPasswordChallenge, matchesPasswordChallenge, type RoomPassword } from './RoomPassword';

const AUTH_CHALLENGE_TTL_MS = 30_000;
const MAX_PENDING_AUTH_CHALLENGES = 64;

/** 4-byte ASCII prefix (`SMA1`) for Ch3 cryptographic identity handshake packets. */
const AUTH_FRAME_MAGIC = new Uint8Array([0x53, 0x4d, 0x41, 0x31]);

export type AuthFrameMessage =
  | { type: 'auth.challenge'; challenge: IdentityChallenge; passwordProof?: string }
  | { type: 'auth.response'; response: SignedIdentityResponse; passwordProof?: string };

export interface PeerAuthContext extends JoinAttempt {
  isHost: boolean;
  transportKind: 'none' | 'webrtc';
  roomId: string | null;
  roomCode: string | null;
  allowDirectControl: boolean;
  allowJoin: boolean;
  maxMembers: number;
  members: readonly RoomMemberView[];
  actingHostPeerId: string | null;
  originalHostPublicId: string | null;
  membership: RoomMembership;
  roomOpEpoch: number;
  selfPeerId: string;
  password?: RoomPassword;
  onPasswordMismatch: () => void;
  joinConfirmed?: boolean;
  onIncompatibleHost?: () => void;
  onSessionReplaced?: (previous: RoomMemberView, replacement: RoomMemberView, intent: JoinIntentValue) => boolean;
  canAuthenticate?: (uid: string) => boolean;
  isPeerStale?: (peerId: string) => boolean;
  onEvictStaleDuplicatePeer?: (stalePeerId: string) => void;
  sendCh3Bytes: (bytes: Uint8Array, peerId?: string) => void;
  updateMembersAndError: (patch: { members?: RoomMemberView[]; lastError?: string | null }) => void;
  onHostPeerAccepted: (peerId: string) => void;
  onHostPeerVerified: (peerId: string) => void;
}

export interface InboundTransportDispatchContext {
  isMutationFrozen?: () => boolean;
  isHost: boolean;
  transportKind: 'none' | 'webrtc';
  localArenaId: ArenaId;
  arenaEpoch: number;
  authorityEpoch: number;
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
  onMemberNetworkUpdate?: (senderPeerId: string, natType: NatType) => void;
  onPasswordRotation?: (senderPeerId: string, msg: PasswordRotationMsg) => Promise<void>;
  onUpdateConfig?: (senderPeerId: string, cfg: UpdateConfigMsg) => void;
  onSeatRejected?: (rejected: SeatRejectedMsg) => void;
  setHandshakeError: (reason: string, helloRejectCode?: number) => void;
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
  natType?: NatType,
  resumeRoomId?: string,
  attempt?: JoinAttempt,
): NetEnvelopePayload {
  return {
    helloReq: {
      appVersion: APP_VERSION,
      accountId: identity.publicPlayerId,
      displayName: identity.displayName,
      platformKind: localEngineConnected ? 'desktop' : 'web',
      platformId,
      roomCode,
      supportsPasswordProof: true,
      natType,
      resumeRoomId, joinIntent: attempt?.joinIntent ?? JoinIntent.AUTOMATIC, previousPeerId: attempt?.previousPeerId,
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
  awaitingHost?: () => boolean;
  isTrustedPeer?: (id: string) => boolean;
  strategyLoader?: WebRtcRoomTransportOptions['strategyLoader'];
  mqttWebSocketImpl?: WebRtcRoomTransportOptions['mqttWebSocketImpl'];
  rtcPeerConnectionCtor?: WebRtcRoomTransportOptions['rtcPeerConnectionCtor'];
  onMqttRelayHealthChange?: WebRtcRoomTransportOptions['onMqttRelayHealthChange'];
  onAssign: (transport: WebRtcRoomTransport | null) => void;
  onSelfIdReady?: (selfId: string) => void;
  onRoomControl?: (peerId: string, payload: string) => void;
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
      awaitingHost: params.awaitingHost,
      isTrustedPeer: params.isTrustedPeer,
      strategyLoader: params.strategyLoader,
      mqttWebSocketImpl: params.mqttWebSocketImpl,
      rtcPeerConnectionCtor: params.rtcPeerConnectionCtor,
      onMqttRelayHealthChange: params.onMqttRelayHealthChange,
    },
    {
      onSelfIdReady: params.onSelfIdReady,
      onRoomControl: params.onRoomControl,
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

/**
 * Manages Ch3 `HelloReq/HelloResp` handshake validation, `SMA1` anti-impersonation auth,
 * and inbound transport frame routing across Ch0..Ch3.
 */
interface PendingHello extends JoinAttempt {
  challenge: IdentityChallenge;
  passwordProof?: string;
  accountId: string;
  replacesPeerId?: string;
  displayName: string;
  hasLocalEngine: boolean;
  natType?: NatType;
}

function expectedAttempt(ctx: PeerAuthContext): JoinAttempt {
  return {
    joinIntent: ctx.joinIntent ?? JoinIntent.AUTOMATIC, previousPeerId: ctx.previousPeerId,
    resumeRoomId: ctx.resumeRoomId ?? (ctx.joinConfirmed ? ctx.roomId ?? undefined : undefined),
  };
}

export class PeerAuthProtocol {
  private readonly acceptedHosts = new Set<string>();
  private readonly pendingChallenges = new Map<string, PendingHello>();
  private readonly rejectedPeers = new Set<string>();
  private readonly answeredRooms = new Map<string, string>();

  constructor(private readonly identity: IdentityService) {}

  clear(): void {
    this.acceptedHosts.clear();
    this.pendingChallenges.clear();
    this.rejectedPeers.clear();
    this.answeredRooms.clear();
  }

  invalidatePasswordChallenges(): void {
    this.pendingChallenges.clear();
  }

  handlePeerLeave(peerId: string): void {
    this.acceptedHosts.delete(peerId);
    this.answeredRooms.delete(peerId);
    this.pendingChallenges.delete(peerId);
    this.rejectedPeers.delete(peerId);
  }

  isRejectedPeer(peerId: string): boolean {
    return this.rejectedPeers.has(peerId);
  }

  answeredChallenge(peerId: string | null, roomId: string): boolean {
    return Boolean(peerId && this.answeredRooms.get(peerId) === roomId);
  }

  private isAuthoritativeHostSender(
    ctx: InboundTransportDispatchContext,
    authCtx: PeerAuthContext,
    peerId: string,
  ): boolean {
    if (ctx.isHost) return false;
    return Boolean(authCtx.actingHostPeerId && peerId === authCtx.actingHostPeerId);
  }

  private isHandshakeHostSender(
    ctx: InboundTransportDispatchContext,
    authCtx: PeerAuthContext,
    peerId: string,
  ): boolean {
    if (ctx.isHost) return false;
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
        if (authCtx.resumeRoomId && authMsg.type === 'auth.challenge' && authMsg.challenge?.roomId !== authCtx.resumeRoomId) {
          if (authCtx.actingHostPeerId === peerId) ctx.setHandshakeError('JOIN_REJECTED_ROOM_CHANGED');
          return;
        }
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
        if (channel !== 3 && (migrationMsg.type === 'session_receipt' ||
            (migrationMsg.type === 'host_handover_snapshot' && migrationMsg.transferKind === 'session-transfer'))) return;
        // A signed resignation may arrive after SCTP announced peer-left. Revalidate
        // the exact signing identity, member generation and authority in RoomDeparture.
        if (migrationMsg.type === 'member_departure' || migrationMsg.type === 'departure_ack') {
          if (channel === 3) await ctx.handleMigrationControl(peerId, migrationMsg);
          return;
        }
        if (isRejected) return;
        if (!ctx.isHost && authCtx.joinConfirmed === false && !this.acceptedHosts.has(peerId) &&
            (migrationMsg.type === 'host_checkpoint' || migrationMsg.type === 'host_claim')) return;
        if (ctx.isHost && authCtx.password && !this.isVerifiedPeer(authCtx, peerId)) {
          // A healed partition can contain another host. Restrict this path to the signed
          // owner-return exchange. Never expose state sync or guest admission through it.
          if (channel !== 3 || !(migrationMsg.type === 'host_heartbeat' ||
              migrationMsg.type === 'owner_return_hello' || migrationMsg.type === 'owner_return_challenge' ||
              migrationMsg.type === 'owner_return_proof' || migrationMsg.type === 'session_receipt' ||
              (migrationMsg.type === 'host_handover_snapshot' && migrationMsg.transferKind === 'owner-return'))) return;
        }
        if (authCtx.resumeRoomId && migrationMsg.type !== 'host_heartbeat' && migrationMsg.type !== 'host_checkpoint' &&
            !(migrationMsg.type === 'host_handover_snapshot' && migrationMsg.transferKind === 'session-transfer') &&
            !(migrationMsg.type === 'authority_lease' && migrationMsg.roomId === authCtx.resumeRoomId)) return;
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
    if (ctx.isMutationFrozen?.() && !envelope.helloReq && !envelope.helloResp &&
        !envelope.joinRejected && !envelope.membershipEnded) return;
    if (isRejected && payloadKind !== 'helloReq') return;
    if ((authCtx.resumeRoomId || (!ctx.isHost && authCtx.joinConfirmed === false && !this.acceptedHosts.has(peerId))) &&
        !envelope.helloResp && !envelope.joinRejected && !envelope.membershipEnded) return;

    const isVerified = !isRejected && this.isVerifiedPeer(authCtx, peerId);
    if (envelope.updateConfig?.passwordRotation) {
      if (channel === 3 && isVerified && (ctx.isHost || this.isAuthoritativeHostSender(ctx, authCtx, peerId))) {
        await ctx.onPasswordRotation?.(peerId, envelope.updateConfig.passwordRotation);
      }
      return;
    }
    if (envelope.sightState) {
      if (channel !== 3) return;
      if (ctx.isHost ? !isVerified : !this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
      ctx.onEnvelope(peerId, channel, envelope);
      return;
    }
    if (envelope.memberNetworkUpdate) {
      const natType = envelope.memberNetworkUpdate.natType;
      if (ctx.isHost && channel === 3 && isVerified && natType) {
        ctx.onMemberNetworkUpdate?.(peerId, natType);
      }
      return;
    }
    const syncSource: RemoteSyncSource = 'webrtc';

    // Validate ClientFrame seat ownership BEFORE ingesting into remoteSync:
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
      if (!ctx.remoteSync.ingestClientFrame(envelope.clientFrame, undefined, syncSource, peerId)) return;
      ctx.onEnvelope(peerId, channel, envelope);
      return;
    }

    if (envelope.worldFrame) {
      if (!this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
      const frameMapId = envelope.worldFrame.mapId ?? 0;
      if (frameMapId !== arenaIdToWireMapId(ctx.localArenaId)) return;
      const res = ctx.remoteSync.ingestWorldFrameChecked(envelope.worldFrame, undefined, syncSource, peerId);
      if (!res.accepted) return;
      ctx.onWorldFrame(envelope.worldFrame, res.robots, syncSource, peerId);
    } else if (envelope.matchTick) {
      if (!this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
      if (!ctx.acceptMatchTick(envelope.matchTick)) return;
      ctx.onMatchTick(envelope.matchTick, peerId);
    } else if (envelope.propOverride?.state) {
      const { arenaEpoch } = envelope.propOverride;
      if (arenaEpoch !== undefined && arenaEpoch !== ctx.arenaEpoch) return;
      if (ctx.isHost) {
        // Verified Admin prop override intent -> forwarded via onEnvelope to Host authority handler.
        if (!isVerified) return;
      } else {
        if (!this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
        ctx.mergePropState(envelope.propOverride.state);
      }
    } else if (
      envelope.fireShot ||
      envelope.hitReport ||
      envelope.restingShots ||
      envelope.playerAction ||
      envelope.refereeCmd
    ) {
      if (ctx.isHost) {
        if (!isVerified) return;
      } else {
        if (!this.isAuthoritativeHostSender(ctx, authCtx, peerId)) return;
      }
    } else if (envelope.helloReq) {
      if (!ctx.isHost) return;
      await this.handleInboundHelloReq(authCtx, peerId, envelope);
    } else if (envelope.helloResp) {
      if (!this.isHandshakeHostSender(ctx, authCtx, peerId)) return;
      const intent = authCtx.joinIntent ?? JoinIntent.AUTOMATIC;
      if (authCtx.joinConfirmed && envelope.helloResp.joinIntent && envelope.helloResp.joinIntent !== intent) return;
      const check = validateHelloResp(envelope.helloResp, intent);
      if (!check.ok) {
        ctx.setHandshakeError(check.reason ?? 'Handshake rejected', envelope.helloResp.rejectCode);
      } else {
        // Bind actingHostPeerId immediately on Ch3 BEFORE initial host_checkpoint / roomMeta arrive!
        const assignedPeerId =
          typeof envelope.helloResp.assignedPeerId === 'string' &&
          envelope.helloResp.assignedPeerId.trim().length > 0
            ? envelope.helloResp.assignedPeerId.trim()
            : undefined;
        this.acceptedHosts.add(peerId);
        ctx.onHandshakeAccepted?.(peerId, assignedPeerId);
      }
    } else if (envelope.joinRejected) {
      if (!this.isHandshakeHostSender(ctx, authCtx, peerId)) return;
      const code = envelope.joinRejected.code ?? JoinRejectCode.ROOM_LOCKED;
      const name = Object.entries(JoinRejectCode).find(([, value]) => value === code)?.[0];
      ctx.setHandshakeError(`JOIN_REJECTED_${name ?? code}`);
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
        ? mergeRoomMetaMembers(authCtx.members, metaRes.members)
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

  async handleInboundHelloReq(ctx: PeerAuthContext, peerId: string, envelope: DecodedNetEnvelope): Promise<void> {
    const req = envelope.helloReq;
    const versionCheck = validateHelloReq(req);
    if (!versionCheck.ok) {
      // The joining client receives its version guidance in HelloResp. The host stays connected.
      this.rejectHello(ctx, peerId, versionCheck.rejectCode, req?.joinIntent);
      return;
    }
    if (ctx.roomCode && req?.roomCode !== ctx.roomCode) {
      this.rejectHello(ctx, peerId, HelloRejectCode.ROOM_CODE_MISMATCH, req?.joinIntent, `Rejected peer ${peerId}: ROOM_CODE_MISMATCH`);
      return;
    }
    const existingMember = ctx.members.find((m) => m.peerId === peerId);
    if (existingMember?.isVerifiedIdentity && req?.accountId !== existingMember.publicPlayerId) return;
    if (ctx.canAuthenticate?.(req?.accountId ?? '') === false) return;
    const duplicate = this.findDuplicateLiveIdentity(ctx.members, peerId, req?.accountId);
    const replacing = Boolean(req && duplicate && targetsSession(req, duplicate) && ctx.onSessionReplaced);
    if (req && req.joinIntent !== JoinIntent.EXPLICIT && ctx.membership.isReplaced(peerId, req.accountId ?? '')) {
      ctx.sendCh3Bytes(encodeEnvelope({ membershipEnded: { code: MembershipEndCode.SESSION_REPLACED } }), peerId);
      return;
    }
    const denial = checkAdmission(ctx, peerId, req?.accountId ?? '', req?.resumeRoomId, replacing);
    if (denial !== JoinRejectCode.NONE) {
      this.rejectJoin(ctx, peerId, denial);
      return;
    }

    if (!replacing && this.hasDuplicateLiveIdentity(ctx, ctx.members, peerId, req?.accountId, false)) {
      this.rejectHello(ctx, peerId, HelloRejectCode.DUPLICATE_IDENTITY, req?.joinIntent,
        req?.resumeRoomId ? undefined : `Rejected peer ${peerId}: DUPLICATE_IDENTITY`);
      return;
    }

    const hasLocalEngine = req?.platformKind === 'desktop';
    const allowCombat = ctx.allowDirectControl || hasLocalEngine;
    const wasRejected = this.rejectedPeers.has(peerId);

    const now = Date.now();
    // A slow Ch3 round trip can outlast the 1s rejoin retry. Keep the same proof
    // valid while it is in flight instead of issuing a new nonce every second.
    const inflight = this.pendingChallenges.get(peerId);
    const useProof = Boolean(ctx.password);
    const replacesPeerId = replacing ? duplicate?.peerId : undefined;
    if (inflight && inflight.resumeRoomId === req?.resumeRoomId && inflight.accountId === req?.accountId &&
        inflight.replacesPeerId === replacesPeerId && inflight.joinIntent === req?.joinIntent &&
        inflight.previousPeerId === req?.previousPeerId &&
        useProof === isPasswordChallenge(inflight.challenge) && now - inflight.challenge.issuedAtMs <= AUTH_CHALLENGE_TTL_MS) {
      if (!useProof || inflight.passwordProof) {
        ctx.sendCh3Bytes(encodeAuthFrame({
          type: 'auth.challenge', challenge: inflight.challenge, passwordProof: inflight.passwordProof,
        }), peerId);
      }
      return;
    }
    for (const [k, pending] of this.pendingChallenges.entries()) {
      if (now - pending.challenge.issuedAtMs > AUTH_CHALLENGE_TTL_MS) {
        this.pendingChallenges.delete(k);
      }
    }
    if (!this.pendingChallenges.has(peerId) && this.pendingChallenges.size >= MAX_PENDING_AUTH_CHALLENGES) {
      const oldestKey = this.pendingChallenges.keys().next().value;
      if (oldestKey) {
        this.pendingChallenges.delete(oldestKey);
      }
    }

    // Keep the reported classification private until the claimed identity is verified.
    const raw = this.identity.createChallenge(ctx.roomId ?? 'room');
    const initial = bindSessionChallenge(raw, req!, ctx.selfPeerId, peerId);
    const challenge = useProof ? bindPasswordChallenge(initial, ctx.selfPeerId, peerId) : initial;
    const pending: PendingHello = {
      challenge,
      accountId: req?.accountId ?? '',
      resumeRoomId: req?.resumeRoomId,
      joinIntent: req?.joinIntent, previousPeerId: req?.previousPeerId, replacesPeerId,
      displayName: req?.displayName || `Peer ${peerId.slice(0, 6)}`,
      hasLocalEngine,
      natType: req?.natType,
    };
    this.pendingChallenges.set(peerId, pending);
    // Protected rooms send the positive hello and member state only after authentication.
    if (ctx.password) {
      pending.passwordProof = await ctx.password.sign(challenge, pending.accountId);
      if (this.pendingChallenges.get(peerId) !== pending) return;
    }
    if (wasRejected || ctx.password || replacing) {
      ctx.sendCh3Bytes(encodeAuthFrame({ type: 'auth.challenge', challenge, passwordProof: pending.passwordProof }), peerId);
      return;
    }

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
        helloResp: { accepted: true, serverAppVersion: APP_VERSION, rejectCode: HelloRejectCode.NONE, assignedPeerId: peerId, joinIntent: pending.joinIntent },
      }),
      peerId,
    );
    ctx.onHostPeerAccepted(peerId);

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
        /^room-(lease|authority|departure|session-transfer|session-receipt|password):/.test(msg.challenge.nonce) ||
        msg.challenge.nonce.includes(':owner-return:') || msg.challenge.nonce.includes(':acting-host:')
      ) {
        return;
      }
      if (ctx.transportKind === 'webrtc' && ctx.actingHostPeerId && peerId !== ctx.actingHostPeerId) return;
      const id = this.identity.getIdentity();
      if (!id) return;
      if (!matchesSessionChallenge(msg.challenge.nonce, expectedAttempt(ctx), peerId, ctx.selfPeerId)) {
        if (!ctx.joinConfirmed) ctx.onIncompatibleHost?.();
        return;
      }
      const bound = isPasswordChallenge(msg.challenge);
      if (ctx.password || bound || msg.passwordProof !== undefined) {
        if (!bound || !ctx.password || !matchesPasswordChallenge(msg.challenge, peerId, ctx.selfPeerId) ||
            !await ctx.password.verify(msg.passwordProof, msg.challenge, id.publicPlayerId)) {
          if (getCtx().roomOpEpoch === ctx.roomOpEpoch) ctx.onPasswordMismatch();
          return;
        }
        if (getCtx().roomOpEpoch !== ctx.roomOpEpoch) return;
      }
      const response = await this.identity.signChallenge(id, msg.challenge);
      const passwordProof = await ctx.password?.sign(msg.challenge, id.publicPlayerId, response);
      const freshCtx = getCtx();
      if (freshCtx.isHost || freshCtx.password !== ctx.password || freshCtx.roomOpEpoch !== ctx.roomOpEpoch ||
          !matchesSessionChallenge(msg.challenge.nonce, expectedAttempt(freshCtx), peerId, freshCtx.selfPeerId) ||
          this.identity.getIdentity()?.publicKeyB64 !== id.publicKeyB64 ||
          (freshCtx.actingHostPeerId && freshCtx.actingHostPeerId !== peerId)) return;
      this.answeredRooms.set(peerId, msg.challenge.roomId);
      freshCtx.sendCh3Bytes(encodeAuthFrame({ type: 'auth.response', response, passwordProof }), peerId);
      return;
    }

    if (msg.type === 'auth.response' && ctx.isHost) {
      const pending = this.pendingChallenges.get(peerId);
      if (!pending || msg.response?.nonce !== pending.challenge.nonce) return;
      const expected = pending.challenge;

      if (Date.now() - expected.issuedAtMs > AUTH_CHALLENGE_TTL_MS) {
        this.pendingChallenges.delete(peerId);
        this.rejectedPeers.add(peerId);
        const freshCtx = getCtx();
        freshCtx.updateMembersAndError({
          members: freshCtx.members.filter((m) => m.peerId !== peerId),
          lastError: `Rejected peer ${peerId}: identity challenge expired`,
        });
        return;
      }

      const verification = await this.identity.verifyChallengeSignatureDetailed(msg.response, expected.nonce);
      const proofValid = !ctx.password || (verification.valid && isPasswordChallenge(expected) &&
        await ctx.password.verify(msg.passwordProof, expected, pending.accountId, msg.response));
      const freshCtx = getCtx();
      if (!freshCtx.isHost || freshCtx.roomOpEpoch !== ctx.roomOpEpoch || this.pendingChallenges.get(peerId) !== pending) return;
      this.pendingChallenges.delete(peerId);
      if (!verification.valid || (pending.accountId && pending.accountId !== msg.response.proof.publicPlayerId)) {
        this.rejectedPeers.add(peerId);
        freshCtx.updateMembersAndError({
          members: freshCtx.members.filter((m) => m.peerId !== peerId),
          lastError: `Rejected peer ${peerId}: identity signature verification failed (${verification.reason ?? 'UNKNOWN'})`,
        });
        return;
      }
      if (!proofValid) {
        this.rejectJoin(freshCtx, peerId, JoinRejectCode.WRONG_PASSWORD);
        return;
      }

      const verifiedPublicId = msg.response.proof.publicPlayerId;
      if (freshCtx.canAuthenticate?.(verifiedPublicId) === false) return;
      const duplicate = this.findDuplicateLiveIdentity(freshCtx.members, peerId, verifiedPublicId);
      const replacing = duplicate && pending.replacesPeerId === duplicate.peerId && targetsSession(pending, duplicate);
      const denial = checkAdmission(freshCtx, peerId, verifiedPublicId, pending.resumeRoomId, replacing);
      if (denial !== JoinRejectCode.NONE) {
        this.rejectJoin(freshCtx, peerId, denial);
        return;
      }
      if (replacing && duplicate && freshCtx.onSessionReplaced) {
        if (!freshCtx.allowDirectControl && !pending.hasLocalEngine && duplicate.role === 0 && duplicate.robotId > 0) {
          this.rejectJoin(freshCtx, peerId, JoinRejectCode.ROOM_LOCKED);
          return;
        }
        const replacement: RoomMemberView = {
          ...duplicate, peerId, hasLocalEngine: pending.hasLocalEngine, natType: pending.natType,
          displayName: msg.response.proof.displayName || duplicate.displayName,
          connectionPath: 'connecting', rttMs: -1,
        };
        if (!freshCtx.onSessionReplaced(duplicate, replacement, pending.joinIntent!)) return;
        this.pendingChallenges.delete(duplicate.peerId);
        this.rejectedPeers.add(duplicate.peerId);
        this.rejectedPeers.delete(peerId);
        return;
      }
      if (this.hasDuplicateLiveIdentity(freshCtx, freshCtx.members, peerId, verifiedPublicId, true)) {
        this.rejectHello(freshCtx, peerId, HelloRejectCode.DUPLICATE_IDENTITY, pending.joinIntent,
          pending.resumeRoomId ? undefined : `Rejected peer ${peerId}: DUPLICATE_IDENTITY`);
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
      const restoreAdmin = postEvictCtx.membership.admit(verifiedPublicId, Boolean(pending.resumeRoomId));
      if (pending.joinIntent === JoinIntent.EXPLICIT) postEvictCtx.membership.reclaim(peerId);

      const wasRejected = this.rejectedPeers.delete(peerId);
      const hasMember = postEvictCtx.members.some((m) => m.peerId === peerId);
      const verifiedDisplayName = msg.response.proof.displayName || pending.displayName;
      const hasLocalEngine = pending.hasLocalEngine;
      const allowCombat = postEvictCtx.allowDirectControl || hasLocalEngine;

      const updatedMembers: RoomMemberView[] = hasMember
        ? postEvictCtx.members.map((m) =>
            m.peerId === peerId
              ? {
                  ...m,
                  publicPlayerId: verifiedPublicId,
                  hasLocalEngine,
                  role: allowCombat ? m.role : 1,
                  robotId: allowCombat ? m.robotId : 0,
                  isAdmin: m.isAdmin || restoreAdmin,
                  displayName: msg.response.proof.displayName || m.displayName,
                  isVerifiedIdentity: true,
                  natType: pending.natType ?? m.natType,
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
              isAdmin: restoreAdmin,
              isOnline: true,
              isVerifiedIdentity: true,
              natType: pending.natType,
              connectionPath: 'connecting' as PeerConnectionPath,
              rttMs: -1,
              hasLocalEngine,
            },
          ];

      postEvictCtx.updateMembersAndError({ members: updatedMembers });
      if (wasRejected || postEvictCtx.password || pending.replacesPeerId) {
        postEvictCtx.sendCh3Bytes(
          encodeEnvelope({
            helloResp: { accepted: true, serverAppVersion: APP_VERSION, rejectCode: HelloRejectCode.NONE, assignedPeerId: peerId, joinIntent: pending.joinIntent },
          }),
          peerId,
        );
        postEvictCtx.onHostPeerAccepted(peerId);
      }
      postEvictCtx.onHostPeerVerified(peerId);
    }
  }

  private rejectHello(ctx: PeerAuthContext, peerId: string, rejectCode: number, joinIntent?: JoinIntentValue, lastError?: string): void {
    this.rejectedPeers.add(peerId);
    this.pendingChallenges.delete(peerId);
    ctx.sendCh3Bytes(
      encodeEnvelope({ helloResp: { accepted: false, serverAppVersion: APP_VERSION, rejectCode, joinIntent, assignedPeerId: '' } }),
      peerId,
    );
    ctx.updateMembersAndError({ members: ctx.members.filter((m) => m.peerId !== peerId), ...(lastError && { lastError }) });
  }

  private rejectJoin(ctx: PeerAuthContext, peerId: string, code: number): void {
    this.rejectedPeers.add(peerId);
    this.pendingChallenges.delete(peerId);
    ctx.sendCh3Bytes(encodeEnvelope({ joinRejected: { code } }), peerId);
    ctx.updateMembersAndError({ members: ctx.members.filter((m) => m.peerId !== peerId) });
  }
}

function mergeRoomMetaMembers(
  existing: readonly RoomMemberView[],
  incoming: readonly InboundRoomMetaMember[],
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
        : (prev?.robotId === m.robotId && prev.profileId) || defaultSeatProfile(m.robotId);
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
      connectionPath: prev.connectionPath,
      rttMs: prev.rttMs >= 0 ? prev.rttMs : m.rttMs,
      isOriginalOwner: prev.isOriginalOwner ?? m.isOriginalOwner,
      isActingHost: m.isActingHost,
    };
  });
}
