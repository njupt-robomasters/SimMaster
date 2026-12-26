import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOBBY_RULES,
  type DataChannelIndex,
  type HostMigrationEvent,
  type LobbyRules,
  type PeerConnectionPath,
  type RoomDirectoryEntry,
  type RoomMemberView,
} from '@/contracts';
import {
  IdentityService,
  type LocalIdentityRecord,
  type StorageLike,
} from '@/identity/IdentityService';
import {
  APP_VERSION,
  FieldDevice,
  FieldOperation,
  HelloRejectCode,
  MAX_ENVELOPE_BYTES,
  MAX_JOINT_ANGLES,
  MAX_PACKED_ROBOTS,
  PACKED_ROBOT_POSE_BYTES,
  ProtoCodecError,
  ProtoVersionMismatchError,
  decodeEnvelope,
  decodePackedRobotPose,
  decodePackedRobotPoseList,
  encodeEnvelope,
  encodePackedRobotPose,
  encodePackedRobotPoseList,
  validateHelloReq,
  validateHelloResp,
  type MatchTickMsg,
  type PropPoseStateMsg,
  type RobotParametersStateMsg,
} from '../ProtoCodec';
import {
  MAX_REMOTE_EXTRAPOLATION_MS,
  RemoteRobotSyncAdapter,
  type NormalizedRemoteRobotPose,
} from '../RemoteRobotSyncAdapter';
import {
  HostMigrationController,
  electNextHost,
  encodeMigrationFrame,
  tryDecodeMigrationFrame,
  type AuthoritativeRoomCheckpoint,
  type ControlRemainderSnapshot,
  type HostClaimMessage,
  type MigrationControlMessage,
} from '../HostMigrationController';
import { LocalEngineClient, type EngineWebSocketLike } from '../LocalEngineClient';
import { decodeLanChannelFrame, encodeLanChannelFrame } from '../LanWsClient';
import {
  UnifiedMultiplayerManager,
  mergeRoomDirectories,
} from '../UnifiedMultiplayerManager';
import {
  classifyCandidatePair,
  diagnoseMemberConnectionPath,
  formatMemberPathBadge,
  inspectPeerConnectionPath,
} from '../WebRtcPathDiagnosis';
import { utf8ToBytes } from '@/identity/cryptoPrimitives';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

interface AdvMeshNode {
  peerId: string;
  identityService: IdentityService;
  identity: LocalIdentityRecord;
  hasLocalEngine: boolean;
  controller: HostMigrationController;
  events: HostMigrationEvent[];
  iceRestarts: string[][];
  matchTick: MatchTickMsg | null;
  controlRemainder: ControlRemainderSnapshot;
  lobbyRules: LobbyRules;
  robotParameters: RobotParametersStateMsg | null;
  propState: PropPoseStateMsg[];
  members: RoomMemberView[];
  outboundFrames: Array<{ channel: DataChannelIndex; targetPeerId?: string; msg: MigrationControlMessage }>;
}

/**
 * Adversarial programmable mesh simulator supporting:
 * - Arbitrary directed / symmetric links (asymmetric NAT partitions, one-way links)
 * - Silent peer blackholing vs clean disconnect
 * - Frame interception & injection (impostor / MITM / fuzz injection)
 * - Virtual deterministic clock
 */
class AdversarialMeshNetwork {
  nowMs = 1_765_000_000_000;
  readonly nodes = new Map<string, AdvMeshNode>();
  private readonly links = new Map<string, Map<string, number>>();
  private readonly blackholed = new Set<string>();
  private readonly pendingAsync: Array<Promise<void>> = [];

  setLink(a: string, b: string, rttMs: number): void {
    this.setDirectedLink(a, b, rttMs);
    this.setDirectedLink(b, a, rttMs);
  }

  setDirectedLink(from: string, to: string, rttMs: number): void {
    if (!this.links.has(from)) this.links.set(from, new Map());
    this.links.get(from)!.set(to, rttMs);
  }

  removeLink(a: string, b: string): void {
    this.links.get(a)?.delete(b);
    this.links.get(b)?.delete(a);
  }

  blackholePeer(peerId: string): void {
    this.blackholed.add(peerId);
  }

  unblackholePeer(peerId: string): void {
    this.blackholed.delete(peerId);
  }

  getDirectReachable(peerId: string): Record<string, number> {
    const out: Record<string, number> = {};
    const adj = this.links.get(peerId);
    if (!adj) return out;
    for (const [otherId, rtt] of adj.entries()) {
      if (this.nodes.has(otherId)) {
        out[otherId] = rtt;
      }
    }
    return out;
  }

  async addNode(params: {
    peerId: string;
    displayName: string;
    hasLocalEngine?: boolean;
    existingIdentityService?: IdentityService;
    existingIdentity?: LocalIdentityRecord;
    lobbyRules?: Partial<LobbyRules>;
  }): Promise<AdvMeshNode> {
    const identityService =
      params.existingIdentityService ?? new IdentityService({ storage: new MemoryStorage() });
    const identity =
      params.existingIdentity ?? (await identityService.createIdentity(params.displayName));

    const node: AdvMeshNode = {
      peerId: params.peerId,
      identityService,
      identity,
      hasLocalEngine: params.hasLocalEngine ?? false,
      controller: null as unknown as HostMigrationController,
      events: [],
      iceRestarts: [],
      matchTick: null,
      controlRemainder: { red: 0, blue: 0 },
      lobbyRules: { ...DEFAULT_LOBBY_RULES, ...params.lobbyRules },
      robotParameters: null,
      propState: [],
      members: [],
      outboundFrames: [],
    };

    node.controller = new HostMigrationController({
      identityService,
      enableTimers: false,
      nowFn: () => this.nowMs,
      callbacks: {
        sendControlFrame: (channel: DataChannelIndex, bytes: Uint8Array, targetPeerId?: string) => {
          const decoded = tryDecodeMigrationFrame(bytes);
          if (decoded) {
            node.outboundFrames.push({ channel, targetPeerId, msg: decoded });
          }
          this.routeFrame(params.peerId, bytes, targetPeerId);
        },
        getLocalIdentity: () => node.identity,
        getDirectReachablePeers: () => this.getDirectReachable(params.peerId),
        getLocalHasEngine: () => node.hasLocalEngine,
        captureCheckpointState: () => ({
          matchTick: node.matchTick,
          controlRemainder: { ...node.controlRemainder },
          roomMeta: null,
          lobbyRules: { ...node.lobbyRules },
          robotParameters: node.robotParameters ? { ...node.robotParameters } : null,
          propState: node.propState.map((p) => ({ ...p })),
          robotStates: [],
          members: node.members.map((m) => ({ ...m })),
        }),
        applyCheckpointState: (cp: AuthoritativeRoomCheckpoint) => {
          node.matchTick = cp.matchTick
            ? (JSON.parse(JSON.stringify(cp.matchTick)) as MatchTickMsg)
            : null;
          node.controlRemainder = { ...cp.controlRemainder };
          node.lobbyRules = { ...cp.lobbyRules };
          node.robotParameters = cp.robotParameters ? { ...cp.robotParameters } : null;
          node.propState = cp.propState.map((p) => ({ ...p }));
          node.members = cp.members.map((m) => ({ ...m }));
        },
        onMigrationEvent: (ev) => {
          node.events.push(ev);
        },
        onRequestIceRestart: (unreachable) => {
          node.iceRestarts.push([...unreachable]);
        },
      },
    });

    this.nodes.set(params.peerId, node);
    return node;
  }

  broadcastAllGossip(): void {
    for (const node of this.nodes.values()) {
      node.controller.broadcastReachabilityGossip();
    }
  }

  async flush(): Promise<void> {
    while (this.pendingAsync.length > 0) {
      const batch = this.pendingAsync.splice(0, this.pendingAsync.length);
      await Promise.all(batch);
    }
  }

  disconnectPeer(peerId: string): void {
    const node = this.nodes.get(peerId);
    if (!node) return;
    node.controller.stop();
    this.nodes.delete(peerId);

    const neighbors = Array.from(this.links.get(peerId)?.keys() ?? []);
    this.links.delete(peerId);
    for (const otherId of neighbors) {
      this.links.get(otherId)?.delete(peerId);
      const other = this.nodes.get(otherId);
      if (other) {
        other.controller.handlePeerLeave(peerId);
      }
    }
  }

  getActingHosts(): AdvMeshNode[] {
    return Array.from(this.nodes.values()).filter((n) => n.controller.isLocalActingHost());
  }

  private routeFrame(fromPeerId: string, bytes: Uint8Array, targetPeerId?: string): void {
    if (this.blackholed.has(fromPeerId)) return;
    const msg = tryDecodeMigrationFrame(bytes);
    if (!msg) return;
    const adj = this.links.get(fromPeerId);
    if (!adj) return;

    const recipients = targetPeerId
      ? adj.has(targetPeerId)
        ? [targetPeerId]
        : []
      : Array.from(adj.keys());

    for (const destId of recipients) {
      if (this.blackholed.has(destId)) continue;
      const destNode = this.nodes.get(destId);
      if (!destNode) continue;
      const p = Promise.resolve().then(() => destNode.controller.handleControlMessage(fromPeerId, msg));
      this.pendingAsync.push(p);
    }
  }
}

function makeMemberView(
  node: AdvMeshNode,
  isOriginalOwner: boolean,
  isActingHost: boolean,
  path: PeerConnectionPath = isActingHost ? 'local-host' : 'lan-direct',
  rttMs = isActingHost ? 0 : 12
): RoomMemberView {
  return {
    peerId: node.peerId,
    publicPlayerId: node.identity.publicPlayerId,
    displayName: node.identity.displayName,
    role: 0,
    robotId: 3,
    profileId: 'wheel_leg',
    isReady: true,
    isOwner: isActingHost,
    isOriginalOwner,
    isActingHost,
    isAdmin: isOriginalOwner || isActingHost,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: path,
    rttMs,
    hasLocalEngine: node.hasLocalEngine,
  };
}

// ============================================================================
// 1. 6-Peer Full-Mesh Host Migration, Zero Split-Brain & Cryptographic Return
// ============================================================================

describe('Adversarial Suite 1: 6-Peer Full-Mesh Host Migration, Zero Split-Brain & Owner Return Security', () => {
  it('1.1: 6-peer full-mesh host abrupt drop -> deterministically elects unique 100%-reachable host with zero split-brain, then survives cascading 2nd host drop', async () => {
    const mesh = new AdversarialMeshNetwork();
    const origIdService = new IdentityService({ storage: new MemoryStorage() });
    const origIdentity = await origIdService.createIdentity('HostAlpha');

    const hostA = await mesh.addNode({
      peerId: 'peer-A',
      displayName: origIdentity.displayName,
      existingIdentityService: origIdService,
      existingIdentity: origIdentity,
    });
    const peerB = await mesh.addNode({ peerId: 'peer-B', displayName: 'Bravo' });
    const peerC = await mesh.addNode({ peerId: 'peer-C', displayName: 'Charlie' });
    const peerD = await mesh.addNode({ peerId: 'peer-D', displayName: 'Delta' });
    const peerE = await mesh.addNode({ peerId: 'peer-E', displayName: 'Echo' });
    const peerF = await mesh.addNode({ peerId: 'peer-F', displayName: 'Foxtrot' });

    const all6 = [hostA, peerB, peerC, peerD, peerE, peerF];
    const remaining5 = [peerB, peerC, peerD, peerE, peerF];

    // Connect Host A to all 5 members
    for (const p of remaining5) {
      mesh.setLink(hostA.peerId, p.peerId, 8);
    }
    // Full 5-clique among {B, C, D, E, F}, crafted so Delta (peer-D) has strictly lowest max RTT (14ms)
    // and Echo (peer-E) has second-lowest max RTT (22ms) once Delta is removed!
    for (const p of [peerB, peerC, peerE, peerF]) {
      mesh.setLink(peerD.peerId, p.peerId, 14);
    }
    for (const p of [peerB, peerC, peerF]) {
      mesh.setLink(peerE.peerId, p.peerId, 22);
    }
    mesh.setLink('peer-B', 'peer-C', 38);
    mesh.setLink('peer-B', 'peer-F', 44);
    mesh.setLink('peer-C', 'peer-F', 48);

    hostA.members = all6.map((n, idx) => makeMemberView(n, idx === 0, idx === 0));
    hostA.matchTick = {
      stage: 4,
      phaseRemainingSeconds: 145.5,
      redGold: 720,
      blueGold: 640,
      redBaseHp: 4600,
      blueBaseHp: 3750,
      redScore: 22,
      blueScore: 17,
      sequence: 601,
      red: { control: 140, damage: 3200, controlRemainder: 0.6875 },
      blue: { control: 118, damage: 2700, controlRemainder: 0.4375 },
    };
    hostA.controlRemainder = { red: 0.6875, blue: 0.4375 };
    hostA.robotParameters = {
      directControlMoveSpeedMps: 4.4,
      projectileMuzzleSpeedMps: 27.5,
      superCapEnabled: true,
    };

    hostA.controller.startAsOriginalHost({
      roomId: 'room_6mesh',
      roomCode: '600001',
      selfPeerId: hostA.peerId,
      selfPublicId: origIdentity.publicPlayerId,
    });
    for (const p of remaining5) {
      p.controller.startAsMember({
        roomId: 'room_6mesh',
        roomCode: '600001',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: origIdentity.publicPlayerId,
        actingHostPeerId: hostA.peerId,
        actingHostPublicId: origIdentity.publicPlayerId,
        authorityEpoch: 1,
      });
    }

    hostA.controller.broadcastHostHeartbeat();
    hostA.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    // Host A abruptly disconnects!
    mesh.disconnectPeer('peer-A');
    await mesh.flush();

    // Assert ZERO dual-host split-brain: strictly ONE acting host (`peer-D`) at epoch 2!
    const actingAfterDrop1 = mesh.getActingHosts();
    expect(actingAfterDrop1.map((n) => n.peerId)).toEqual(['peer-D']);

    for (const n of remaining5) {
      const snap = n.controller.getSnapshot();
      expect(snap.actingHostPeerId).toBe('peer-D');
      expect(snap.actingHostPublicId).toBe(peerD.identity.publicPlayerId);
      expect(snap.originalHostPublicId).toBe(origIdentity.publicPlayerId);
      expect(snap.authorityEpoch).toBe(2);
      expect(snap.status).toBe('migrated');
      expect(snap.unreachablePeerIds).toEqual([]);
      expect(n.matchTick?.sequence).toBe(601);
      expect(n.controlRemainder.red).toBeCloseTo(0.6875, 6);
      expect(n.robotParameters?.projectileMuzzleSpeedMps).toBe(27.5);
    }

    // Mutate state under acting host Delta, then abruptly drop Delta too (cascading failover)!
    peerD.matchTick = {
      ...peerD.matchTick!,
      redScore: 29,
      sequence: 750,
      red: { control: 175, controlRemainder: 0.9375 },
    };
    peerD.controlRemainder = { red: 0.9375, blue: 0.4375 };
    peerD.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    mesh.disconnectPeer('peer-D');
    await mesh.flush();

    const remaining4 = [peerB, peerC, peerE, peerF];
    const actingAfterDrop2 = mesh.getActingHosts();
    expect(actingAfterDrop2.map((n) => n.peerId)).toEqual(['peer-E']);

    for (const n of remaining4) {
      const snap = n.controller.getSnapshot();
      expect(snap.actingHostPeerId).toBe('peer-E');
      expect(snap.authorityEpoch).toBe(3);
      expect(snap.status).toBe('migrated');
      expect(snap.originalHostPublicId).toBe(origIdentity.publicPlayerId);
      expect(n.matchTick?.sequence).toBe(750);
      expect(n.matchTick?.redScore).toBe(29);
      expect(n.controlRemainder.red).toBeCloseTo(0.9375, 6);
    }
  });

  it('1.2: 6-peer room where ONLY one peer has 100% reachability despite higher RTT -> picks the unique 100%-reachable peer, never a partial-reachability peer', async () => {
    const mesh = new AdversarialMeshNetwork();
    const hostA = await mesh.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const peerB = await mesh.addNode({ peerId: 'peer-B', displayName: 'PeerB' });
    const peerC = await mesh.addNode({ peerId: 'peer-C', displayName: 'PeerC' });
    const peerD = await mesh.addNode({ peerId: 'peer-D', displayName: 'PeerD' });
    const peerE = await mesh.addNode({ peerId: 'peer-E', displayName: 'PeerE' });
    const peerF = await mesh.addNode({ peerId: 'peer-F', displayName: 'PeerF' });
    const remaining5 = [peerB, peerC, peerD, peerE, peerF];

    // Host A sees all 5 with ultra-low RTT to B (2ms) and higher RTT to F (50ms)
    mesh.setLink('peer-A', 'peer-B', 2);
    mesh.setLink('peer-A', 'peer-C', 5);
    mesh.setLink('peer-A', 'peer-D', 8);
    mesh.setLink('peer-A', 'peer-E', 10);
    mesh.setLink('peer-A', 'peer-F', 50);

    // Peer F is the ONLY peer with 100% reachability to {B, C, D, E} (even with 35ms links).
    // B, C, D, E have fast links among {B, C, D}, but NONE of B/C/D can reach E!
    for (const p of [peerB, peerC, peerD, peerE]) {
      mesh.setLink('peer-F', p.peerId, 35);
    }
    mesh.setLink('peer-B', 'peer-C', 3);
    mesh.setLink('peer-B', 'peer-D', 4);
    mesh.setLink('peer-C', 'peer-D', 5);

    hostA.members = [hostA, ...remaining5].map((n, i) => makeMemberView(n, i === 0, i === 0));
    hostA.controller.startAsOriginalHost({
      roomId: 'room_unique_full',
      roomCode: '600002',
      selfPeerId: 'peer-A',
      selfPublicId: hostA.identity.publicPlayerId,
    });
    for (const p of remaining5) {
      p.controller.startAsMember({
        roomId: 'room_unique_full',
        roomCode: '600002',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: hostA.identity.publicPlayerId,
        actingHostPeerId: 'peer-A',
        actingHostPublicId: hostA.identity.publicPlayerId,
        authorityEpoch: 1,
      });
    }

    hostA.controller.broadcastHostHeartbeat();
    hostA.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    mesh.disconnectPeer('peer-A');
    await mesh.flush();

    expect(mesh.getActingHosts().map((n) => n.peerId)).toEqual(['peer-F']);
    for (const p of remaining5) {
      expect(p.controller.getSnapshot().actingHostPeerId).toBe('peer-F');
      expect(p.controller.getSnapshot().status).toBe('migrated');
      expect(p.controller.getSnapshot().unreachablePeerIds).toEqual([]);
    }
  });

  it('1.3: Partition-induced simultaneous same-epoch dual claims heal deterministically -> full-mesh beats degraded-partial-mesh, ZERO split-brain', async () => {
    const mesh = new AdversarialMeshNetwork();
    const hostA = await mesh.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const peerB = await mesh.addNode({ peerId: 'peer-B', displayName: 'FullMeshB' });
    const peerC = await mesh.addNode({ peerId: 'peer-C', displayName: 'PeerC' });
    const peerD = await mesh.addNode({ peerId: 'peer-D', displayName: 'DegradedD' });

    // Start all 4 connected to Host A
    for (const p of [peerB, peerC, peerD]) {
      mesh.setLink('peer-A', p.peerId, 10);
    }
    mesh.setLink('peer-B', 'peer-C', 15);
    // Initially D is partitioned from B & C (asymmetric split)

    hostA.members = [hostA, peerB, peerC, peerD].map((n, i) => makeMemberView(n, i === 0, i === 0));
    hostA.controller.startAsOriginalHost({
      roomId: 'room_heal',
      roomCode: '600003',
      selfPeerId: 'peer-A',
      selfPublicId: hostA.identity.publicPlayerId,
    });
    for (const p of [peerB, peerC, peerD]) {
      p.controller.startAsMember({
        roomId: 'room_heal',
        roomCode: '600003',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: hostA.identity.publicPlayerId,
        actingHostPeerId: 'peer-A',
        actingHostPublicId: hostA.identity.publicPlayerId,
        authorityEpoch: 1,
      });
    }

    hostA.controller.broadcastHostHeartbeat();
    hostA.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    // Host A drops while D is partitioned!
    // Partition {B, C} elects B (or C) with unreachable = ['peer-D'] (1 unreachable);
    // Isolated {D} elects D with unreachable = ['peer-B', 'peer-C'] (2 unreachable)!
    mesh.disconnectPeer('peer-A');
    await mesh.flush();
    // Advance watchdog in case D waited for another candidate during isolation
    mesh.nowMs += 3000;
    peerD.controller.checkWatchdog();
    mesh.nowMs += 3000;
    peerD.controller.checkWatchdog();
    await mesh.flush();

    // Now the partition HEALS: link D <-> B and D <-> C come up!
    mesh.setLink('peer-D', 'peer-B', 20);
    mesh.setLink('peer-D', 'peer-C', 22);

    // Exchange heartbeats across healed links!
    for (const n of [peerB, peerC, peerD]) {
      n.controller.broadcastHostHeartbeat();
    }
    await mesh.flush();

    // MUST converge on a SINGLE unique acting host (the 2-peer partition winner with fewer unreachable peers, NOT isolated D!)
    const acting = mesh.getActingHosts();
    expect(acting).toHaveLength(1);
    expect(acting[0].peerId).not.toBe('peer-D');

    const winnerId = acting[0].peerId;
    for (const n of [peerB, peerC, peerD]) {
      expect(n.controller.getSnapshot().actingHostPeerId).toBe(winnerId);
    }
  });

  it('1.4: Original host returns with NEW peerId in 6-peer room -> blocks ALL impostor/MITM/forged-claim/NaN-epoch/gossip-spoof attacks, then hands over atomically on valid signature', async () => {
    const mesh = new AdversarialMeshNetwork();
    const origIdService = new IdentityService({ storage: new MemoryStorage() });
    const origIdentity = await origIdService.createIdentity('RealOriginalOwner');
    const impostorIdService = new IdentityService({ storage: new MemoryStorage() });
    const impostorIdentity = await impostorIdService.createIdentity('ImpostorEve');

    const hostA1 = await mesh.addNode({
      peerId: 'peer-A-orig',
      displayName: origIdentity.displayName,
      existingIdentityService: origIdService,
      existingIdentity: origIdentity,
    });
    const peerB = await mesh.addNode({ peerId: 'peer-B', displayName: 'BackupB' });
    const peerC = await mesh.addNode({ peerId: 'peer-C', displayName: 'MemberC' });
    const peerD = await mesh.addNode({ peerId: 'peer-D', displayName: 'MemberD' });
    const peerE = await mesh.addNode({ peerId: 'peer-E', displayName: 'MemberE' });
    const peerImpostor = await mesh.addNode({
      peerId: 'peer-impostor',
      displayName: 'ImpostorEve',
      existingIdentityService: impostorIdService,
      existingIdentity: impostorIdentity,
    });

    const all = [hostA1, peerB, peerC, peerD, peerE, peerImpostor];
    const nonHost = [peerB, peerC, peerD, peerE, peerImpostor];
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const rtt = all[i].peerId === 'peer-B' || all[j].peerId === 'peer-B' ? 10 : 25;
        mesh.setLink(all[i].peerId, all[j].peerId, rtt);
      }
    }

    hostA1.members = all.map((n, i) => makeMemberView(n, i === 0, i === 0));
    hostA1.matchTick = { stage: 4, redScore: 10, blueScore: 8, sequence: 100 };

    hostA1.controller.startAsOriginalHost({
      roomId: 'room_sec6',
      roomCode: '600004',
      selfPeerId: hostA1.peerId,
      selfPublicId: origIdentity.publicPlayerId,
    });
    for (const p of nonHost) {
      p.controller.startAsMember({
        roomId: 'room_sec6',
        roomCode: '600004',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: origIdentity.publicPlayerId,
        actingHostPeerId: hostA1.peerId,
        actingHostPublicId: origIdentity.publicPlayerId,
        authorityEpoch: 1,
      });
    }

    hostA1.controller.broadcastHostHeartbeat();
    hostA1.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    // Host A1 drops -> BackupB deterministically wins at epoch 2!
    mesh.disconnectPeer('peer-A-orig');
    await mesh.flush();
    expect(mesh.getActingHosts().map((n) => n.peerId)).toEqual(['peer-B']);
    expect(peerB.controller.getSnapshot().authorityEpoch).toBe(2);

    // Mutate state under acting host B
    peerB.matchTick = {
      stage: 4,
      redScore: 31,
      blueScore: 24,
      sequence: 520,
      red: { control: 199, controlRemainder: 0.875 },
      blue: { control: 165, controlRemainder: 0.25 },
    };
    peerB.controlRemainder = { red: 0.875, blue: 0.25 };
    peerB.controller.broadcastCheckpoint();
    await mesh.flush();

    // --- ATTACK 1: Stale out-of-order checkpoint MUST NOT roll back peerC ---
    await peerC.controller.handleControlMessage('peer-B', {
      type: 'host_checkpoint',
      checkpoint: {
        ...peerB.controller.getLatestCheckpoint()!,
        seq: 1, // Stale seq!
        matchTick: { stage: 4, redScore: 0, blueScore: 0, sequence: 1 },
      },
    });
    expect(peerC.matchTick?.redScore).toBe(31);

    // --- ATTACK 2: NaN / Infinity / negative authorityEpoch frames MUST be rejected ---
    for (const badEpoch of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 2.5]) {
      await peerB.controller.handleControlMessage('peer-impostor', {
        type: 'host_heartbeat',
        hostPeerId: 'peer-impostor',
        hostPublicId: impostorIdentity.publicPlayerId,
        originalHostPublicId: origIdentity.publicPlayerId,
        authorityEpoch: badEpoch,
        seq: 999,
        status: 'normal',
        sentAtMs: mesh.nowMs,
      });
      await peerC.controller.handleControlMessage('peer-impostor', {
        type: 'host_claim',
        claimedByPeerId: 'peer-impostor',
        claimedByPublicId: impostorIdentity.publicPlayerId,
        originalHostPublicId: origIdentity.publicPlayerId,
        authorityEpoch: badEpoch,
        status: 'normal',
        unreachablePeerIds: [],
        checkpoint: peerB.controller.getLatestCheckpoint()!,
        reason: 'poison',
        sentAtMs: mesh.nowMs,
      });
    }
    expect(peerB.controller.isLocalActingHost()).toBe(true);
    expect(peerB.controller.getSnapshot().authorityEpoch).toBe(2);
    expect(peerC.controller.getSnapshot().actingHostPeerId).toBe('peer-B');
    expect(peerC.controller.getSnapshot().authorityEpoch).toBe(2);

    // --- ATTACK 3: Gossip matrix spoofing (impostor pretends to be peer-B with empty links) ---
    await peerC.controller.handleControlMessage('peer-impostor', {
      type: 'mesh_reachability',
      peerId: 'peer-B', // Spoofed peerId != fromPeerId!
      publicPlayerId: peerB.identity.publicPlayerId,
      hasLocalEngine: false,
      reachablePeers: {},
      lastWorldSeq: 999,
      authorityEpoch: 2,
      sentAtMs: mesh.nowMs,
    });
    // Still unaffected; peerB remains acting host
    expect(peerC.controller.getSnapshot().actingHostPeerId).toBe('peer-B');

    // --- ATTACK 4: Impostor skips challenge & blasts forged host_claim claiming originalHostPublicId ---
    const forgedClaim: HostClaimMessage = {
      type: 'host_claim',
      claimedByPeerId: 'peer-impostor',
      claimedByPublicId: origIdentity.publicPlayerId,
      originalHostPublicId: origIdentity.publicPlayerId,
      authorityEpoch: 3,
      status: 'normal',
      unreachablePeerIds: [],
      checkpoint: peerB.controller.getLatestCheckpoint()!,
      reason: 'forged takeover',
      sentAtMs: mesh.nowMs,
    };
    await peerB.controller.handleControlMessage('peer-impostor', forgedClaim);
    await peerC.controller.handleControlMessage('peer-impostor', forgedClaim);
    await peerD.controller.handleControlMessage('peer-impostor', forgedClaim);
    expect(peerB.controller.isLocalActingHost()).toBe(true);
    expect(peerB.controller.getSnapshot().authorityEpoch).toBe(2);
    expect(peerC.controller.getSnapshot().actingHostPeerId).toBe('peer-B');
    expect(peerD.controller.getSnapshot().actingHostPeerId).toBe('peer-B');

    // --- ATTACK 5: Impostor requests owner_return_challenge, signs with impostor key / wrong pubkey / expired TTL ---
    peerB.outboundFrames.length = 0;
    await peerB.controller.handleControlMessage('peer-impostor', {
      type: 'owner_return_hello',
      peerId: 'peer-impostor',
      publicPlayerId: origIdentity.publicPlayerId,
      displayName: 'FakeOwner',
      requestedAtMs: mesh.nowMs,
    });
    const issuedChallenge = peerB.outboundFrames.find(
      (f) => f.msg.type === 'owner_return_challenge' && f.targetPeerId === 'peer-impostor'
    )?.msg;
    expect(issuedChallenge?.type).toBe('owner_return_challenge');
    if (issuedChallenge?.type !== 'owner_return_challenge') throw new Error('expected challenge');

    // Impostor signs with own key while spoofing publicPlayerId
    const impostorSigned = await impostorIdService.signChallenge(
      impostorIdentity,
      issuedChallenge.challenge
    );
    await peerB.controller.handleControlMessage('peer-impostor', {
      type: 'owner_return_proof',
      response: {
        ...impostorSigned,
        proof: { ...impostorSigned.proof, publicPlayerId: origIdentity.publicPlayerId },
      },
      authorityEpoch: 2,
    });
    expect(peerB.controller.isLocalActingHost()).toBe(true);
    expect(peerB.controller.getSnapshot().authorityEpoch).toBe(2);

    // --- ATTACK 6: MITM Signing Oracle Relay against returning real original owner A2 ---
    const hostA2 = await mesh.addNode({
      peerId: 'peer-A-reconnected',
      displayName: origIdentity.displayName,
      existingIdentityService: origIdService,
      existingIdentity: origIdentity,
    });
    for (const p of nonHost) {
      mesh.setLink(hostA2.peerId, p.peerId, 11);
    }
    hostA2.controller.startAsMember({
      roomId: 'room_sec6',
      roomCode: '600004',
      selfPeerId: hostA2.peerId,
      selfPublicId: origIdentity.publicPlayerId,
      originalHostPublicId: origIdentity.publicPlayerId,
      actingHostPeerId: 'peer-B',
      actingHostPublicId: peerB.identity.publicPlayerId,
      authorityEpoch: 2,
    });

    // Impostor obtains a fresh challenge from B (bound to 'peer-impostor') and relays it to A2!
    peerB.outboundFrames.length = 0;
    await peerB.controller.handleControlMessage('peer-impostor', {
      type: 'owner_return_hello',
      peerId: 'peer-impostor',
      publicPlayerId: origIdentity.publicPlayerId,
      displayName: 'Impostor',
      requestedAtMs: mesh.nowMs,
    });
    const mitmChallenge = peerB.outboundFrames.find(
      (f) => f.msg.type === 'owner_return_challenge' && f.targetPeerId === 'peer-impostor'
    )?.msg;
    expect(mitmChallenge?.type).toBe('owner_return_challenge');
    if (mitmChallenge?.type !== 'owner_return_challenge') throw new Error('expected mitm challenge');

    hostA2.outboundFrames.length = 0;
    await hostA2.controller.handleControlMessage('peer-impostor', mitmChallenge);
    // Even if impostor somehow sent it claiming to be peer-B, nonce is bound to 'peer-impostor' != 'peer-A-reconnected'
    await hostA2.controller.handleControlMessage('peer-B', mitmChallenge);
    // A2 MUST NOT have signed either relayed challenge!
    expect(hostA2.outboundFrames.some((f) => f.msg.type === 'owner_return_proof')).toBe(false);
    expect(peerB.controller.isLocalActingHost()).toBe(true);

    // --- LEGITIMATE RETURN: Acting host B notices real returning owner A2 -> cryptographic handover! ---
    peerB.controller.handlePeerJoin('peer-A-reconnected');
    await mesh.flush();

    expect(mesh.getActingHosts().map((n) => n.peerId)).toEqual(['peer-A-reconnected']);
    for (const n of [hostA2, peerB, peerC, peerD, peerE, peerImpostor]) {
      const snap = n.controller.getSnapshot();
      expect(snap.actingHostPeerId).toBe('peer-A-reconnected');
      expect(snap.actingHostPublicId).toBe(origIdentity.publicPlayerId);
      expect(snap.originalHostPeerId).toBe('peer-A-reconnected');
      expect(snap.authorityEpoch).toBe(3);
      expect(snap.status).toBe('normal');
      expect(n.matchTick?.redScore).toBe(31);
      expect(n.matchTick?.sequence).toBe(520);
      expect(n.controlRemainder.red).toBeCloseTo(0.875, 6);
    }
  });
});

// ============================================================================
// 2. Asymmetric NAT Partition (Partial Connectivity), ICE Restart & Recovery
// ============================================================================

describe('Adversarial Suite 2: Asymmetric NAT Partition Degradation, ICE Restart & Recovery', () => {
  it('2.1: 6-peer asymmetric NAT partition + one-way link -> strictly rejects one-way link, elects max-coverage node, triggers ICE restart & degraded-partial-mesh, then recovers cleanly when link heals', async () => {
    // Pure algorithm verification with asymmetric one-way link (C claims F, F does NOT claim C):
    const pureRes = electNextHost({
      candidates: [
        { peerId: 'peer-B', publicPlayerId: 'sm1_2000', hasLocalEngine: false, reachablePeers: { 'peer-C': 12, 'peer-D': 14, 'peer-E': 16 } },
        { peerId: 'peer-C', publicPlayerId: 'sm1_1000', hasLocalEngine: false, reachablePeers: { 'peer-B': 12, 'peer-D': 15, 'peer-F': 10 } }, // one-way to F!
        { peerId: 'peer-D', publicPlayerId: 'sm1_3000', hasLocalEngine: false, reachablePeers: { 'peer-B': 14, 'peer-C': 15 } },
        { peerId: 'peer-E', publicPlayerId: 'sm1_4000', hasLocalEngine: false, reachablePeers: { 'peer-B': 16, 'peer-F': 20 } },
        { peerId: 'peer-F', publicPlayerId: 'sm1_5000', hasLocalEngine: false, reachablePeers: { 'peer-E': 20 } }, // does NOT see C!
      ],
    });
    // C only has bidirectional coverage of {C, B, D} = 3; B has {B, C, D, E} = 4!
    expect(pureRes.winner?.peerId).toBe('peer-B');
    expect(pureRes.winner?.coveredCount).toBe(4);
    expect(pureRes.winner?.isFullMesh).toBe(false);
    expect(pureRes.status).toBe('degraded-partial-mesh');
    expect(pureRes.unreachablePeerIds).toEqual(['peer-F']);

    // Full multi-node simulation of this exact asymmetric NAT partition
    const mesh = new AdversarialMeshNetwork();
    const hostA = await mesh.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const peerB = await mesh.addNode({ peerId: 'peer-B', displayName: 'NodeB' });
    const peerC = await mesh.addNode({ peerId: 'peer-C', displayName: 'NodeC' });
    const peerD = await mesh.addNode({ peerId: 'peer-D', displayName: 'NodeD' });
    const peerE = await mesh.addNode({ peerId: 'peer-E', displayName: 'NodeE' });
    const peerF = await mesh.addNode({ peerId: 'peer-F', displayName: 'NatSymmetricF' });
    const remaining5 = [peerB, peerC, peerD, peerE, peerF];

    for (const p of remaining5) mesh.setLink('peer-A', p.peerId, 10);
    mesh.setLink('peer-B', 'peer-C', 12);
    mesh.setLink('peer-B', 'peer-D', 14);
    mesh.setLink('peer-B', 'peer-E', 16);
    mesh.setLink('peer-C', 'peer-D', 15);
    mesh.setLink('peer-E', 'peer-F', 20);
    // Deliberate asymmetric one-way link: C -> F exists, F -> C does NOT exist!
    mesh.setDirectedLink('peer-C', 'peer-F', 10);

    hostA.members = [hostA, ...remaining5].map((n, i) => makeMemberView(n, i === 0, i === 0));
    hostA.controller.startAsOriginalHost({
      roomId: 'room_nat_asym',
      roomCode: '600005',
      selfPeerId: 'peer-A',
      selfPublicId: hostA.identity.publicPlayerId,
    });
    for (const p of remaining5) {
      p.controller.startAsMember({
        roomId: 'room_nat_asym',
        roomCode: '600005',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: hostA.identity.publicPlayerId,
        actingHostPeerId: 'peer-A',
        actingHostPublicId: hostA.identity.publicPlayerId,
        authorityEpoch: 1,
      });
    }

    hostA.controller.broadcastHostHeartbeat();
    hostA.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    // Host A drops -> NodeB MUST win (4/5), emit degraded-partial-mesh, and request ICE restart for peer-F!
    mesh.disconnectPeer('peer-A');
    await mesh.flush();

    expect(peerB.controller.isLocalActingHost()).toBe(true);
    expect(peerB.controller.getSnapshot().status).toBe('degraded-partial-mesh');
    expect(peerB.controller.getSnapshot().unreachablePeerIds).toEqual(['peer-F']);
    expect(peerB.iceRestarts).toEqual([['peer-F']]);
    expect(peerB.events.some((e) => e.kind === 'degraded-partial-mesh')).toBe(true);
    expect(peerB.events.some((e) => e.kind === 'ice-restart-requested')).toBe(true);

    // Watchdog ticks while acting host B stays healthy sending periodic heartbeats must never throw or deadlock
    mesh.nowMs += 1000;
    peerB.controller.broadcastHostHeartbeat();
    await mesh.flush();
    expect(() => {
      for (const n of remaining5) n.controller.checkWatchdog();
    }).not.toThrow();

    // ICE Restart / TURN recovery succeeds: peer-F connects directly to peer-B!
    mesh.setLink('peer-B', 'peer-F', 58);
    peerB.controller.handlePeerJoin('peer-F');
    await mesh.flush();

    expect(peerB.controller.isLocalActingHost()).toBe(true);
    expect(peerB.controller.getSnapshot().status).toBe('migrated');
    expect(peerB.controller.getSnapshot().unreachablePeerIds).toEqual([]);
  });

  it('2.2: Simultaneous disconnect of acting host AND expected election winner re-elects immediately without waiting for timeout', async () => {
    const mesh = new AdversarialMeshNetwork();
    const hostA = await mesh.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const peerB = await mesh.addNode({ peerId: 'peer-B', displayName: 'ExpectedWinnerB' });
    const peerC = await mesh.addNode({ peerId: 'peer-C', displayName: 'FallbackC' });
    const peerD = await mesh.addNode({ peerId: 'peer-D', displayName: 'FallbackD' });

    for (const p of [peerB, peerC, peerD]) mesh.setLink('peer-A', p.peerId, 10);
    mesh.setLink('peer-B', 'peer-C', 5);
    mesh.setLink('peer-B', 'peer-D', 6);
    mesh.setLink('peer-C', 'peer-D', 30);

    hostA.members = [hostA, peerB, peerC, peerD].map((n, i) => makeMemberView(n, i === 0, i === 0));
    hostA.controller.startAsOriginalHost({
      roomId: 'room_dbl_drop',
      roomCode: '600006',
      selfPeerId: 'peer-A',
      selfPublicId: hostA.identity.publicPlayerId,
    });
    for (const p of [peerB, peerC, peerD]) {
      p.controller.startAsMember({
        roomId: 'room_dbl_drop',
        roomCode: '600006',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: hostA.identity.publicPlayerId,
        actingHostPeerId: 'peer-A',
        actingHostPublicId: hostA.identity.publicPlayerId,
        authorityEpoch: 1,
      });
    }

    hostA.controller.broadcastHostHeartbeat();
    hostA.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    // Blackhole B so its host_claim never arrives, then disconnect A and B back-to-back without advancing clock!
    mesh.blackholePeer('peer-B');
    mesh.disconnectPeer('peer-A');
    mesh.disconnectPeer('peer-B');
    await mesh.flush();

    // C and D MUST have already converged on a unique acting host immediately (zero 2500ms stall)!
    const acting = mesh.getActingHosts();
    expect(acting).toHaveLength(1);
    expect(['peer-C', 'peer-D']).toContain(acting[0].peerId);
    expect(peerC.controller.getSnapshot().actingHostPeerId).toBe(acting[0].peerId);
    expect(peerD.controller.getSnapshot().actingHostPeerId).toBe(acting[0].peerId);
  });

  it('2.3: Completely isolated 6-peer silent host blackhole (0 inter-peer links) -> watchdog cleanly degrades to degraded-partial-mesh + ICE restart with zero exceptions or deadlock', async () => {
    const mesh = new AdversarialMeshNetwork();
    const hostA = await mesh.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const peers = await Promise.all([
      mesh.addNode({ peerId: 'peer-B', displayName: 'IsoB' }),
      mesh.addNode({ peerId: 'peer-C', displayName: 'IsoC' }),
      mesh.addNode({ peerId: 'peer-D', displayName: 'IsoD' }),
      mesh.addNode({ peerId: 'peer-E', displayName: 'IsoE' }),
      mesh.addNode({ peerId: 'peer-F', displayName: 'IsoF' }),
    ]);

    // Star topology: ONLY Host A reaches everyone; NO peer reaches any other peer!
    for (const p of peers) mesh.setLink('peer-A', p.peerId, 15);
    hostA.members = [hostA, ...peers].map((n, i) => makeMemberView(n, i === 0, i === 0));
    hostA.controller.startAsOriginalHost({
      roomId: 'room_total_iso',
      roomCode: '600007',
      selfPeerId: 'peer-A',
      selfPublicId: hostA.identity.publicPlayerId,
    });
    for (const p of peers) {
      p.controller.startAsMember({
        roomId: 'room_total_iso',
        roomCode: '600007',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: hostA.identity.publicPlayerId,
        actingHostPeerId: 'peer-A',
        actingHostPublicId: hostA.identity.publicPlayerId,
        authorityEpoch: 1,
      });
    }
    hostA.controller.broadcastHostHeartbeat();
    hostA.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    // Host A silently blackholes (no peer-left!)
    mesh.blackholePeer('peer-A');
    mesh.nowMs += 8500;
    expect(() => {
      for (const p of peers) p.controller.checkWatchdog();
    }).not.toThrow();
    await mesh.flush();

    // Deterministic smallest publicPlayerId peer immediately assumes degraded-partial-mesh & requests ICE restart for all 4 unreachable peers
    const sortedByPub = [...peers].sort((a, b) =>
      a.identity.publicPlayerId < b.identity.publicPlayerId ? -1 : 1
    );
    const expectedLeader = sortedByPub[0];
    expect(expectedLeader.controller.isLocalActingHost()).toBe(true);
    expect(expectedLeader.controller.getSnapshot().status).toBe('degraded-partial-mesh');
    expect(expectedLeader.controller.getSnapshot().unreachablePeerIds).toHaveLength(4);
    expect(expectedLeader.iceRestarts).toHaveLength(1);
    expect(expectedLeader.iceRestarts[0]).toHaveLength(4);
  });

  it('2.4: Owner-return expired TTL, wrong epoch, single-use replay rejection, and challenge/gossip flood DoS resilience', async () => {
    const mesh = new AdversarialMeshNetwork();
    const origIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const origId = await origIdSvc.createIdentity('OrigOwner');
    const acting = await mesh.addNode({ peerId: 'peer-acting', displayName: 'ActingHost' });

    acting.controller.startAsMember({
      roomId: 'room_dos',
      roomCode: '600008',
      selfPeerId: 'peer-acting',
      selfPublicId: acting.identity.publicPlayerId,
      originalHostPublicId: origId.publicPlayerId,
      actingHostPeerId: 'peer-gone',
      actingHostPublicId: origId.publicPlayerId,
      authorityEpoch: 1,
    });
    acting.controller.handlePeerLeave('peer-gone');
    expect(acting.controller.isLocalActingHost()).toBe(true);
    expect(acting.controller.getSnapshot().authorityEpoch).toBe(2);

    // Flood 150 fake gossip peers + 80 fake owner_return_hello peers -> must not crash or throw
    for (let i = 0; i < 150; i++) {
      await acting.controller.handleControlMessage(`flood-gossip-${i}`, {
        type: 'mesh_reachability',
        peerId: `flood-gossip-${i}`,
        publicPlayerId: `sm1_flood_${i}`,
        hasLocalEngine: false,
        reachablePeers: { 'peer-acting': 10, __proto__: 99 as unknown as number } as Record<string, number>,
        lastWorldSeq: i,
        authorityEpoch: 2,
        sentAtMs: mesh.nowMs,
      });
    }
    for (let i = 0; i < 80; i++) {
      await acting.controller.handleControlMessage(`flood-ret-${i}`, {
        type: 'owner_return_hello',
        peerId: `flood-ret-${i}`,
        publicPlayerId: origId.publicPlayerId,
        displayName: `Flood${i}`,
        requestedAtMs: mesh.nowMs,
      });
    }

    // Legitimate owner requests challenge, then waits past TTL (15s) -> MUST be rejected with CHALLENGE_EXPIRED!
    acting.outboundFrames.length = 0;
    await acting.controller.handleControlMessage('peer-owner-slow', {
      type: 'owner_return_hello',
      peerId: 'peer-owner-slow',
      publicPlayerId: origId.publicPlayerId,
      displayName: origId.displayName,
      requestedAtMs: mesh.nowMs,
    });
    const chExpired = acting.outboundFrames.find(
      (f) => f.msg.type === 'owner_return_challenge' && f.targetPeerId === 'peer-owner-slow'
    )?.msg;
    expect(chExpired?.type).toBe('owner_return_challenge');
    if (chExpired?.type !== 'owner_return_challenge') throw new Error('expected challenge');

    const signedLate = await origIdSvc.signChallenge(origId, chExpired.challenge);
    mesh.nowMs += 20_000; // Past 15s TTL!
    acting.outboundFrames.length = 0;
    await acting.controller.handleControlMessage('peer-owner-slow', {
      type: 'owner_return_proof',
      response: signedLate,
      authorityEpoch: 2,
    });
    const expRej = acting.outboundFrames.find((f) => f.msg.type === 'owner_return_rejected')?.msg;
    expect(expRej?.type).toBe('owner_return_rejected');
    if (expRej?.type === 'owner_return_rejected') {
      expect(expRej.reason).toBe('CHALLENGE_EXPIRED');
    }
    expect(acting.controller.isLocalActingHost()).toBe(true);

    // Replay the exact same proof again -> MUST be rejected with NO_PENDING_CHALLENGE (single-use)!
    acting.outboundFrames.length = 0;
    await acting.controller.handleControlMessage('peer-owner-slow', {
      type: 'owner_return_proof',
      response: signedLate,
      authorityEpoch: 2,
    });
    const replayRej = acting.outboundFrames.find((f) => f.msg.type === 'owner_return_rejected')?.msg;
    expect(replayRej?.type).toBe('owner_return_rejected');
    if (replayRej?.type === 'owner_return_rejected') {
      expect(replayRej.reason).toBe('NO_PENDING_CHALLENGE');
    }

    // Wrong authorityEpoch on fresh challenge -> MUST be rejected with AUTHORITY_EPOCH_MISMATCH!
    acting.outboundFrames.length = 0;
    await acting.controller.handleControlMessage('peer-owner-badepoch', {
      type: 'owner_return_hello',
      peerId: 'peer-owner-badepoch',
      publicPlayerId: origId.publicPlayerId,
      displayName: origId.displayName,
      requestedAtMs: mesh.nowMs,
    });
    const chEpoch = acting.outboundFrames.find(
      (f) => f.msg.type === 'owner_return_challenge' && f.targetPeerId === 'peer-owner-badepoch'
    )?.msg;
    if (chEpoch?.type !== 'owner_return_challenge') throw new Error('expected challenge');
    const signedEpoch = await origIdSvc.signChallenge(origId, chEpoch.challenge);
    acting.outboundFrames.length = 0;
    await acting.controller.handleControlMessage('peer-owner-badepoch', {
      type: 'owner_return_proof',
      response: signedEpoch,
      authorityEpoch: 99,
    });
    const epochRej = acting.outboundFrames.find((f) => f.msg.type === 'owner_return_rejected')?.msg;
    expect(epochRej?.type).toBe('owner_return_rejected');
    if (epochRej?.type === 'owner_return_rejected') {
      expect(epochRej.reason).toBe('AUTHORITY_EPOCH_MISMATCH');
    }
    expect(acting.controller.isLocalActingHost()).toBe(true);
  });
});

// ============================================================================
// 3. 0.13.0 Protobuf Full Joints + 22B Packed Pose Precision & Adversarial Fuzz
// ============================================================================

describe('Adversarial Suite 3: 0.13.0 Protobuf Full Joints, 22B Packed Pose & Fuzz Hardening', () => {
  it('3.1: 22B PackedRobotPose precision across all 4 quaternion largest-index quadrants, negative Z-up bounds, and high velocities', () => {
    const testOrientations = [
      // largestIndex = 0 (|x| largest)
      { x: -0.92, y: 0.21, z: -0.25, w: 0.22 },
      // largestIndex = 1 (|y| largest)
      { x: 0.18, y: 0.94, z: -0.19, w: -0.22 },
      // largestIndex = 2 (|z| largest)
      { x: -0.12, y: 0.24, z: -0.93, w: 0.25 },
      // largestIndex = 3 (|w| largest)
      { x: 0.15, y: -0.17, z: 0.28, w: 0.93 },
    ];

    for (let i = 0; i < testOrientations.length; i++) {
      const q = testOrientations[i];
      const pose = {
        robotId: i === 0 ? 1 : i === 1 ? 3 : i === 2 ? 107 : 204,
        flags: 0x85,
        position: { x: -13.987 + i * 9.312, y: -7.456 + i * 4.911, z: -0.125 + i * 0.65 },
        orientation: q,
        linearVelocity: { x: -14.825 + i * 9.5, y: 8.125 - i * 5.25, z: -2.75 + i * 1.8 },
        angularVelocityZ: -11.45 + i * 7.6,
      };
      const bytes = encodePackedRobotPose(pose);
      expect(bytes.byteLength).toBe(PACKED_ROBOT_POSE_BYTES);

      const decoded = decodePackedRobotPose(bytes);
      expect(decoded.robotId).toBe(pose.robotId);
      expect(decoded.flags & 0xcf).toBe(0x85);
      expect(Math.abs(decoded.position.x - pose.position.x)).toBeLessThanOrEqual(0.0011);
      expect(Math.abs(decoded.position.y - pose.position.y)).toBeLessThanOrEqual(0.0011);
      expect(Math.abs(decoded.position.z - pose.position.z)).toBeLessThanOrEqual(0.0011);
      expect(Math.abs(decoded.linearVelocity.x - pose.linearVelocity.x)).toBeLessThanOrEqual(0.0015);
      expect(Math.abs(decoded.linearVelocity.y - pose.linearVelocity.y)).toBeLessThanOrEqual(0.0015);
      expect(Math.abs(decoded.linearVelocity.z - pose.linearVelocity.z)).toBeLessThanOrEqual(0.0015);
      expect(Math.abs(decoded.angularVelocityZ - pose.angularVelocityZ)).toBeLessThanOrEqual(0.0015);

      const len = Math.hypot(q.x, q.y, q.z, q.w);
      const dot = Math.abs(
        (q.x / len) * decoded.orientation.x +
          (q.y / len) * decoded.orientation.y +
          (q.z / len) * decoded.orientation.z +
          (q.w / len) * decoded.orientation.w
      );
      expect(dot).toBeGreaterThan(0.9999);
    }
  });

  it('3.2: wheel_leg (multi-leg + gimbal) & tunnel_sentry (fold + dual yaw + omni wheels + slide suspension + uwb_joint) full-joint precision & interpolation', () => {
    const adapter = new RemoteRobotSyncAdapter();

    // Frame 1: wheel_leg crouched + tunnel_sentry standing
    const wf1 = adapter.buildWorldFrame({
      serverTimeUs: 1_000_000,
      mapId: 3,
      robots: [
        {
          robotId: 3,
          profileId: 'wheel_leg',
          position: { x: -4.5, y: 2.25, z: 0.18 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
          linearVelocity: { x: 1.2, y: -0.4, z: 0 },
          angularVelocityZ: 0.5,
          gimbalWorldYawRad: -0.8,
          gimbalPitchRad: 0.25,
          joints: {
            left_hip_joint: 0.52,
            left_knee_joint: -1.04,
            left_wheel_joint: 3.1,
            right_hip_joint: 0.48,
            right_knee_joint: -0.98,
            right_wheel_joint: 3.05,
            gimbal_yaw_joint: -0.45,
            gimbal_pitch_joint: 0.25,
          },
        },
        {
          robotId: 107,
          profileId: 'tunnel_sentry',
          position: { x: 6.125, y: -3.75, z: 0.05 },
          orientation: { x: 0, y: 0, z: 0.7071, w: 0.7071 },
          linearVelocity: { x: -1.5, y: 0.8, z: 0 },
          angularVelocityZ: -0.9,
          gimbalWorldYawRad: 1.5,
          gimbalPitchRad: -0.1,
          joints: {
            wheel_fl_joint: 0.2,
            wheel_fr_joint: 0.3,
            wheel_rl_joint: 0.4,
            wheel_rr_joint: 0.5,
            yaw1_joint: 0.2,
            pitch1_joint: 1.145, // Standing posture
            yaw2_joint: 1.5708,
            pitch2_joint: -1.145,
            susp_fl_joint: 0.01,
            susp_fr_joint: 0.012,
            susp_rl_joint: 0.008,
            susp_rr_joint: 0.014,
          },
        },
      ],
    });

    const decoded1 = decodeEnvelope(encodeEnvelope({ worldFrame: wf1 }));
    const res1 = adapter.ingestWorldFrameChecked(decoded1.worldFrame!, 2000, 'webrtc', 'host-1');
    expect(res1.accepted).toBe(true);
    expect(res1.robots).toHaveLength(2);

    const wl1 = adapter.getLatestRobotPose(3, 2000)!;
    expect(Object.keys(wl1.joints)).toHaveLength(8);
    expect(wl1.joints.left_hip_joint).toBeCloseTo(0.52, 5);
    expect(wl1.joints.right_knee_joint).toBeCloseTo(-0.98, 5);
    expect(wl1.joints.gimbal_yaw_joint).toBeCloseTo(-0.45, 5);

    const ts1 = adapter.getLatestRobotPose(107, 2000)!;
    expect(ts1.joints.pitch1_joint).toBeCloseTo(1.145, 5);
    expect(ts1.joints.yaw2_joint).toBeCloseTo(1.5708, 4);
    expect(ts1.joints.uwb_joint).toBeCloseTo(-1.145, 5); // Derived follower

    // Frame 2 (40ms later): tunnel_sentry folds down for tunnel transit!
    const wf2 = adapter.buildWorldFrame({
      serverTimeUs: 1_040_000,
      mapId: 3,
      robots: [
        {
          robotId: 107,
          profileId: 'tunnel_sentry',
          position: { x: 6.065, y: -3.718, z: 0.05 },
          orientation: { x: 0, y: 0, z: 0.7071, w: 0.7071 },
          linearVelocity: { x: -1.5, y: 0.8, z: 0 },
          angularVelocityZ: -0.9,
          gimbalWorldYawRad: 1.5,
          gimbalPitchRad: 0.0,
          joints: {
            wheel_fl_joint: 0.6,
            wheel_fr_joint: 0.7,
            wheel_rl_joint: 0.8,
            wheel_rr_joint: 0.9,
            yaw1_joint: 0.4,
            pitch1_joint: 0.145, // Folded posture
            yaw2_joint: 0.0,
            pitch2_joint: -0.145,
            susp_fl_joint: 0.03,
            susp_fr_joint: 0.032,
            susp_rl_joint: 0.028,
            susp_rr_joint: 0.034,
          },
        },
      ],
    });
    const res2 = adapter.ingestWorldFrameChecked(
      decodeEnvelope(encodeEnvelope({ worldFrame: wf2 })).worldFrame!,
      2040,
      'webrtc',
      'host-1'
    );
    expect(res2.accepted).toBe(true);

    // Midpoint sample (2060ms -> t = 0.5): fold pitch1 = 0.645, uwb_joint = -0.645, slide susp_fl = 0.02
    const mid = adapter.sampleRobot(107, 2060)!;
    expect(mid.joints.pitch1_joint).toBeCloseTo(0.645, 3);
    expect(mid.joints.uwb_joint).toBeCloseTo(-0.645, 3);
    expect(mid.joints.susp_fl_joint).toBeCloseTo(0.02, 4);

    // Extrapolation strictly clamped <= 150ms even at t + 5000ms
    const clamped = adapter.sampleRobot(107, 7040)!;
    expect(clamped.extrapolationMs).toBe(MAX_REMOTE_EXTRAPOLATION_MS);
  });

  it('3.3: Adversarial Fuzz — NaN, ±Infinity, oversized arrays, truncated/malformed wire buffers, and out-of-order/duplicate frames are 100% intercepted without polluting valid robot state', () => {
    const adapter = new RemoteRobotSyncAdapter();

    // Seed clean valid Robot 3 (wheel_leg) & Robot 107 (tunnel_sentry)
    const validClient = adapter.encodeLocalClientFrame({
      robotId: 3,
      clientTick: 10,
      profileId: 'wheel_leg',
      position: { x: 2.5, y: -1.25, z: 0.22 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 1.0, y: 0, z: 0 },
      angularVelocityZ: 0.2,
      gimbalWorldYawRad: 0.4,
      gimbalPitchRad: 0.1,
      joints: { left_hip_joint: 0.42, left_knee_joint: -0.84, gimbal_yaw_joint: 0.3 },
    });
    expect(adapter.ingestClientFrame(validClient, 1000, 'webrtc', 'peer-3')).not.toBeNull();

    const validWorld = adapter.buildWorldFrame({
      serverTimeUs: 5_000_000,
      robots: [
        {
          robotId: 107,
          profileId: 'tunnel_sentry',
          position: { x: -3.2, y: 1.8, z: 0.05 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
          gimbalWorldYawRad: 1.1,
          gimbalPitchRad: -0.05,
          joints: { pitch1_joint: 1.145, yaw2_joint: 1.5708 },
        },
      ],
    });
    expect(adapter.ingestWorldFrameChecked(validWorld, 1000, 'webrtc', 'host-1').accepted).toBe(true);

    // --- FUZZ A: NaN & ±Infinity in ClientFrame joints, tick, ores, receive time ---
    const badJointArrays = [
      [Number.NaN, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9],
      [0.1, Number.POSITIVE_INFINITY, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9],
      [0.1, 0.2, Number.NEGATIVE_INFINITY, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9],
      new Array<number>(MAX_JOINT_ANGLES + 500).fill(0.1), // Oversized array!
    ];
    for (const badJoints of badJointArrays) {
      const poisonedClientWire = encodeEnvelope({
        clientFrame: {
          clientTick: 11,
          packedRobot: encodePackedRobotPose({
            robotId: 3,
            flags: 0,
            position: { x: 25, y: 25, z: 5 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
            linearVelocity: { x: 0, y: 0, z: 0 },
            angularVelocityZ: 0,
          }),
          profileId: 'wheel_leg',
          joints: badJoints,
        },
      });
      const decodedPoison = decodeEnvelope(poisonedClientWire);
      expect(adapter.ingestClientFrame(decodedPoison.clientFrame!, 1040, 'webrtc', 'peer-3')).toBeNull();
    }

    // Invalid ores (NaN position / oversized array) & invalid receive time
    expect(
      adapter.ingestClientFrame(
        {
          ...validClient,
          clientTick: 12,
          ores: [{ oreId: 1, position: { x: Number.NaN, y: 0, z: 0 } }],
        },
        1040,
        'webrtc',
        'peer-3'
      )
    ).toBeNull();
    expect(adapter.ingestClientFrame({ ...validClient, clientTick: 12 }, Number.NaN, 'webrtc', 'peer-3')).toBeNull();

    // Truncated / oversized packedRobot
    expect(
      adapter.ingestClientFrame(
        { clientTick: 12, packedRobot: new Uint8Array(10), profileId: 'wheel_leg' },
        1040,
        'webrtc',
        'peer-3'
      )
    ).toBeNull();
    expect(
      adapter.ingestClientFrame(
        { clientTick: 12, packedRobot: new Uint8Array(44), profileId: 'wheel_leg' },
        1040,
        'webrtc',
        'peer-3'
      )
    ).toBeNull();

    // --- FUZZ B: Out-of-order & duplicate clientTick ---
    const staleClient = adapter.encodeLocalClientFrame({
      robotId: 3,
      clientTick: 7, // Older than 10!
      profileId: 'wheel_leg',
      position: { x: -10, y: -10, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    });
    const dupClient = adapter.encodeLocalClientFrame({
      robotId: 3,
      clientTick: 10, // Duplicate!
      profileId: 'wheel_leg',
      position: { x: 10, y: 10, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    });
    expect(adapter.ingestClientFrame(staleClient, 1050, 'webrtc', 'peer-3')).toBeNull();
    expect(adapter.ingestClientFrame(dupClient, 1050, 'webrtc', 'peer-3')).toBeNull();

    // Verify Robot 3 state is 100% UNPOLLUTED!
    const r3AfterFuzz = adapter.getLatestRobotPose(3, 1050)!;
    expect(r3AfterFuzz.position.x).toBeCloseTo(2.5, 3);
    expect(r3AfterFuzz.position.y).toBeCloseTo(-1.25, 3);
    expect(r3AfterFuzz.joints.left_hip_joint).toBeCloseTo(0.42, 5);
    expect(r3AfterFuzz.joints.left_knee_joint).toBeCloseTo(-0.84, 5);

    // --- FUZZ C: Poisoned WorldFrame (NaN/Infinity joints, oversized packedRobots, misaligned bytes, stale/duplicate serverTimeUs) ---
    const poisonedWorldWire = encodeEnvelope({
      worldFrame: {
        serverTimeUs: 5_040_000,
        packedRobots: encodePackedRobotPose({
          robotId: 107,
          flags: 0,
          position: { x: 20, y: 20, z: 4 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
          linearVelocity: { x: 0, y: 0, z: 0 },
          angularVelocityZ: 0,
        }),
        joints: [{ robotId: 107, profileId: 'tunnel_sentry', angles: [0, 0, Number.NaN, Number.POSITIVE_INFINITY] }],
      },
    });
    const resPoisonWorld = adapter.ingestWorldFrameChecked(
      decodeEnvelope(poisonedWorldWire).worldFrame!,
      1040,
      'webrtc',
      'host-1'
    );
    expect(resPoisonWorld.accepted).toBe(false);

    // Oversized packedRobots (> MAX_PACKED_ROBOTS) & misaligned packedRobots
    const hugePacked = new Uint8Array((MAX_PACKED_ROBOTS + 10) * PACKED_ROBOT_POSE_BYTES);
    expect(() => decodePackedRobotPoseList(hugePacked)).toThrow(ProtoCodecError);
    expect(
      adapter.ingestWorldFrameChecked({ serverTimeUs: 5_050_000, packedRobots: hugePacked }, 1050, 'webrtc', 'host-1').accepted
    ).toBe(false);
    expect(
      adapter.ingestWorldFrameChecked({ serverTimeUs: 5_050_000, packedRobots: new Uint8Array(30) }, 1050, 'webrtc', 'host-1').accepted
    ).toBe(false);

    // Out-of-order & duplicate WorldFrame serverTimeUs
    const staleWorld = adapter.buildWorldFrame({
      serverTimeUs: 4_500_000, // Older than 5_000_000!
      robots: [{ robotId: 107, profileId: 'tunnel_sentry', position: { x: 9, y: 9, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }],
    });
    const dupWorld = adapter.buildWorldFrame({
      serverTimeUs: 5_000_000, // Duplicate!
      robots: [{ robotId: 107, profileId: 'tunnel_sentry', position: { x: 9, y: 9, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }],
    });
    expect(adapter.ingestWorldFrameChecked(staleWorld, 1060, 'webrtc', 'host-1').accepted).toBe(false);
    expect(adapter.ingestWorldFrameChecked(dupWorld, 1060, 'webrtc', 'host-1').accepted).toBe(false);

    // Verify Robot 107 state is 100% UNPOLLUTED!
    const r107AfterFuzz = adapter.getLatestRobotPose(107, 1060)!;
    expect(r107AfterFuzz.position.x).toBeCloseTo(-3.2, 3);
    expect(r107AfterFuzz.position.y).toBeCloseTo(1.8, 3);
    expect(r107AfterFuzz.joints.pitch1_joint).toBeCloseTo(1.145, 5);
    expect(r107AfterFuzz.joints.uwb_joint).toBeCloseTo(-1.145, 5);

    // sampleRobot(NaN) & restoreSnapshotEntries(NaN) must never produce NaN!
    const sampledNaNTime = adapter.sampleRobot(107, Number.NaN)!;
    expect(Number.isFinite(sampledNaNTime.position.x)).toBe(true);
    adapter.restoreSnapshotEntries([
      {
        robotId: 107,
        profileId: 'tunnel_sentry',
        position: { x: Number.NaN, y: Number.POSITIVE_INFINITY, z: 0 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
        linearVelocity: { x: 0, y: 0, z: 0 },
        angularVelocityZ: 0,
        gimbalWorldYawRad: 0,
        gimbalPitchRad: 0,
        joints: { pitch1_joint: Number.NaN },
      },
    ]);
    expect(adapter.getLatestRobotPose(107, 1060)!.position.x).toBeCloseTo(-3.2, 3);

    // --- FUZZ D: ProtoCodec low-level NaN/Infinity/Oversized bounds ---
    const nanEncoded = encodePackedRobotPose({
      robotId: 3,
      flags: 0,
      position: { x: Number.NaN, y: Number.POSITIVE_INFINITY, z: Number.NEGATIVE_INFINITY },
      orientation: { x: Number.NaN, y: Number.POSITIVE_INFINITY, z: 0, w: Number.NaN },
      linearVelocity: { x: Number.NaN, y: Number.POSITIVE_INFINITY, z: Number.NEGATIVE_INFINITY },
      angularVelocityZ: Number.NaN,
    });
    const nanDecoded = decodePackedRobotPose(nanEncoded);
    expect(nanDecoded.position.x).toBeCloseTo(0, 3); // NaN sanitized to 0m, NOT -32m!
    expect(Number.isFinite(nanDecoded.position.y)).toBe(true);
    expect(Number.isFinite(nanDecoded.position.z)).toBe(true);
    expect(Math.hypot(nanDecoded.orientation.x, nanDecoded.orientation.y, nanDecoded.orientation.z, nanDecoded.orientation.w)).toBeCloseTo(1, 5);
    expect(nanDecoded.linearVelocity.x).toBe(0);
    expect(nanDecoded.angularVelocityZ).toBe(0);

    expect(() => decodePackedRobotPose(nanEncoded, Number.NaN)).toThrow(ProtoCodecError);
    expect(() => decodePackedRobotPose(nanEncoded, -1)).toThrow(ProtoCodecError);
    expect(() => decodeEnvelope(new Uint8Array(0))).toThrow(ProtoCodecError);
    expect(() => decodeEnvelope(new Uint8Array(MAX_ENVELOPE_BYTES + 1))).toThrow(ProtoCodecError);
    expect(encodePackedRobotPoseList([]).byteLength).toBe(0);
  });

  it('3.4: Malformed non-0.13.0 versions, wrong-version peer isolation, out-of-order MatchTick sequence, and cross-protocol SMA1 auth oracle are 100% blocked inside UnifiedMultiplayerManager', async () => {
    const malformedVersions = [
      '0.12.9',
      '0.13.1',
      '0.13.0-beta',
      ' 0.13.0',
      '0.13.0 ',
      'v0.13.0',
      '0.13',
      '0.13.0\0',
      '1.0.0',
    ];
    for (const badVer of malformedVersions) {
      expect(() =>
        encodeEnvelope({ helloReq: { appVersion: badVer, accountId: 'sm1_test' } })
      ).toThrow(ProtoVersionMismatchError);
      const reqCheck = validateHelloReq({ appVersion: badVer });
      expect(reqCheck.ok).toBe(false);
      expect(reqCheck.rejectCode).toBe(HelloRejectCode.APP_VERSION_MISMATCH);
      expect(validateHelloResp({ accepted: true, serverAppVersion: badVer }).ok).toBe(false);
    }
    expect(validateHelloReq({ appVersion: '' }).rejectCode).toBe(HelloRejectCode.APP_VERSION_MISMATCH);
    expect(validateHelloReq(undefined).rejectCode).toBe(HelloRejectCode.APP_VERSION_MISMATCH);
    expect(APP_VERSION).toBe('0.13.0');

    // End-to-end UnifiedMultiplayerManager adversarial peer test (wrong version + out-of-order MatchTick + SMA1 oracle)
    type Receiver = (data: unknown, peerId: string) => void;
    interface BusEp {
      selfId: string;
      receivers: Map<string, Receiver>;
      joinListeners: Array<(peerId: string) => void>;
    }
    const endpoints = new Map<string, BusEp>();

    const makeLoader = (selfId: string) => async (kind: 'mqtt' | 'nostr') => {
      if (kind !== 'mqtt') return null;
      return {
        kind,
        selfId,
        joinRoom: () => {
          const ep: BusEp = { selfId, receivers: new Map(), joinListeners: [] };
          endpoints.set(selfId, ep);
          return {
            makeAction: (ns: string) => {
              const send = async (data: unknown, target?: string | string[] | null) => {
                queueMicrotask(() => {
                  for (const [id, other] of endpoints.entries()) {
                    if (id === selfId) continue;
                    if (typeof target === 'string' && id !== target) continue;
                    other.receivers.get(ns)?.(data, selfId);
                  }
                });
                return [];
              };
              const receive = (cb: Receiver) => ep.receivers.set(ns, cb);
              return [send, receive, () => {}];
            },
            onPeerJoin: (cb: (peerId: string) => void) => {
              ep.joinListeners.push(cb);
              queueMicrotask(() => {
                for (const [id, other] of endpoints.entries()) {
                  if (id === selfId) continue;
                  cb(id);
                  for (const ocb of other.joinListeners) ocb(selfId);
                }
              });
            },
            onPeerLeave: () => {},
            getPeers: () => ({}),
            leave: async () => {
              endpoints.delete(selfId);
            },
          } as unknown as import('trystero').Room;
        },
      };
    };

    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('StrictHost');
    const clientIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await clientIdSvc.createIdentity('ValidClient');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-host'),
      hostMigrationConfig: { enableTimers: false },
    });
    const clientMgr = new UnifiedMultiplayerManager({
      identityService: clientIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-valid'),
      hostMigrationConfig: { enableTimers: false },
    });

    await hostMgr.hostRoom({
      roomName: 'Strict 0.13.0 Room',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '654987',
      broadcastInLobby: false,
      rules: { followHostRobotParams: true },
    });
    await clientMgr.joinRoomByCode('654987');
    await new Promise((r) => setTimeout(r, 70));

    // Verify P0 fix: joining member uses valid default profile 'wheel_leg', NEVER ghost 'standard_infantry'
    const validMember = hostMgr.getSnapshot().members.find((m) => m.peerId === 'peer-valid');
    expect(validMember?.profileId).toBe('wheel_leg');

    // Inject malformed-version peer directly onto host's ch3-control & ch0-pose
    const hostEp = endpoints.get('peer-host')!;
    const badHello = encodeEnvelope(
      { helloReq: { appVersion: '0.12.9', accountId: 'sm1_bad', displayName: 'OldClient', roomCode: '654987' } },
      { enforceVersionGate: false }
    );
    hostEp.receivers.get('ch3-control')?.(badHello, 'peer-oldver');
    await new Promise((r) => setTimeout(r, 20));

    // Host MUST reject and remove 'peer-oldver' from members
    expect(hostMgr.getSnapshot().members.some((m) => m.peerId === 'peer-oldver')).toBe(false);

    // Rejected peer now attempts to inject a ClientFrame on ch0-pose -> MUST be dropped without polluting remoteSync!
    const rogueClientFrame = encodeEnvelope({
      clientFrame: hostMgr.remoteSync.encodeLocalClientFrame({
        robotId: 99,
        clientTick: 1,
        profileId: 'wheel_leg',
        position: { x: 1, y: 1, z: 0.2 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      }),
    });
    hostEp.receivers.get('ch0-pose')?.(rogueClientFrame, 'peer-oldver');
    await new Promise((r) => setTimeout(r, 20));
    expect(hostMgr.remoteSync.getLatestRobotPose(99)).toBeNull();

    // Test out-of-order / duplicate / NaN MatchTick sequence rejection on clientMgr
    const receivedTicks: MatchTickMsg[] = [];
    clientMgr.onMatchTick((t) => receivedTicks.push(t));
    const clientEp = endpoints.get('peer-valid')!;

    clientEp.receivers.get('ch1-state')?.(
      encodeEnvelope({ matchTick: { stage: 4, sequence: 100, resetSequence: 0, redScore: 15, red: { controlRemainder: 0.5 } } }),
      'peer-host'
    );
    // Out-of-order seq 95 & duplicate seq 100 & NaN controlRemainder seq 101 -> ALL rejected!
    clientEp.receivers.get('ch1-state')?.(
      encodeEnvelope({ matchTick: { stage: 4, sequence: 95, resetSequence: 0, redScore: 1 } }),
      'peer-host'
    );
    clientEp.receivers.get('ch1-state')?.(
      encodeEnvelope({ matchTick: { stage: 4, sequence: 100, resetSequence: 0, redScore: 2 } }),
      'peer-host'
    );
    clientEp.receivers.get('ch1-state')?.(
      encodeEnvelope({ matchTick: { stage: 4, sequence: 101, resetSequence: 0, red: { controlRemainder: Number.NaN } } }),
      'peer-host'
    );
    // New round (resetSequence increments to 1, sequence resets to 1) -> ACCEPTED!
    clientEp.receivers.get('ch1-state')?.(
      encodeEnvelope({ matchTick: { stage: 4, sequence: 1, resetSequence: 1, redScore: 0 } }),
      'peer-host'
    );
    // Stale packet from old round resetSequence 0 with huge sequence 999 -> REJECTED!
    clientEp.receivers.get('ch1-state')?.(
      encodeEnvelope({ matchTick: { stage: 4, sequence: 999, resetSequence: 0, redScore: 88 } }),
      'peer-host'
    );
    await new Promise((r) => setTimeout(r, 25));

    expect(receivedTicks.map((t) => `${t.resetSequence ?? 0}:${t.sequence}`)).toEqual(['0:100', '1:1']);

    // Test cross-protocol SMA1 auth oracle defense: evil peer sends SMA1 auth.challenge with ':owner-return:' nonce to clientMgr
    const sma1Magic = new Uint8Array([0x53, 0x4d, 0x41, 0x31]);
    const oracleBody = utf8ToBytes(
      JSON.stringify({
        type: 'auth.challenge',
        challenge: {
          roomId: 'room_sec',
          nonce: 'room_sec:owner-return:2:peer-evil:deadbeef',
          issuedAtMs: Date.now(),
        },
      })
    );
    const oracleFrame = new Uint8Array(sma1Magic.length + oracleBody.length);
    oracleFrame.set(sma1Magic, 0);
    oracleFrame.set(oracleBody, sma1Magic.length);

    let oracleResponseReceived = false;
    hostEp.receivers.set('ch3-control', () => {
      oracleResponseReceived = true;
    });
    clientEp.receivers.get('ch3-control')?.(oracleFrame, 'peer-host');
    await new Promise((r) => setTimeout(r, 30));
    expect(oracleResponseReceived).toBe(false);

    // Test stale RoomMeta.revision rollback rejection & NaN RobotParameters sanitization
    clientEp.receivers.get('ch3-control')?.(
      encodeEnvelope({
        roomMeta: {
          roomId: 'room_654987',
          roomName: 'Strict 0.13.0 Room',
          revision: 5,
          robotParameters: { directControlMoveSpeedMps: 4.75, projectileMuzzleSpeedMps: 29.0 },
        },
      }),
      'peer-host'
    );
    // Out-of-order stale revision 3 trying to roll back moveSpeed to 1.0 -> MUST be ignored!
    clientEp.receivers.get('ch3-control')?.(
      encodeEnvelope({
        roomMeta: {
          roomId: 'room_654987',
          roomName: 'Stale Name',
          revision: 3,
          robotParameters: { directControlMoveSpeedMps: 1.0 },
        },
      }),
      'peer-host'
    );
    // Newer revision 6 with NaN speed -> NaN stripped, finite projectileMuzzleSpeedMps preserved!
    clientEp.receivers.get('ch3-control')?.(
      encodeEnvelope({
        roomMeta: {
          roomId: 'room_654987',
          roomName: 'Strict 0.13.0 Room',
          revision: 6,
          robotParameters: { directControlMoveSpeedMps: Number.NaN, projectileMuzzleSpeedMps: 30.0 },
        },
      }),
      'peer-host'
    );
    // Stale PropOverride revision 1 after revision 4 -> MUST not roll back prop state!
    clientEp.receivers.get('ch3-control')?.(
      encodeEnvelope({
        propOverride: {
          state: { team: 0, device: FieldDevice.OUTPOST, operation: FieldOperation.EDIT, revision: 4, outpostHp: 500 },
        },
      }),
      'peer-host'
    );
    clientEp.receivers.get('ch3-control')?.(
      encodeEnvelope({
        propOverride: {
          state: { team: 0, device: FieldDevice.OUTPOST, operation: FieldOperation.EDIT, revision: 1, outpostHp: 1500 },
        },
      }),
      'peer-host'
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(clientMgr.getSnapshot().robotParameters?.directControlMoveSpeedMps).toBeUndefined();
    expect(clientMgr.getSnapshot().robotParameters?.projectileMuzzleSpeedMps).toBeCloseTo(30.0, 5);
    const propCheckpoint = clientMgr.getHostMigrationController().getLatestCheckpoint();
    // Verify no crash on prop merge & roomMeta revision guard
    expect(propCheckpoint === null || Array.isArray(propCheckpoint.propState)).toBe(true);

    await clientMgr.dispose();
    await hostMgr.dispose();
  });

  it('3.5: Oversized SMM1 migration frames & malformed JSON payloads are safely dropped without throwing', () => {
    const giantBody = new Uint8Array(3 * 1024 * 1024);
    giantBody.set([0x53, 0x4d, 0x4d, 0x31], 0);
    expect(tryDecodeMigrationFrame(giantBody)).toBeNull();

    const arrayJson = new Uint8Array([0x53, 0x4d, 0x4d, 0x31, ...utf8ToBytes('[{"type":"host_claim"}]')]);
    expect(tryDecodeMigrationFrame(arrayJson)).toBeNull();

    const unknownType = new Uint8Array([0x53, 0x4d, 0x4d, 0x31, ...utf8ToBytes('{"type":"evil_op"}')]);
    expect(tryDecodeMigrationFrame(unknownType)).toBeNull();

    const validRoundTrip = tryDecodeMigrationFrame(
      encodeMigrationFrame({
        type: 'host_heartbeat',
        hostPeerId: 'p1',
        hostPublicId: 'sm1_aaa',
        originalHostPublicId: 'sm1_aaa',
        authorityEpoch: 1,
        seq: 1,
        status: 'normal',
        unreachableCount: 0,
        sentAtMs: 1000,
      })
    );
    expect(validRoundTrip?.type).toBe('host_heartbeat');
    if (validRoundTrip?.type === 'host_heartbeat') {
      expect(validRoundTrip.unreachableCount).toBe(0);
    }
  });
});

// ============================================================================
// 4. mDNS + Public WebRTC Room Deduplication & Connection Path Diagnosis Labels
// ============================================================================

describe('Adversarial Suite 4: Unified Room Deduplication (mDNS + Public WebRTC) & Member Path Labels', () => {
  it('4.1: Deduplicates same room discovered via mDNS & Public WebRTC (matching roomId OR matching valid 6-digit roomCode) while keeping distinct placeholder LAN rooms separate', () => {
    const now = 1_765_000_500_000;
    const entries: RoomDirectoryEntry[] = [
      // Same room via public WebRTC and mDNS with DIFFERENT synthetic roomId prefix, SAME 6-digit roomCode!
      {
        roomId: 'room_482913_pub',
        roomCode: '482913',
        roomName: 'Lab 3V3 Dual-Discovery',
        hostName: 'CampusHost',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        format: '3V3',
        memberCount: 4,
        maxMembers: 6,
        hasPassword: false,
        allowDirectControl: true,
        source: 'webrtc-public',
        rttMs: 34,
        lastSeenMs: now - 1200,
      },
      {
        roomId: 'mdns_192.168.1.50:7777',
        roomCode: '482913',
        roomName: 'Lab 3V3 Dual-Discovery',
        hostName: 'CampusHost',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        format: '3V3',
        memberCount: 5,
        maxMembers: 6,
        hasPassword: false,
        allowDirectControl: false,
        source: 'mdns-offline',
        lanAddress: '192.168.1.50',
        lanPort: 7777,
        rttMs: 1.5,
        lastSeenMs: now - 300,
      },
      // Two separate manual LAN servers with placeholder roomCode '000000' -> MUST NOT merge!
      {
        roomId: 'lan-192.168.1.60:18090',
        roomCode: '000000',
        roomName: 'Manual LAN A',
        hostName: '192.168.1.60',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        format: '3V3',
        memberCount: 1,
        maxMembers: 6,
        hasPassword: false,
        allowDirectControl: true,
        source: 'lan-ws',
        lanAddress: '192.168.1.60',
        lanPort: 18090,
        rttMs: 3,
        lastSeenMs: now - 400,
      },
      {
        roomId: 'lan-192.168.1.61:18090',
        roomCode: '000000',
        roomName: 'Manual LAN B',
        hostName: '192.168.1.61',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        format: '3V3',
        memberCount: 2,
        maxMembers: 6,
        hasPassword: false,
        allowDirectControl: true,
        source: 'lan-ws',
        lanAddress: '192.168.1.61',
        lanPort: 18090,
        rttMs: 4,
        lastSeenMs: now - 200,
      },
      // Corrupted entry with NaN lastSeenMs -> MUST be filtered out!
      {
        roomId: 'room_nan_time',
        roomCode: '999888',
        roomName: 'Poisoned',
        hostName: 'Bad',
        arenaId: 'lab_flat',
        venueId: 'none',
        format: 'LAB',
        memberCount: 1,
        maxMembers: 2,
        hasPassword: false,
        allowDirectControl: true,
        source: 'webrtc-public',
        rttMs: Number.POSITIVE_INFINITY,
        lastSeenMs: Number.NaN,
      },
    ];

    const merged = mergeRoomDirectories(entries, { nowMs: now, staleMs: 15_000, preferOfflineLan: true });
    expect(merged).toHaveLength(3);

    // Dual-discovery room merged cleanly into single mdns-offline entry retaining canonical roomId + LAN endpoint + lowest RTT
    const deduped = merged.find((r) => r.roomCode === '482913');
    expect(deduped).toBeDefined();
    expect(deduped?.roomId).toBe('room_482913_pub');
    expect(deduped?.source).toBe('mdns-offline');
    expect(deduped?.lanAddress).toBe('192.168.1.50');
    expect(deduped?.lanPort).toBe(7777);
    expect(deduped?.rttMs).toBe(1.5);
    expect(deduped?.memberCount).toBe(5);
    expect(deduped?.allowDirectControl).toBe(false);

    // Distinct '000000' manual LAN rooms stayed separate
    expect(merged.filter((r) => r.source === 'lan-ws')).toHaveLength(2);
    // NaN timestamp room dropped
    expect(merged.some((r) => r.roomId === 'room_nan_time')).toBe(false);
  });

  it('4.2: Accurately distinguishes all 5 member transport path labels (局域网直连 / IPv6 / IPv4打洞 / TURN / 离线LAN) with exact millisecond latency', async () => {
    // 1. Classify all WebRTC ICE candidate topologies via getStats() / classifyCandidatePair
    const lanDiag = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.0024 },
      { candidateType: 'host', address: '::ffff:192.168.1.15', protocol: 'udp' },
      { candidateType: 'host', address: '192.168.1.42', protocol: 'udp' }
    );
    const lanLinkLocalV6 = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.0012 },
      { candidateType: 'host', address: 'fe80::1a2b:3c4d%eth0', protocol: 'udp' },
      { candidateType: 'host', address: 'fe80::9988:7766%eth0', protocol: 'udp' }
    );
    const ipv6Diag = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.0185 },
      { candidateType: 'host', address: '[240e:390:abcd:1::10]', protocol: 'udp' },
      { candidateType: 'host', address: '2408:8207:1234::22', protocol: 'udp' }
    );
    const ipv4StunDiag = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.032 },
      { candidateType: 'srflx', address: '203.0.113.10', protocol: 'udp' },
      { candidateType: 'prflx', address: '198.51.100.77', protocol: 'udp' }
    );
    const turnDiag = await inspectPeerConnectionPath({
      getStats: async () =>
        new Map<string, Record<string, unknown>>([
          ['t', { id: 't', type: 'transport', selectedCandidatePairId: 'cp-turn' }],
          [
            'cp-turn',
            {
              id: 'cp-turn',
              type: 'candidate-pair',
              state: 'succeeded',
              nominated: true,
              localCandidateId: 'lc',
              remoteCandidateId: 'rc',
              currentRoundTripTime: 0.0685,
            },
          ],
          ['lc', { id: 'lc', type: 'local-candidate', candidateType: 'relay', ip: '240e:390::99', protocol: 'udp' }],
          ['rc', { id: 'rc', type: 'remote-candidate', candidateType: 'host', ip: '2408:8207::88', protocol: 'udp' }],
        ]) as unknown as RTCStatsReport,
    });

    expect(lanDiag.path).toBe('lan-direct');
    expect(lanLinkLocalV6.path).toBe('lan-direct');
    expect(ipv6Diag.path).toBe('ipv6-direct');
    expect(ipv4StunDiag.path).toBe('ipv4-stun');
    expect(turnDiag.path).toBe('turn-relay');

    // 2. Verify canonical Chinese & English formatted badges with exact ms latency
    expect(formatMemberPathBadge(lanDiag.path, lanDiag.rttMs)).toBe('局域网直连 2.4ms');
    expect(formatMemberPathBadge(ipv6Diag.path, ipv6Diag.rttMs)).toBe('IPv6 18.5ms');
    expect(formatMemberPathBadge(ipv4StunDiag.path, ipv4StunDiag.rttMs)).toBe('IPv4打洞 32ms');
    expect(formatMemberPathBadge(turnDiag.path, turnDiag.rttMs)).toBe('TURN 68.5ms');
    expect(formatMemberPathBadge('offline-lan', 1.5)).toBe('离线LAN 1.5ms');
    expect(formatMemberPathBadge('local-host', 0)).toBe('本机房主');
    expect(formatMemberPathBadge('connecting', -1)).toBe('连接中');
    // Non-finite / negative RTT never emits NaNms or -1ms
    expect(formatMemberPathBadge('ipv4-stun', Number.NaN)).toBe('IPv4打洞');
    expect(formatMemberPathBadge('turn-relay', -1)).toBe('TURN');

    // 3. Verify diagnoseMemberConnectionPath on a 6-member mixed-transport roster
    const mixedRoster: Array<Pick<RoomMemberView, 'peerId' | 'connectionPath' | 'rttMs'>> = [
      { peerId: 'p-host', connectionPath: 'local-host', rttMs: 0 },
      { peerId: 'p-lan', connectionPath: 'lan-direct', rttMs: lanDiag.rttMs },
      { peerId: 'p-v6', connectionPath: 'ipv6-direct', rttMs: ipv6Diag.rttMs },
      { peerId: 'p-v4', connectionPath: 'ipv4-stun', rttMs: ipv4StunDiag.rttMs },
      { peerId: 'p-turn', connectionPath: 'turn-relay', rttMs: turnDiag.rttMs },
      { peerId: 'p-off', connectionPath: 'offline-lan', rttMs: 1.8 },
    ];
    const badges = mixedRoster.map((m) => diagnoseMemberConnectionPath(m));
    expect(badges.map((b) => b.formattedZh)).toEqual([
      '本机房主',
      '局域网直连 2.4ms',
      'IPv6 18.5ms',
      'IPv4打洞 32ms',
      'TURN 68.5ms',
      '离线LAN 1.8ms',
    ]);

    // 4. End-to-end offline-lan member + RTT badge update via UnifiedMultiplayerManager + LanWsClient RoomPing/RoomPong!
    class FakeLanPongWs implements EngineWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (data instanceof Uint8Array) {
          const decoded = decodeLanChannelFrame(data);
          if (decoded && decoded.channel === 1) {
            const env = decodeEnvelope(decoded.payload);
            if (env.roomPing) {
              // Reply with RoomPong after 4ms to populate live RTT
              setTimeout(() => {
                const pong = encodeEnvelope({
                  roomPong: {
                    timestampMs: env.roomPing!.timestampMs,
                    pingSeq: env.roomPing!.pingSeq,
                  },
                });
                this.onmessage?.({ data: encodeLanChannelFrame(1, pong) });
              }, 4);
            }
          }
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const origWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeLanPongWs;
    try {
      const idSvc = new IdentityService({ storage: new MemoryStorage() });
      await idSvc.createIdentity('LanPilot');
      const mgr = new UnifiedMultiplayerManager({
        identityService: idSvc,
        localEngineClient: new LocalEngineClient(),
      });

      await mgr.joinDirectoryRoom({
        roomId: 'mdns_offline_99',
        roomCode: '551122',
        roomName: 'Offline Campus LAN',
        hostName: 'DesktopLabHost',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        format: '3V3',
        memberCount: 2,
        maxMembers: 6,
        hasPassword: false,
        allowDirectControl: true,
        source: 'mdns-offline',
        lanAddress: '192.168.10.10',
        lanPort: 18090,
        lastSeenMs: Date.now(),
      });

      await new Promise((r) => setTimeout(r, 35));

      expect(mgr.getSnapshot().localConnectionPath).toBe('offline-lan');
      const lanBadges = mgr.getMemberPathBadges();
      expect(lanBadges).toHaveLength(1);
      expect(lanBadges[0].path).toBe('offline-lan');
      expect(lanBadges[0].labelZh).toBe('离线LAN');
      expect(lanBadges[0].rttMs).not.toBeNull();
      expect(lanBadges[0].rttMs!).toBeGreaterThan(0);
      expect(lanBadges[0].formattedZh).toMatch(/^离线LAN \d+(\.\d+)?ms$/);

      // Also verify P0 fix on LAN session default profileId ('wheel_leg', NOT 'standard_infantry')
      expect(idSvc.getLastSession()?.profileId).toBe('wheel_leg');

      await mgr.dispose();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    }
  });

  it('4.3: Live reactive mDNS (LocalEngineClient) + Public WebRTC directory deduplication inside UnifiedMultiplayerManager', async () => {
    const now = Date.now();
    // Simulate a LocalEngineClient receiving an mDNS lan.discover push for room 739104
    class FakeEngineWs implements EngineWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (typeof data !== 'string') return;
        const env = JSON.parse(data) as { id?: string; type?: string };
        const mdnsRooms = [
          {
            roomId: 'mdns_192.168.1.88:7777',
            roomCode: '739104',
            roomName: 'Dual-Source Arena',
            hostName: 'LabDesktop',
            arenaId: 'rmul2027_3v3',
            venueId: 'default_studio',
            format: '3V3',
            memberCount: 3,
            maxMembers: 6,
            hasPassword: false,
            allowDirectControl: true,
            source: 'mdns-offline',
            lanAddress: '192.168.1.88',
            lanPort: 7777,
            rttMs: 1.2,
            lastSeenMs: now,
          },
        ];
        if (env.type === 'lan.discover') {
          this.onmessage?.({
            data: JSON.stringify({
              id: env.id,
              type: 'lan.rooms',
              payload: { rooms: mdnsRooms },
            }),
          });
          return;
        }
        if (env.type === 'engine.hello') {
          this.onmessage?.({
            data: JSON.stringify({
              id: env.id,
              type: 'engine.welcome',
              payload: {
                protocolVersion: 1,
                engineVersion: APP_VERSION,
                enginePid: 1234,
                osPlatform: 'windows',
                capabilities: {
                  isElectronShell: false,
                  hasWebGpu: true,
                  isSecureContext: true,
                  localEngineConnected: true,
                  canRunRenodeMcu: true,
                  canRunOpenOcdGdb: true,
                  canUseSimRender: true,
                  canUseSensorsBridge: true,
                  canOfflineLanMdns: true,
                  canHostLanWebServer: true,
                },
                lease: {
                  activeControllerClientId: 'cli_test',
                  activeControllerKind: 'browser',
                  activeControllerLabel: 'Test',
                  isSelfActiveController: true,
                  connectedClientsCount: 1,
                  leaseEpoch: 1,
                },
                gpus: [],
              },
            }),
          });
          // Push mDNS room matching the same 6-digit code as a WebRTC lobby beacon!
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'lan.rooms',
                payload: {
                  rooms: mdnsRooms,
                },
              }),
            });
          });
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const engine = new LocalEngineClient({ WebSocketImpl: FakeEngineWs });
    await engine.connectToPort(18740);

    // Create a fake WebRTC lobby strategy announcing the EXACT same room via public WebRTC
    type Receiver = (data: unknown, peerId: string) => void;
    const lobbyHolder: { cb: Receiver | null } = { cb: null };
    const lobbyLoader = async (kind: 'mqtt' | 'nostr') => {
      if (kind !== 'mqtt') return null;
      return {
        kind,
        selfId: 'lobby-listener',
        joinRoom: () =>
          ({
            makeAction: () => [
              async () => [],
              (cb: Receiver) => {
                lobbyHolder.cb = cb;
              },
              () => {},
            ],
            onPeerJoin: () => {},
            onPeerLeave: () => {},
            getPeers: () => ({}),
            leave: async () => {},
          }) as unknown as import('trystero').Room,
      };
    };

    const idSvc = new IdentityService({ storage: new MemoryStorage() });
    await idSvc.createIdentity('LobbyObserver');
    const mgr = new UnifiedMultiplayerManager({
      identityService: idSvc,
      localEngineClient: engine,
      webrtcStrategyLoader: lobbyLoader,
    });

    await mgr.startLobbyDiscovery();
    // Inject public WebRTC beacon for the same room (different roomId prefix, same roomCode '739104')
    lobbyHolder.cb?.(
      JSON.stringify({
        kind: 'announce',
        entry: {
          roomId: 'room_739104_webrtc',
          roomCode: '739104',
          roomName: 'Dual-Source Arena',
          hostName: 'LabDesktop',
          arenaId: 'rmul2027_3v3',
          venueId: 'default_studio',
          format: '3V3',
          memberCount: 2,
          maxMembers: 6,
          hasPassword: false,
          allowDirectControl: true,
          source: 'webrtc-public',
          rttMs: 42,
          lastSeenMs: now - 500,
        },
      }),
      'remote-host'
    );

    const dir = mgr.getSnapshot().directory;
    expect(dir).toHaveLength(1);
    expect(dir[0].roomCode).toBe('739104');
    expect(dir[0].source).toBe('mdns-offline');
    expect(dir[0].lanAddress).toBe('192.168.1.88');
    expect(dir[0].rttMs).toBe(1.2);

    await mgr.dispose();
    engine.disconnect();
  });
});
